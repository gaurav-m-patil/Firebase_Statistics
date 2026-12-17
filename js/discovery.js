/**
 * Dynamic Ecosystem & Collection Discovery Engine (v2 — Universal + Local-First)
 * Automatically discovers new Vanilla JS, React/Vite/TS, Python, and firestore.rules projects across:
 * 1. Built-in Baseline Registry
 * 2. Local Workspace API (/api/discover-ecosystem via serve.ps1)
 * 3. Browser File System Access API (showDirectoryPicker — works on hosted GitHub Pages too)
 * 4. Scanner-Versioned GitHub Public Repos Scanner (6h IDB cache, zero 404s)
 * 5. Official Firestore :listCollectionIds (when GCP Auth is active; 0 doc reads)
 * 6. User Custom Registry (stored locally in browser)
 */
window.FBStatsDiscovery = (function () {
  "use strict";

  const SCANNER_VERSION = 2;
  const GITHUB_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
  const AUTO_COLOR_PALETTE = [
    "#ec4899", "#8b5cf6", "#14b8a6", "#f97316", "#38bdf8", "#84cc16", "#eab308", "#a855f7"
  ];

  const KNOWN_PREFIX_TO_APP = {
    GP_PT: "patient-tracker",
    GP_OFC: "office-time-tracker",
    GP_DTJ: "delta-trading-journal",
    GP_FCC: "finance-tracker",
    GP_TDR: "duty-roster-traffic",
    GP_SPT: "spiti-trip-plan"
  };

  let discoveredState = {
    scannerVersion: SCANNER_VERSION,
    apps: [],       // { id, name, shortName, color, syncPattern, source, repoUrl }
    collections: [],// { id, appId, label, dateField, dateType, listenerHeavy, source }
    repoCache: {},  // { [fullName]: { scannerVersion, pushedAt, projectId, collections, hasOnSnapshot, appName } }
    lastGitHubScanAt: 0,
    lastLocalScanAt: 0,
    lastFolderScanAt: 0,
    lastFirestoreListAt: 0
  };

  function hashColor(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) {
      h = (h * 31 + str.charCodeAt(i)) >>> 0;
    }
    return AUTO_COLOR_PALETTE[h % AUTO_COLOR_PALETTE.length];
  }

  function parseGpPrefix(collectionId) {
    const m = String(collectionId || "").match(/^(GP_[A-Z0-9]+)_/i);
    return m ? m[1].toUpperCase() : null;
  }

  function titleFromSlug(slug) {
    return String(slug || "Discovered App")
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  function loadCustomRegistry() {
    try {
      const raw = localStorage.getItem(FBStatsConfig.STORAGE_KEYS.CUSTOM_REGISTRY);
      const parsed = raw ? JSON.parse(raw) : { apps: [], collections: [] };
      return {
        apps: Array.isArray(parsed.apps) ? parsed.apps : [],
        collections: Array.isArray(parsed.collections) ? parsed.collections : []
      };
    } catch (e) {
      return { apps: [], collections: [] };
    }
  }

  function saveCustomRegistry(custom) {
    try {
      localStorage.setItem(FBStatsConfig.STORAGE_KEYS.CUSTOM_REGISTRY, JSON.stringify(custom));
    } catch (e) {}
  }

  function getGitHubOwners() {
    try {
      const raw = localStorage.getItem(FBStatsConfig.STORAGE_KEYS.GITHUB_OWNERS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (e) {}
    return FBStatsConfig.DISCOVERY_GITHUB_OWNERS || ["gaurav-m-patil", "gauravpatil1506"];
  }

  function setGitHubOwners(ownersList) {
    const clean = (ownersList || [])
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    try {
      localStorage.setItem(FBStatsConfig.STORAGE_KEYS.GITHUB_OWNERS, JSON.stringify(clean));
    } catch (e) {}
    return clean;
  }

  /**
   * Extract projectId, collections (GP_*, COLLECTION_NAME, collection(), firestore.rules match),
   * app name, and onSnapshot flag from combined project source text.
   */
  function extractFirebaseMetadataFromSource(sourceText, fallbackName = "") {
    const text = String(sourceText || "");

    const projMatch =
      text.match(/projectId\s*:\s*[^"'`\n]*["']([a-z0-9-]+)["']/i) ||
      text.match(/FIREBASE_PROJECT\s*=\s*["']([a-z0-9-]+)["']/i) ||
      text.match(/VITE_FIREBASE_PROJECT_ID\s*=\s*["']?([a-z0-9-]+)["']?/i);
    const projectId = projMatch ? projMatch[1] : null;

    const appNameMatch =
      text.match(/APP_NAME\s*:\s*["']([^"']+)["']/) ||
      text.match(/tripName\s*:\s*["']([^"']+)["']/);
    const appName = appNameMatch ? appNameMatch[1] : titleFromSlug(fallbackName);

    const colSet = new Set();

    // 1. Standardized GP_<PREFIX>_<name> collections
    const gpMatches = text.match(/\bGP_[A-Z0-9]+_[A-Za-z0-9_]+\b/g) || [];
    gpMatches.forEach((c) => {
      if (!c.endsWith("_") && c !== "GP_DTJ_signal_registry") colSet.add(c);
    });

    // 2. Explicit COLLECTION_NAME / FIRESTORE_COLLECTION constants
    const constRegex = /(?:COLLECTION_NAME|FIRESTORE_COLLECTION|FIRESTORE_COL_[A-Z0-9_]+)\s*=\s*["']([A-Za-z0-9_-]+)["']/g;
    let m;
    while ((m = constRegex.exec(text)) !== null) {
      if (m[1] && !m[1].startsWith("YOUR_")) colSet.add(m[1]);
    }

    // 3. firestore.rules root collection match patterns: match /<colName>/{docId}
    const rulesRegex = /match\s+\/([A-Za-z0-9_-]+)\/\{[^}]+\}/g;
    while ((m = rulesRegex.exec(text)) !== null) {
      const col = m[1];
      if (col && col !== "databases" && col !== "documents") colSet.add(col);
    }

    // 4. Modular v9+ collection(db, "colName") or compat .collection("colName")
    const sdkColRegex = /(?:\.collection\(\s*["']([A-Za-z0-9_-]+)["']\s*\)|collection\(\s*[a-zA-Z0-9_.$]+\s*,\s*["']([A-Za-z0-9_-]+)["']\s*\))/g;
    while ((m = sdkColRegex.exec(text)) !== null) {
      const col = m[1] || m[2];
      if (col && col !== "docs" && col !== "test") colSet.add(col);
    }

    const hasOnSnapshot = /\.onSnapshot\s*\(|onSnapshot\s*\(/.test(text);
    return {
      projectId,
      appName,
      collections: Array.from(colSet),
      hasOnSnapshot
    };
  }

  function resolveAppIdForProject(cols, folderSlug) {
    for (const c of cols || []) {
      const prefix = parseGpPrefix(c);
      if (prefix && KNOWN_PREFIX_TO_APP[prefix]) return KNOWN_PREFIX_TO_APP[prefix];
    }
    return `auto_${String(folderSlug || "app").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  }

  function addCustomEntry({ appName, collectionId, listenerHeavy = false }) {
    const cleanCol = String(collectionId || "").trim();
    if (!cleanCol) throw new Error("Collection ID is required.");
    const custom = loadCustomRegistry();
    const prefix = parseGpPrefix(cleanCol);
    const matchedAppId = prefix && KNOWN_PREFIX_TO_APP[prefix] ? KNOWN_PREFIX_TO_APP[prefix] : null;

    let appId = matchedAppId || `custom_${(prefix || cleanCol).toLowerCase()}`;
    if (!matchedAppId) {
      const existingApp = custom.apps.find((a) => a.id === appId);
      const displayName = String(appName || "").trim() || (prefix ? `${prefix} App` : cleanCol);
      if (!existingApp) {
        custom.apps.push({
          id: appId,
          name: displayName,
          shortName: displayName.slice(0, 18),
          color: hashColor(appId),
          syncPattern: listenerHeavy ? "onSnapshot (Custom)" : "Targeted Firestore Queries (Custom)",
          estimatedColdOpensPerDay: 5,
          source: "Custom"
        });
      }
    }

    const idx = custom.collections.findIndex((c) => c.id === cleanCol);
    const colEntry = {
      id: cleanCol,
      appId,
      label: String(appName || "").trim() ? `${appName.trim()} (${cleanCol})` : cleanCol,
      dateField: "updatedAt",
      dateType: "iso",
      listenerHeavy: Boolean(listenerHeavy),
      source: "Custom"
    };
    if (idx >= 0) custom.collections[idx] = colEntry;
    else custom.collections.push(colEntry);

    saveCustomRegistry(custom);
    return colEntry;
  }

  function removeCustomCollection(collectionId) {
    const custom = loadCustomRegistry();
    custom.collections = custom.collections.filter((c) => c.id !== collectionId);
    const referencedAppIds = new Set(custom.collections.map((c) => c.appId));
    custom.apps = custom.apps.filter((a) => referencedAppIds.has(a.id));
    saveCustomRegistry(custom);
  }

  /**
   * Register normalized project metadata from local workspace, directory picker, or GitHub.
   */
  function collectProjectEntries(meta, folderName, sourceTag, repoUrl = null) {
    const cols = Array.isArray(meta.collections) ? meta.collections : [];
    if (cols.length === 0) return { app: null, cols: [] };

    const appId = resolveAppIdForProject(cols, folderName);
    const app = {
      id: appId,
      name: meta.appName || titleFromSlug(folderName),
      shortName: titleFromSlug(folderName).slice(0, 18),
      color: hashColor(appId),
      syncPattern: meta.hasOnSnapshot ? `onSnapshot (${sourceTag})` : `Targeted Queries (${sourceTag})`,
      estimatedColdOpensPerDay: 6,
      source: sourceTag,
      repoUrl
    };

    const colObjs = cols.map((cId) => ({
      id: cId,
      appId,
      label: `${titleFromSlug(folderName)} (${cId})`,
      dateField: "updatedAt",
      dateType: "iso",
      listenerHeavy: Boolean(meta.hasOnSnapshot),
      source: sourceTag
    }));

    return { app, cols: colObjs };
  }

  /**
   * Tier 2: Discover sibling projects locally when served via serve.ps1 on localhost.
   */
  async function discoverLocalWorkspace(projectId) {
    const host = typeof location !== "undefined" ? location.hostname : "";
    if (host !== "localhost" && host !== "127.0.0.1") return null;

    try {
      const resp = await fetch("./api/discover-ecosystem", { cache: "no-store" });
      if (!resp.ok) return null;
      const json = await resp.json();
      if (!json || !Array.isArray(json.projects)) return null;

      discoveredState.lastLocalScanAt = Date.now();
      const localApps = [];
      const localCols = [];

      json.projects.forEach((p) => {
        const hasGpCol = Array.isArray(p.collections) && p.collections.some((c) => /^GP_/i.test(c));
        if (p.projectId !== projectId && !hasGpCol) return;
        const built = collectProjectEntries(p, p.folder, "Local Workspace");
        if (built.app) localApps.push(built.app);
        localCols.push(...built.cols);
      });

      mergeDiscoveredItems(localApps, localCols, "Local Workspace");
      await saveDiscoveryCache();
      return { apps: localApps, collections: localCols };
    } catch (e) {
      return null;
    }
  }

  /**
   * Tier 2B: Browser File System Access API (works even on hosted GitHub Pages!).
   * User selects their local parent workspace directory (e.g. C:\Git\gaurav-m-patil).
   */
  async function pickLocalWorkspaceFolder(projectId) {
    if (typeof window === "undefined" || typeof window.showDirectoryPicker !== "function") {
      throw new Error("File System Access API unavailable in this browser.");
    }
    const rootHandle = await window.showDirectoryPicker({ mode: "read" });
    const SKIP_DIRS = new Set([
      ".git", "node_modules", "vendor", "dist", "build", ".next", "Firebase_Statistics",
      "jeffallan-claude-skills-repo", "PDF_Editor", "Youtube", "Backup", "Browserception"
    ]);
    const FILE_RE = /(?:firebase|constants|config|db|app)\.(js|ts|jsx|tsx|py)$|^firestore\.rules$/i;

    async function readFolderSources(dirHandle, depth = 0) {
      const texts = [];
      if (depth > 3) return texts;
      for await (const [name, handle] of dirHandle.entries()) {
        if (handle.kind === "directory") {
          if (!SKIP_DIRS.has(name) && !name.startsWith(".")) {
            const nested = await readFolderSources(handle, depth + 1);
            texts.push(...nested);
          }
        } else if (handle.kind === "file" && FILE_RE.test(name)) {
          try {
            const file = await handle.getFile();
            if (file.size <= 250000) {
              texts.push(await file.text());
            }
          } catch (e) {}
        }
      }
      return texts;
    }

    const foundApps = [];
    const foundCols = [];
    for await (const [folderName, handle] of rootHandle.entries()) {
      if (handle.kind !== "directory" || SKIP_DIRS.has(folderName) || folderName.startsWith(".")) continue;
      const chunks = await readFolderSources(handle, 0);
      if (chunks.length === 0) continue;
      const meta = extractFirebaseMetadataFromSource(chunks.join("\n"), folderName);
      const hasGpCol = meta.collections.some((c) => /^GP_/i.test(c));
      if (meta.projectId !== projectId && !hasGpCol) continue;
      const built = collectProjectEntries(meta, folderName, "Local Folder");
      if (built.app) foundApps.push(built.app);
      foundCols.push(...built.cols);
    }

    discoveredState.lastFolderScanAt = Date.now();
    mergeDiscoveredItems(foundApps, foundCols, "Local Folder");
    await saveDiscoveryCache();
    return { apps: foundApps, collections: foundCols };
  }

  /**
   * Tier 3: Zero-Firestore-cost GitHub Repo Auto-Discovery (works on GitHub Pages + Vercel + localhost).
   * Uses SCANNER_VERSION + pushed_at incremental diffing + git tree lookup (zero 404s).
   */
  async function discoverGitHubRepos(projectId, options = {}) {
    const force = Boolean(options.force);
    const now = Date.now();
    if (
      !force &&
      discoveredState.scannerVersion === SCANNER_VERSION &&
      discoveredState.lastGitHubScanAt &&
      now - discoveredState.lastGitHubScanAt < GITHUB_CACHE_TTL_MS
    ) {
      return { fromCache: true, appsCount: discoveredState.apps.length };
    }

    const owners = getGitHubOwners();
    const repoCache = { ...(discoveredState.repoCache || {}) };
    const newlyFoundApps = [];
    const newlyFoundCols = [];
    let apiCalls = 0;

    const GH_FILE_RE = /(^|\/)((?:firebase(?:-config)?|config|constants|db|app)\.(?:js|ts|jsx|tsx)|firestore\.rules)$/i;

    for (const owner of owners) {
      try {
        const listResp = await fetch(
          `https://api.github.com/users/${encodeURIComponent(owner)}/repos?per_page=30&sort=updated`,
          { cache: "no-store" }
        );
        apiCalls += 1;
        if (!listResp.ok) continue;
        const repos = await listResp.json();
        if (!Array.isArray(repos)) continue;

        const cutoffMs = now - 365 * 86400 * 1000;
        const candidateRepos = repos.filter(
          (r) =>
            r &&
            !r.fork &&
            r.name !== "Firebase_Statistics" &&
            Date.parse(r.pushed_at || r.updated_at || "") >= cutoffMs
        );

        for (const repo of candidateRepos) {
          const fullName = repo.full_name;
          const pushedAt = repo.pushed_at || repo.updated_at || "";
          const cached = repoCache[fullName];

          let meta = cached;
          if (!cached || cached.pushedAt !== pushedAt || cached.scannerVersion !== SCANNER_VERSION) {
            const branch = repo.default_branch || "main";
            try {
              const treeResp = await fetch(
                `https://api.github.com/repos/${fullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
                { cache: "no-store" }
              );
              apiCalls += 1;
              if (!treeResp.ok) continue;
              const treeJson = await treeResp.json();
              const configFiles = (treeJson.tree || [])
                .filter(
                  (node) =>
                    node.type === "blob" &&
                    GH_FILE_RE.test(node.path) &&
                    !/^(?:vendor|node_modules|dist|build|\.next|jeffallan-claude-skills-repo)\//i.test(node.path) &&
                    !/\/(?:vendor|node_modules|dist|build)\//i.test(node.path) &&
                    !/\.test\./i.test(node.path)
                )
                .slice(0, 10);

              if (configFiles.length === 0) {
                repoCache[fullName] = { scannerVersion: SCANNER_VERSION, pushedAt, projectId: null, collections: [], hasOnSnapshot: false };
                continue;
              }

              const rawTexts = await Promise.all(
                configFiles.map(async (f) => {
                  try {
                    const r = await fetch(
                      `https://raw.githubusercontent.com/${fullName}/${encodeURIComponent(branch)}/${f.path}`,
                      { cache: "no-store" }
                    );
                    return r.ok ? await r.text() : "";
                  } catch (e) {
                    return "";
                  }
                })
              );

              const parsed = extractFirebaseMetadataFromSource(rawTexts.join("\n"), repo.name);
              meta = {
                scannerVersion: SCANNER_VERSION,
                pushedAt,
                projectId: parsed.projectId,
                appName: parsed.appName,
                collections: parsed.collections,
                hasOnSnapshot: parsed.hasOnSnapshot
              };
              repoCache[fullName] = meta;
            } catch (e) {
              continue;
            }
          }

          if (meta && meta.projectId === projectId && Array.isArray(meta.collections) && meta.collections.length > 0) {
            const built = collectProjectEntries(meta, repo.name, "GitHub Sync", repo.html_url);
            if (built.app) newlyFoundApps.push(built.app);
            newlyFoundCols.push(...built.cols);
          }
        }
      } catch (e) {}
    }

    discoveredState.scannerVersion = SCANNER_VERSION;
    discoveredState.repoCache = repoCache;
    discoveredState.lastGitHubScanAt = now;
    mergeDiscoveredItems(newlyFoundApps, newlyFoundCols, "GitHub Sync");
    await saveDiscoveryCache();

    return { fromCache: false, apiCalls, appsCount: newlyFoundApps.length, colsCount: newlyFoundCols.length };
  }

  /**
   * Tier 4: Official Firestore :listCollectionIds via GCP OAuth2 (0 doc reads).
   */
  async function discoverFirestoreCollections(projectId, authCfg) {
    if (!authCfg || authCfg.mode === "none" || typeof FBGcpMonitoring.listRootCollections !== "function") {
      return null;
    }
    try {
      const ids = await FBGcpMonitoring.listRootCollections(projectId, authCfg);
      if (!Array.isArray(ids) || ids.length === 0) return null;

      discoveredState.lastFirestoreListAt = Date.now();
      const autoApps = [];
      const autoCols = [];

      ids.forEach((colId) => {
        const prefix = parseGpPrefix(colId);
        let appId = prefix && KNOWN_PREFIX_TO_APP[prefix] ? KNOWN_PREFIX_TO_APP[prefix] : null;
        if (!appId && colId === "clinic_meta") appId = "patient-tracker";
        if (!appId) {
          appId = prefix ? `auto_${prefix.toLowerCase()}` : "auto_other_collections";
          const existing = autoApps.find((a) => a.id === appId);
          if (!existing) {
            autoApps.push({
              id: appId,
              name: prefix ? `${prefix} App (Firestore)` : "Other Root Collections",
              shortName: prefix || "Other Cols",
              color: hashColor(appId),
              syncPattern: "Discovered via Firestore :listCollectionIds",
              estimatedColdOpensPerDay: 5,
              source: "Firestore API"
            });
          }
        }
        autoCols.push({
          id: colId,
          appId,
          label: colId,
          dateField: "updatedAt",
          dateType: "iso",
          listenerHeavy: false,
          source: "Firestore API"
        });
      });

      mergeDiscoveredItems(autoApps, autoCols, "Firestore API");
      await saveDiscoveryCache();
      return { ids };
    } catch (e) {
      return null;
    }
  }

  function mergeDiscoveredItems(newApps, newCols, sourceTag) {
    const appMap = new Map();
    discoveredState.apps.forEach((a) => appMap.set(a.id, a));
    (newApps || []).forEach((a) => {
      appMap.set(a.id, { ...a, source: a.source || sourceTag });
    });

    const colMap = new Map();
    discoveredState.collections.forEach((c) => colMap.set(c.id, c));
    (newCols || []).forEach((c) => {
      colMap.set(c.id, { ...c, source: c.source || sourceTag });
    });

    discoveredState.apps = Array.from(appMap.values());
    discoveredState.collections = Array.from(colMap.values());
  }

  async function saveDiscoveryCache() {
    if (typeof FBStatsTelemetry.saveDiscoveryCache === "function") {
      await FBStatsTelemetry.saveDiscoveryCache(discoveredState);
    }
  }

  async function loadDiscoveryCache() {
    if (typeof FBStatsTelemetry.loadDiscoveryCache === "function") {
      const cached = await FBStatsTelemetry.loadDiscoveryCache();
      if (cached && typeof cached === "object") {
        discoveredState = {
          scannerVersion: cached.scannerVersion || 1,
          apps: Array.isArray(cached.apps) ? cached.apps : [],
          collections: Array.isArray(cached.collections) ? cached.collections : [],
          repoCache: cached.repoCache || {},
          lastGitHubScanAt: cached.lastGitHubScanAt || 0,
          lastLocalScanAt: cached.lastLocalScanAt || 0,
          lastFolderScanAt: cached.lastFolderScanAt || 0,
          lastFirestoreListAt: cached.lastFirestoreListAt || 0
        };
      }
    }
    return discoveredState;
  }

  /**
   * Merge Baseline + Discovered + User Custom entries with zero duplicates.
   */
  function getEffectiveRegistry() {
    const custom = loadCustomRegistry();
    const appMap = new Map();
    const colMap = new Map();

    (FBStatsConfig.ECOSYSTEM_APPS || []).forEach((a) => {
      appMap.set(a.id, { ...a, source: "Built-in" });
    });
    (discoveredState.apps || []).forEach((a) => {
      if (!appMap.has(a.id)) appMap.set(a.id, a);
    });
    (custom.apps || []).forEach((a) => {
      if (!appMap.has(a.id)) appMap.set(a.id, { ...a, source: "Custom" });
    });

    (FBStatsConfig.COLLECTIONS || []).forEach((c) => {
      colMap.set(c.id, { ...c, source: "Built-in" });
    });
    (discoveredState.collections || []).forEach((c) => {
      if (!colMap.has(c.id)) colMap.set(c.id, c);
    });
    (custom.collections || []).forEach((c) => {
      colMap.set(c.id, { ...c, source: "Custom" });
    });

    return {
      apps: Array.from(appMap.values()),
      collections: Array.from(colMap.values()),
      custom,
      lastGitHubScanAt: discoveredState.lastGitHubScanAt,
      lastLocalScanAt: discoveredState.lastLocalScanAt,
      lastFolderScanAt: discoveredState.lastFolderScanAt,
      lastFirestoreListAt: discoveredState.lastFirestoreListAt
    };
  }

  return {
    SCANNER_VERSION,
    parseGpPrefix,
    extractFirebaseMetadataFromSource,
    getGitHubOwners,
    setGitHubOwners,
    addCustomEntry,
    removeCustomCollection,
    discoverLocalWorkspace,
    pickLocalWorkspaceFolder,
    discoverGitHubRepos,
    discoverFirestoreCollections,
    loadDiscoveryCache,
    saveDiscoveryCache,
    getEffectiveRegistry
  };
})();
