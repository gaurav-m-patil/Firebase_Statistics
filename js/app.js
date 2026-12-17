/**
 * Firebase Spark Quota Command Center - Main Application Controller
 * Zero-Waste Design: Instant IndexedDB hydration, visibility-aware polling,
 * 24-hour midnight rollover, GCP Cloud Monitoring + Firestore COUNT(*) Audit + Cross-App Bridge.
 */
window.FBStatsApp = (function () {
  "use strict";

  const state = {
    cycleMode: localStorage.getItem(FBStatsConfig.STORAGE_KEYS.CYCLE_MODE) || "local",
    theme: localStorage.getItem(FBStatsConfig.STORAGE_KEYS.THEME) || "dark",
    simMode: "live", // 'live' | 'sim_normal' | 'sim_watch' | 'sim_critical'
    activeMetric: "all", // 'all' | 'reads' | 'writes' | 'deletes' | 'egress'
    rightTab: "apps", // 'apps' | 'collections' | 'history'
    scaleToLimit: false,
    pollIntervalMs: parseInt(localStorage.getItem(FBStatsConfig.STORAGE_KEYS.POLL_INTERVAL) || "0", 10) || 0,
    windowInfo: null,
    lastDateKey: null,
    auditData: null, // From FBFirestoreAudit
    gcpData: null,   // From FBGcpMonitoring
    bridgeData: null,
    historyList: [],
    ledger: [],
    workload: loadWorkloadSettings(),
    computed: null
  };

  function loadWorkloadSettings() {
    const def = { opensMultiplier: 1, activeUsers: 1, extraWritesPerDay: 0 };
    try {
      const raw = localStorage.getItem(FBStatsConfig.STORAGE_KEYS.WORKLOAD_SETTINGS);
      return raw ? { ...def, ...JSON.parse(raw) } : def;
    } catch (e) {
      return def;
    }
  }

  function saveWorkloadSettings(w) {
    state.workload = {
      opensMultiplier: Number(w.opensMultiplier) || 1,
      activeUsers: Math.max(1, parseInt(w.activeUsers, 10) || 1),
      extraWritesPerDay: Math.max(0, parseInt(w.extraWritesPerDay, 10) || 0)
    };
    try {
      localStorage.setItem(FBStatsConfig.STORAGE_KEYS.WORKLOAD_SETTINGS, JSON.stringify(state.workload));
    } catch (e) {}
    return state.workload;
  }

  async function loadLocalSeedFallback() {
    try {
      const resp = await fetch("./data/ecosystem-seed.json", { cache: "no-store" });
      if (!resp.ok) return null;
      const seed = await resp.json();
      return {
        projectId: seed.projectId || FBStatsConfig.FIREBASE_CONFIG.projectId,
        auditedAt: 0, // Still allows background live audit when online
        collections: seed.collections || {},
        fromSeed: true
      };
    } catch (e) {
      return {
        projectId: FBStatsConfig.FIREBASE_CONFIG.projectId,
        auditedAt: 0,
        collections: {},
        fromSeed: true
      };
    }
  }

  let clockTimer = null;
  let pollTimer = null;
  let broadcastChannel = null;

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function applyTheme(theme) {
    state.theme = theme === "light" ? "light" : "dark";
    document.body.classList.toggle("theme-light", state.theme === "light");
    localStorage.setItem(FBStatsConfig.STORAGE_KEYS.THEME, state.theme);
    const btn = document.getElementById("btnThemeToggle");
    if (btn) btn.textContent = state.theme === "light" ? "☾" : "☀";
  }

  /**
   * Generate realistic simulation scenarios for stress-testing UI alerts without touching Firestore.
   */
  function buildSimulationDataset(simKey, windowInfo) {
    const curIdx = windowInfo.currentHourIndex;
    const readsHourly = new Array(24).fill(0);
    const writesHourly = new Array(24).fill(0);
    const deletesHourly = new Array(24).fill(0);
    const egressHourly = new Array(24).fill(0);

    const factor = simKey === "sim_critical" ? 1.0 : simKey === "sim_watch" ? 0.72 : 0.19;
    const targetReads = Math.round(FBStatsConfig.SPARK_LIMITS.READS_DAILY * factor * 0.9);
    const targetWrites = Math.round(FBStatsConfig.SPARK_LIMITS.WRITES_DAILY * factor * 0.65);
    const targetDeletes = Math.round(FBStatsConfig.SPARK_LIMITS.DELETES_DAILY * factor * 0.18);

    const weights = Array.from({ length: curIdx + 1 }, (_, h) => 0.4 + Math.sin((h / 24) * Math.PI) * 1.4);
    const sumW = weights.reduce((a, b) => a + b, 0) || 1;

    for (let h = 0; h <= curIdx; h++) {
      const share = weights[h] / sumW;
      readsHourly[h] = Math.round(targetReads * share);
      writesHourly[h] = Math.round(targetWrites * share);
      deletesHourly[h] = Math.round(targetDeletes * share);
      egressHourly[h] = readsHourly[h] * 680;
    }

    // Add burst spike at curIdx - 1 for watch/critical
    if (simKey !== "sim_normal" && curIdx >= 1) {
      readsHourly[curIdx - 1] += Math.round(FBStatsConfig.SPARK_LIMITS.READS_DAILY * (simKey === "sim_critical" ? 0.12 : 0.06));
      egressHourly[curIdx - 1] = readsHourly[curIdx - 1] * 720;
    }

    const totalDocs = simKey === "sim_critical" ? 18420 : simKey === "sim_watch" ? 4950 : 1084;
    const storageBytes = simKey === "sim_critical" ? 892 * 1024 * 1024 : simKey === "sim_watch" ? 210 * 1024 * 1024 : 742 * 1024;

    const reg = FBStatsDiscovery.getEffectiveRegistry();
    const appDailyEst = {};
    const shares = {
      "patient-tracker": 0.34,
      "delta-trading-journal": 0.32,
      "office-time-tracker": 0.16,
      "finance-tracker": 0.11,
      "duty-roster-traffic": 0.07
    };
    const rTot = readsHourly.reduce((a, b) => a + b, 0);
    const wTot = writesHourly.reduce((a, b) => a + b, 0);
    const dTot = deletesHourly.reduce((a, b) => a + b, 0);
    const fallbackShare = 1 / Math.max(1, reg.apps.length);

    reg.apps.forEach((app) => {
      const s = shares[app.id] || fallbackShare;
      appDailyEst[app.id] = {
        docs: Math.round(totalDocs * s),
        bytes: Math.round(storageBytes * s),
        coldOpenReads: Math.round(totalDocs * s * 0.78),
        reads: Math.round(rTot * s),
        writes: Math.round(wTot * s),
        deletes: Math.round(dTot * s)
      };
    });

    return {
      modeTag: "SIMULATION",
      label: simKey === "sim_critical" ? "SIM: CRITICAL (91%)" : simKey === "sim_watch" ? "SIM: BURST (69%)" : "SIM: NORMAL (18%)",
      readsHourly,
      writesHourly,
      deletesHourly,
      egressHourly,
      storageBytes,
      totalDocs,
      totalColdOpenReads: Math.round(totalDocs * 0.78),
      maxSafeColdOpensPerDay: Math.max(1, Math.floor(50000 / Math.max(1, Math.round(totalDocs * 0.78)))),
      activeListeners: simKey === "sim_critical" ? 42 : simKey === "sim_watch" ? 19 : reg.apps.length,
      appDailyEst,
      collections: state.auditData?.collections || {},
      registry: reg
    };
  }

  /**
   * Reconcile GCP Monitoring (exact) + Firestore Audit (exact counts & storage) + Cross-App Bridge + Pace Model.
   */
  function computeUnifiedModel() {
    const windowInfo = state.windowInfo || FBQuotaMath.getCycleWindow(state.cycleMode, new Date());
    state.windowInfo = windowInfo;

    if (state.simMode !== "live") {
      const sim = buildSimulationDataset(state.simMode, windowInfo);
      return buildForecastBundle(sim, windowInfo);
    }

    const reg = FBStatsDiscovery.getEffectiveRegistry();
    const colMap = state.auditData?.collections || {};
    const pace = FBQuotaMath.computeAuditPaceModel(
      colMap,
      reg.apps,
      reg.collections,
      windowInfo,
      state.workload
    );

    const bridge = state.bridgeData || FBStatsTelemetry.readCrossAppBridgeBuffer(windowInfo);
    const gcp = state.gcpData;

    const isSeedOrOffline = Boolean(state.auditData?.fromSeed) || !navigator.onLine;
    const mult = state.workload?.opensMultiplier || 1;
    const users = state.workload?.activeUsers || 1;
    const modelSuffix = mult !== 1 || users !== 1 || (state.workload?.extraWritesPerDay || 0) > 0
      ? ` (${mult}x · ${users}U)`
      : "";
    let modeTag = "AUDIT_MODEL";
    let label = (isSeedOrOffline ? "LOCAL-FIRST PACE MODEL" : "LIVE AUDIT + PACE MODEL") + modelSuffix;
    let readsHourly = pace.readsHourly;
    let writesHourly = pace.writesHourly;
    let deletesHourly = pace.deletesHourly;
    let egressHourly = pace.egressHourly;
    let storageBytes = pace.totalBytes;
    let activeListeners = reg.apps.length;

    if (gcp && gcp.source === "GCP_MONITORING") {
      modeTag = "GCP_LIVE";
      label = "GCP MONITORING LIVE";
      readsHourly = gcp.readsHourly;
      writesHourly = gcp.writesHourly;
      deletesHourly = gcp.deletesHourly;
      egressHourly = gcp.egressHourly;
      if (gcp.storageBytes > 0) storageBytes = gcp.storageBytes;
      activeListeners = gcp.snapshotListeners || gcp.activeConnections || activeListeners;
    } else if (bridge && bridge.active) {
      modeTag = "BRIDGE_LIVE";
      label = "LIVE AUDIT + APP BRIDGE";
      readsHourly = bridge.readsHourly;
      writesHourly = bridge.writesHourly;
      deletesHourly = bridge.deletesHourly;
      egressHourly = bridge.egressHourly;
      reg.apps.forEach((app) => {
        if (bridge.byApp[app.id]) {
          pace.appDailyEst[app.id].reads = bridge.byApp[app.id].reads;
          pace.appDailyEst[app.id].writes = bridge.byApp[app.id].writes;
          pace.appDailyEst[app.id].deletes = bridge.byApp[app.id].deletes;
        }
      });
    }

    return buildForecastBundle(
      {
        modeTag,
        label,
        readsHourly,
        writesHourly,
        deletesHourly,
        egressHourly,
        storageBytes,
        totalDocs: pace.totalDocs,
        totalColdOpenReads: pace.totalColdOpenReads,
        maxSafeColdOpensPerDay: pace.maxSafeColdOpensPerDay,
        activeListeners,
        appDailyEst: pace.appDailyEst,
        collections: colMap,
        registry: reg
      },
      windowInfo
    );
  }

  function buildForecastBundle(raw, windowInfo) {
    const sum = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
    const readsTotal = sum(raw.readsHourly);
    const writesTotal = sum(raw.writesHourly);
    const deletesTotal = sum(raw.deletesHourly);
    const egressTotal = sum(raw.egressHourly);

    const limits = FBStatsConfig.SPARK_LIMITS;
    const forecasts = {
      reads: FBQuotaMath.computeMetricForecast(readsTotal, limits.READS_DAILY, raw.readsHourly, windowInfo),
      writes: FBQuotaMath.computeMetricForecast(writesTotal, limits.WRITES_DAILY, raw.writesHourly, windowInfo),
      deletes: FBQuotaMath.computeMetricForecast(deletesTotal, limits.DELETES_DAILY, raw.deletesHourly, windowInfo),
      storage: FBQuotaMath.computeMetricForecast(raw.storageBytes, limits.STORAGE_BYTES, null, windowInfo, { isCumulative: true }),
      egress: FBQuotaMath.computeMetricForecast(egressTotal, limits.EGRESS_DAILY_PACE_BYTES, raw.egressHourly, windowInfo)
    };

    return {
      ...raw,
      readsTotal,
      writesTotal,
      deletesTotal,
      egressTotal,
      forecasts
    };
  }

  /**
   * Render entire single-screen UI from current state.
   */
  function renderAll() {
    state.computed = computeUnifiedModel();
    renderHeaderStatus();
    renderKpiStrip();
    renderTimelineChart();
    renderEcosystemPanel();
    renderDiagnosticsAndSelfMeter();
    renderLedger();
  }

  function renderHeaderStatus() {
    const c = state.computed;
    const pill = document.getElementById("telemetrySourcePill");
    if (pill) {
      let cls = "pill pill-audit";
      if (c.modeTag === "GCP_LIVE" || c.modeTag === "BRIDGE_LIVE") cls = "pill pill-live";
      else if (c.modeTag === "SIMULATION") cls = "pill pill-sim";
      pill.className = cls;
      pill.innerHTML = `<span class="pulse-dot"></span><span>${escapeHtml(c.label)}</span>`;
    }

    const budget = FBStatsTelemetry.getSelfBudget();
    const guardPill = document.getElementById("selfGuardPill");
    if (guardPill) {
      const cap = FBStatsConfig.SELF_GUARD.MAX_SELF_READS_PER_DAY;
      guardPill.textContent = `Self: ${budget.readsUsed}/${cap}R · 0W · 0D`;
      guardPill.className = budget.readsUsed >= cap ? "pill pill-crit tnum" : "pill tnum";
    }

    const cycleBtn = document.getElementById("btnCycleToggle");
    if (cycleBtn) {
      cycleBtn.textContent = state.cycleMode === "pt" ? "Cycle: Firebase 12AM PT" : "Cycle: Local 12AM";
    }
    const scaleBtn = document.getElementById("btnScaleToggle");
    if (scaleBtn) {
      scaleBtn.textContent = state.scaleToLimit ? "Scale: Spark Cap" : "Scale: Auto";
    }
  }

  function renderKpiStrip() {
    const c = state.computed;
    const f = c.forecasts;
    const curIdx = state.windowInfo.currentHourIndex;

    const cards = [
      {
        title: "Firestore Reads",
        limitText: "50K / day",
        valueText: FBQuotaMath.formatCompactNumber(f.reads.used),
        subText: `${FBQuotaMath.formatCompactNumber(f.reads.remaining)} left · ${FBQuotaMath.formatCompactNumber(f.reads.recentRate)}/hr`,
        footLeft: `EOD Est: ${FBQuotaMath.formatCompactNumber(f.reads.projectedEod)} (${f.reads.projectedPct.toFixed(0)}%)`,
        footRight: f.reads.exhaustionLabel,
        forecast: f.reads,
        hourly: c.readsHourly,
        color: "#10b981"
      },
      {
        title: "Firestore Writes",
        limitText: "20K / day",
        valueText: FBQuotaMath.formatCompactNumber(f.writes.used),
        subText: `${FBQuotaMath.formatCompactNumber(f.writes.remaining)} left · ${FBQuotaMath.formatCompactNumber(f.writes.recentRate)}/hr`,
        footLeft: `EOD Est: ${FBQuotaMath.formatCompactNumber(f.writes.projectedEod)} (${f.writes.projectedPct.toFixed(0)}%)`,
        footRight: f.writes.exhaustionLabel,
        forecast: f.writes,
        hourly: c.writesHourly,
        color: "#6366f1"
      },
      {
        title: "Firestore Deletes",
        limitText: "20K / day",
        valueText: FBQuotaMath.formatCompactNumber(f.deletes.used),
        subText: `${FBQuotaMath.formatCompactNumber(f.deletes.remaining)} left · ${FBQuotaMath.formatCompactNumber(f.deletes.recentRate)}/hr`,
        footLeft: `EOD Est: ${FBQuotaMath.formatCompactNumber(f.deletes.projectedEod)} (${f.deletes.projectedPct.toFixed(0)}%)`,
        footRight: f.deletes.exhaustionLabel,
        forecast: f.deletes,
        hourly: c.deletesHourly,
        color: "#f43f5e"
      },
      {
        title: "Stored Footprint",
        limitText: "1.0 GiB",
        valueText: FBQuotaMath.formatBytes(f.storage.used),
        subText: `${c.totalDocs.toLocaleString("en-US")} live docs across ${c.registry.collections.length} cols`,
        footLeft: `${FBQuotaMath.formatBytes(f.storage.remaining)} free`,
        footRight: c.storageBytes > 0 ? "Includes ~25% idx" : "Sampling...",
        forecast: f.storage,
        hourly: new Array(24).fill(f.storage.used),
        color: "#f59e0b"
      },
      {
        title: "Egress & Listeners",
        limitText: "341 MiB/d pace",
        valueText: FBQuotaMath.formatBytes(f.egress.used),
        subText: `Streams: ${c.activeListeners} active · 10 GiB/mo`,
        footLeft: `EOD Est: ${FBQuotaMath.formatBytes(f.egress.projectedEod)}`,
        footRight: f.reads.status === "safe" && f.writes.status === "safe" ? "SPARK SAFE" : "WATCH QUOTA",
        forecast: f.egress,
        hourly: c.egressHourly,
        color: "#06b6d4"
      }
    ];

    const strip = document.getElementById("kpiStrip");
    if (!strip) return;
    strip.innerHTML = cards
      .map((card) => {
        const ring = FBStatsCharts.renderRadialRing(card.forecast.pct, card.forecast.status);
        const spark = FBStatsCharts.renderSparkline(card.hourly, curIdx, card.color);
        return `
          <article class="kpi-card" data-status="${card.forecast.status}">
            <div class="kpi-head">
              <span class="kpi-title">${escapeHtml(card.title)}</span>
              <span class="kpi-limit tnum">${escapeHtml(card.limitText)}</span>
            </div>
            <div class="kpi-main">
              <div style="min-width:0">
                <div class="kpi-val tnum">${escapeHtml(card.valueText)}</div>
                <div class="kpi-sub tnum">${escapeHtml(card.subText)}</div>
              </div>
              ${ring}
            </div>
            ${spark}
            <div class="kpi-foot tnum">
              <span>${escapeHtml(card.footLeft)}</span>
              <span>${escapeHtml(card.footRight)}</span>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function renderTimelineChart() {
    const c = state.computed;
    const w = state.windowInfo;
    const container = document.getElementById("chartContainer");
    const tooltip = document.getElementById("chartTooltip");
    if (!container) return;

    // Preserve tooltip node while SVG redraws
    let svgHost = container.querySelector("#svgHost");
    if (!svgHost) {
      svgHost = document.createElement("div");
      svgHost.id = "svgHost";
      svgHost.style.width = "100%";
      svgHost.style.height = "100%";
      container.prepend(svgHost);
    }

    const rangePill = document.getElementById("timelineWindowRange");
    if (rangePill) {
      rangePill.textContent = `${w.dateKey} · 12:00 AM → 12:00 AM (${w.tzLabel})`;
    }

    const sub = document.getElementById("timelineSubtitle");
    if (sub) {
      sub.textContent =
        c.modeTag === "GCP_LIVE"
          ? "Official Google Cloud Monitoring hourly series (0 Firestore reads) + projected midnight EOD"
          : c.modeTag === "SIMULATION"
          ? "Simulated 24h workload scenario — switch to Live Data Mode anytime"
          : "Live collection audit pace model (connect GCP Auth for exact read/write counts) + 12 AM trajectory";
    }

    const cumReads = [];
    let accR = 0;
    for (let i = 0; i < 24; i++) {
      accR += c.readsHourly[i] || 0;
      cumReads.push(accR);
    }

    FBStatsCharts.render24hChart(svgHost, {
      windowInfo: w,
      activeMetric: state.activeMetric,
      scaleToLimit: state.scaleToLimit,
      readsHourly: c.readsHourly,
      writesHourly: c.writesHourly,
      deletesHourly: c.deletesHourly,
      egressHourly: c.egressHourly,
      forecasts: c.forecasts,
      onHoverHour: (hourIdx, relX, boxW) => {
        if (!tooltip) return;
        if (hourIdx === null || hourIdx === undefined) {
          tooltip.style.display = "none";
          return;
        }
        const hInfo = w.hours[hourIdx];
        const r = c.readsHourly[hourIdx] || 0;
        const wr = c.writesHourly[hourIdx] || 0;
        const d = c.deletesHourly[hourIdx] || 0;
        const eg = c.egressHourly[hourIdx] || 0;
        const isFut = hourIdx > w.currentHourIndex;
        const cumR = isFut ? c.forecasts.reads.projectedEod : cumReads[hourIdx];
        const safeHourlyPace = Math.round(FBStatsConfig.SPARK_LIMITS.READS_DAILY / 24);
        const paceDelta = r - safeHourlyPace;

        tooltip.innerHTML = `
          <div style="font-weight:700;margin-bottom:4px;color:var(--text-primary)">${escapeHtml(hInfo.rangeLabel)} ${isFut ? "(Forecast)" : ""}</div>
          <div class="tnum" style="display:grid;grid-template-columns:1fr auto;gap:2px 10px;color:var(--text-secondary)">
            <span>Reads:</span><strong style="color:#10b981">${r.toLocaleString("en-US")}</strong>
            <span>Writes:</span><strong style="color:#6366f1">${wr.toLocaleString("en-US")}</strong>
            <span>Deletes:</span><strong style="color:#f43f5e">${d.toLocaleString("en-US")}</strong>
            <span>Egress:</span><strong style="color:#06b6d4">${FBQuotaMath.formatBytes(eg)}</strong>
            <span>Cum Reads:</span><strong>${cumR.toLocaleString("en-US")} (${((cumR / 50000) * 100).toFixed(1)}%)</strong>
            <span>vs Safe Pace:</span><strong style="color:${paceDelta > 0 ? "#f59e0b" : "#10b981"}">${paceDelta >= 0 ? "+" : ""}${paceDelta}/hr</strong>
          </div>
        `;
        tooltip.style.display = "block";
        const leftPos = relX > boxW * 0.62 ? Math.max(8, relX - 205) : Math.min(boxW - 200, relX + 14);
        tooltip.style.left = `${leftPos}px`;
      }
    });

    // Footer stats
    const foot = document.getElementById("timelineFooter");
    if (foot) {
      let peakIdx = 0;
      let peakVal = -1;
      for (let i = 0; i <= w.currentHourIndex; i++) {
        if ((c.readsHourly[i] || 0) > peakVal) {
          peakVal = c.readsHourly[i] || 0;
          peakIdx = i;
        }
      }
      foot.innerHTML = `
        <span>Day Elapsed: ${w.dayProgressPct.toFixed(1)}% (${w.elapsedHours.toFixed(1)}h / 24h)</span>
        <span>Safe Pace: 2,083 R/h · 833 W/h</span>
        <span>Peak: ${w.hours[peakIdx].shortLabel} (${FBQuotaMath.formatCompactNumber(peakVal)} R)</span>
        <span>12 AM Est: ${FBQuotaMath.formatCompactNumber(c.forecasts.reads.projectedEod)} R / ${FBQuotaMath.formatCompactNumber(c.forecasts.writes.projectedEod)} W</span>
      `;
    }
  }

  function renderEcosystemPanel() {
    const c = state.computed;
    const reg = c.registry || FBStatsDiscovery.getEffectiveRegistry();
    const body = document.getElementById("rightPanelBody");
    const foot = document.getElementById("rightPanelFoot");
    const sub = document.getElementById("ecosystemSubtitle");
    const tabApps = document.getElementById("tabAppsBtn");
    const tabCols = document.getElementById("tabColsBtn");

    if (tabApps) tabApps.textContent = `Apps (${reg.apps.length})`;
    if (tabCols) tabCols.textContent = `Collections (${reg.collections.length})`;
    if (sub) sub.textContent = `All ${reg.apps.length} apps on ${FBStatsConfig.FIREBASE_CONFIG.projectId}`;
    if (!body) return;

    if (state.rightTab === "apps") {
      const maxAppReads = Math.max(1, ...reg.apps.map((a) => c.appDailyEst[a.id]?.reads || 0));
      body.innerHTML = `
        <div class="app-list">
          ${reg.apps
            .map((app) => {
              const m = c.appDailyEst[app.id] || { docs: 0, bytes: 0, coldOpenReads: 0, reads: 0, writes: 0 };
              const barPct = Math.max(6, Math.round((m.reads / maxAppReads) * 100));
              const srcBadge =
                app.source && app.source !== "Built-in"
                  ? `<span class="pill pill-audit" style="padding:1px 5px;font-size:9px">${escapeHtml(app.source)}</span>`
                  : "";
              return `
                <div class="app-card">
                  <div class="app-card-top">
                    <span class="app-name"><span class="app-dot" style="background:${app.color}"></span>${escapeHtml(app.name)} ${srcBadge}</span>
                    <span class="pill tnum">${m.docs.toLocaleString("en-US")} docs · ${FBQuotaMath.formatBytes(m.bytes)}</span>
                  </div>
                  <div class="app-metrics tnum">
                    <span>Cold open: <strong>${m.coldOpenReads.toLocaleString("en-US")} R</strong></span>
                    <span>24h: <strong>${FBQuotaMath.formatCompactNumber(m.reads)} R</strong> / <strong>${FBQuotaMath.formatCompactNumber(m.writes)} W</strong></span>
                  </div>
                  <div class="app-bar-track"><div class="app-bar-fill" style="width:${barPct}%;background:${app.color}"></div></div>
                  <div style="font-size:10px;color:var(--text-muted)">${escapeHtml(app.syncPattern)}</div>
                </div>
              `;
            })
            .join("")}
        </div>
      `;
    } else if (state.rightTab === "collections") {
      const rows = reg.collections
        .map((col) => {
          const live = c.collections[col.id] || { count: 0, todayCount: 0, estimatedBytes: 0 };
          return { ...col, ...live };
        })
        .sort((a, b) => (b.count || 0) - (a.count || 0));

      body.innerHTML = `
        <table class="dense-table">
          <thead>
            <tr>
              <th>Collection</th>
              <th class="num">Docs</th>
              <th class="num">Today Δ</th>
              <th class="num">Est Size</th>
              <th>Sync</th>
            </tr>
          </thead>
          <tbody class="tnum">
            ${rows
              .map((r) => {
                const isLocked = r.error && String(r.error).includes("403");
                const risk = isLocked ? "pill-crit" : r.listenerHeavy && r.count > 100 ? "pill-warn" : "";
                const riskLbl = isLocked ? "Auth 403" : r.listenerHeavy ? "onSnapshot" : "Query";
                const srcTag = r.source && r.source !== "Built-in" ? ` · ${r.source}` : "";
                return `
                  <tr>
                    <td><div style="font-weight:600;color:var(--text-primary)">${escapeHtml(r.id)}</div><div style="font-size:9.5px;color:var(--text-muted)">${escapeHtml(r.label + srcTag)}</div></td>
                    <td class="num"><strong>${(r.count || 0).toLocaleString("en-US")}</strong></td>
                    <td class="num">${r.todayCount > 0 ? `+${r.todayCount}` : "0"}</td>
                    <td class="num">${FBQuotaMath.formatBytes(r.estimatedBytes || 0)}</td>
                    <td><span class="pill ${risk}" style="padding:1px 6px;font-size:9.5px">${riskLbl}</span></td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      `;
    } else {
      const histSvg = FBStatsCharts.render7DayHistorySvg(state.historyList);
      const rowsHtml = (state.historyList || [])
        .slice(0, 7)
        .map(
          (d) => `
          <tr>
            <td>${escapeHtml(d.dateKey)}</td>
            <td class="num">${FBQuotaMath.formatCompactNumber(d.readsTotal || 0)}</td>
            <td class="num">${FBQuotaMath.formatCompactNumber(d.writesTotal || 0)}</td>
            <td class="num">${FBQuotaMath.formatBytes(d.storageBytes || 0)}</td>
          </tr>`
        )
        .join("");

      body.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:8px">
          ${histSvg}
          ${
            rowsHtml
              ? `<table class="dense-table"><thead><tr><th>Date</th><th class="num">Reads</th><th class="num">Writes</th><th class="num">Storage</th></tr></thead><tbody class="tnum">${rowsHtml}</tbody></table>`
              : ""
          }
        </div>
      `;
    }

    if (foot) {
      foot.innerHTML = `
        <span>Total Live Docs: ${c.totalDocs.toLocaleString("en-US")}</span>
        <span>All-App Cold Open: ~${c.totalColdOpenReads.toLocaleString("en-US")} R (${c.maxSafeColdOpensPerDay}x/day safe)</span>
      `;
    }
  }

  function renderDiagnosticsAndSelfMeter() {
    const c = state.computed;
    const budget = FBStatsTelemetry.getSelfBudget();
    const maxCap = FBStatsConfig.SELF_GUARD.MAX_SELF_READS_PER_DAY;
    const pct = Math.min(100, (budget.readsUsed / maxCap) * 100);
    const totalRequests = budget.cacheHits + budget.networkCalls;
    const hitRate = totalRequests > 0 ? Math.round((budget.cacheHits / totalRequests) * 100) : 100;
    const ttlRemMin = budget.lastAuditAt
      ? Math.max(0, Math.ceil((FBStatsConfig.SELF_GUARD.AUDIT_CACHE_TTL_MS - (Date.now() - budget.lastAuditAt)) / 60000))
      : 0;

    const insights = [];
    if (c.totalColdOpenReads > 0) {
      insights.push(
        `Cold-opening all ${c.registry.apps.length} apps loads ~${c.totalColdOpenReads.toLocaleString("en-US")} docs via onSnapshot/REST — safe for ${c.maxSafeColdOpensPerDay} full opens/day under 50K limit.`
      );
    }
    const visitsCol = c.collections["GP_PT_visits"];
    const tradesCol = c.collections["GP_DTJ_trades"];
    if (visitsCol?.count > 200 || tradesCol?.count > 200) {
      insights.push(
        `Heaviest listeners: GP_PT_visits (${visitsCol?.count || 0} docs) & GP_DTJ_trades (${tradesCol?.count || 0} docs). IndexedDB cache prevents repeat cold-open burn.`
      );
    }
    if (c.modeTag !== "GCP_LIVE") {
      insights.push(
        `Connect GCP Service Account (0 Firestore reads) in Auth / Setup to replace Pace Model with Google's exact 24h billing counters.`
      );
    } else {
      insights.push(`GCP Cloud Monitoring active: polling 24h Spark counters at 0 Firestore reads/writes/deletes.`);
    }

    const listEl = document.getElementById("insightsList");
    if (listEl) {
      listEl.innerHTML = insights
        .map((txt) => `<div class="insight-item"><span style="color:var(--accent-cyan)">▸</span><span>${escapeHtml(txt)}</span></div>`)
        .join("");
    }

    const box = document.getElementById("selfMeterBox");
    if (box) {
      box.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span style="font-size:10.5px;font-weight:700;color:var(--text-secondary)">THIS APP SELF-CONSUMPTION</span>
          <span class="pill pill-live" style="padding:1px 6px;font-size:9.5px">${budget.readsUsed >= maxCap ? "LOCKED" : "SHIELD ACTIVE"}</span>
        </div>
        <div class="tnum" style="font-size:12px;font-weight:700;margin:2px 0">
          ${budget.readsUsed} / ${maxCap} reads <span style="font-size:10px;color:var(--text-muted)">(${((budget.readsUsed / 50000) * 100).toFixed(3)}% Spark)</span>
        </div>
        <div class="app-bar-track"><div class="app-bar-fill" style="width:${pct.toFixed(1)}%;background:${pct >= 80 ? "#f43f5e" : "#10b981"}"></div></div>
        <div class="tnum" style="display:flex;justify-content:space-between;font-size:10px;color:var(--text-muted);margin-top:3px">
          <span>Cache Hit: ${hitRate}%</span>
          <span>TTL: ${ttlRemMin}m</span>
          <span>${FBQuotaMath.formatBytes(budget.bytesTransferred)} rx</span>
        </div>
      `;
    }
  }

  function renderLedger() {
    const list = document.getElementById("ledgerList");
    if (!list) return;
    const items = state.ledger || [];
    if (items.length === 0) {
      list.innerHTML = `<div class="empty-mini">No network polls recorded yet.</div>`;
      return;
    }
    list.innerHTML = items
      .slice(0, 15)
      .map(
        (row) => `
        <div class="ledger-row">
          <span style="color:var(--text-muted)">${escapeHtml(row.timeLabel)}</span>
          <span style="font-weight:700;color:${row.cached ? "#06b6d4" : row.source === "GCP_MONITORING" ? "#10b981" : "#f59e0b"}">${escapeHtml(row.source)}</span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(row.note || row.endpoint)}">${escapeHtml(row.endpoint)}</span>
          <span style="text-align:right">${row.reads}R</span>
          <span style="text-align:right;color:var(--text-muted)">${FBQuotaMath.formatBytes(row.bytes)}</span>
        </div>`
      )
      .join("");
  }

  /**
   * 1-second live 24h clock + midnight rollover detection.
   */
  function tickClock() {
    const now = new Date();
    const w = FBQuotaMath.getCycleWindow(state.cycleMode, now);
    const wPt = FBQuotaMath.getCycleWindow("pt", now);
    state.windowInfo = w;

    // Detect calendar midnight rollover!
    if (state.lastDateKey && state.lastDateKey !== w.dateKey) {
      handleMidnightRollover(state.lastDateKey);
    }
    state.lastDateKey = w.dateKey;

    const clockEl = document.getElementById("liveClockVal");
    if (clockEl) {
      clockEl.textContent = now.toLocaleTimeString([], { hour12: true, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
    const winLbl = document.getElementById("windowLabel");
    if (winLbl) {
      winLbl.textContent = state.cycleMode === "pt" ? "24h Cycle (Firebase PT)" : "24h Cycle (Local 12AM)";
    }
    const cdEl = document.getElementById("midnightCountdownVal");
    if (cdEl) {
      cdEl.textContent = FBQuotaMath.formatCountdown(w.remainingMs);
    }
    const ptEl = document.getElementById("ptCountdownVal");
    if (ptEl) {
      const totalMin = Math.max(0, Math.floor(wPt.remainingMs / 60000));
      ptEl.textContent = `${String(Math.floor(totalMin / 60)).padStart(2, "0")}h ${String(totalMin % 60).padStart(2, "0")}m`;
    }
  }

  async function handleMidnightRollover(prevDateKey) {
    if (state.computed) {
      await FBStatsTelemetry.saveDailySummary({
        dateKey: prevDateKey,
        readsTotal: state.computed.readsTotal,
        writesTotal: state.computed.writesTotal,
        deletesTotal: state.computed.deletesTotal,
        storageBytes: state.computed.storageBytes
      });
      state.historyList = await FBStatsTelemetry.loadDailyHistory();
    }
    FBStatsTelemetry.resetDailyBridgeBuffer();
    await FBStatsTelemetry.logLedgerEvent({
      source: "ROLLOVER",
      endpoint: `New 24h cycle ${state.windowInfo.dateKey}`,
      reads: 0,
      bytes: 0,
      cached: true,
      status: "RESET",
      note: `Archived ${prevDateKey}`
    });
    state.ledger = FBStatsTelemetry.getLedgerSnapshot();
    await refreshTelemetry({ force: true });
  }

  function syncWorkloadDrawerInputs() {
    const opensIn = document.getElementById("modelOpensInput");
    const opensLbl = document.getElementById("modelOpensVal");
    const usersIn = document.getElementById("modelUsersInput");
    const usersLbl = document.getElementById("modelUsersVal");
    const writesIn = document.getElementById("modelWritesInput");
    if (opensIn) opensIn.value = String(state.workload.opensMultiplier);
    if (opensLbl) opensLbl.textContent = Number(state.workload.opensMultiplier).toFixed(1);
    if (usersIn) usersIn.value = String(state.workload.activeUsers);
    if (usersLbl) usersLbl.textContent = String(state.workload.activeUsers);
    if (writesIn) writesIn.value = String(state.workload.extraWritesPerDay);
  }

  function renderCustomColsDrawer() {
    const host = document.getElementById("customColsList");
    const ownersInput = document.getElementById("githubOwnersInput");
    if (ownersInput) {
      ownersInput.value = FBStatsDiscovery.getGitHubOwners().join(", ");
    }
    syncWorkloadDrawerInputs();
    if (!host) return;
    const reg = FBStatsDiscovery.getEffectiveRegistry();
    const customCols = reg.custom?.collections || [];
    if (customCols.length === 0) {
      host.innerHTML = `<span style="font-size:10px;color:var(--text-muted)">No manual collections added (${reg.apps.length} apps, ${reg.collections.length} collections active).</span>`;
      return;
    }
    host.innerHTML = customCols
      .map(
        (c) => `
        <span class="pill" style="gap:4px">
          <span>${escapeHtml(c.id)}</span>
          <button type="button" data-del-col="${escapeHtml(c.id)}" style="background:none;border:none;color:var(--accent-rose);cursor:pointer;font-weight:700" title="Remove">×</button>
        </span>`
      )
      .join("");
  }

  async function runDynamicDiscovery(options = {}) {
    const force = Boolean(options.force);
    const projectId = FBStatsConfig.FIREBASE_CONFIG.projectId;
    const authCfg = FBGcpMonitoring.loadAuthConfig();

    const [localRes, ghRes, fsRes] = await Promise.all([
      FBStatsDiscovery.discoverLocalWorkspace(projectId),
      FBStatsDiscovery.discoverGitHubRepos(projectId, { force }),
      FBStatsDiscovery.discoverFirestoreCollections(projectId, authCfg)
    ]);

    const reg = FBStatsDiscovery.getEffectiveRegistry();
    const statusMsg = document.getElementById("discoveryStatusMsg");
    if (statusMsg) {
      const notes = [];
      if (localRes) notes.push(`Local scan: ${localRes.apps.length} apps`);
      if (ghRes && !ghRes.fromCache) notes.push(`GitHub scan: ${ghRes.appsCount} apps`);
      else if (ghRes?.fromCache) notes.push("GitHub cache fresh (6h)");
      if (fsRes) notes.push(`Firestore IDs: ${fsRes.ids.length}`);
      statusMsg.textContent = `Registry: ${reg.apps.length} apps / ${reg.collections.length} collections` + (notes.length ? ` (${notes.join(" · ")})` : "");
    }

    if ((ghRes && !ghRes.fromCache && ghRes.colsCount > 0) || localRes || fsRes) {
      await FBStatsTelemetry.logLedgerEvent({
        source: "DISCOVERY",
        endpoint: `${reg.apps.length} apps · ${reg.collections.length} cols`,
        reads: 0,
        bytes: 0,
        cached: Boolean(ghRes?.fromCache && !localRes && !fsRes),
        status: "SYNCED",
        note: "0 Firestore reads"
      });
    }
    renderCustomColsDrawer();
    return reg;
  }

  /**
   * Master telemetry refresh: runs Discovery, GCP Monitoring (if configured), and ultra-lean Firestore Audit.
   */
  async function refreshTelemetry(options = {}) {
    const force = Boolean(options.force);
    const deepStorageScan = Boolean(options.deepStorageScan);
    const w = FBQuotaMath.getCycleWindow(state.cycleMode, new Date());
    state.windowInfo = w;

    // Cooldown guard for manual force clicks
    if (force && !deepStorageScan) {
      const budget = FBStatsTelemetry.getSelfBudget();
      const elapsed = Date.now() - (budget.lastManualRefreshAt || 0);
      if (elapsed < FBStatsConfig.SELF_GUARD.MANUAL_COOLDOWN_MS && budget.lastAuditAt > 0) {
        const waitSec = Math.ceil((FBStatsConfig.SELF_GUARD.MANUAL_COOLDOWN_MS - elapsed) / 1000);
        await FBStatsTelemetry.logLedgerEvent({
          source: "COOLDOWN",
          endpoint: `Manual debounce (${waitSec}s left)`,
          reads: 0,
          cached: true,
          status: "SKIPPED"
        });
        state.ledger = FBStatsTelemetry.getLedgerSnapshot();
        renderAll();
        return;
      }
    }

    // 0. Run 0-Firestore-cost Ecosystem Discovery (Local Workspace + GitHub + Firestore :listCollectionIds)
    const reg = await runDynamicDiscovery({ force: Boolean(options.forceDiscovery) });

    // 1. Try GCP Cloud Monitoring (0 Firestore reads!)
    const authCfg = FBGcpMonitoring.loadAuthConfig();
    if (authCfg && authCfg.mode !== "none") {
      try {
        const gcp = await FBGcpMonitoring.fetch24hUsage(FBStatsConfig.FIREBASE_CONFIG.projectId, w, authCfg);
        if (gcp) {
          state.gcpData = gcp;
          FBStatsTelemetry.recordSelfUsage({ reads: 0, gcpCall: true });
          await FBStatsTelemetry.logLedgerEvent({
            source: "GCP_MONITORING",
            endpoint: "monitoring.v3/timeSeries",
            reads: 0,
            bytes: 2400,
            cached: false,
            status: "200 OK",
            note: `Exact 24h reads=${gcp.readsTotal}`
          });
        }
      } catch (gcpErr) {
        await FBStatsTelemetry.logLedgerEvent({
          source: "GCP_ERROR",
          endpoint: "monitoring.v3",
          reads: 0,
          cached: false,
          status: "ERR",
          note: gcpErr.message
        });
      }
    } else {
      state.gcpData = null;
    }

    // 2. Ultra-lean Firestore COUNT(*) Audit (TTL-cached for 15m unless forced or new collections discovered)
    try {
      state.auditData = await FBFirestoreAudit.runAudit(FBStatsConfig.FIREBASE_CONFIG, w, {
        force,
        deepStorageScan,
        collections: reg.collections
      });
    } catch (err) {
      await FBStatsTelemetry.logLedgerEvent({
        source: "AUDIT_NOTICE",
        endpoint: "runAggregationQuery",
        reads: 0,
        cached: true,
        status: "ERR",
        note: err.message
      });
    }

    state.bridgeData = FBStatsTelemetry.readCrossAppBridgeBuffer(w);
    state.ledger = await FBStatsTelemetry.loadLedger();
    renderAll();

    // Save/update today's snapshot in 7-day history locally (0 Firestore ops)
    if (state.computed && state.simMode === "live") {
      await FBStatsTelemetry.saveDailySummary({
        dateKey: w.dateKey,
        readsTotal: state.computed.readsTotal,
        writesTotal: state.computed.writesTotal,
        deletesTotal: state.computed.deletesTotal,
        storageBytes: state.computed.storageBytes
      });
      state.historyList = await FBStatsTelemetry.loadDailyHistory();
    }
  }

  function scheduleVisibilityAwarePolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!state.pollIntervalMs || state.pollIntervalMs <= 0) return;

    pollTimer = setInterval(() => {
      if (document.hidden || !navigator.onLine) return; // Zero background drain!
      refreshTelemetry({ force: false });
    }, state.pollIntervalMs);
  }

  function bindEvents() {
    document.getElementById("btnThemeToggle")?.addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
      renderAll();
    });

    document.getElementById("btnCycleToggle")?.addEventListener("click", () => {
      state.cycleMode = state.cycleMode === "local" ? "pt" : "local";
      localStorage.setItem(FBStatsConfig.STORAGE_KEYS.CYCLE_MODE, state.cycleMode);
      tickClock();
      if (state.gcpData) {
        refreshTelemetry({ force: false });
      } else {
        renderAll();
      }
    });

    document.getElementById("simModeSelect")?.addEventListener("change", (e) => {
      state.simMode = e.target.value;
      renderAll();
    });

    document.getElementById("btnRefreshNow")?.addEventListener("click", () => {
      refreshTelemetry({ force: true });
    });

    document.getElementById("btnDeepScan")?.addEventListener("click", () => {
      refreshTelemetry({ force: true, deepStorageScan: true });
    });

    document.getElementById("btnScaleToggle")?.addEventListener("click", () => {
      state.scaleToLimit = !state.scaleToLimit;
      renderAll();
    });

    document.getElementById("pollIntervalSelect")?.addEventListener("change", (e) => {
      state.pollIntervalMs = parseInt(e.target.value, 10) || 0;
      localStorage.setItem(FBStatsConfig.STORAGE_KEYS.POLL_INTERVAL, String(state.pollIntervalMs));
      scheduleVisibilityAwarePolling();
    });

    document.getElementById("metricTabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-metric]");
      if (!btn) return;
      state.activeMetric = btn.dataset.metric;
      document.querySelectorAll("#metricTabs .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderTimelineChart();
    });

    document.getElementById("rightTabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-rtab]");
      if (!btn) return;
      state.rightTab = btn.dataset.rtab;
      document.querySelectorAll("#rightTabs .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderEcosystemPanel();
    });

    document.getElementById("btnExportJson")?.addEventListener("click", () => {
      const payload = {
        exportedAt: new Date().toISOString(),
        projectId: FBStatsConfig.FIREBASE_CONFIG.projectId,
        cycleMode: state.cycleMode,
        selfBudget: FBStatsTelemetry.getSelfBudget(),
        computed: state.computed,
        ledger: state.ledger
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `firebase_stats_${state.windowInfo?.dateKey || "snapshot"}.json`;
      a.click();
    });

    // Config Drawer Controls
    const backdrop = document.getElementById("configDrawerBackdrop");
    const openDrawer = () => {
      renderCustomColsDrawer();
      backdrop?.classList.add("open");
      backdrop?.setAttribute("aria-hidden", "false");
    };
    const closeDrawer = () => {
      backdrop?.classList.remove("open");
      backdrop?.setAttribute("aria-hidden", "true");
    };
    document.getElementById("btnOpenDrawer")?.addEventListener("click", openDrawer);
    document.getElementById("btnCloseDrawer")?.addEventListener("click", closeDrawer);
    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) closeDrawer();
    });

    let activeAuthMode = "service_account";
    document.getElementById("authModeTabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-amode]");
      if (!btn) return;
      activeAuthMode = btn.dataset.amode;
      document.querySelectorAll("#authModeTabs .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.getElementById("authSaPanel").style.display = activeAuthMode === "service_account" ? "flex" : "none";
      document.getElementById("authBearerPanel").style.display = activeAuthMode === "bearer" ? "flex" : "none";
    });

    document.getElementById("saFileInput")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      document.getElementById("saJsonInput").value = text;
    });

    document.getElementById("btnSaveGcpAuth")?.addEventListener("click", async () => {
      const statusMsg = document.getElementById("gcpAuthStatusMsg");
      try {
        if (activeAuthMode === "service_account") {
          const sa = JSON.parse(document.getElementById("saJsonInput").value.trim());
          if (!sa.client_email || !sa.private_key) throw new Error("Invalid Service Account JSON.");
          FBGcpMonitoring.saveAuthConfig({ mode: "service_account", serviceAccount: sa });
        } else {
          const token = document.getElementById("bearerTokenInput").value.trim();
          if (!token) throw new Error("Paste a valid OAuth2 Bearer token.");
          FBGcpMonitoring.saveAuthConfig({ mode: "bearer", bearerToken: token });
        }
        statusMsg.textContent = "Verifying with Google Cloud Monitoring API...";
        await refreshTelemetry({ force: false });
        statusMsg.textContent = state.gcpData
          ? `Connected! Exact 24h reads: ${state.gcpData.readsTotal.toLocaleString("en-US")}`
          : "Auth saved, see Telemetry Ledger for details.";
      } catch (err) {
        statusMsg.textContent = `Error: ${err.message}`;
      }
    });

    document.getElementById("btnClearGcpAuth")?.addEventListener("click", () => {
      FBGcpMonitoring.clearAuthConfig();
      state.gcpData = null;
      document.getElementById("gcpAuthStatusMsg").textContent = "Disconnected GCP Monitoring. Using Ultra-Lean Firestore Audit.";
      renderAll();
    });

    document.getElementById("btnCopyBridge")?.addEventListener("click", () => {
      const txt = document.getElementById("bridgeSnippetBox")?.textContent || "";
      navigator.clipboard?.writeText(txt).catch(() => {});
    });

    document.getElementById("btnScanRepos")?.addEventListener("click", async () => {
      const ownersRaw = document.getElementById("githubOwnersInput")?.value || "";
      FBStatsDiscovery.setGitHubOwners(ownersRaw.split(","));
      const statusMsg = document.getElementById("discoveryStatusMsg");
      if (statusMsg) statusMsg.textContent = "Scanning workspace & GitHub repositories...";
      await refreshTelemetry({ force: false, forceDiscovery: true });
    });

    document.getElementById("btnPickFolder")?.addEventListener("click", async () => {
      const statusMsg = document.getElementById("discoveryStatusMsg");
      try {
        if (statusMsg) statusMsg.textContent = "Select your workspace folder (e.g. C:\\Git\\gaurav-m-patil)...";
        const res = await FBStatsDiscovery.pickLocalWorkspaceFolder(FBStatsConfig.FIREBASE_CONFIG.projectId);
        if (statusMsg) statusMsg.textContent = `Scanned local folder: ${res.apps.length} apps, ${res.collections.length} collections.`;
        renderCustomColsDrawer();
        renderAll();
        await refreshTelemetry({ force: false });
      } catch (err) {
        if (statusMsg) statusMsg.textContent = `Folder scan notice: ${err.message}`;
      }
    });

    const handleWorkloadChange = () => {
      const opensMultiplier = parseFloat(document.getElementById("modelOpensInput")?.value || "1") || 1;
      const activeUsers = parseInt(document.getElementById("modelUsersInput")?.value || "1", 10) || 1;
      const extraWritesPerDay = parseInt(document.getElementById("modelWritesInput")?.value || "0", 10) || 0;
      saveWorkloadSettings({ opensMultiplier, activeUsers, extraWritesPerDay });
      syncWorkloadDrawerInputs();
      renderAll();
    };
    document.getElementById("modelOpensInput")?.addEventListener("input", handleWorkloadChange);
    document.getElementById("modelUsersInput")?.addEventListener("input", handleWorkloadChange);
    document.getElementById("modelWritesInput")?.addEventListener("input", handleWorkloadChange);
    document.getElementById("btnResetWorkload")?.addEventListener("click", () => {
      saveWorkloadSettings({ opensMultiplier: 1, activeUsers: 1, extraWritesPerDay: 0 });
      syncWorkloadDrawerInputs();
      renderAll();
    });

    document.getElementById("btnAddCustomCol")?.addEventListener("click", async () => {
      const colId = document.getElementById("customColInput")?.value?.trim();
      const appName = document.getElementById("customAppInput")?.value?.trim();
      const listenerHeavy = Boolean(document.getElementById("customListenerCheck")?.checked);
      if (!colId) return;
      FBStatsDiscovery.addCustomEntry({ appName, collectionId: colId, listenerHeavy });
      document.getElementById("customColInput").value = "";
      document.getElementById("customAppInput").value = "";
      renderCustomColsDrawer();
      await refreshTelemetry({ force: false });
    });

    document.getElementById("customColsList")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-del-col]");
      if (!btn) return;
      FBStatsDiscovery.removeCustomCollection(btn.dataset.delCol);
      renderCustomColsDrawer();
      renderAll();
    });

    document.getElementById("btnResetSelfMeter")?.addEventListener("click", () => {
      const fresh = FBStatsTelemetry.saveSelfBudget({
        dateKey: FBStatsTelemetry.getTodayLocalKey(),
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
      });
      renderAll();
      return fresh;
    });

    // Live cross-app BroadcastChannel receiver (0 Firestore cost)
    try {
      if (typeof BroadcastChannel !== "undefined") {
        broadcastChannel = new BroadcastChannel(FBStatsConfig.BROADCAST_CHANNEL);
        broadcastChannel.onmessage = (ev) => {
          if (ev.data && ev.data.type === "GP_FB_OP") {
            state.bridgeData = FBStatsTelemetry.readCrossAppBridgeBuffer(state.windowInfo);
            renderAll();
          }
        };
      }
    } catch (e) {}

    window.addEventListener("resize", () => renderTimelineChart());
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.pollIntervalMs > 0) {
        refreshTelemetry({ force: false });
      }
    });
  }

  async function init() {
    applyTheme(state.theme);
    const pollSel = document.getElementById("pollIntervalSelect");
    if (pollSel) pollSel.value = String(state.pollIntervalMs);

    bindEvents();
    tickClock();
    clockTimer = setInterval(tickClock, 1000);

    // 1. Strict Local-First Hydration (<50ms boot from IDB -> bundled ecosystem-seed.json)
    await FBStatsDiscovery.loadDiscoveryCache();
    state.auditData = await FBStatsTelemetry.loadCachedAudit();
    if (!state.auditData || !state.auditData.collections || Object.keys(state.auditData.collections).length === 0) {
      state.auditData = await loadLocalSeedFallback();
      await FBStatsTelemetry.logLedgerEvent({
        source: "LOCAL_SEED",
        endpoint: "data/ecosystem-seed.json",
        reads: 0,
        bytes: 0,
        cached: true,
        status: "LOCAL-FIRST",
        note: "Instant offline/local bootstrap (0 Firestore reads)"
      });
    }
    state.historyList = await FBStatsTelemetry.loadDailyHistory();
    state.ledger = await FBStatsTelemetry.loadLedger();
    state.bridgeData = FBStatsTelemetry.readCrossAppBridgeBuffer(state.windowInfo);
    renderCustomColsDrawer();
    renderAll();

    // 2. Background Discovery + TTL-guarded sync (falls back cleanly to Local-First state if offline)
    if (navigator.onLine) {
      await refreshTelemetry({ force: false });
    }
    scheduleVisibilityAwarePolling();

    // 3. Register SW safely
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  return {
    getState: () => state,
    refreshTelemetry
  };
})();
