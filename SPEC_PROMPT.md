# Master Engineering Prompt: Firebase Spark Free-Tier Live Command Center (`Firebase_Statistics`)

> **Role Persona:** Principal Full-Stack Engineer (20+ yrs), Distributed Systems Architect, NoSQL/Firestore Database Specialist, Senior Data-Viz UI/UX Designer, and Dedicated QA Automation Engineer.  
> **Target Project:** Shared Firebase Spark Free-Tier Project `physio-clinic-730a1` (powering Patient Tracker, Office Time Tracker, Delta Trading Journal & Cloud Sentinel, and Financial Command Center).  
> **Strict Mandate:** Single-page, single-screen, zero-scroll desktop cockpit tracking the **24-hour daily cycle (12:00 AM → 12:00 AM Midnight)** in real time, engineered so the monitoring app itself **never meaningfully consumes Firebase Spark limits**.

---

## 1. Executive Objective & Ecosystem Context

Build a standalone, zero-build-dependency, static single-page web application inside `Firebase_Statistics/` that monitors real-time **Firebase Spark Free-Tier** consumption across the shared project `physio-clinic-730a1` (`projectId: "physio-clinic-730a1"`, `storageBucket: "physio-clinic-730a1.firebasestorage.app"`).

### Discovered Ecosystem Collections on `physio-clinic-730a1`
| Application | Collection Prefix / Names | Primary Sync Pattern |
|---|---|---|
| **Patient Tracker** | `GP_PT_visits`, `GP_PT_patients`, `clinic_meta` | `onSnapshot` full collection + REST pagination (`pageSize=300`) |
| **Office Time Tracker** | `GP_OFC_attendance_v2`, `GP_OFC_users`, `GP_OFC_active_shifts`, `GP_OFC_monthly_summaries`, `GP_OFC_attendance_logs` | `onSnapshot` + cloud sync merge + active shift doc listener |
| **Delta Trading Journal & 24/7 Sentinel** | `GP_DTJ_trades`, `GP_DTJ_daily_metrics`, `GP_DTJ_tags`, `GP_DTJ_settings`, `GP_DTJ_signal_trades` | GitHub Actions Python REST batch commits + browser REST sync |
| **Financial Command Center** | `GP_FCC_finance` | Unified `onSnapshot` listener (`includeMetadataChanges: true`) |

### Official Firebase Spark Free-Tier Limits (Hard Reference Thresholds)
| Resource | Spark Free Limit | Reset Cadence | Safe Guard Warning / Critical |
|---|---|---|---|
| **Cloud Firestore Document Reads** | `50,000 / day` | Daily (`12:00 AM PT` official / `12:00 AM Local` view) | `65%` Watch (`32,500`) · `85%` Critical (`42,500`) |
| **Cloud Firestore Document Writes** | `20,000 / day` | Daily | `65%` Watch (`13,000`) · `85%` Critical (`17,000`) |
| **Cloud Firestore Document Deletes** | `20,000 / day` | Daily | `65%` Watch (`13,000`) · `85%` Critical (`17,000`) |
| **Cloud Firestore Stored Data** | `1 GiB` (`1,073,741,824 bytes`) | Cumulative | `70%` Watch · `85%` Critical |
| **Cloud Firestore Network Egress** | `10 GiB / month` (`~341 MiB / day` safe pace) | Monthly | `70%` Watch · `85%` Critical |
| **Firebase Realtime / Hosting / Storage Guard** | Tracked against Spark baselines (`1 GB` Storage / `10 GB/mo` Egress / `100` concurrent connections) | Daily / Monthly | Explicit status indicators |

---

## 2. Database & System Architecture (Zero-Waste Quota Engineering)

The #1 architectural failure in naive Firebase monitoring tools is attaching `onSnapshot()` listeners across collections—causing thousands of reads on load and continuous reads on every update. **This app MUST obey strict zero-waste rules:**

### Rule 1: Zero `onSnapshot` Listeners & Zero Firestore Writes/Deletes
- Never attach `firebase.firestore().collection(...).onSnapshot(...)`.
- Never write telemetry documents into Firestore (`0` writes/day, `0` deletes/day from the monitor itself).

