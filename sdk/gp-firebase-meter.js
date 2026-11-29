/**
 * GP Firebase Zero-Cost Telemetry Bridge SDK (Optional Drop-In for Sibling Apps)
 * Include <script src="..."></script> in Patient Tracker, Office Time Tracker,
 * Delta Journal, or Finance Tracker to stream live 0-Firestore-cost read/write/delete
 * counters into Firebase_Statistics via BroadcastChannel + localStorage.
 */
(function (root) {
  "use strict";

  const STORAGE_KEY = "gp_firebase_meter_24h_v1";
  const CHANNEL_NAME = "gp_firebase_telemetry_v1";
  const MAX_BUFFER_EVENTS = 1500;

  let channel = null;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(CHANNEL_NAME);
    }
  } catch (e) {}

  function emit(appId, { reads = 0, writes = 0, deletes = 0, bytes = 0, op = "sdk" } = {}) {
    const event = {
      appId: String(appId || "unknown"),
      ts: Date.now(),
      reads: Math.max(0, Number(reads) || 0),
      writes: Math.max(0, Number(writes) || 0),
      deletes: Math.max(0, Number(deletes) || 0),
      bytes: Math.max(0, Number(bytes) || 0),
      op: String(op || "sdk")
    };

    try {
      if (channel) channel.postMessage({ type: "GP_FB_OP", payload: event });
    } catch (e) {}

    try {
      const now = Date.now();
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const minTs = startOfDay.getTime();
      const raw = localStorage.getItem(STORAGE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const pruned = Array.isArray(list) ? list.filter((e) => (e.ts || 0) >= minTs) : [];
      pruned.push(event);
      if (pruned.length > MAX_BUFFER_EVENTS) {
        pruned.splice(0, pruned.length - MAX_BUFFER_EVENTS);
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(pruned));
    } catch (e) {}

    return event;
  }

  root.GPFirebaseMeter = { emit };
})(typeof window !== "undefined" ? window : globalThis);
