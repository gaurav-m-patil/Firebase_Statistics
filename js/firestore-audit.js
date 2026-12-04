/**
 * Ultra-Lean Firestore REST Audit Engine
 * Uses :runAggregationQuery COUNT(*) -> 1 read per collection (0 full scans!)
 * Storage size samples cached 24 hours in IndexedDB (~20 reads once per day).
 * Strictly bounded by FBStatsTelemetry self-quota circuit breaker.
 */
window.FBFirestoreAudit = (function () {
  "use strict";

  async function runCountQuery(projectId, apiKey, collectionId, whereFilter = null) {
    const check = FBStatsTelemetry.canConsumeReads(1);
    if (!check.allowed) {
      throw new Error(check.reason);
    }

    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:runAggregationQuery?key=${encodeURIComponent(apiKey)}`;
    const structuredQuery = {
      from: [{ collectionId }]
    };
    if (whereFilter) {
      structuredQuery.where = whereFilter;
    }

    const body = JSON.stringify({
      structuredAggregationQuery: {
        structuredQuery,
        aggregations: [{ alias: "cnt", count: {} }]
      }
    });

    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      cache: "no-store"
    });

    const text = await resp.text();
    const bytes = text.length;
    FBStatsTelemetry.recordSelfUsage({ reads: 1, bytes });

    if (!resp.ok) {
      throw new Error(`Aggregation error on ${collectionId}: HTTP ${resp.status}`);
    }

    const parsed = JSON.parse(text);
    const row = Array.isArray(parsed) ? parsed[0] : parsed;
    const count = parseInt(row?.result?.aggregateFields?.cnt?.integerValue || "0", 10);
    return { count, bytes };
  }

  /**
   * Build single-field filter for counting today's (since 12:00 AM) modified/created docs.
   */
  function buildTodayWhereFilter(colDef, windowInfo) {
    if (!colDef.dateField || !colDef.dateType) return null;
    const ymd = windowInfo.dateKey;
    const startIso = new Date(windowInfo.startMs).toISOString();
    const startEpochSec = Math.floor(windowInfo.startMs / 1000);

    if (colDef.dateType === "ymd") {
      return {
        fieldFilter: {
          field: { fieldPath: colDef.dateField },
          op: "EQUAL",
          value: { stringValue: ymd }
        }
      };
    }
    if (colDef.dateType === "iso") {
      return {
        fieldFilter: {
          field: { fieldPath: colDef.dateField },
          op: "GREATER_THAN_OR_EQUAL",
          value: { stringValue: startIso }
        }
      };
    }
    if (colDef.dateType === "epoch_sec") {
      return {
        fieldFilter: {
          field: { fieldPath: colDef.dateField },
          op: "GREATER_THAN_OR_EQUAL",
          value: { integerValue: String(startEpochSec) }
        }
      };
    }
    return null;
  }

  /**
   * Sample max 2 documents for byte-weight estimation (cached 24 hours).
   */
  async function sampleCollectionBytes(projectId, apiKey, collectionId) {
    const check = FBStatsTelemetry.canConsumeReads(2);
    if (!check.allowed) return null;

    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${encodeURIComponent(collectionId)}?pageSize=2&key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, { cache: "no-store" });
    const text = await resp.text();
    const payloadBytes = text.length;

    if (!resp.ok) {
      FBStatsTelemetry.recordSelfUsage({ reads: 1, bytes: payloadBytes });
      return null;
    }

    const data = JSON.parse(text);
    const docs = Array.isArray(data.documents) ? data.documents : [];
    FBStatsTelemetry.recordSelfUsage({
      reads: Math.max(1, docs.length),
      bytes: payloadBytes,
      isStorageSample: true
    });

    if (docs.length === 0) return { avgRawBytes: 0, avgTotalBytes: 0, sampledDocs: 0 };

    let sumRaw = 0;
    let sumTotal = 0;
    docs.forEach((doc) => {
      const est = FBQuotaMath.estimateFirestoreDocBytes(doc, 1.25);
      sumRaw += est.rawDocBytes;
      sumTotal += est.withIndexesBytes;
    });

    return {
      avgRawBytes: Math.round(sumRaw / docs.length),
      avgTotalBytes: Math.round(sumTotal / docs.length),
      sampledDocs: docs.length
    };
  }

  /**
   * Run complete ultra-lean Firestore audit (with TTL cache + single-flight protection).
   */
  async function runAudit(config, windowInfo, options = {}) {
    const force = Boolean(options.force);
    const deepStorageScan = Boolean(options.deepStorageScan);

    return FBStatsTelemetry.withSingleFlight(`audit_${config.projectId}`, async () => {
      const cached = await FBStatsTelemetry.loadCachedAudit();
      const now = Date.now();
      const ttl = FBStatsConfig.SELF_GUARD.AUDIT_CACHE_TTL_MS;

      const collections =
        Array.isArray(options.collections) && options.collections.length > 0
          ? options.collections
          : typeof FBStatsDiscovery !== "undefined"
          ? FBStatsDiscovery.getEffectiveRegistry().collections
          : FBStatsConfig.COLLECTIONS;
      const cacheFresh =
        !force && !deepStorageScan && cached && cached.projectId === config.projectId && now - cached.auditedAt < ttl;
      const missingCols = cacheFresh ? collections.filter((c) => !cached.collections?.[c.id]) : collections;

      if (cacheFresh && missingCols.length === 0) {
        FBStatsTelemetry.recordSelfUsage({ reads: 0, cacheHit: true });
        await FBStatsTelemetry.logLedgerEvent({
          source: "IDB_CACHE",
          endpoint: "runAggregationQuery (TTL hit)",
          reads: 0,
          bytes: 0,
          cached: true,
          status: "CACHED",
          note: `Served ${Object.keys(cached.collections || {}).length} collections at 0 reads`
        });
        return { ...cached, fromCache: true };
      }

      const targetCollections = cacheFresh ? missingCols : collections;
      const estimatedReads = targetCollections.length + targetCollections.filter((c) => c.dateField).length;
      const guard = FBStatsTelemetry.canConsumeReads(estimatedReads);

      if (!guard.allowed) {
        if (cached) {
          await FBStatsTelemetry.logLedgerEvent({
            source: "CIRCUIT_BREAKER",
            endpoint: "Guard Blocked",
            reads: 0,
            cached: true,
            status: "LOCKED",
            note: guard.reason
          });
          return { ...cached, fromCache: true, circuitBreakerLocked: true };
        }
        throw new Error(guard.reason);
      }

      // Check 24h cached storage sample weights
      const sampleCache = await FBStatsTelemetry.loadStorageSampleCache();
      const sampleMap = sampleCache?.samples ? { ...sampleCache.samples } : {};
      const needSample =
        deepStorageScan ||
        !sampleCache ||
        now - (sampleCache.updatedAt || 0) > FBStatsConfig.SELF_GUARD.STORAGE_SAMPLE_TTL_MS;

      const results = cacheFresh && cached?.collections ? { ...cached.collections } : {};
      let readsConsumedThisRun = 0;
      let bytesThisRun = 0;

      // Polite 4-wide concurrency chunks to prevent bursty spikes
      for (let i = 0; i < targetCollections.length; i += 4) {
        const chunk = targetCollections.slice(i, i + 4);
        await Promise.all(
          chunk.map(async (col) => {
            try {
              const totalRes = await runCountQuery(config.projectId, config.apiKey, col.id, null);
              readsConsumedThisRun += 1;
              bytesThisRun += totalRes.bytes;

              let todayCount = 0;
              const where = buildTodayWhereFilter(col, windowInfo);
              if (where && totalRes.count > 0) {
                try {
                  const todayRes = await runCountQuery(config.projectId, config.apiKey, col.id, where);
                  todayCount = todayRes.count;
                  readsConsumedThisRun += 1;
                  bytesThisRun += todayRes.bytes;
                } catch (todayErr) {
                  todayCount = 0;
                }
              }

              // Sample bytes once per 24h for non-empty collections
              let avgDocBytes = sampleMap[col.id]?.avgTotalBytes || 420;
              if (needSample && totalRes.count > 0) {
                const sampled = await sampleCollectionBytes(config.projectId, config.apiKey, col.id);
                if (sampled && sampled.avgTotalBytes > 0) {
                  sampleMap[col.id] = sampled;
                  avgDocBytes = sampled.avgTotalBytes;
                  readsConsumedThisRun += sampled.sampledDocs;
                }
              }

              results[col.id] = {
                id: col.id,
                appId: col.appId,
                label: col.label,
                count: totalRes.count,
                todayCount,
                avgDocBytes,
                estimatedBytes: totalRes.count * avgDocBytes,
                listenerHeavy: col.listenerHeavy
              };
            } catch (err) {
              const prev = cached?.collections?.[col.id];
              results[col.id] = prev || {
                id: col.id,
                appId: col.appId,
                label: col.label,
                count: 0,
                todayCount: 0,
                avgDocBytes: 420,
                estimatedBytes: 0,
                listenerHeavy: col.listenerHeavy,
                error: err.message
              };
            }
          })
        );
      }

      if (needSample) {
        await FBStatsTelemetry.saveStorageSampleCache(sampleMap);
      }

      FBStatsTelemetry.recordSelfUsage({
        reads: 0, // individual fetches already recorded
        isAudit: true,
        isManual: force
      });

      const payload = {
        projectId: config.projectId,
        auditedAt: Date.now(),
        readsConsumedThisRun,
        bytesThisRun,
        collections: results,
        fromCache: false
      };

      await FBStatsTelemetry.saveCachedAudit(payload);
      await FBStatsTelemetry.logLedgerEvent({
        source: "FIRESTORE_AGG",
        endpoint: `:runAggregationQuery (${targetCollections.length} cols)`,
        reads: readsConsumedThisRun,
        bytes: bytesThisRun,
        cached: false,
        status: "200 OK",
        note: cacheFresh ? "Incremental new collection audit" : needSample ? "Count + 24h storage sample" : "Count + today delta"
      });

      return payload;
    });
  }

  return {
    runAudit
  };
})();