### Rule 2: 3-Layer Honest Telemetry Resolution Engine
1. **Layer 1 — Authoritative GCP Cloud Monitoring API (`0` Firestore Reads/Writes/Deletes):**
   - Connect directly from browser via CORS-enabled `https://monitoring.googleapis.com/v3/projects/{projectId}/timeSeries`.
   - Zero-backend authentication options:
     - **Service Account JSON (WebCrypto RS256):** Sign a JWT locally in-browser using `crypto.subtle` (`RSASSA-PKCS1-v1_5` + SHA-256) and exchange at `https://oauth2.googleapis.com/token` for a 1-hour `monitoring.read` bearer token (with auto-refresh).
     - **OAuth2 Access Token / Google Identity Services:** Paste a `gcloud auth print-access-token` token or sign in via user-supplied OAuth Client ID.
   - Fetch exact 24-hour (`00:00:00` → `23:59:59`) time-series with `60s` or `3600s` alignment:
     - `firestore.googleapis.com/document/read_ops_count` (fallback `document/read_count`)
     - `firestore.googleapis.com/document/write_ops_count` (fallback `document/write_count`)
     - `firestore.googleapis.com/document/delete_ops_count` (fallback `document/delete_count`)
     - `firestore.googleapis.com/api/request_count`
     - `firestore.googleapis.com/network/active_connections` & `network/snapshot_listeners`
     - `firestore.googleapis.com/storage/data_and_index_bytes`
2. **Layer 2 — Zero-Config Ultra-Lean Firestore REST `:runAggregationQuery` Audit (`~14–20` reads/audit):**
   - Works out-of-the-box immediately with the existing project config (`physio-clinic-730a1`).
   - Uses Firestore REST `POST .../documents:runAggregationQuery` (`COUNT(*)`) to fetch exact live document counts across all 14 collections at **1 read per collection** (up to 1,000 index entries per read) instead of downloading whole documents.
   - Runs lightweight single-field `COUNT(*)` queries for today's `12:00 AM → Now` activity on collections with known date/timestamp fields (`updatedAt`, `date`, `rawDate`, `time`).
   - Runs a **24-hour cached sample size audit** (`limit=2` docs per non-empty collection once per 24h) using Firestore's official storage calculation formula (`32B + documentNameBytes + fieldNames + fieldValues + indexOverhead`) to estimate exact MB stored against `1 GiB`.
   - **Never hides data provenance:** Clearly displays whether numbers come from `LIVE GCP TELEMETRY`, `LIVE FIRESTORE AUDIT + PACE MODEL`, `CROSS-APP BRIDGE`, or `SIMULATION`.
3. **Layer 3 — Zero-Cost Cross-App Telemetry Bridge (`sdk/gp-firebase-meter.js`):**
   - Lightweight optional client-side snippet for sibling apps (`Patient Tracker`, `Office Time Tracker`, `Delta Journal`, `Finance Tracker`) using `BroadcastChannel` + `localStorage` rolling 24h hourly buckets with **0 Firestore operations**.

### Rule 3: Self-Protection Safeguards (Quota Circuit Breaker)
- **IndexedDB Cache-First Boot (`FirebaseStatsDB`):** Instant `<50ms` initial paint from cached snapshot; default collection audit TTL = **15 minutes** (so repeated reloads consume `0` reads).
- **Single-Flight Deduplication:** Simultaneous refresh calls coalesce onto one in-flight promise.
- **Visibility-Aware Adaptive Polling:** Automatically pauses all network polling when `document.hidden === true` (e.g., background tabs overnight).
- **Hard Daily Self-Quota Circuit Breaker:** Tracks every read/write/delete and byte consumed by this app today (`00:00–24:00`) in IndexedDB/localStorage. Hard cap = **150 self-reads/day (0.30% of Spark daily limit)**, **0 writes**, **0 deletes**. When reached, Firestore REST queries lock automatically until midnight reset.

---

## 3. Live 24-Hour (12:00 AM → 12:00 AM) Time Engine & Projections

- **Default Window:** Current calendar day from `00:00:00` (12:00 AM) to `23:59:59` (12:00 AM Midnight) in the user's local timezone (`Asia/Kolkata` / browser local), segmented into **24 hourly buckets (`00`..`23`)**.
- **Cycle Switcher:** 1-click toggle between:
  - `Local 12AM–12AM (IST)` — intuitive midnight-to-midnight user clock
  - `Firebase Billing 12AM PT` — exact Google Spark daily quota reset boundary (`America/Los_Angeles`, i.e., `12:30 PM` / `1:30 PM IST`) with live dual-clock countdowns.
- **Midnight Auto-Rollover:** Ticker detects calendar day transition at `00:00:00`, archives the completed 24h summary into IndexedDB history (7-day comparison sparkline), resets daily counters to `0`, and triggers one clean audit.
- **Velocity & EOD Forecasting:**
  - `currentHourlyVelocity = usedToday / elapsedHours` (and recent 2-hour weighted velocity)
  - `projectedMidnightTotal = usedToday + (recentVelocity * remainingHoursUntilMidnight)`
  - `timeToExhaustion = remainingQuota / recentVelocity` (displays `"Safe (>24h)"` or exact `"Exhausts at HH:MM"` alert if burn rate threatens limit).

