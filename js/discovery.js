/**
 * Dynamic Ecosystem & Collection Discovery Engine
 * Automatically discovers new projects & GP_* Firestore collections across:
 * 1. Built-in Baseline Registry
 * 2. Local Workspace Scanner (when served via serve.ps1 on localhost)
 * 3. GitHub Public Repos Scanner (works on GitHub Pages, Vercel, and localhost; 6h IDB cache)
 * 4. Official Firestore :listCollectionIds (when GCP Auth is active; 0 doc reads)
 * 5. User Custom Registry (stored locally in browser)
 */
window.FBStatsDiscovery = (function () {
  "use strict";

  const GITHUB_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
  const AUTO_COLOR_PALETTE = [
    "#ec4899", "#8b5cf6", "#14b8a6", "#f97316", "#38bdf8", "#84cc16", "#eab308", "#a855f7"
  ];

  const KNOWN_PREFIX_TO_APP = {
    GP_PT: "patient-tracker",
    GP_OFC: "office-time-tracker",
    GP_DTJ: "delta-trading-journal",
    GP_FCC: "finance-tracker",
    GP_TDR: "duty-roster-traffic"
  };

  let discoveredState = {
    apps: [],       // { id, name, shortName, color, syncPattern, source, repoUrl }
    collections: [],// { id, appId, label, dateField, dateType, listenerHeavy, source }
    repoCache: {},  // { [fullName]: { pushedAt, projectId, collections, hasOnSnapshot, appName } }
    lastGitHubScanAt: 0,
    lastLocalScanAt: 0,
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
   * Extract projectId, GP_* collection IDs, app title, and onSnapshot flag from source text.
   */
  function extractFirebaseMetadataFromSource(sourceText, fallbackName = "") {
    const text = String(sourceText || "");
    const projMatch = text.match(/projectId\s*:\s*["']([^"']+)["']/);
    const projectId = projMatch ? projMatch[1] : null;

    const appNameMatch = text.match(/APP_NAME\s*:\s*["']([^"']+)["']/);
    const appName = appNameMatch ? appNameMatch[1] : titleFromSlug(fallbackName);

    const gpMatches = text.match(/\bGP_[A-Z0-9]+_[A-Za-z0-9_]+\b/g) || [];
    const uniqueCols = Array.from(new Set(gpMatches)).filter(
      (c) => !c.endsWith("_") && c !== "GP_DTJ_signal_registry"
    );

    const hasOnSnapshot = /\.onSnapshot\s*\(|onSnapshot\s*\(/.test(text);
    return { projectId, appName, collections: uniqueCols, hasOnSnapshot };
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
        if (p.projectId && p.projectId !== projectId) return;
        const cols = Array.isArray(p.collections) ? p.collections : [];
        if (cols.length === 0) return;

        const firstPrefix = parseGpPrefix(cols[0]);
        const appId = (firstPrefix && KNOWN_PREFIX_TO_APP[firstPrefix]) || `local_${String(p.folder || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

        localApps.push({
          id: appId,
          name: p.appName || titleFromSlug(p.folder),
          shortName: titleFromSlug(p.folder).slice(0, 18),
          color: hashColor(appId),
          syncPattern: p.hasOnSnapshot ? "onSnapshot + Local Sync" : "Targeted Queries / REST",
          estimatedColdOpensPerDay: 6,
          source: "Local Workspace"
        });

        cols.forEach((cId) => {
          localCols.push({
            id: cId,
            appId,
            label: `${titleFromSlug(p.folder)} (${cId})`,
            dateField: "updatedAt",
            dateType: "iso",
            listenerHeavy: Boolean(p.hasOnSnapshot),
            source: "Local Workspace"
          });
        });
      });

      mergeDiscoveredItems(localApps, localCols, "Local Workspace");
      return { apps: localApps, collections: localCols };
    } catch (e) {
      return null;
    }
  }

  /**
   * Tier 3: Zero-Firestore-cost GitHub Repo Auto-Discovery (works on GitHub Pages + Vercel + localhost).
   * Uses pushed_at incremental diffing + git tree lookup to avoid 404s and stay well under 60 req/hr.
   */
  async function discoverGitHubRepos(projectId, options = {}) {
    const force = Boolean(options.force);
    const now = Date.now();
    if (!force && discoveredState.lastGitHubScanAt && now - discoveredState.lastGitHubScanAt < GITHUB_CACHE_TTL_MS) {
      return { fromCache: true, appsCount: discoveredState.apps.length };
    }

    const owners = getGitHubOwners();
    const repoCache = { ...(discoveredState.repoCache || {}) };
    const newlyFoundApps = [];
    const newlyFoundCols = [];
    let apiCalls = 0;

    for (const owner of owners) {
      try {
        const listResp = await fetch(
          `https://api.github.com/users/${encodeURIComponent(owner)}/repos?per_page=25&sort=updated`,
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
          if (!cached || cached.pushedAt !== pushedAt) {
            // Fetch git tree to inspect exact config/db paths without guessing & 404ing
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
                    /(^|\/)(firebase-config|config|db)\.(js|ts)$/i.test(node.path) &&
                    !node.path.includes("vendor/") &&
                    !node.path.includes("node_modules/")
                )
                .slice(0, 4);

              if (configFiles.length === 0) {
                repoCache[fullName] = { pushedAt, projectId: null, collections: [], hasOnSnapshot: false };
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

              const combinedText = rawTexts.join("\n");
              const parsed = extractFirebaseMetadataFromSource(combinedText, repo.name);
              meta = {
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
            const firstPrefix = parseGpPrefix(meta.collections[0]);
            const appId =
              (firstPrefix && KNOWN_PREFIX_TO_APP[firstPrefix]) ||
              `gh_${String(repo.name).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

            newlyFoundApps.push({
              id: appId,
              name: meta.appName || titleFromSlug(repo.name),
              shortName: titleFromSlug(repo.name).slice(0, 18),
              color: hashColor(appId),
              syncPattern: meta.hasOnSnapshot ? "onSnapshot (GitHub Sync)" : "Targeted Queries (GitHub Sync)",
              estimatedColdOpensPerDay: 6,
              source: "GitHub Sync",
              repoUrl: repo.html_url
            });

            meta.collections.forEach((cId) => {
              newlyFoundCols.push({
                id: cId,
                appId,
                label: `${titleFromSlug(repo.name)} (${cId})`,
                dateField: "updatedAt",
                dateType: "iso",
                listenerHeavy: Boolean(meta.hasOnSnapshot),
                source: "GitHub Sync"
              });
            });
          }
        }
      } catch (e) {}
    }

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
      if (!appMap.has(a.id)) appMap.set(a.id, { ...a, source: a.source || sourceTag });
    });

    const colMap = new Map();
    discoveredState.collections.forEach((c) => colMap.set(c.id, c));
    (newCols || []).forEach((c) => {
      if (!colMap.has(c.id)) colMap.set(c.id, { ...c, source: c.source || sourceTag });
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
          apps: Array.isArray(cached.apps) ? cached.apps : [],
          collections: Array.isArray(cached.collections) ? cached.collections : [],
          repoCache: cached.repoCache || {},
          lastGitHubScanAt: cached.lastGitHubScanAt || 0,
          lastLocalScanAt: cached.lastLocalScanAt || 0,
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
      lastFirestoreListAt: discoveredState.lastFirestoreListAt
    };
  }

  return {
    parseGpPrefix,
    extractFirebaseMetadataFromSource,
    getGitHubOwners,
    setGitHubOwners,
    addCustomEntry,
    removeCustomCollection,
    discoverLocalWorkspace,
    discoverGitHubRepos,
    discoverFirestoreCollections,
    loadDiscoveryCache,
    saveDiscoveryCache,
    getEffectiveRegistry
  };
})();
