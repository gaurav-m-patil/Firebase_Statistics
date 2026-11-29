# Firebase Spark Quota Command Center (`physio-clinic-730a1`)

Single-page, single-screen dashboard monitoring live 24-hour (`12:00 AM → 12:00 AM`) Firebase Spark Free-Tier consumption across all shared `GP_*` applications without consuming Firebase limits.

## Monitored Ecosystem Apps
- **Patient Tracker:** `GP_PT_visits`, `GP_PT_patients`, `clinic_meta`
- **Office Time Tracker:** `GP_OFC_attendance_v2`, `GP_OFC_users`, `GP_OFC_active_shifts`, `GP_OFC_monthly_summaries`, `GP_OFC_attendance_logs`
- **Delta Trading Journal & Sentinel:** `GP_DTJ_trades`, `GP_DTJ_daily_metrics`, `GP_DTJ_signal_trades`, `GP_DTJ_tags`, `GP_DTJ_settings`
- **Financial Command Center:** `GP_FCC_finance`

## Zero-Waste Guarantees
- **0 `onSnapshot` listeners**, **0 writes**, **0 deletes** from this dashboard.
- **GCP Cloud Monitoring mode:** Exact 24h project-wide Reads/Writes/Deletes/Storage directly in-browser via WebCrypto `RS256` Service Account JWT or Bearer token (`0` Firestore reads).
- **Zero-config Audit mode:** Uses Firestore REST `:runAggregationQuery` (`COUNT(*)`, ~1 read/collection) cached for 15 minutes in IndexedDB (`FirebaseStatsCommandDB`) with a hard `150` reads/day circuit breaker (`0.30%` of Spark limit).

## Local Run & Tests
```powershell
powershell -ExecutionPolicy Bypass -File .\serve.ps1 -Port 8095
```
- App: `http://localhost:8095/index.html`
- Automated QA Suite: `http://localhost:8095/tests/test_runner.html`
