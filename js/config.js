/**
 * Firebase Statistics Command Center - Core Configuration
 * Shared Spark Free-Tier Project: physio-clinic-730a1
 * Zero-Waste Architecture: No Firestore onSnapshot listeners, 0 writes, 0 deletes.
 */
window.FBStatsConfig = {
  APP_NAME: "Firebase Spark Quota Command Center",
  APP_VERSION: "1.0.0",

  // Shared Firebase Spark Free-Tier Project (from sibling GP_* apps)
  FIREBASE_CONFIG: {
    apiKey: (function () {
      return atob("QUl6YVN5RGRwcUFIRlJCQWliN3dYRmczZmcySUNrWFVFZTlIV184");
    })(),
    authDomain: "physio-clinic-730a1.firebaseapp.com",
    projectId: "physio-clinic-730a1",
    storageBucket: "physio-clinic-730a1.firebasestorage.app",
    messagingSenderId: "62153353894",
    appId: "1:62153353894:web:c4947660badbbb23d66267",
    measurementId: "G-HJV7MLKWCK"
  },

  // Official Firebase Spark Free-Tier Daily / Cumulative Quotas
  SPARK_LIMITS: {
    READS_DAILY: 50000,
    WRITES_DAILY: 20000,
    DELETES_DAILY: 20000,
    STORAGE_BYTES: 1024 * 1024 * 1024, // 1 GiB
    EGRESS_MONTHLY_BYTES: 10 * 1024 * 1024 * 1024, // 10 GiB/month
    EGRESS_DAILY_PACE_BYTES: Math.round((10 * 1024 * 1024 * 1024) / 30), // ~341.3 MiB/day safe pace
    ACTIVE_CONNECTIONS_ADVISORY: 100 // RTDB hard cap / listener concurrency advisory
  },

  // Alert Thresholds (% of Spark Free Limit)
  THRESHOLDS: {
    WATCH_PCT: 65,
    CRITICAL_PCT: 85
  },

  // Strict Self-Protection Guardrails (this monitoring app's own maximum daily footprint)
  SELF_GUARD: {
    MAX_SELF_READS_PER_DAY: 150, // Hard cap: 0.30% of 50,000 daily reads
    MAX_SELF_WRITES_PER_DAY: 0,  // Strictly read-only: 0 writes
    MAX_SELF_DELETES_PER_DAY: 0, // Strictly read-only: 0 deletes
    AUDIT_CACHE_TTL_MS: 15 * 60 * 1000, // 15 min cache for COUNT(*) audits
    STORAGE_SAMPLE_TTL_MS: 24 * 60 * 60 * 1000, // 24 hour cache for doc byte sampling
    MANUAL_COOLDOWN_MS: 10 * 1000, // 10s debounce on manual refresh
    DEFAULT_POLL_INTERVAL_MS: 0 // Default 0 (manual / event-driven) to guarantee 0 background waste
  },

  // Known Ecosystem Applications sharing physio-clinic-730a1
  ECOSYSTEM_APPS: [
    {
      id: "patient-tracker",
      name: "Patient Tracker",
      shortName: "Physio Clinic",
      color: "#10b981",
      syncPattern: "onSnapshot + REST (pageSize=300)",
      estimatedColdOpensPerDay: 8,
      notes: "Full collection listener on GP_PT_visits + REST pagination fallback"
    },
    {
      id: "office-time-tracker",
      name: "Office Time Tracker",
      shortName: "Office Shifts",
      color: "#6366f1",
      syncPattern: "onSnapshot + syncWithCloud() + shift doc",
      estimatedColdOpensPerDay: 6,
      notes: "Listens on GP_OFC_attendance_v2 + active shift doc listener"
    },
    {
      id: "delta-trading-journal",
      name: "Delta Trading Journal & Sentinel",
      shortName: "Delta Journal",
      color: "#f59e0b",
      syncPattern: "GitHub Actions REST batch + browser fetch",
      estimatedColdOpensPerDay: 12,
      notes: "24/7 Cloud Sentinel writes signals; daily_sync commits last 4d trades"
    },
    {
      id: "finance-tracker",
      name: "Financial Command Center",
      shortName: "Finance Hub",
      color: "#06b6d4",
      syncPattern: "Unified onSnapshot (includeMetadataChanges)",
      estimatedColdOpensPerDay: 5,
      notes: "Single unified collection GP_FCC_finance with multi-tab persistence"
    },
    {
      id: "duty-roster-traffic",
      name: "Traffic Duty Roster",
      shortName: "Duty Roster",
      color: "#ec4899",
      syncPattern: "Single-Collection Targeted Docs (<= 4 reads/open)",
      estimatedColdOpensPerDay: 8,
      notes: "GP_TDR_roster single-collection architecture with in-memory & LS cache"
    },
    {
      id: "spiti-trip-plan",
      name: "Spiti Trip Ledger",
      shortName: "Spiti Trip",
      color: "#38bdf8",
      syncPattern: "onSnapshot persistentLocalCache (GP_SPT_expenses)",
      estimatedColdOpensPerDay: 6,
      notes: "Local-first React/Vite PWA syncing GP_SPT_expenses across trip members"
    }
  ],

  // GitHub Owners for zero-cost dynamic ecosystem discovery
  DISCOVERY_GITHUB_OWNERS: ["gaurav-m-patil", "gauravpatil1506"],

  // Complete Collection Registry across all sibling apps
  COLLECTIONS: [
    {
      id: "GP_PT_visits",
      appId: "patient-tracker",
      label: "Clinical Visits",
      dateField: "date",
      dateType: "ymd",
      listenerHeavy: true
    },
    {
      id: "GP_PT_patients",
      appId: "patient-tracker",
      label: "Patient Profiles",
      dateField: "updatedAt",
      dateType: "iso",
      listenerHeavy: false
    },
    {
      id: "clinic_meta",
      appId: "patient-tracker",
      label: "Clinic Security Meta",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_OFC_attendance_v2",
      appId: "office-time-tracker",
      label: "Attendance Logs v2",
      dateField: "date",
      dateType: "ymd",
      listenerHeavy: true
    },
    {
      id: "GP_OFC_users",
      appId: "office-time-tracker",
      label: "Office Users",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_OFC_active_shifts",
      appId: "office-time-tracker",
      label: "Active Shift States",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_OFC_monthly_summaries",
      appId: "office-time-tracker",
      label: "Monthly Summaries",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_OFC_attendance_logs",
      appId: "office-time-tracker",
      label: "Legacy Attendance Logs",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_DTJ_trades",
      appId: "delta-trading-journal",
      label: "Closed Option Trades",
      dateField: "rawDate",
      dateType: "ymd",
      listenerHeavy: true
    },
    {
      id: "GP_DTJ_daily_metrics",
      appId: "delta-trading-journal",
      label: "Daily PnL Metrics",
      dateField: "dateKey",
      dateType: "ymd",
      listenerHeavy: false
    },
    {
      id: "GP_DTJ_signal_trades",
      appId: "delta-trading-journal",
      label: "Cloud Sentinel Signals",
      dateField: "time",
      dateType: "epoch_sec",
      listenerHeavy: true
    },
    {
      id: "GP_DTJ_tags",
      appId: "delta-trading-journal",
      label: "SMC Strategy Tags",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_DTJ_settings",
      appId: "delta-trading-journal",
      label: "Journal & Bot Settings",
      dateField: null,
      dateType: null,
      listenerHeavy: false
    },
    {
      id: "GP_FCC_finance",
      appId: "finance-tracker",
      label: "Unified Finance Ledger",
      dateField: "updatedAt",
      dateType: "iso",
      listenerHeavy: true
    },
    {
      id: "GP_TDR_roster",
      appId: "duty-roster-traffic",
      label: "Traffic Duty Roster",
      dateField: "updatedAt",
      dateType: "iso",
      listenerHeavy: false
    },
    {
      id: "GP_SPT_expenses",
      appId: "spiti-trip-plan",
      label: "Spiti Trip Expenses & Pool",
      dateField: "updatedAt",
      dateType: "iso",
      listenerHeavy: true
    }
  ],

  STORAGE_KEYS: {
    THEME: "fbstats_theme",
    CYCLE_MODE: "fbstats_cycle_mode", // 'local' | 'pt'
    POLL_INTERVAL: "fbstats_poll_interval_ms",
    FIREBASE_OVERRIDE: "fbstats_firebase_override",
    GCP_AUTH: "fbstats_gcp_auth_cfg",
    CUSTOM_REGISTRY: "fbstats_custom_registry_v1",
    GITHUB_OWNERS: "fbstats_github_owners_v1",
    WORKLOAD_SETTINGS: "fbstats_workload_model_v1",
    BRIDGE_BUFFER: "gp_firebase_meter_24h_v1",
    SELF_BUDGET_PREFIX: "fbstats_self_budget_"
  },

  BROADCAST_CHANNEL: "gp_firebase_telemetry_v1"
};
