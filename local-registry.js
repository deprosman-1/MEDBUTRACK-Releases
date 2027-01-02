/**
 * MEDBUTRACK — Dual-Channel Privacy Engine
 *
 * 1. Protected On-Device IndexedDB Registry (`hospital_patient_registry_v1` -> `local_patients`)
 *    - Strictly isolated from Cache Storage, localStorage UI flags, and WebView HTTP caches.
 *    - Requests persistent storage via navigator.storage.persist() on startup.
 *    - Non-destructive schema versioning via onupgradeneeded.
 *    - NEVER calls indexedDB.deleteDatabase() or clears object stores.
 *
 * 2. Automatic Internal Wi-Fi Sync (Peer-to-Peer WebRTC DataChannel + BroadcastChannel fallback)
 *    - Syncs & merges { hospital_id_number, full_name, phone_number, updated_at } by latest updated_at.
 *    - Broadcasts throttled (150ms) live kiosk typing state strictly over local network / P2P
 *      (NEVER sent to Supabase Cloud; auto-cleared on submit or after 30s of inactivity).
 *
 * 3. Daily Archive Backup
 *    - Non-destructive JSON Export / Import helpers merging by latest updated_at.
 *
 * 4. Name-Free Supabase Realtime Department Queue Helper
 *    - Subscribes to attendance_logs INSERT/UPDATE (filtered by department) and resolves
 *      hospital_id_number locally against IndexedDB so patient names never leave hospital devices.
 */