---

## 4. Single-Screen UI/UX Design Specification

- **Viewport Discipline:** Desktop (`>= 1024px`) fits cleanly inside `100dvh` (`overflow: hidden` shell with internal panel scrolling only where needed)—zero full-page vertical scrolling! Responsive grid adapts cleanly to tablets/mobile (`< 1024px`) without horizontal overflow.
- **Visual Aesthetic:** High-craft observability command center (inspired by Linear, Vercel Analytics, Datadog, and existing `GP_*` OLED dark mode + crisp light mode toggle), using tabular monospace numbers (`font-variant-numeric: tabular-nums`), crisp 1px borders, semantic status glows (Emerald `#10b981` Safe, Amber `#f59e0b` Watch, Rose `#f43f5e` Critical, Cyan `#06b6d4` Audit/Info), and zero external chart CDN dependencies (pure responsive interactive SVG).
- **Single-Screen Bento Zones:**
  1. **Command Top Bar:** Project badge (`physio-clinic-730a1`), Live 24h clock + Midnight reset countdown + PT quota reset pill, Telemetry Source badge, **Self-Meter Pill (`Self: X/150 reads · 0W · 0D`)**, Refresh button (with cooldown indicator), Auth/Config drawer button, Sim preset selector, Theme toggle.
  2. **5-Card Spark Quota Strip:** Reads (`50K`), Writes (`20K`), Deletes (`20K`), Storage (`1 GiB`), Egress/Streams (`10 GiB/mo` pace + active listeners & headroom verdict)—each with radial/progress bar, `%` used, remaining budget, `/hr` rate, EOD projection, and micro sparkline.
  3. **Primary Bento Split:**
     - **Left (~62%): 24-Hour Live Burn Chart (12 AM → 12 AM)** — Pure SVG interactive chart with metric selector (`All` | `Reads` | `Writes` | `Deletes` | `Egress`), hourly vertical bars, cumulative curve, dashed EOD midnight projection trajectory, Spark limit line, current-hour live beacon, and hover crosshair tooltip.
     - **Right (~38%): Ecosystem Breakdown Matrix** — Tabbed compact panel: `Apps (4)` (Patient Tracker, Office Tracker, Delta Journal, Finance Center with cold-open read impact & live doc counts), `Collections (14)` (live `COUNT(*)` table, estimated KB, today delta, risk tag), and `7-Day Trend` (local IndexedDB daily history).
  4. **Bottom Optimization & Telemetry Ledger Strip:**
     - **Quota Guard & Insights:** Real calculated impact warnings (e.g., total reads per cold open across all `onSnapshot` listeners, top heaviest collections, actionable caching tips) + Self-Audit efficiency metrics (cache hit %, TTL countdown).
     - **Live Poll & Event Ledger + Controls:** Compact scrolling event stream of every API request made (`time`, `endpoint`, `reads`, `bytes`, `cache hit/miss`) + Auto-refresh selector (`Manual / 5m / 15m / 30m`) + Export JSON diagnostics.
- **Non-Intrusive Setup / Auth Slide-Over Drawer:** Only opens on demand for configuring GCP Monitoring (Service Account JSON via WebCrypto, OAuth Token, or OAuth Client ID), toggling Cross-App Telemetry SDK copy snippet, or switching Firebase `projectId`/`apiKey`.

---

## 5. Comprehensive Testing & Verification Requirements

