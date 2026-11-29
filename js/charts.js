/**
 * Pure Interactive SVG Chart & Gauge Renderer (Zero external CDN dependencies)
 * Renders:
 * 1. Radial Quota Progress Rings
 * 2. Micro KPI Sparklines
 * 3. 24-Hour (12:00 AM -> 12:00 AM) Interactive Timeline + EOD Trajectory + Crosshair Tooltip
 * 4. 7-Day Local History Bar Chart
 */
window.FBStatsCharts = (function () {
  "use strict";

  function getStatusColor(status) {
    if (status === "critical") return "#f43f5e";
    if (status === "watch") return "#f59e0b";
    return "#10b981";
  }

  /**
   * Render crisp SVG radial ring for KPI cards.
   */
  function renderRadialRing(pct, status) {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const r = 15;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - clamped / 100);
    const color = getStatusColor(status);
    const label = clamped >= 10 ? `${Math.round(clamped)}%` : `${clamped.toFixed(1)}%`;

    return `
      <svg class="kpi-ring" viewBox="0 0 38 38" aria-hidden="true">
        <circle cx="19" cy="19" r="${r}" fill="none" stroke="var(--ring-track)" stroke-width="3.2"></circle>
        <circle cx="19" cy="19" r="${r}" fill="none" stroke="${color}" stroke-width="3.2"
          stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"
          transform="rotate(-90 19 19)"></circle>
        <text x="19" y="21.5" text-anchor="middle" fill="var(--text-primary)" font-size="7.5" font-weight="700" font-family="ui-monospace, SFMono-Regular, monospace">${label}</text>
      </svg>
    `;
  }

  /**
   * Render micro sparkline SVG for a 24-hour array up to currentHourIndex.
   */
  function renderSparkline(values, currentHourIndex, color) {
    const slice = (values || []).slice(0, Math.max(2, (currentHourIndex || 0) + 1));
    const w = 110;
    const h = 22;
    const maxVal = Math.max(1, ...slice);
    const step = slice.length > 1 ? w / (slice.length - 1) : w;

    const pts = slice.map((v, i) => {
      const x = (i * step).toFixed(1);
      const y = (h - 2 - (Math.max(0, v) / maxVal) * (h - 5)).toFixed(1);
      return `${x},${y}`;
    });

    const areaPts = `0,${h} ${pts.join(" ")} ${((slice.length - 1) * step).toFixed(1)},${h}`;
    return `
      <svg class="kpi-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
        <polygon points="${areaPts}" fill="${color}" fill-opacity="0.14"></polygon>
        <polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></polyline>
      </svg>
    `;
  }

  /**
   * Render main 24-hour interactive SVG chart (12 AM -> 12 AM Midnight).
   */
  function render24hChart(container, state) {
    if (!container || !state || !state.windowInfo) return;
    const {
      windowInfo,
      activeMetric,
      scaleToLimit,
      readsHourly,
      writesHourly,
      deletesHourly,
      egressHourly,
      forecasts,
      onHoverHour
    } = state;

    const width = Math.max(300, container.clientWidth || 760);
    const height = Math.max(190, container.clientHeight || 290);
    const pad = { top: 18, right: 20, bottom: 28, left: 48 };
    const plotW = Math.max(100, width - pad.left - pad.right);
    const plotH = Math.max(80, height - pad.top - pad.bottom);

    let primaryHourly;
    let secondaryHourly = null;
    let metricLabel;
    let metricColor;
    let limitVal;
    let forecastObj;
    let formatVal = FBQuotaMath.formatCompactNumber;

    if (activeMetric === "writes") {
      primaryHourly = writesHourly;
      metricLabel = "Firestore Writes";
      metricColor = "#6366f1";
      limitVal = FBStatsConfig.SPARK_LIMITS.WRITES_DAILY;
      forecastObj = forecasts.writes;
    } else if (activeMetric === "deletes") {
      primaryHourly = deletesHourly;
      metricLabel = "Firestore Deletes";
      metricColor = "#f43f5e";
      limitVal = FBStatsConfig.SPARK_LIMITS.DELETES_DAILY;
      forecastObj = forecasts.deletes;
    } else if (activeMetric === "egress") {
      primaryHourly = egressHourly;
      metricLabel = "Network Egress";
      metricColor = "#06b6d4";
      limitVal = FBStatsConfig.SPARK_LIMITS.EGRESS_DAILY_PACE_BYTES;
      forecastObj = forecasts.egress;
      formatVal = FBQuotaMath.formatBytes;
    } else if (activeMetric === "reads") {
      primaryHourly = readsHourly;
      metricLabel = "Firestore Reads";
      metricColor = "#10b981";
      limitVal = FBStatsConfig.SPARK_LIMITS.READS_DAILY;
      forecastObj = forecasts.reads;
    } else {
      // "all": show Reads primary + Writes stacked/overlay
      primaryHourly = readsHourly;
      secondaryHourly = writesHourly;
      metricLabel = "Reads + Writes";
      metricColor = "#10b981";
      limitVal = FBStatsConfig.SPARK_LIMITS.READS_DAILY;
      forecastObj = forecasts.reads;
    }

    const traj = FBQuotaMath.build24hTrajectory(primaryHourly, windowInfo, forecastObj.projectedEod);
    const maxHourly = Math.max(1, ...primaryHourly.map((v, i) => v + (secondaryHourly ? secondaryHourly[i] : 0)));
    const maxCum = Math.max(
      1,
      traj.currentTotal,
      traj.projection[traj.projection.length - 1]?.value || 0,
      scaleToLimit ? limitVal * 1.08 : 0
    );

    const yMax = scaleToLimit ? Math.max(limitVal * 1.08, maxCum * 1.05) : Math.max(maxCum * 1.18, maxHourly * 1.25, 10);
    const yScale = (val) => pad.top + plotH - (Math.min(yMax, Math.max(0, val)) / yMax) * plotH;
    const barMaxScale = Math.max(maxHourly * 1.35, 5);
    const barHScale = (val) => (Math.min(barMaxScale, Math.max(0, val)) / barMaxScale) * (plotH * 0.45);

    const slotW = plotW / 24;
    const barW = Math.max(6, Math.min(20, slotW * 0.54));
    const xCenter = (hIdx) => pad.left + hIdx * slotW + slotW / 2;

    // Gridlines (4 horizontal lines)
    let gridSvg = "";
    for (let t = 0; t <= 4; t++) {
      const val = (yMax * t) / 4;
      const y = yScale(val).toFixed(1);
      gridSvg += `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="var(--chart-grid)" stroke-dasharray="${t === 0 ? "" : "3,4"}" stroke-width="1"/>`;
      gridSvg += `<text x="${pad.left - 6}" y="${Number(y) + 3}" text-anchor="end" fill="var(--text-muted)" font-size="9.5" font-family="ui-monospace, SFMono-Regular, monospace">${formatVal(val)}</text>`;
    }

    // Spark Free Limit Threshold line if within visible Y scale
    let limitLineSvg = "";
    if (limitVal <= yMax) {
      const ly = yScale(limitVal).toFixed(1);
      limitLineSvg = `
        <line x1="${pad.left}" y1="${ly}" x2="${width - pad.right}" y2="${ly}" stroke="#f43f5e" stroke-width="1.3" stroke-dasharray="5,4"/>
        <rect x="${width - pad.right - 134}" y="${Number(ly) - 16}" width="132" height="14" rx="4" fill="rgba(244,63,94,0.16)" stroke="rgba(244,63,94,0.45)" stroke-width="0.8"/>
        <text x="${width - pad.right - 68}" y="${Number(ly) - 6.5}" text-anchor="middle" fill="#fb7185" font-size="8.5" font-weight="700">SPARK CAP: ${formatVal(limitVal)}</text>
      `;
    }

    // Hourly bars + X-axis ticks (12 AM -> 12 AM)
    let barsSvg = "";
    let labelsSvg = "";
    for (let h = 0; h < 24; h++) {
      const cx = xCenter(h);
      const bx = cx - barW / 2;
      const isFuture = h > windowInfo.currentHourIndex;
      const isCurrent = h === windowInfo.currentHourIndex;
      const v1 = primaryHourly[h] || 0;
      const v2 = secondaryHourly ? secondaryHourly[h] || 0 : 0;

      if (!isFuture) {
        const h1 = barHScale(v1);
        const y1 = pad.top + plotH - h1;
        barsSvg += `<rect x="${bx.toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, h1).toFixed(1)}" rx="2.5" fill="${metricColor}" fill-opacity="${isCurrent ? "0.95" : "0.42"}"/>`;
        if (v2 > 0) {
          const h2 = barHScale(v2);
          const y2 = y1 - h2;
          barsSvg += `<rect x="${bx.toFixed(1)}" y="${y2.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, h2).toFixed(1)}" rx="2" fill="#6366f1" fill-opacity="${isCurrent ? "0.95" : "0.65"}"/>`;
        }
      } else {
        // Future subtle placeholder bar
        barsSvg += `<rect x="${bx.toFixed(1)}" y="${(pad.top + plotH - 3).toFixed(1)}" width="${barW.toFixed(1)}" height="3" rx="1.5" fill="var(--chart-future)"/>`;
      }

      if (h === 0 || h === 3 || h === 6 || h === 9 || h === 12 || h === 15 || h === 18 || h === 21) {
        labelsSvg += `<text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="var(--text-muted)" font-size="9.5" font-family="ui-monospace, SFMono-Regular, monospace">${windowInfo.hours[h].shortLabel}</text>`;
      }
    }
    // Midnight end marker (24:00 / 12 AM)
    const xEnd = pad.left + plotW;
    labelsSvg += `<text x="${xEnd.toFixed(1)}" y="${height - 8}" text-anchor="end" fill="var(--text-muted)" font-size="9.5" font-family="ui-monospace, SFMono-Regular, monospace">12a</text>`;

    // Cumulative actual curve (0..curIdx)
    const cumPts = [];
    for (let h = 0; h <= windowInfo.currentHourIndex; h++) {
      cumPts.push(`${xCenter(h).toFixed(1)},${yScale(traj.cumulative[h]).toFixed(1)}`);
    }
    const cumFirstX = xCenter(0).toFixed(1);
    const cumLastX = xCenter(windowInfo.currentHourIndex).toFixed(1);
    const cumLastY = yScale(traj.currentTotal).toFixed(1);
    const baseY = (pad.top + plotH).toFixed(1);
    const areaPath = `M ${cumFirstX},${baseY} L ${cumPts.join(" L ")} L ${cumLastX},${baseY} Z`;

    // Projected midnight trajectory (curIdx..24)
    const projPts = traj.projection.map((p) => {
      const px = p.hourIndex === 24 ? xEnd : xCenter(p.hourIndex);
      return `${px.toFixed(1)},${yScale(p.value).toFixed(1)}`;
    });
    const projEndY = yScale(forecastObj.projectedEod).toFixed(1);
    const projColor = getStatusColor(forecastObj.status);

    // Current-time vertical marker line
    const nowFracX = pad.left + (windowInfo.dayProgressPct / 100) * plotW;

    const svgHtml = `
      <svg id="main24hSvg" width="100%" height="100%" viewBox="0 0 ${width} ${height}" class="timeline-svg">
        <defs>
          <linearGradient id="cumGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${metricColor}" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="${metricColor}" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        ${gridSvg}
        ${limitLineSvg}
        <line x1="${nowFracX.toFixed(1)}" y1="${pad.top}" x2="${nowFracX.toFixed(1)}" y2="${baseY}" stroke="var(--accent-cyan)" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="2,3"/>
        ${barsSvg}
        <path d="${areaPath}" fill="url(#cumGrad)"/>
        <polyline points="${cumPts.join(" ")}" fill="none" stroke="${metricColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        <polyline points="${projPts.join(" ")}" fill="none" stroke="${projColor}" stroke-width="1.8" stroke-dasharray="5,4" stroke-linecap="round"/>
        <circle cx="${cumLastX}" cy="${cumLastY}" r="4.5" fill="${metricColor}" stroke="var(--surface)" stroke-width="1.8"/>
        <circle cx="${cumLastX}" cy="${cumLastY}" r="8" fill="${metricColor}" fill-opacity="0.22"/>
        <circle cx="${xEnd.toFixed(1)}" cy="${projEndY}" r="3.5" fill="${projColor}" stroke="var(--surface)" stroke-width="1.5"/>
        <line id="hoverCrosshair" x1="0" y1="${pad.top}" x2="0" y2="${baseY}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="2,2" opacity="0"/>
        ${labelsSvg}
        <rect id="chartHitLayer" x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair"/>
      </svg>
    `;

    container.innerHTML = svgHtml;

    const hitLayer = container.querySelector("#chartHitLayer");
    const crosshair = container.querySelector("#hoverCrosshair");
    if (hitLayer && onHoverHour) {
      const handlePointer = (clientX) => {
        const rect = container.getBoundingClientRect();
        const relX = ((clientX - rect.left) / rect.width) * width;
        const idx = Math.max(0, Math.min(23, Math.floor((relX - pad.left) / slotW)));
        if (crosshair) {
          const cx = xCenter(idx).toFixed(1);
          crosshair.setAttribute("x1", cx);
          crosshair.setAttribute("x2", cx);
          crosshair.setAttribute("opacity", "0.7");
        }
        onHoverHour(idx, clientX - rect.left, rect.width);
      };
      hitLayer.addEventListener("mousemove", (e) => handlePointer(e.clientX));
      hitLayer.addEventListener("touchmove", (e) => {
        if (e.touches && e.touches[0]) handlePointer(e.touches[0].clientX);
      }, { passive: true });
      hitLayer.addEventListener("mouseleave", () => {
        if (crosshair) crosshair.setAttribute("opacity", "0");
        onHoverHour(null);
      });
    }
  }

  /**
   * Render compact 7-day bar summary inside right panel tab.
   */
  function render7DayHistorySvg(historyList) {
    const items = (historyList || []).slice(0, 7).reverse();
    if (items.length === 0) {
      return `<div class="empty-mini">No archived days yet. Daily snapshots automatically save at midnight rollover (12:00 AM).</div>`;
    }
    const w = 320;
    const h = 110;
    const pad = { top: 14, right: 10, bottom: 22, left: 36 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    const maxReads = Math.max(100, ...items.map((d) => Number(d.readsTotal) || 0));
    const slotW = plotW / items.length;
    const barW = Math.min(26, slotW * 0.6);

    let bars = "";
    items.forEach((d, idx) => {
      const reads = Number(d.readsTotal) || 0;
      const bh = Math.max(3, (reads / maxReads) * plotH);
      const x = pad.left + idx * slotW + (slotW - barW) / 2;
      const y = pad.top + plotH - bh;
      const pct = (reads / FBStatsConfig.SPARK_LIMITS.READS_DAILY) * 100;
      const color = pct >= 85 ? "#f43f5e" : pct >= 65 ? "#f59e0b" : "#10b981";
      const shortDate = String(d.dateKey || "").slice(5);
      bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${color}" fill-opacity="0.85"/>`;
      bars += `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="8.5" font-family="ui-monospace, monospace">${shortDate}</text>`;
    });

    return `
      <svg viewBox="0 0 ${w} ${h}" width="100%" height="110" aria-label="7-Day Read History">
        <line x1="${pad.left}" y1="${pad.top + plotH}" x2="${w - pad.right}" y2="${pad.top + plotH}" stroke="var(--chart-grid)" stroke-width="1"/>
        <text x="${pad.left - 4}" y="${pad.top + 6}" text-anchor="end" fill="var(--text-muted)" font-size="8.5" font-family="ui-monospace, monospace">${FBQuotaMath.formatCompactNumber(maxReads)}</text>
        ${bars}
      </svg>
    `;
  }

  return {
    renderRadialRing,
    renderSparkline,
    render24hChart,
    render7DayHistorySvg
  };
})();