(function () {
  "use strict";

  var DB_NAME = "hospital_patient_registry_v1";
  var DB_VERSION = 1;
  var STORE_NAME = "local_patients";
  var SIGNAL_CHANNEL_NAME = "medbutrack_lan_p2p_v1";
  var TYPING_THROTTLE_MS = 150;
  var TYPING_INACTIVITY_MS = 30000;
  var DEVICE_ID_KEY = "medbutrack_lan_device_id";

  var dbPromise = null;
  var memoryCache = {}; // hospital_id_number -> record (fast synchronous name lookup mirror)
  var isPersisted = null;
  var listeners = {
    patientsChanged: [],
    typingChanged: [],
    peerStatusChanged: [],
    queueLogsChanged: []
  };

  var deviceId = loadOrCreateDeviceId();
  var peers = {}; // peerId -> { pc, dc, state, lastSeen }
  var signalChannel = null;
  var typingStateByKey = {}; // key -> { deviceId, department, fullName, hospitalIdNumber, phoneNumber, activeField, updatedAt }
  var typingExpiryTimer = null;
  var lastTypingEmitMs = 0;
  var pendingTypingPayload = null;
  var pendingTypingTimer = null;

  var queueWs = null;
  var queueWsRef = 1;
  var queueWsHeartbeat = null;
  var queueLogsById = {};
  var activeQueueDept = "";
  var initialized = false;

  function loadOrCreateDeviceId() {
    try {
      var existing = localStorage.getItem(DEVICE_ID_KEY);
      if (existing && existing.length > 4) return existing;
      var generated = "dev-" + Math.random().toString(36).slice(2, 10) + "-" + Date.now().toString(36);
      localStorage.setItem(DEVICE_ID_KEY, generated);
      return generated;
    } catch (_) {
      return "dev-" + Math.random().toString(36).slice(2, 10);
    }
  }

  function normalizeHospitalId(raw) {
    return String(raw || "").trim().toUpperCase();
  }

  function normalizeRecord(input) {
    if (!input || typeof input !== "object") return null;
    var hid = normalizeHospitalId(input.hospital_id_number || input.hospitalIdNumber || input.id);
    if (!hid) return null;
    var updatedAt = Number(input.updated_at || input.updatedAt || Date.now());
    if (!isFinite(updatedAt) || updatedAt <= 0) updatedAt = Date.now();
    return {
      hospital_id_number: hid,
      full_name: String(input.full_name != null ? input.full_name : (input.fullName != null ? input.fullName : (input.patientName || ""))).trim(),
      phone_number: String(input.phone_number != null ? input.phone_number : (input.phoneNumber != null ? input.phoneNumber : "")).trim(),
      updated_at: updatedAt
    };
  }

  function emit(eventName, payload) {
    var list = listeners[eventName];
    if (!list || !list.length) return;
    list.forEach(function (fn) {
      try { fn(payload); } catch (_) {}
    });
  }

  function on(eventName, fn) {
    if (!listeners[eventName] || typeof fn !== "function") return function () {};
    listeners[eventName].push(fn);
    return function () {
      listeners[eventName] = listeners[eventName].filter(function (item) { return item !== fn; });
    };
  }

  /**
   * Opens the strictly isolated IndexedDB database (`hospital_patient_registry_v1`).
   * Schema upgrades are strictly additive/non-destructive.
   */
  function openDb() {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === "undefined") return Promise.resolve(null);

    dbPromise = new Promise(function (resolve) {
      try {
        var req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (event) {
          var db = event.target.result;
          var tx = event.target.transaction;
          var store;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            store = db.createObjectStore(STORE_NAME, { keyPath: "hospital_id_number" });
          } else {
            store = tx.objectStore(STORE_NAME);
          }
          if (store && !store.indexNames.contains("updated_at")) {
            store.createIndex("updated_at", "updated_at", { unique: false });
          }
          if (store && !store.indexNames.contains("full_name")) {
            store.createIndex("full_name", "full_name", { unique: false });
          }
        };
        req.onsuccess = function (event) {
          var db = event.target.result;
          db.onversionchange = function () {
            try { db.close(); } catch (_) {}
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = function () { resolve(null); };
        req.onblocked = function () { resolve(null); };
      } catch (_) {
        resolve(null);
      }
    });
    return dbPromise;
  }

  function requestPersistentStorage() {
    try {
      if (typeof navigator !== "undefined" && navigator.storage && typeof navigator.storage.persist === "function") {
        return navigator.storage.persist().then(function (granted) {
          isPersisted = Boolean(granted);
          return isPersisted;
        }).catch(function () {
          isPersisted = false;
          return false;
        });
      }
    } catch (_) {}
    return Promise.resolve(false);
  }

  function getAllPatients() {
    return openDb().then(function (db) {
      if (!db) {
        return Object.keys(memoryCache).map(function (k) { return memoryCache[k]; });
      }
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(STORE_NAME, "readonly");
          var store = tx.objectStore(STORE_NAME);
          var req = store.getAll();
          req.onsuccess = function () {
            var rows = Array.isArray(req.result) ? req.result : [];
            rows.forEach(function (r) {
              var n = normalizeRecord(r);
              if (n) memoryCache[n.hospital_id_number] = n;
            });
            resolve(rows);
          };
          req.onerror = function () {
            resolve(Object.keys(memoryCache).map(function (k) { return memoryCache[k]; }));
          };
        } catch (_) {
          resolve(Object.keys(memoryCache).map(function (k) { return memoryCache[k]; }));
        }
      });
    });
  }

  function getPatientByHospitalId(rawHid) {
    var hid = normalizeHospitalId(rawHid);
    if (!hid) return Promise.resolve(null);
    if (memoryCache[hid]) return Promise.resolve(memoryCache[hid]);
    return openDb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(STORE_NAME, "readonly");
          var req = tx.objectStore(STORE_NAME).get(hid);
          req.onsuccess = function () {
            var rec = normalizeRecord(req.result);
            if (rec) memoryCache[hid] = rec;
            resolve(rec);
          };
          req.onerror = function () { resolve(null); };
        } catch (_) {
          resolve(null);
        }
      });
    });
  }

  function resolvePatientNameSync(rawHid, fallback) {
    var hid = normalizeHospitalId(rawHid);
    if (hid && memoryCache[hid] && memoryCache[hid].full_name) {
      return memoryCache[hid].full_name;
    }
    return fallback || (hid ? ("ID: " + hid) : "Unknown Patient");
  }

  /**
   * Non-destructive merge by latest `updated_at`.
   * Returns Promise<{ updated: Array, count: number }>.
   */
  function mergeRecords(records, opts) {
    var options = opts || {};
    var normalized = (Array.isArray(records) ? records : [records])
      .map(normalizeRecord)
      .filter(Boolean);
    if (!normalized.length) return Promise.resolve({ updated: [], count: 0 });

    return openDb().then(function (db) {
      var changed = [];
      if (!db) {
        normalized.forEach(function (rec) {
          var existing = memoryCache[rec.hospital_id_number];
          if (!existing || rec.updated_at >= existing.updated_at) {
            // Preserve non-empty name/phone if incoming record omits them at identical timestamp
            var merged = {
              hospital_id_number: rec.hospital_id_number,
              full_name: rec.full_name || (existing ? existing.full_name : ""),
              phone_number: rec.phone_number || (existing ? existing.phone_number : ""),
              updated_at: rec.updated_at
            };
            if (!existing ||
                merged.updated_at > existing.updated_at ||
                merged.full_name !== existing.full_name ||
                merged.phone_number !== existing.phone_number) {
              memoryCache[merged.hospital_id_number] = merged;
              changed.push(merged);
            }
          }
        });
        if (changed.length) {
          emit("patientsChanged", { count: Object.keys(memoryCache).length, updated: changed });
          if (!options.silentBroadcast) broadcastPatients(changed);
        }
        return { updated: changed, count: Object.keys(memoryCache).length };
      }

      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(STORE_NAME, "readwrite");
          var store = tx.objectStore(STORE_NAME);
          var pending = normalized.length;

          normalized.forEach(function (rec) {
            var getReq = store.get(rec.hospital_id_number);
            getReq.onsuccess = function () {
              var existing = normalizeRecord(getReq.result);
              if (!existing || rec.updated_at >= existing.updated_at) {
                var merged = {
                  hospital_id_number: rec.hospital_id_number,
                  full_name: rec.full_name || (existing ? existing.full_name : ""),
                  phone_number: rec.phone_number || (existing ? existing.phone_number : ""),
                  updated_at: rec.updated_at
                };
                var isDiff = !existing ||
                  merged.updated_at > existing.updated_at ||
                  merged.full_name !== existing.full_name ||
                  merged.phone_number !== existing.phone_number;
                if (isDiff) {
                  memoryCache[merged.hospital_id_number] = merged;
                  changed.push(merged);
                  try { store.put(merged); } catch (_) {}
                }
              }
              pending--;
              if (pending === 0) { /* finalized in tx.oncomplete */ }
            };
            getReq.onerror = function () {
              pending--;
            };
          });

          tx.oncomplete = function () {
            if (changed.length) {
              emit("patientsChanged", { count: Object.keys(memoryCache).length, updated: changed });
              if (!options.silentBroadcast) broadcastPatients(changed);
            }
            resolve({ updated: changed, count: Object.keys(memoryCache).length });
          };
          tx.onerror = function () {
            resolve({ updated: changed, count: Object.keys(memoryCache).length });
          };
        } catch (_) {
          resolve({ updated: [], count: Object.keys(memoryCache).length });
        }
      });
    });
  }

  function upsertPatient(patient) {
    return mergeRecords([patient], { silentBroadcast: false });
  }

  /**
   * Local-only search against IndexedDB mirror (never leaves the device / hospital LAN).
   */
  function searchPatientsLocal(query, limit) {
    var q = String(query || "").trim().toLowerCase();
    var maxItems = Number(limit || 25);
    return getAllPatients().then(function (rows) {
      var list = rows;
      if (q) {
        list = rows.filter(function (r) {
          return String(r.full_name || "").toLowerCase().indexOf(q) !== -1 ||
            String(r.hospital_id_number || "").toLowerCase().indexOf(q) !== -1 ||
            String(r.phone_number || "").toLowerCase().indexOf(q) !== -1;
        });
      }
      list.sort(function (a, b) {
        return Number(b.updated_at || 0) - Number(a.updated_at || 0);
      });
      return list.slice(0, maxItems);
    });
  }

  /**
   * Exports all local_patients records as a downloadable JSON backup string/object.
   */
  function exportBackupJson() {
    return getAllPatients().then(function (rows) {
      var payload = {
        schema: "hospital_patient_registry_v1",
        version: DB_VERSION,
        exported_at: new Date().toISOString(),
        device_id: deviceId,
        record_count: rows.length,
        local_patients: rows
      };
      return JSON.stringify(payload, null, 2);
    });
  }

  /**
   * Imports a JSON backup non-destructively (merges by latest updated_at; never clears existing records).
   */
  function importBackupJson(jsonText) {
    try {
      var parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
      var list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed && parsed.local_patients) ? parsed.local_patients : []);
      if (!list.length) {
        return Promise.resolve({ imported: 0, total: Object.keys(memoryCache).length, error: "No patient records found in backup JSON." });
      }
      return mergeRecords(list, { silentBroadcast: false }).then(function (res) {
        return { imported: res.updated.length, total: res.count, error: null };
      });
    } catch (e) {
      return Promise.resolve({ imported: 0, total: Object.keys(memoryCache).length, error: (e && e.message) || "Invalid JSON backup file." });
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Wi-Fi Sync: WebRTC DataChannel + BroadcastChannel Fallback
  // ---------------------------------------------------------------------------
  function sendSignalMessage(msg) {
    if (!signalChannel) return;
    try {
      signalChannel.postMessage(Object.assign({ from: deviceId, ts: Date.now() }, msg));
    } catch (_) {}
  }

  function broadcastDataPayload(payload) {
    var raw = JSON.stringify(Object.assign({ from: deviceId, ts: Date.now() }, payload));
    // 1. Send over open WebRTC DataChannels (direct LAN P2P)
    Object.keys(peers).forEach(function (pid) {
      var p = peers[pid];
      if (p && p.dc && p.dc.readyState === "open") {
        try { p.dc.send(raw); } catch (_) {}
      }
    });
    // 2. Always mirror on same-origin BroadcastChannel (zero-config multi-tab/window sync)
    sendSignalMessage({ type: "lan_data", body: payload });
  }

  function broadcastPatients(records) {
    if (!Array.isArray(records) || !records.length) return;
    broadcastDataPayload({ kind: "patient_sync", records: records });
  }

  function requestFullSyncFromPeers() {
    broadcastDataPayload({ kind: "sync_request" });
  }

  function sendFullSnapshotToPeer(peerId) {
    var list = Object.keys(memoryCache).map(function (k) { return memoryCache[k]; });
    if (!list.length) return;
    var msg = JSON.stringify({ from: deviceId, ts: Date.now(), kind: "patient_sync", records: list });
    var peer = peerId && peers[peerId];
    if (peer && peer.dc && peer.dc.readyState === "open") {
      try { peer.dc.send(msg); } catch (_) {}
    } else {
      broadcastDataPayload({ kind: "patient_sync", records: list });
    }
  }

  function handleIncomingLanData(data, fromPeerId) {
    if (!data || typeof data !== "object") return;
    if (data.from === deviceId) return;
    var kind = data.kind;
    if (kind === "patient_sync" && Array.isArray(data.records)) {
      mergeRecords(data.records, { silentBroadcast: true });
    } else if (kind === "sync_request") {
      sendFullSnapshotToPeer(fromPeerId);
    } else if (kind === "kiosk_typing") {
      applyIncomingTypingEvent(data);
    }
  }

  function ensurePeerConnection(peerId, isInitiator) {
    if (typeof RTCPeerConnection === "undefined") return null;
    if (peers[peerId] && peers[peerId].pc) return peers[peerId];
    try {
      // Local LAN host candidates first (no external servers required on hospital Wi-Fi)
      var pc = new RTCPeerConnection({ iceServers: [] });
      var entry = { pc: pc, dc: null, state: "connecting", lastSeen: Date.now() };
      peers[peerId] = entry;

      function attachDataChannel(dc) {
        entry.dc = dc;
        dc.onopen = function () {
          entry.state = "connected";
          entry.lastSeen = Date.now();
          emit("peerStatusChanged", getStatus());
          sendFullSnapshotToPeer(peerId);
        };
        dc.onclose = function () {
          entry.state = "closed";
          emit("peerStatusChanged", getStatus());
        };
        dc.onmessage = function (evt) {
          try {
            var parsed = JSON.parse(evt.data);
            entry.lastSeen = Date.now();
            handleIncomingLanData(parsed, peerId);
          } catch (_) {}
        };
      }

      pc.onicecandidate = function (evt) {
        if (evt.candidate) {
          sendSignalMessage({ type: "rtc_ice", to: peerId, candidate: evt.candidate });
        }
      };

      pc.onconnectionstatechange = function () {
        entry.state = pc.connectionState || entry.state;
        if (entry.state === "failed" || entry.state === "closed" || entry.state === "disconnected") {
          delete peers[peerId];
        }
        emit("peerStatusChanged", getStatus());
      };

      if (isInitiator) {
        attachDataChannel(pc.createDataChannel("medbutrack-local-sync"));
        pc.createOffer()
          .then(function (offer) { return pc.setLocalDescription(offer); })
          .then(function () {
            sendSignalMessage({ type: "rtc_offer", to: peerId, sdp: pc.localDescription });
          })
          .catch(function () {});
      } else {
        pc.ondatachannel = function (evt) {
          attachDataChannel(evt.channel);
        };
      }
      return entry;
    } catch (_) {
      return null;
    }
  }

  function initLanSignaling() {
    if (typeof BroadcastChannel === "undefined") return;
    try {
      signalChannel = new BroadcastChannel(SIGNAL_CHANNEL_NAME);
      signalChannel.onmessage = function (evt) {
        var msg = evt && evt.data;
        if (!msg || msg.from === deviceId) return;
        var peerId = msg.from;
        if (msg.type === "lan_data" && msg.body) {
          handleIncomingLanData(Object.assign({ from: peerId }, msg.body), peerId);
        } else if (msg.type === "peer_hello") {
          if (deviceId < peerId) {
            ensurePeerConnection(peerId, true);
          }
        } else if (msg.type === "rtc_offer" && msg.to === deviceId && msg.sdp) {
          var p = ensurePeerConnection(peerId, false);
          if (p && p.pc) {
            p.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp))
              .then(function () { return p.pc.createAnswer(); })
              .then(function (answer) { return p.pc.setLocalDescription(answer); })
              .then(function () {
                sendSignalMessage({ type: "rtc_answer", to: peerId, sdp: p.pc.localDescription });
              })
              .catch(function () {});
          }
        } else if (msg.type === "rtc_answer" && msg.to === deviceId && msg.sdp) {
          var pAns = peers[peerId];
          if (pAns && pAns.pc && pAns.pc.signalingState !== "stable") {
            pAns.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp)).catch(function () {});
          }
        } else if (msg.type === "rtc_ice" && msg.to === deviceId && msg.candidate) {
          var pIce = peers[peerId];
          if (pIce && pIce.pc) {
            pIce.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(function () {});
          }
        }
      };
      sendSignalMessage({ type: "peer_hello" });
      requestFullSyncFromPeers();
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Live Kiosk Typing Feed (150ms throttled, local Wi-Fi only, 30s auto-expire)
  // ---------------------------------------------------------------------------
  function pruneExpiredTyping() {
    var now = Date.now();
    var removed = false;
    Object.keys(typingStateByKey).forEach(function (k) {
      if (now - Number(typingStateByKey[k].updatedAt || 0) >= TYPING_INACTIVITY_MS) {
        delete typingStateByKey[k];
        removed = true;
      }
    });
    if (removed) emit("typingChanged", getLiveKioskActivities());
  }

  function applyIncomingTypingEvent(evt) {
    var sender = String(evt.deviceId || evt.from || "kiosk");
    var dept = String(evt.department || "LOBBY");
    var slot = String(evt.serialNumber != null ? evt.serialNumber : "");
    var key = sender + "|" + dept + "|" + slot;
    var active = Boolean(evt.active) && (
      String(evt.fullName || "").trim().length > 0 ||
      String(evt.hospitalIdNumber || "").trim().length > 0 ||
      String(evt.phoneNumber || "").trim().length > 0
    );
    if (!active) {
      if (typingStateByKey[key]) {
        delete typingStateByKey[key];
        emit("typingChanged", getLiveKioskActivities());
      }
      return;
    }
    typingStateByKey[key] = {
      key: key,
      deviceId: sender,
      department: dept,
      serialNumber: Number(evt.serialNumber || 0),
      fullName: String(evt.fullName || ""),
      hospitalIdNumber: String(evt.hospitalIdNumber || ""),
      phoneNumber: String(evt.phoneNumber || ""),
      activeField: String(evt.activeField || "NAME"),
      updatedAt: Date.now()
    };
    emit("typingChanged", getLiveKioskActivities());
  }

  function flushPendingTyping() {
    if (!pendingTypingPayload) return;
    var payload = pendingTypingPayload;
    pendingTypingPayload = null;
    lastTypingEmitMs = Date.now();
    applyIncomingTypingEvent(payload);
    broadcastDataPayload(Object.assign({ kind: "kiosk_typing" }, payload));
  }

  function broadcastTyping(stateObj) {
    var payload = {
      deviceId: deviceId,
      department: String((stateObj && stateObj.department) || "LOBBY"),
      serialNumber: Number((stateObj && stateObj.serialNumber) || 0),
      fullName: String((stateObj && stateObj.fullName) || ""),
      hospitalIdNumber: String((stateObj && stateObj.hospitalIdNumber) || ""),
      phoneNumber: String((stateObj && stateObj.phoneNumber) || ""),
      activeField: String((stateObj && stateObj.activeField) || "NAME"),
      active: Boolean(stateObj && stateObj.active)
    };
    // Immediate clear on submit/cancel
    if (!payload.active) {
      pendingTypingPayload = null;
      if (pendingTypingTimer) {
        clearTimeout(pendingTypingTimer);
        pendingTypingTimer = null;
      }
      applyIncomingTypingEvent(payload);
      broadcastDataPayload(Object.assign({ kind: "kiosk_typing" }, payload));
      return;
    }
    var now = Date.now();
    pendingTypingPayload = payload;
    if (now - lastTypingEmitMs >= TYPING_THROTTLE_MS) {
      if (pendingTypingTimer) {
        clearTimeout(pendingTypingTimer);
        pendingTypingTimer = null;
      }
      flushPendingTyping();
    } else if (!pendingTypingTimer) {
      pendingTypingTimer = setTimeout(function () {
        pendingTypingTimer = null;
        flushPendingTyping();
      }, TYPING_THROTTLE_MS - (now - lastTypingEmitMs));
    }
  }

  function clearTyping(department, serialNumber) {
    broadcastTyping({
      department: department || "LOBBY",
      serialNumber: Number(serialNumber || 0),
      fullName: "",
      hospitalIdNumber: "",
      phoneNumber: "",
      active: false
    });
  }

  function getLiveKioskActivities() {
    var now = Date.now();
    return Object.keys(typingStateByKey)
      .map(function (k) { return typingStateByKey[k]; })
      .filter(function (item) { return now - Number(item.updatedAt || 0) < TYPING_INACTIVITY_MS; })
      .sort(function (a, b) { return b.updatedAt - a.updatedAt; });
  }

  // ---------------------------------------------------------------------------
  // Name-Free Supabase Realtime Department Queue Subscriber (attendance_logs)
  // ---------------------------------------------------------------------------
  function enrichQueueLog(row) {
    if (!row) return null;
    var hid = normalizeHospitalId(row.hospital_id_number);
    return Object.assign({}, row, {
      hospital_id_number: hid,
      resolved_full_name: resolvePatientNameSync(hid, "ID: " + hid),
      resolved_phone_number: (memoryCache[hid] && memoryCache[hid].phone_number) || ""
    });
  }

  function getDepartmentQueueLogs(department) {
    var filterDept = String(department || "").trim().toLowerCase();
    return Object.keys(queueLogsById)
      .map(function (id) { return enrichQueueLog(queueLogsById[id]); })
      .filter(function (row) {
        if (!row) return false;
        return !filterDept || String(row.department || "").trim().toLowerCase() === filterDept;
      })
      .sort(function (a, b) {
        return new Date(b.checked_in_at || 0).getTime() - new Date(a.checked_in_at || 0).getTime();
      });
  }

  function disconnectQueueSubscription() {
    if (queueWsHeartbeat) {
      clearInterval(queueWsHeartbeat);
      queueWsHeartbeat = null;
    }
    if (queueWs) {
      try { queueWs.close(); } catch (_) {}
      queueWs = null;
    }
  }

  /**
   * Subscribes a department queue screen to Supabase Realtime INSERT/UPDATE on
   * public.attendance_logs (filtered by department) and resolves hospital_id_number
   * strictly against local IndexedDB (`local_patients`).
   */
  function subscribeDepartmentQueue(cfg) {
    var url = String((cfg && cfg.supabaseUrl) || "").trim().replace(/\/+$/, "");
    var anonKey = String((cfg && cfg.supabaseAnonKey) || "").trim();
    var token = String((cfg && cfg.accessToken) || "").trim();
    var department = String((cfg && cfg.department) || "").trim();
    activeQueueDept = department;
    if (!url || !anonKey || !token || typeof WebSocket === "undefined") {
      return { subscribed: false, reason: "missing_config_or_auth" };
    }
    disconnectQueueSubscription();

    // 1. Seed initial active logs via REST (name-free rows only)
    var qs = "select=id,patient_id,hospital_id_number,department,status,checked_in_at,checked_out_at,recorded_by&order=checked_in_at.desc&limit=100";
    if (department) {
      qs += "&department=eq." + encodeURIComponent(department);
    }
    fetch(url + "/rest/v1/attendance_logs?" + qs, {
      headers: {
        apikey: anonKey,
        Authorization: "Bearer " + token
      }
    })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        if (Array.isArray(rows)) {
          rows.forEach(function (row) {
            if (row && row.id) queueLogsById[row.id] = row;
          });
          emit("queueLogsChanged", getDepartmentQueueLogs(activeQueueDept));
        }
      })
      .catch(function () {});

    // 2. Live Postgres Changes WebSocket filtered by department
    var wsUrl = url.replace(/^http/i, "ws") + "/realtime/v1/websocket?apikey=" + encodeURIComponent(anonKey) + "&vsn=1.0.0";
    try {
      queueWs = new WebSocket(wsUrl);
      var topic = "realtime:public:attendance_logs" + (department ? (":" + department.toLowerCase().replace(/[^a-z0-9_-]/g, "_")) : "");
      queueWs.onopen = function () {
        var joinPayload = {
          config: {
            postgres_changes: [
              Object.assign(
                { event: "*", schema: "public", table: "attendance_logs" },
                department ? { filter: "department=eq." + department } : {}
              )
            ]
          },
          access_token: token
        };
        try {
          queueWs.send(JSON.stringify({ topic: topic, event: "phx_join", payload: joinPayload, ref: String(queueWsRef++) }));
        } catch (_) {}
        queueWsHeartbeat = setInterval(function () {
          if (queueWs && queueWs.readyState === 1) {
            try {
              queueWs.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(queueWsRef++) }));
            } catch (_) {}
          }
        }, 25000);
      };
      queueWs.onmessage = function (evt) {
        try {
          var frame = JSON.parse(evt.data);
          if (frame && frame.event === "postgres_changes" && frame.payload && frame.payload.data) {
            var data = frame.payload.data;
            var rec = data.record || data.new;
            if (rec && rec.id) {
              queueLogsById[rec.id] = rec;
              emit("queueLogsChanged", getDepartmentQueueLogs(activeQueueDept));
            }
          }
        } catch (_) {}
      };
      queueWs.onclose = function () {
        if (queueWsHeartbeat) {
          clearInterval(queueWsHeartbeat);
          queueWsHeartbeat = null;
        }
      };
      return { subscribed: true, topic: topic };
    } catch (_) {
      return { subscribed: false, reason: "ws_error" };
    }
  }

  /**
   * Calls the Supabase name-free check-in/check-out RPCs (never sends full_name or phone_number).
   */
  function callAttendanceRpc(rpcName, cfg, hospitalIdNumber, department) {
    var url = String((cfg && cfg.supabaseUrl) || "").trim().replace(/\/+$/, "");
    var anonKey = String((cfg && cfg.supabaseAnonKey) || "").trim();
    var token = String((cfg && cfg.accessToken) || "").trim();
    var hid = normalizeHospitalId(hospitalIdNumber);
    if (!url || !anonKey || !token || !hid || !department) {
      return Promise.resolve({ ok: false, skipped: true });
    }
    return fetch(url + "/rest/v1/rpc/" + encodeURIComponent(rpcName), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: anonKey,
        Authorization: "Bearer " + token
      },
      body: JSON.stringify({
        p_hospital_id: hid,
        p_department: String(department).trim()
      })
    })
      .then(function (r) {
        if (!r.ok) return { ok: false, status: r.status };
        return r.json().then(function (data) {
          if (data && data.id) {
            queueLogsById[data.id] = data;
            emit("queueLogsChanged", getDepartmentQueueLogs(activeQueueDept));
          }
          return { ok: true, data: data };
        });
      })
      .catch(function (err) {
        return { ok: false, error: (err && err.message) || "network_error" };
      });
  }

  function getStatus() {
    var connectedPeers = Object.keys(peers).filter(function (pid) {
      return peers[pid] && peers[pid].dc && peers[pid].dc.readyState === "open";
    }).length;
    return {
      dbName: DB_NAME,
      dbVersion: DB_VERSION,
      storeName: STORE_NAME,
      deviceId: deviceId,
      persisted: isPersisted,
      recordCount: Object.keys(memoryCache).length,
      connectedLanPeers: connectedPeers,
      activeTypingCount: getLiveKioskActivities().length,
      queueRealtimeConnected: Boolean(queueWs && queueWs.readyState === 1)
    };
  }

  function init() {
    if (initialized) return Promise.resolve(getStatus());
    initialized = true;
    if (!typingExpiryTimer && typeof setInterval !== "undefined") {
      typingExpiryTimer = setInterval(pruneExpiredTyping, 2000);
    }
    initLanSignaling();
    return Promise.all([requestPersistentStorage(), getAllPatients()])
      .then(function () {
        var status = getStatus();
        emit("patientsChanged", { count: status.recordCount, updated: [] });
        emit("peerStatusChanged", status);
        return status;
      });
  }

  window.MedbutrackLocalRegistry = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORE_NAME: STORE_NAME,
    TYPING_THROTTLE_MS: TYPING_THROTTLE_MS,
    TYPING_INACTIVITY_MS: TYPING_INACTIVITY_MS,
    init: init,
    on: on,
    getStatus: getStatus,
    requestPersistentStorage: requestPersistentStorage,
    getAllPatients: getAllPatients,
    getPatientByHospitalId: getPatientByHospitalId,
    resolvePatientNameSync: resolvePatientNameSync,
    upsertPatient: upsertPatient,
    mergeRecords: mergeRecords,
    searchPatientsLocal: searchPatientsLocal,
    exportBackupJson: exportBackupJson,
    importBackupJson: importBackupJson,
    broadcastTyping: broadcastTyping,
    clearTyping: clearTyping,
    getLiveKioskActivities: getLiveKioskActivities,
    requestFullSyncFromPeers: requestFullSyncFromPeers,
    subscribeDepartmentQueue: subscribeDepartmentQueue,
    disconnectQueueSubscription: disconnectQueueSubscription,
    getDepartmentQueueLogs: getDepartmentQueueLogs,
    checkInByHospitalId: function (cfg, hid, dept) { return callAttendanceRpc("check_in_by_hospital_id", cfg, hid, dept); },
    checkOutByHospitalId: function (cfg, hid, dept) { return callAttendanceRpc("check_out_by_hospital_id", cfg, hid, dept); }
  };
})();
