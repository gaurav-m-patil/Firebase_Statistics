/**
 * Firebase Statistics - Pure Calculation & Time-Window Engine
 * Zero side effects; 100% deterministic for unit testing.
 */
(function (root) {
  "use strict";

  const PAD = (n) => String(n).padStart(2, "0");

  /**
   * Compute timezone offset in milliseconds for an arbitrary IANA timezone at a given UTC timestamp.
   */
  function getTimeZoneOffsetMs(timeZone, dateObj) {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
    const parts = dtf.formatToParts(dateObj);
    const getPart = (t) => parseInt(parts.find((p) => p.type === t)?.value || "0", 10);
    let hour = getPart("hour");
    if (hour === 24) hour = 0;
    const asUtc = Date.UTC(
      getPart("year"),
      getPart("month") - 1,
      getPart("day"),
      hour,
      getPart("minute"),
      getPart("second")
    );
    // Truncate input date to seconds to match formatted precision
    const utcSec = Math.floor(dateObj.getTime() / 1000) * 1000;
    return asUtc - utcSec;
  }

  /**
   * Format YYYY-MM-DD in either local timezone or specified IANA timezone.
   */
  function formatDateKey(dateObj, timeZone = null) {
    if (!timeZone) {
      return `${dateObj.getFullYear()}-${PAD(dateObj.getMonth() + 1)}-${PAD(dateObj.getDate())}`;
    }
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(dateObj);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    return `${y}-${m}-${d}`;
  }

  /**
   * Format friendly 12h hour label for the 24-hour axis.
   */
  function formatHourLabel(hourIdx, compact = false) {
    if (hourIdx === 24) return compact ? "12a" : "12:00 AM";
    const h = ((hourIdx % 24) + 24) % 24;
    if (compact) {
      if (h === 0) return "12a";
      if (h === 12) return "12p";
      return h < 12 ? `${h}a` : `${h - 12}p`;
    }
    const suffix = h < 12 ? "AM" : "PM";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:00 ${suffix}`;
  }

  /**
   * Compute active 24-hour window (12:00 AM to 12:00 AM Midnight).
   * @param {'local'|'pt'} mode - 'local' (user 12AM-12AM) or 'pt' (Firebase official 12AM PT reset)
   * @param {Date} nowDate - current timestamp
   */
  function getCycleWindow(mode = "local", nowDate = new Date()) {
    const nowMs = nowDate.getTime();
    let startMs;
    let endMs;
    let dateKey;
    let tzLabel;
    let currentHourIndex;

    if (mode === "pt") {
      const tz = "America/Los_Angeles";
      dateKey = formatDateKey(nowDate, tz);
      const [y, m, d] = dateKey.split("-").map(Number);
      // Approximate UTC midnight for that calendar day, then adjust by exact PT offset (handles PST/PDT)
      const approxMidnightUtc = new Date(Date.UTC(y, m - 1, d, 8, 0, 0));
      const offsetMs = getTimeZoneOffsetMs(tz, approxMidnightUtc);
      startMs = Date.UTC(y, m - 1, d, 0, 0, 0) - offsetMs;
      endMs = startMs + 24 * 3600 * 1000;
      const offsetHrs = Math.round((-offsetMs / 3600000) * 10) / 10;
      tzLabel = offsetHrs === 7 ? "PDT (UTC-7)" : "PST (UTC-8)";
      currentHourIndex = Math.max(0, Math.min(23, Math.floor((nowMs - startMs) / 3600000)));
    } else {
      const start = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0);
      startMs = start.getTime();
      endMs = startMs + 24 * 3600 * 1000;
      dateKey = formatDateKey(start);
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
      const minOffset = -nowDate.getTimezoneOffset();
      const sign = minOffset >= 0 ? "+" : "-";
      const absMin = Math.abs(minOffset);
      const offStr = `UTC${sign}${PAD(Math.floor(absMin / 60))}:${PAD(absMin % 60)}`;
      tzLabel = `${localTz} (${offStr})`;
      currentHourIndex = Math.max(0, Math.min(23, nowDate.getHours()));
    }

    const elapsedMs = Math.max(0, Math.min(24 * 3600 * 1000, nowMs - startMs));
    const remainingMs = Math.max(0, endMs - nowMs);
    const elapsedHours = elapsedMs / 3600000;
    const remainingHours = remainingMs / 3600000;
    const dayProgressPct = Math.min(100, Math.max(0, (elapsedMs / (24 * 3600 * 1000)) * 100));

    const hours = Array.from({ length: 24 }, (_, idx) => ({
      hour: idx,
      startMs: startMs + idx * 3600000,
      endMs: startMs + (idx + 1) * 3600000,
      label: formatHourLabel(idx, false),
      shortLabel: formatHourLabel(idx, true),
      rangeLabel: `${formatHourLabel(idx, false)} – ${formatHourLabel(idx + 1, false)}`
    }));

    return {
      mode,
      dateKey,
      startMs,
      endMs,
      nowMs,
      elapsedMs,
      remainingMs,
      elapsedHours,
      remainingHours,
      dayProgressPct,
      currentHourIndex,
      tzLabel,
      hours
    };
  }

  /**
   * Format countdown milliseconds to HHh MMm SSs.
   */
  function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${PAD(h)}h ${PAD(m)}m ${PAD(s)}s`;
  }

  /**
   * Format numbers and bytes cleanly for dense tabular display.
   */
  function formatCompactNumber(val) {
    const n = Number(val) || 0;
    if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
    if (n >= 10000) return `${(n / 1000).toFixed(1)}K`;
    if (n >= 1000) return `${(n / 1000).toFixed(2)}K`;
    return Math.round(n).toLocaleString("en-US");
  }

  function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MiB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KiB`;
    return `${Math.round(b)} B`;
  }

  /**
   * UTF-8 byte length helper (browser + fallback safe).
   */
  function utf8Bytes(str) {
    if (!str) return 0;
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(String(str)).length;
    }
    return unescape(encodeURIComponent(String(str))).length;
  }

  /**
   * Calculate Firestore document value size per official Google Cloud Firestore sizing rules.
   */
  function estimateFirestoreValueBytes(fieldObj) {
    if (!fieldObj || typeof fieldObj !== "object") return 1;
    if (fieldObj.nullValue !== undefined || fieldObj.booleanValue !== undefined) return 1;
    if (
      fieldObj.integerValue !== undefined ||
      fieldObj.doubleValue !== undefined ||
      fieldObj.timestampValue !== undefined
    ) {
      return 8;
    }
    if (fieldObj.geoPointValue !== undefined) return 16;
    if (fieldObj.stringValue !== undefined) return utf8Bytes(fieldObj.stringValue) + 1;
    if (fieldObj.bytesValue !== undefined) {
      // Base64 length * 3/4 approximation
      return Math.ceil((String(fieldObj.bytesValue).length * 3) / 4);
    }
    if (fieldObj.referenceValue !== undefined) {
      const segments = String(fieldObj.referenceValue).split("/documents/").pop().split("/");
      return segments.reduce((acc, seg) => acc + utf8Bytes(seg) + 1, 16);
    }
    if (fieldObj.arrayValue && Array.isArray(fieldObj.arrayValue.values)) {
      return fieldObj.arrayValue.values.reduce((acc, v) => acc + estimateFirestoreValueBytes(v), 0);
    }
    if (fieldObj.mapValue && fieldObj.mapValue.fields) {
      return estimateFieldsMapBytes(fieldObj.mapValue.fields);
    }
    return 8;
  }

  function estimateFieldsMapBytes(fields) {
    if (!fields || typeof fields !== "object") return 0;
    let total = 0;
    for (const key of Object.keys(fields)) {
      total += utf8Bytes(key) + 1;
      total += estimateFirestoreValueBytes(fields[key]);
    }
    return total;
  }

  /**
   * Estimate total stored bytes for one Firestore REST document + automatic single-field index overhead.
   */
  function estimateFirestoreDocBytes(restDoc, indexFactor = 1.25) {
    if (!restDoc) return 0;
    const relPath = String(restDoc.name || "").split("/documents/").pop() || "";
    const pathSegments = relPath.split("/").filter(Boolean);
    const docNameBytes = pathSegments.reduce((acc, seg) => acc + utf8Bytes(seg) + 1, 16);
    const fieldsBytes = estimateFieldsMapBytes(restDoc.fields || {});
    const rawDocBytes = 32 + docNameBytes + fieldsBytes;
    const withIndexes = Math.round(rawDocBytes * indexFactor);
    return {
      rawDocBytes,
      withIndexesBytes: withIndexes
    };
  }

  /**
   * Compute safe-zone status, recent velocity, EOD midnight projection, and exhaustion runway.
   */
  function computeMetricForecast(used, limit, hourlyArray, windowInfo, options = {}) {
    const safeLimit = Math.max(1, Number(limit) || 1);
    const safeUsed = Math.max(0, Number(used) || 0);
    const pct = (safeUsed / safeLimit) * 100;
    const remaining = Math.max(0, safeLimit - safeUsed);

    const curIdx = windowInfo ? windowInfo.currentHourIndex : 12;
    const elapsedHrs = windowInfo ? Math.max(0.15, windowInfo.elapsedHours) : 12;
    const remainingHrs = windowInfo ? Math.max(0, windowInfo.remainingHours) : 12;

    const avgHourlyRate = safeUsed / elapsedHrs;
    let recentRate = avgHourlyRate;

    if (Array.isArray(hourlyArray) && hourlyArray.length === 24) {
      const lookbackStart = Math.max(0, curIdx - 2);
      let sliceSum = 0;
      let sliceHrs = 0;
      for (let i = lookbackStart; i <= curIdx; i++) {
        sliceSum += Math.max(0, Number(hourlyArray[i]) || 0);
        if (i < curIdx) {
          sliceHrs += 1;
        } else {
          // Fractional current hour elapsed
          const frac = Math.max(0.15, (windowInfo.nowMs - windowInfo.hours[i].startMs) / 3600000);
          sliceHrs += Math.min(1, frac);
        }
      }
      if (sliceHrs > 0 && sliceSum > 0) {
        // Blend recent 3h velocity (70%) and day-average velocity (30%) to damp spikes
        recentRate = 0.7 * (sliceSum / sliceHrs) + 0.3 * avgHourlyRate;
      }
    }

    const isCumulative = Boolean(options.isCumulative);
    const projectedEod = isCumulative
      ? Math.round(safeUsed)
      : Math.round(safeUsed + recentRate * remainingHrs);
    const projectedPct = (projectedEod / safeLimit) * 100;

    let exhaustionHours = Infinity;
    let exhaustionLabel = "Safe (>24h)";
    if (!isCumulative && recentRate > 0) {
      exhaustionHours = remaining / recentRate;
      if (remaining <= 0) {
        exhaustionLabel = "LIMIT REACHED";
      } else if (exhaustionHours < remainingHrs) {
        const hitDate = new Date((windowInfo?.nowMs || Date.now()) + exhaustionHours * 3600000);
        exhaustionLabel = `Hits cap ~${PAD(hitDate.getHours())}:${PAD(hitDate.getMinutes())}`;
      } else if (exhaustionHours < 48) {
        exhaustionLabel = `~${exhaustionHours.toFixed(1)}h runway`;
      }
    }

    let status = "safe";
    if (pct >= 85 || projectedPct >= 100) status = "critical";
    else if (pct >= 65 || projectedPct >= 80) status = "watch";

    return {
      used: safeUsed,
      limit: safeLimit,
      remaining,
      pct,
      avgHourlyRate,
      recentRate,
      projectedEod,
      projectedPct,
      exhaustionHours,
      exhaustionLabel,
      status
    };
  }

  /**
   * Build 24 cumulative points + dashed EOD midnight projection points from hourly values.
   */
  function build24hTrajectory(hourlyValues, windowInfo, projectedEod) {
    const values = Array.from({ length: 24 }, (_, i) => Math.max(0, Number(hourlyValues?.[i]) || 0));
    const curIdx = windowInfo.currentHourIndex;
    const cumulative = new Array(24).fill(null);
    let running = 0;
    for (let i = 0; i <= curIdx; i++) {
      running += values[i];
      cumulative[i] = running;
    }

    // Projection line starts at curIdx with `running` and reaches `projectedEod` at index 24 (12 AM)
    const projection = [];
    const currentTotal = running;
    const targetEod = Math.max(currentTotal, Number(projectedEod) || currentTotal);
    const stepsLeft = Math.max(1, 24 - curIdx);
    for (let i = curIdx; i <= 24; i++) {
      const frac = (i - curIdx) / stepsLeft;
      projection.push({
        hourIndex: i,
        value: Math.round(currentTotal + (targetEod - currentTotal) * frac)
      });
    }

    return {
      hourly: values,
      cumulative,
      currentTotal,
      projection
    };
  }

  /**
   * Calculate cold-open & daily pace workload estimate from LIVE or LOCAL-FIRST collection counts.
   * Supports interactive workload multipliers so users can plan Spark capacity without cloud billing stats.
   */
  function computeAuditPaceModel(collectionCountsMap, appsConfig, collectionsConfig, windowInfo, workloadOpts = {}) {
    const opensMult = Math.max(0.2, Math.min(20, Number(workloadOpts.opensMultiplier) || 1));
    const activeUsers = Math.max(1, Math.min(50, Number(workloadOpts.activeUsers) || 1));
    const extraWrites = Math.max(0, Number(workloadOpts.extraWritesPerDay) || 0);

    const appColdOpenCost = {};
    const appDailyEst = {};

    appsConfig.forEach((app) => {
      appColdOpenCost[app.id] = 0;
      appDailyEst[app.id] = { reads: 0, writes: 0, deletes: 0, docs: 0, bytes: 0 };
    });

    let totalDocs = 0;
    let totalBytes = 0;
    let totalColdOpenReads = 0;

    collectionsConfig.forEach((col) => {
      const info = collectionCountsMap[col.id] || { count: 0, estimatedBytes: 0, todayCount: 0 };
      const cnt = Number(info.count) || 0;
      const bytes = Number(info.estimatedBytes) || cnt * 420;
      totalDocs += cnt;
      totalBytes += bytes;

      if (appDailyEst[col.appId]) {
        appDailyEst[col.appId].docs += cnt;
        appDailyEst[col.appId].bytes += bytes;
        const openReadCost = col.listenerHeavy ? cnt : Math.min(4, cnt);
        appColdOpenCost[col.appId] += openReadCost;
        totalColdOpenReads += openReadCost;
      }
    });

    const readsHourly = new Array(24).fill(0);
    const writesHourly = new Array(24).fill(0);
    const deletesHourly = new Array(24).fill(0);
    const egressHourly = new Array(24).fill(0);

    const diurnalWeights = [
      0.15, 0.12, 0.1, 0.1, 0.1, 0.15, 0.35, 0.75,
      1.2, 1.6, 1.5, 1.35, 1.25, 1.3, 1.4, 1.35,
      1.5, 1.65, 1.55, 1.45, 1.35, 1.15, 0.85, 0.45
    ];

    const curIdx = windowInfo.currentHourIndex;
    const scaleFactor = opensMult * activeUsers;
    const baseColdReadsPerUnit = Math.max(120, Math.round(totalColdOpenReads * 0.42 * scaleFactor));
    const extraWritePerHour = extraWrites / Math.max(1, curIdx + 1);

    for (let h = 0; h <= curIdx; h++) {
      const w = diurnalWeights[h];
      const frac = h === curIdx ? Math.max(0.15, (windowInfo.nowMs - windowInfo.hours[h].startMs) / 3600000) : 1;
      const hReads = Math.round(baseColdReadsPerUnit * w * frac);
      const hWrites = Math.round(((8 + (h >= 8 && h <= 22 ? 18 * w : 4)) * activeUsers + extraWritePerHour) * frac);
      const hDeletes = h >= 9 && h <= 22 && h % 4 === 0 ? Math.round(2 * activeUsers * frac) : 0;
      readsHourly[h] = hReads;
      writesHourly[h] = hWrites;
      deletesHourly[h] = hDeletes;
      egressHourly[h] = Math.round(hReads * 540);
    }

    const totalEstReads = readsHourly.reduce((a, b) => a + b, 0);
    const totalEstWrites = writesHourly.reduce((a, b) => a + b, 0);
    const totalEstDeletes = deletesHourly.reduce((a, b) => a + b, 0);

    const appCount = Math.max(1, appsConfig.length);
    appsConfig.forEach((app) => {
      const share = totalColdOpenReads > 0 ? appColdOpenCost[app.id] / totalColdOpenReads : 1 / appCount;
      appDailyEst[app.id].coldOpenReads = appColdOpenCost[app.id];
      appDailyEst[app.id].reads = Math.round(totalEstReads * share);
      appDailyEst[app.id].writes = Math.round(totalEstWrites * (app.id === "delta-trading-journal" ? 0.36 : 0.64 / Math.max(1, appCount - 1)));
      appDailyEst[app.id].deletes = app.id === "office-time-tracker" ? totalEstDeletes : 0;
    });

    return {
      totalDocs,
      totalBytes,
      totalColdOpenReads,
      maxSafeColdOpensPerDay: totalColdOpenReads > 0 ? Math.floor(50000 / totalColdOpenReads) : 999,
      readsHourly,
      writesHourly,
      deletesHourly,
      egressHourly,
      appDailyEst
    };
  }

  root.FBQuotaMath = {
    getCycleWindow,
    formatDateKey,
    formatHourLabel,
    formatCountdown,
    formatCompactNumber,
    formatBytes,
    utf8Bytes,
    estimateFirestoreValueBytes,
    estimateFirestoreDocBytes,
    computeMetricForecast,
    build24hTrajectory,
    computeAuditPaceModel
  };
})(typeof window !== "undefined" ? window : globalThis);
