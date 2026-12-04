/**
 * Firebase Statistics - Local-First Telemetry Store & Self-Quota Circuit Breaker
 * Guarantees instant <50ms boot, 15m TTL caching, single-flight coalescing,
 * and a hard 150-read/day self-protection cap (0.30% of Spark Free Tier).
 */
window.FBStatsTelemetry = (function () {
  "use strict";

  const DB_NAME = "FirebaseStatsCommandDB";
  const DB_VERSION = 1;
  const STORE_CACHE = "audit_cache";
  const STORE_HISTORY = "daily_history";
  const STORE_LEDGER = "poll_ledger";

  let dbInstance = null;
  let inFlightPromises = new Map();
  let ledgerEntries = [];
  let cachedAudit = null;
  let cachedHistory = [];

  function getTodayLocalKey() {
    return window.FBQuotaMath.formatDateKey(new Date());
  }

  function getBudgetStorageKey(dateKey) {
    return `${FBStatsConfig.STORAGE_KEYS.SELF_BUDGET_PREFIX}${dateKey || getTodayLocalKey()}`;
  }

  /**
   * Read today's exact self-consumption meter (reads, writes, deletes, bytes, cache hits).
   */
  function getSelfBudget(dateKey = getTodayLocalKey()) {
    const fallback = {
      dateKey,
      readsUsed: 0,
      writesUsed: 0,
      deletesUsed: 0,
      bytesTransferred: 0,
      cacheHits: 0,
      networkCalls: 0,
      gcpCalls: 0,
      lastAuditAt: 0,
      lastStorageSampleAt: 0,
      lastManualRefreshAt: 0
    };
    try {
      const raw = localStorage.getItem(getBudgetStorageKey(dateKey));
      if (!raw) return fallback;
      return { ...fallback, ...JSON.parse(raw), dateKey };
    } catch (e) {
      return fallback;
    }
  }

  function saveSelfBudget(budget) {
    try {
      localStorage.setItem(getBudgetStorageKey(budget.dateKey), JSON.stringify(budget));
    } catch (e) {
      // Ignore quota storage errors cleanly
    }
    return budget;
  }

  /**
   * Hard Circuit Breaker: blocks Firestore reads if today's self-cap would be exceeded.
   */
  function canConsumeReads(requestedReads = 1) {
    const budget = getSelfBudget();
    const maxReads = FBStatsConfig.SELF_GUARD.MAX_SELF_READS_PER_DAY;
    if (budget.readsUsed + requestedReads > maxReads) {
      return {
        allowed: false,
        readsUsed: budget.readsUsed,
        maxReads,
        remaining: Math.max(0, maxReads - budget.readsUsed),
        reason: `Self-guard locked (${budget.readsUsed}/${maxReads} reads used today). Using IndexedDB cache / GCP Monitoring.`
      };
    }
    return {
      allowed: true,
      readsUsed: budget.readsUsed,
      maxReads,
      remaining: Math.max(0, maxReads - budget.readsUsed)
    };
  }

  function recordSelfUsage({ reads = 0, bytes = 0, cacheHit = false, gcpCall = false, isAudit = false, isStorageSample = false, isManual = false }) {
    const budget = getSelfBudget();
    const addedReads = Math.max(0, Number(reads) || 0);
    budget.readsUsed += addedReads;
    budget.bytesTransferred += Math.max(0, Number(bytes) || 0);
    if (cacheHit) budget.cacheHits += 1;
    else if (addedReads > 0 || gcpCall) budget.networkCalls += 1;
    if (gcpCall) budget.gcpCalls += 1;
    const now = Date.now();
    if (isAudit) budget.lastAuditAt = now;
    if (isStorageSample) budget.lastStorageSampleAt = now;
    if (isManual) budget.lastManualRefreshAt = now;
    return saveSelfBudget(budget);
  }

  /**
   * Single-Flight Request Coalescing: prevents duplicate concurrent API requests.
   */
  function withSingleFlight(key, asyncFn) {
    if (inFlightPromises.has(key)) {
      return inFlightPromises.get(key);
    }
    const p = Promise.resolve()
      .then(() => asyncFn())
      .finally(() => {
        inFlightPromises.delete(key);
      });
    inFlightPromises.set(key, p);
    return p;
  }

  /**
   * IndexedDB Initialization (gracefully degrades to localStorage if blocked).
   */
  function openDb() {
    return new Promise((resolve) => {
      if (dbInstance) return resolve(dbInstance);
      if (typeof indexedDB === "undefined") return resolve(null);
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_CACHE)) {
            db.createObjectStore(STORE_CACHE, { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains(STORE_HISTORY)) {
            db.createObjectStore(STORE_HISTORY, { keyPath: "dateKey" });
          }
          if (!db.objectStoreNames.contains(STORE_LEDGER)) {
            db.createObjectStore(STORE_LEDGER, { keyPath: "id", autoIncrement: true });
          }
        };
        req.onsuccess = (e) => {
          dbInstance = e.target.result;
          resolve(dbInstance);
        };
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function idbGet(storeName, key) {
    const db = await openDb();
    if (!db) {
      try {
        const raw = localStorage.getItem(`fbstats_${storeName}_${key}`);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function idbPut(storeName, record) {
    const db = await openDb();
    if (!db) {
      try {
        const k = record.key || record.dateKey || Date.now();
        localStorage.setItem(`fbstats_${storeName}_${k}`, JSON.stringify(record));
      } catch (e) {}
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (e) {
        resolve();
      }
    });
  }

  async function idbGetAll(storeName) {
    const db = await openDb();
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (e) {
        resolve([]);
      }
    });
  }

  async function saveCachedAudit(auditPayload) {
    cachedAudit = auditPayload;
    await idbPut(STORE_CACHE, { key: "latest_audit", ...auditPayload });
  }

  async function loadCachedAudit() {
    if (cachedAudit) return cachedAudit;
    const rec = await idbGet(STORE_CACHE, "latest_audit");
    cachedAudit = rec;
    return rec;
  }

  async function saveStorageSampleCache(sampleMap) {
    await idbPut(STORE_CACHE, {
      key: "storage_samples",
      updatedAt: Date.now(),
      samples: sampleMap
    });
  }

  async function loadStorageSampleCache() {
    return await idbGet(STORE_CACHE, "storage_samples");
  }

  async function saveDiscoveryCache(discoveryObj) {
    await idbPut(STORE_CACHE, {
      key: "discovery_cache",
      ...discoveryObj
    });
  }

  async function loadDiscoveryCache() {
    return await idbGet(STORE_CACHE, "discovery_cache");
  }

  /**
   * Archive a daily 24h summary snapshot for 7-day trend visualization.
   */
  async function saveDailySummary(summary) {
    if (!summary || !summary.dateKey) return;
    await idbPut(STORE_HISTORY, summary);
    const all = await idbGetAll(STORE_HISTORY);
    cachedHistory = all.sort((a, b) => String(b.dateKey).localeCompare(String(a.dateKey))).slice(0, 14);
  }

  async function loadDailyHistory() {
    const all = await idbGetAll(STORE_HISTORY);
    cachedHistory = all.sort((a, b) => String(b.dateKey).localeCompare(String(a.dateKey))).slice(0, 14);
    return cachedHistory;
  }

  /**
   * Append entry to in-memory + IndexedDB Poll & Telemetry Ledger (max 50 entries kept).
   */
  async function logLedgerEvent(entry) {
    const item = {
      timestamp: Date.now(),
      timeLabel: new Date().toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      source: entry.source || "SYSTEM",
      endpoint: entry.endpoint || "-",
      reads: Number(entry.reads) || 0,
      writes: Number(entry.writes) || 0,
      bytes: Number(entry.bytes) || 0,
      cached: Boolean(entry.cached),
      status: entry.status || "OK",
      note: entry.note || ""
    };
    ledgerEntries.unshift(item);
    if (ledgerEntries.length > 50) ledgerEntries = ledgerEntries.slice(0, 50);
    await idbPut(STORE_LEDGER, item);
    return item;
  }

  async function loadLedger() {
    if (ledgerEntries.length > 0) return ledgerEntries;
    const all = await idbGetAll(STORE_LEDGER);
    ledgerEntries = all.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, 50);
    return ledgerEntries;
  }

  /**
   * Read cross-app BroadcastChannel/localStorage telemetry buffer written by gp-firebase-meter.js.
   */
  function readCrossAppBridgeBuffer(windowInfo) {
    const readsHourly = new Array(24).fill(0);
    const writesHourly = new Array(24).fill(0);
    const deletesHourly = new Array(24).fill(0);
    const egressHourly = new Array(24).fill(0);
    const byApp = {};
    let totalEvents = 0;

    try {
      const raw = localStorage.getItem(FBStatsConfig.STORAGE_KEYS.BRIDGE_BUFFER);
      if (!raw) {
        return { active: false, totalEvents: 0, readsHourly, writesHourly, deletesHourly, egressHourly, byApp };
      }
      const events = JSON.parse(raw);
      if (!Array.isArray(events)) {
        return { active: false, totalEvents: 0, readsHourly, writesHourly, deletesHourly, egressHourly, byApp };
      }

      events.forEach((ev) => {
        const ts = Number(ev.ts) || 0;
        if (ts < windowInfo.startMs || ts >= windowInfo.endMs) return;
        const hIdx = Math.max(0, Math.min(23, Math.floor((ts - windowInfo.startMs) / 3600000)));
        const r = Math.max(0, Number(ev.reads) || 0);
        const w = Math.max(0, Number(ev.writes) || 0);
        const d = Math.max(0, Number(ev.deletes) || 0);
        const b = Math.max(0, Number(ev.bytes) || 0);
        readsHourly[hIdx] += r;
        writesHourly[hIdx] += w;
        deletesHourly[hIdx] += d;
        egressHourly[hIdx] += b;
        totalEvents += 1;

        const appKey = ev.appId || "unknown";
        if (!byApp[appKey]) byApp[appKey] = { reads: 0, writes: 0, deletes: 0, bytes: 0 };
        byApp[appKey].reads += r;
        byApp[appKey].writes += w;
        byApp[appKey].deletes += d;
        byApp[appKey].bytes += b;
      });
    } catch (e) {}

    return {
      active: totalEvents > 0,
      totalEvents,
      readsHourly,
      writesHourly,
      deletesHourly,
      egressHourly,
      byApp
    };
  }

  function resetDailyBridgeBuffer() {
    try {
      localStorage.removeItem(FBStatsConfig.STORAGE_KEYS.BRIDGE_BUFFER);
    } catch (e) {}
  }

  return {
    getTodayLocalKey,
    getSelfBudget,
    saveSelfBudget,
    canConsumeReads,
    recordSelfUsage,
    withSingleFlight,
    saveCachedAudit,
    loadCachedAudit,
    saveStorageSampleCache,
    loadStorageSampleCache,
    saveDiscoveryCache,
    loadDiscoveryCache,
    saveDailySummary,
    loadDailyHistory,
    logLedgerEvent,
    loadLedger,
    getLedgerSnapshot: () => [...ledgerEntries],
    readCrossAppBridgeBuffer,
    resetDailyBridgeBuffer
  };
})();