Act as a dedicated Full-Time QA & Test Automation Engineer:
1. **Deterministic Core Logic Unit Tests (`tests/test_runner.html` & PowerShell/browser verification):**
   - 24h local vs PT timezone bucket calculation (`00:00` → `23:59`, midnight rollover edge case at `23:59:59` → `00:00:00`).
   - EOD projection math, velocity clamping, exhaustion ETA formatting, and safe-zone threshold classification (`<65%` Safe, `65–84.9%` Watch, `>=85%` Critical).
   - Firestore storage byte estimation formula accuracy across string, integer, double, boolean, timestamp, array, and nested map fields.
   - Quota Circuit Breaker & Self-Meter enforcement: verify `canConsumeReads()` blocks Firestore requests once daily cap (`150`) is reached, verify TTL cache prevents redundant calls, and verify single-flight coalescing ensures N concurrent triggers yield exactly `1` network call.
   - Mocked Cloud Monitoring time-series parser (handling `read_ops_count`, `write_ops_count`, missing gaps, rate/delta alignment).
   - WebCrypto JWT helper validation (verifying RS256 header/claims structure & PEM PKCS#8 parsing with generated test key).
2. **Live Integration Smoke Check:**
   - Verify live `runAggregationQuery` against `physio-clinic-730a1` returns accurate document counts for all 14 collections within `< 20` reads total, and verify Self-Meter records exact read counts (`0` writes, `0` deletes).
3. **Browser UI/UX & Single-Screen Layout Audit:**
   - Render in headless/webview browser at desktop (`1440×900` and `1280×720`) and mobile (`390×844`): confirm zero horizontal overflow, zero vertical page overflow on desktop (`scrollHeight <= clientHeight + 2`), readable typography, interactive hover tooltips, tab switches, drawer open/close, simulation mode, theme switch, and zero console/runtime errors.

---

## 6. v2 Addendum: Local-First Resilience, Universal Dynamic Discovery & Proceeding Without Actual GCP Stats

### Why Static / Narrow Discovery Fails
Real developer workspaces mix Vanilla JS (`js/config.js`), React + Vite + TypeScript (`src/lib/firebase.ts` + `src/lib/constants.ts` such as `Spiti_Trip_Plan` / `GP_SPT_expenses`), Python scripts, and `firestore.rules` files (`match /<collection>/{docId}`). Any scanner restricted to `js/config.js` or `GP_*`-only filenames misses new projects, and stale Service Worker / `repoCache` entries mask newly added apps.

### Mandatory v2 Local-First & Dynamic Discovery Requirements
1. **Strict Local-First Boot & Offline Guarantee:**
   - Hydrate immediately (`<50ms`) from **IndexedDB (`FirebaseStatsCommandDB`) -> `localStorage` -> bundled local seed (`data/ecosystem-seed.json`) -> built-in config**, rendering a complete, interactive cockpit with **zero network dependency**.
   - Never hang on loading spinners or show blank zeroes when offline, when Firestore rules reject (`403`), or when GCP Cloud Monitoring credentials are not configured.
   - Use **Network-First with Offline Cache Fallback (`sw.js`)** for static app shell assets so updates apply immediately online while remaining 100% functional offline.
2. **Universal Zero-Firestore-Cost Project & Collection Discovery (`4` Channels):**
   - **Channel A — Local Workspace API (`/api/discover-ecosystem` in `serve.ps1`):** Recursively scans sibling folders across `*.js, *.ts, *.jsx, *.tsx, *.py, *.html, *.rules` (excluding `.git`, `node_modules`, `dist`, `vendor`), combining all files per project to pair `projectId` with `GP_*` names, `COLLECTION_NAME`, `collection(db, "...")`, and `firestore.rules` `match /.../` rules.
   - **Channel B — Browser File System Access API (`showDirectoryPicker()`):** Lets hosted (`github.io` / `vercel.app`) or offline sessions pick the parent workspace directory directly in-browser with zero backend.
   - **Channel C — Scanner-Versioned GitHub Repo Scanner (`api.github.com` + `raw.githubusercontent.com`):** Matches `firebase`, `constants`, `config`, `db`, `firestore.rules`, and `src/**` files across configured GitHub owners (`gaurav-m-patil`, `gauravpatil1506`), busting old `repoCache` entries automatically whenever `SCANNER_VERSION` increments.
   - **Channel D — Official Firestore `:listCollectionIds` & Custom Registry:** Discovers server root collections via OAuth2 (`0` document reads) plus 1-click manual `+ Add Collection` persisted locally in `localStorage`/IndexedDB.
3. **Proceeding Without Actual Cloud Billing Stats (Local-First Capacity & Pace Modeling):**
   - When Google Cloud Monitoring is not connected, clearly separate measured telemetry (`LIVE DOC COUNTS` + `SELF-METER` + `CROSS-APP BRIDGE`) from modeled consumption (`LOCAL PACE & CAPACITY MODEL`).
   - Provide **Interactive Local Workload Modeler controls** (e.g., `Opens / App / Day` multiplier and `Writes / Day` estimator) persisted locally so the user can stress-test Spark Free-Tier runway (`50K reads`, `20K writes`, `1 GiB storage`) immediately using real project schemas and live/cached doc counts—even without live GCP billing metrics.
4. **Incremental Audit Efficiency:**
   - When a new collection is discovered while the 15-minute TTL cache is warm, query **only the newly discovered collection(s)** (`1–2` reads) and merge into IndexedDB cache rather than re-auditing every existing collection.

