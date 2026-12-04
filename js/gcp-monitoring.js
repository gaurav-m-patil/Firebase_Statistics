/**
 * Official Google Cloud Monitoring Client (monitoring.googleapis.com/v3)
 * Consumes ZERO (0) Firestore reads, writes, or deletes.
 * Supports pure browser WebCrypto RS256 Service Account JWT signing & OAuth2 Bearer tokens.
 */
window.FBGcpMonitoring = (function () {
  "use strict";

  const MONITORING_SCOPE = "https://www.googleapis.com/auth/monitoring.read";
  const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
  let cachedToken = null; // { accessToken, expiresAtMs, identity }

  function base64UrlEncodeBytes(bytes) {
    let binary = "";
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64UrlEncodeStr(str) {
    return base64UrlEncodeBytes(new TextEncoder().encode(str));
  }

  function pemToPkcs8ArrayBuffer(pem) {
    const cleaned = String(pem || "")
      .replace(/\\n/g, "\n")
      .replace(/-----BEGIN PRIVATE KEY-----/g, "")
      .replace(/-----END PRIVATE KEY-----/g, "")
      .replace(/\s+/g, "");
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  /**
   * Build and sign an RS256 JWT assertion locally via WebCrypto.
   */
  async function createSignedServiceAccountJwt(saJson, nowSec = Math.floor(Date.now() / 1000)) {
    if (!saJson || !saJson.client_email || !saJson.private_key) {
      throw new Error("Service Account JSON must contain client_email and private_key.");
    }
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("WebCrypto API unavailable (requires HTTPS or localhost).");
    }

    const header = { alg: "RS256", typ: "JWT" };
    const tokenUri = saJson.token_uri || TOKEN_ENDPOINT;
    const claims = {
      iss: saJson.client_email,
      scope: MONITORING_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600
    };

    const signingInput = `${base64UrlEncodeStr(JSON.stringify(header))}.${base64UrlEncodeStr(JSON.stringify(claims))}`;
    const pkcs8Buffer = pemToPkcs8ArrayBuffer(saJson.private_key);
    const cryptoKey = await window.crypto.subtle.importKey(
      "pkcs8",
      pkcs8Buffer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const sigBuf = await window.crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      new TextEncoder().encode(signingInput)
    );

    return {
      jwt: `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`,
      tokenUri,
      claims
    };
  }

  /**
   * Exchange signed JWT for an OAuth2 access token at oauth2.googleapis.com/token.
   */
  async function getAccessTokenFromServiceAccount(saJson) {
    const now = Date.now();
    if (
      cachedToken &&
      cachedToken.identity === saJson.client_email &&
      cachedToken.expiresAtMs - 120000 > now
    ) {
      return cachedToken.accessToken;
    }

    const { jwt, tokenUri } = await createSignedServiceAccountJwt(saJson);
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt
    });

    const resp = await fetch(tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });

    if (!resp.ok) {
      const errTxt = await resp.text();
      throw new Error(`OAuth token exchange failed (${resp.status}): ${errTxt.slice(0, 180)}`);
    }

    const data = await resp.json();
    cachedToken = {
      accessToken: data.access_token,
      expiresAtMs: now + (Number(data.expires_in) || 3600) * 1000,
      identity: saJson.client_email
    };
    return cachedToken.accessToken;
  }

  /**
   * Load saved GCP Monitoring auth configuration from localStorage.
   */
  function loadAuthConfig() {
    try {
      const raw = localStorage.getItem(FBStatsConfig.STORAGE_KEYS.GCP_AUTH);
      return raw ? JSON.parse(raw) : { mode: "none" };
    } catch (e) {
      return { mode: "none" };
    }
  }

  function saveAuthConfig(cfg) {
    try {
      localStorage.setItem(FBStatsConfig.STORAGE_KEYS.GCP_AUTH, JSON.stringify(cfg));
      cachedToken = null;
    } catch (e) {}
  }

  function clearAuthConfig() {
    try {
      localStorage.removeItem(FBStatsConfig.STORAGE_KEYS.GCP_AUTH);
      cachedToken = null;
    } catch (e) {}
  }

  async function resolveAccessToken(authCfg) {
    if (!authCfg || authCfg.mode === "none") return null;
    if (authCfg.mode === "bearer" && authCfg.bearerToken) {
      return authCfg.bearerToken.trim();
    }
    if (authCfg.mode === "service_account" && authCfg.serviceAccount) {
      return await getAccessTokenFromServiceAccount(authCfg.serviceAccount);
    }
    return null;
  }

  /**
   * Query one Cloud Monitoring metric descriptor across [startMs, min(now, endMs)].
   */
  async function queryTimeSeriesMetric(projectId, accessToken, metricType, windowInfo, aligner = "ALIGN_SUM", reducer = "REDUCE_SUM") {
    const startIso = new Date(windowInfo.startMs).toISOString();
    const endIso = new Date(Math.min(Date.now(), windowInfo.endMs)).toISOString();
    const baseUrl = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/timeSeries`;

    let allSeries = [];
    let pageToken = "";
    let pages = 0;

    do {
      const params = new URLSearchParams({
        filter: `metric.type = "${metricType}"`,
        "interval.startTime": startIso,
        "interval.endTime": endIso,
        "aggregation.alignmentPeriod": "3600s",
        "aggregation.perSeriesAligner": aligner,
        "aggregation.crossSeriesReducer": reducer,
        view: "FULL"
      });
      if (pageToken) params.set("pageToken", pageToken);

      const resp = await fetch(`${baseUrl}?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });

      if (!resp.ok) {
        const msg = await resp.text();
        const err = new Error(`Cloud Monitoring ${metricType} HTTP ${resp.status}: ${msg.slice(0, 140)}`);
        err.status = resp.status;
        throw err;
      }

      const json = await resp.json();
      if (Array.isArray(json.timeSeries)) {
        allSeries = allSeries.concat(json.timeSeries);
      }
      pageToken = json.nextPageToken || "";
      pages += 1;
    } while (pageToken && pages < 5);

    return allSeries;
  }

  function extractNumericPointValue(pt) {
    if (!pt || !pt.value) return 0;
    if (pt.value.int64Value !== undefined) return Number(pt.value.int64Value) || 0;
    if (pt.value.doubleValue !== undefined) return Number(pt.value.doubleValue) || 0;
    return 0;
  }

  /**
   * Align Cloud Monitoring TimeSeries points strictly onto the 24 hourly slots (0..23)
   * using interval startTime (or endTime - 1ms) to avoid off-by-one boundary shifts.
   */
  function bucketTimeSeriesTo24h(seriesList, windowInfo, mode = "sum") {
    const buckets = new Array(24).fill(0);
    if (!Array.isArray(seriesList)) return buckets;

    seriesList.forEach((ts) => {
      (ts.points || []).forEach((pt) => {
        const interval = pt.interval || {};
        const refIso = interval.startTime || interval.endTime;
        if (!refIso) return;
        let tsMs = Date.parse(refIso);
        if (!interval.startTime && interval.endTime) {
          tsMs -= 1;
        }
        if (isNaN(tsMs) || tsMs < windowInfo.startMs || tsMs >= windowInfo.endMs) return;
        const hIdx = Math.max(0, Math.min(23, Math.floor((tsMs - windowInfo.startMs) / 3600000)));
        const val = extractNumericPointValue(pt);
        if (mode === "max") {
          buckets[hIdx] = Math.max(buckets[hIdx], val);
        } else {
          buckets[hIdx] += val;
        }
      });
    });

    return buckets;
  }

  /**
   * Try primary metric descriptor, falling back cleanly to alternate descriptor names.
   */
  async function queryWithFallback(projectId, accessToken, candidates, windowInfo, aligner, reducer, bucketMode) {
    for (const metricType of candidates) {
      try {
        const ts = await queryTimeSeriesMetric(projectId, accessToken, metricType, windowInfo, aligner, reducer);
        if (ts && ts.length > 0) {
          return {
            metricType,
            buckets: bucketTimeSeriesTo24h(ts, windowInfo, bucketMode),
            rawSeriesCount: ts.length
          };
        }
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          throw err; // Auth error -> surface immediately
        }
      }
    }
    return {
      metricType: candidates[0],
      buckets: new Array(24).fill(0),
      rawSeriesCount: 0
    };
  }

  /**
   * Fetch complete 24-hour Spark Free-Tier metrics from Cloud Monitoring (0 Firestore reads).
   */
  async function fetch24hUsage(projectId, windowInfo, authCfg) {
    const accessToken = await resolveAccessToken(authCfg);
    if (!accessToken) return null;

    const [readsRes, writesRes, deletesRes, storageRes, listenersRes, connectionsRes] = await Promise.all([
      queryWithFallback(
        projectId,
        accessToken,
        [
          "firestore.googleapis.com/document/read_ops_count",
          "firestore.googleapis.com/document/read_count"
        ],
        windowInfo,
        "ALIGN_SUM",
        "REDUCE_SUM",
        "sum"
      ),
      queryWithFallback(
        projectId,
        accessToken,
        [
          "firestore.googleapis.com/document/write_ops_count",
          "firestore.googleapis.com/document/write_count"
        ],
        windowInfo,
        "ALIGN_SUM",
        "REDUCE_SUM",
        "sum"
      ),
      queryWithFallback(
        projectId,
        accessToken,
        [
          "firestore.googleapis.com/document/delete_ops_count",
          "firestore.googleapis.com/document/delete_count"
        ],
        windowInfo,
        "ALIGN_SUM",
        "REDUCE_SUM",
        "sum"
      ),
      queryWithFallback(
        projectId,
        accessToken,
        [
          "firestore.googleapis.com/storage/data_and_index_bytes",
          "firestore.googleapis.com/billing/bytes_stored"
        ],
        windowInfo,
        "ALIGN_MAX",
        "REDUCE_MAX",
        "max"
      ),
      queryWithFallback(
        projectId,
        accessToken,
        ["firestore.googleapis.com/network/snapshot_listeners"],
        windowInfo,
        "ALIGN_MAX",
        "REDUCE_MAX",
        "max"
      ),
      queryWithFallback(
        projectId,
        accessToken,
        ["firestore.googleapis.com/network/active_connections"],
        windowInfo,
        "ALIGN_MAX",
        "REDUCE_MAX",
        "max"
      )
    ]);

    const latestGauge = (arr) => {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i] > 0) return arr[i];
      }
      return 0;
    };

    const readsTotal = readsRes.buckets.reduce((a, b) => a + b, 0);
    const writesTotal = writesRes.buckets.reduce((a, b) => a + b, 0);
    const deletesTotal = deletesRes.buckets.reduce((a, b) => a + b, 0);
    const egressHourly = readsRes.buckets.map((r) => Math.round(r * 650));

    return {
      source: "GCP_MONITORING",
      projectId,
      fetchedAt: Date.now(),
      readsHourly: readsRes.buckets,
      writesHourly: writesRes.buckets,
      deletesHourly: deletesRes.buckets,
      egressHourly,
      readsTotal,
      writesTotal,
      deletesTotal,
      storageBytes: latestGauge(storageRes.buckets),
      snapshotListeners: latestGauge(listenersRes.buckets),
      activeConnections: latestGauge(connectionsRes.buckets),
      descriptors: {
        reads: readsRes.metricType,
        writes: writesRes.metricType,
        deletes: deletesRes.metricType
      }
    };
  }

  /**
   * Discover all root Firestore collection IDs using OAuth2 (0 document reads).
   */
  async function listRootCollections(projectId, authCfg) {
    const accessToken = await resolveAccessToken(authCfg);
    if (!accessToken) return [];
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:listCollectionIds`;
    const allIds = [];
    let pageToken = "";
    let pages = 0;

    do {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(pageToken ? { pageSize: 100, pageToken } : { pageSize: 100 })
      });
      if (!resp.ok) {
        throw new Error(`listCollectionIds HTTP ${resp.status}`);
      }
      const data = await resp.json();
      if (Array.isArray(data.collectionIds)) {
        allIds.push(...data.collectionIds);
      }
      pageToken = data.nextPageToken || "";
      pages += 1;
    } while (pageToken && pages < 5);

    return allIds;
  }

  return {
    createSignedServiceAccountJwt,
    getAccessTokenFromServiceAccount,
    bucketTimeSeriesTo24h,
    loadAuthConfig,
    saveAuthConfig,
    clearAuthConfig,
    fetch24hUsage,
    listRootCollections
  };
})();
