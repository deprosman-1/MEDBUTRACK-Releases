(function () {
  "use strict";

  try {
    if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.getNativeInfo === "function") {
      var nInfo = JSON.parse(window.MedbutrackNativeBridge.getNativeInfo() || "{}");
      if (nInfo && nInfo.handlesSystemBars === true) {
        document.documentElement.classList.add("is-native-handled-bars");
      }
    }
  } catch (e) {}

  var STORAGE_KEY = "medbutrack_pwa_state_v1";
  var BACKUP_STORAGE_KEY = "medbutrack_pwa_state_backup_v1";
  var IDB_NAME = "medbutrack_idb_v1";
  var IDB_VERSION = 1;
  var WEB_APP_URL = "https://deprosman-1.github.io/MEDBUTRACK-Releases/";
  var APK_DOWNLOAD_URL = "https://github.com/deprosman-1/MEDBUTRACK-Releases/releases/latest/download/MEDBUTRACK.apk";
  var RELEASES_PAGE_URL = "https://github.com/deprosman-1/MEDBUTRACK-Releases/releases/latest";
  var DEFAULT_HISTORY_LOCK = "HIST@123";

  var FEEDBACK_OPTIONS = [
    { key: "EXCEPTIONAL", number: 1, label: "Very Happy Mood", emoji: "😀", buttonLabel: "Very Happy Mood" },
    { key: "SATISFIED", number: 1, label: "Very Happy Mood", emoji: "😀", buttonLabel: "Very Happy Mood" },
    { key: "HAPPY", number: 2, label: "Happy Mood", emoji: "😊", buttonLabel: "Happy Mood" },
    { key: "POOR_SERVICE", number: 3, label: "Sad Mood", emoji: "😕", buttonLabel: "Sad Mood" },
    { key: "AVERAGE", number: 3, label: "Sad Mood", emoji: "😕", buttonLabel: "Sad Mood" },
    { key: "SAD", number: 4, label: "Very Sad", emoji: "☹️", buttonLabel: "Very Sad" }
  ];

  var TRIAGE_OPTIONS = [
    { key: "ROUTINE", label: "Routine", slaMinutes: 15 },
    { key: "URGENT", label: "Urgent", slaMinutes: 10 },
    { key: "EMERGENCY", label: "Emergency", slaMinutes: 5 }
  ];

  var SHIFT_OPTIONS = [
    { key: "MORNING", label: "Morning" },
    { key: "AFTERNOON", label: "Afternoon" },
    { key: "NIGHT", label: "Night" }
  ];

  var deferredInstallPrompt = null;
  var swRegistration = null;
  var toastTimer = null;
  var lastUpdateCheckMs = 0;
  var isApplyingReload = false;
  var autoEnteredStageFullscreen = false;
  var liveDeviceId = "pwa-" + Math.random().toString(16).slice(2, 10);
  var liveWs = null;
  var liveWsJoined = false;
  var liveWsConnected = false;
  var liveWsRef = 1;
  var liveWsHeartbeatTimer = null;
  var liveWsReconnectTimer = null;
  var liveWsReconnectAttempt = 0;
  var liveLastTypingEmitMs = 0;
  var liveLastTypingSignature = "";
  var pendingSyncResync = false;
  var pendingSyncForceRefresh = false;
  var liveActivityClearTimer = null;
  var liveBroadcastChannel = ("BroadcastChannel" in window) ? new BroadcastChannel("medbutrack_live_v1") : null;
  var liveEntryBroadcastChannel = ("BroadcastChannel" in window) ? new BroadcastChannel("live-entry") : null;
  var liveWsLiveEntryJoined = false;
  var liveEntriesByKey = {}; // deptId::deviceId -> { full_name, id_number, phone_number, serial_number, department_id, page_id, device_id, ts, active, expiresAt }
  var currentLiveActivity = null; // { departmentId, pageId, serialNumber, field, status, deviceId, ts }
  var activeTypingSlots = {}; // key -> { departmentId, pageId, serialNumber, field, category, deviceId, expiresAt }
  var manualOverrideSlots = {}; // deptId::serial -> true when user explicitly opened a row manually
  var topMenuOpen = false;
  var pendingAdminLanding = false;
  var isPointerDown = false;
  var deferredBackgroundRender = false;
  var voiceLastGlobalSpeakMs = 0;
  var voiceCooldownByKey = {};
  var lastMatchedIdKey = "";
  var adminHistQuery = "";
  var monitorDeptFilter = "all-departments";
  var monitorSearchQuery = "";
  var lastRenderedViewKey = "";
  var lastVisibilitySyncMs = 0;
  var lastVisibilityHidden = false;
  var idbDbPromise = null;
  var idbHydrated = false;
  var pendingOfflineQueueCount = 0;
  var idbSeqCounter = Date.now();
  var debouncedCloudReconcileTimer = null;
  var idbLastRecordsSig = "";
  var adminHistLimit = 60;
  var monitorDisplayLimit = 300;
  var historyDisplayLimit = 500;

  function safeFocusNoScroll(el) {
    if (!el || typeof el.focus !== "function") return;
    try {
      el.focus({ preventScroll: true });
    } catch (err) {
      try { el.focus(); } catch (err2) {}
    }
  }

  function buildRenderDataSignature() {
    var recMaxUpd = 0;
    var signedInCnt = 0;
    var signedOutCnt = 0;
    for (var i = 0; i < state.records.length; i++) {
      var r = state.records[i];
      if (!r) continue;
      var u = Number(r.updatedAt || r.signedOutEpochMs || r.signedInEpochMs || 0);
      if (u > recMaxUpd) recMaxUpd = u;
      if (String(r.status || "").toUpperCase() === "SIGNED_OUT" || r.signedOutEpochMs) signedOutCnt++;
      else signedInCnt++;
    }
    var pendingInvCnt = 0;
    for (var j = 0; j < (state.chatInvitations || []).length; j++) {
      if (String((state.chatInvitations[j] || {}).status || "PENDING").toUpperCase() === "PENDING") pendingInvCnt++;
    }
    var lastMsgId = (state.chatMessages && state.chatMessages.length)
      ? state.chatMessages[state.chatMessages.length - 1].id
      : "";
    return [
      state.currentUserId || "",
      state.activeTab || "",
      state.activeDeptId || "",
      state.deviceMode || "",
      state.use24Hour ? "1" : "0",
      state.autoUpdateEnabled ? "1" : "0",
      state.logoLocked ? "1" : "0",
      state.isOnline ? "1" : "0",
      state.updateInfo && state.updateInfo.available ? ("1:" + (state.updateInfo.latestVersion || "")) : "0",
      state.hospital ? state.hospital.name : "",
      state.departments.length,
      JSON.stringify(state.deptPages || {}),
      state.records.length,
      signedInCnt,
      signedOutCnt,
      recMaxUpd,
      (state.chatMessages || []).length,
      lastMsgId,
      (state.chatInvitations || []).length,
      pendingInvCnt,
      (state.profiles || []).length,
      Object.keys(liveEntriesByKey || {}).sort().join(","),
      Object.keys(activeTypingSlots || {}).sort().join(",")
    ].join("|");
  }

  var autoFilledUnpickedId = "";
  var dismissedUnpickedId = "";

  function manualOverrideKey(deptId, serialNumber) {
    return String(resolveLocalDeptId ? resolveLocalDeptId(deptId) : (deptId || "")) + "::" + Number(serialNumber || 0);
  }

  function isSlotManuallyOverridden(deptId, serialNumber) {
    return Boolean(manualOverrideSlots[manualOverrideKey(deptId, serialNumber)]);
  }

  function clearManualOverrideSlot(deptId, serialNumber) {
    delete manualOverrideSlots[manualOverrideKey(deptId, serialNumber)];
  }

  function extractPageNumberFromId(pageId, explicitPageNum) {
    var exp = Number(explicitPageNum || 0);
    if (exp > 0) return exp;
    var m = String(pageId || "").trim().match(/-(\d+)$/);
    return m ? Math.max(1, Number(m[1])) : 0;
  }

  function slotLockKey(deptId, pageId, serialNumber) {
    var canonDept = typeof resolveLocalDeptId === "function" ? resolveLocalDeptId(deptId) : String(deptId || "");
    var canonPage = typeof canonicalizePageIdForDept === "function"
      ? canonicalizePageIdForDept(pageId || ("page-" + canonDept + "-1"), canonDept)
      : String(pageId || ("page-" + canonDept + "-1"));
    return String(canonDept || "") + "::" + canonPage + "::" + Number(serialNumber || 0);
  }

  function matchesPageIdForLock(localPageId, localPageNumber, incomingPageId, incomingPageNumber) {
    var pgNum = Math.max(1, Number(localPageNumber || 1));
    var incNum = extractPageNumberFromId(incomingPageId, incomingPageNumber);
    if (incNum > 0) return incNum === pgNum;
    var inc = String(incomingPageId || "");
    var loc = String(localPageId || "");
    if (!inc || !loc) return true;
    if (inc === loc) return true;
    return pgNum === 1 && inc.indexOf("page-") !== 0;
  }

  function pruneExpiredTypingSlots() {
    var now = Date.now();
    Object.keys(activeTypingSlots).forEach(function (k) {
      if (!activeTypingSlots[k] || Number(activeTypingSlots[k].expiresAt || 0) <= now) {
        delete activeTypingSlots[k];
      }
    });
  }

  function getRemoteSlotTypingLock(deptId, pageId, serialNumber) {
    var sn = Number(serialNumber || 0);
    if (!deptId || sn <= 0) return null;
    pruneExpiredTypingSlots();
    var canonDept = typeof resolveLocalDeptId === "function" ? resolveLocalDeptId(deptId) : deptId;
    var exact = activeTypingSlots[slotLockKey(canonDept, pageId, sn)];
    if (exact) return exact;
    var pgState = typeof getSheetPageState === "function" ? getSheetPageState(canonDept) : { activePage: 1 };
    var targetPageNum = extractPageNumberFromId(pageId, 0) || Math.max(1, Number(pgState.activePage || 1));
    var keys = Object.keys(activeTypingSlots);
    for (var i = 0; i < keys.length; i++) {
      var item = activeTypingSlots[keys[i]];
      var itemDept = typeof resolveLocalDeptId === "function" ? resolveLocalDeptId(item && item.departmentId) : (item && item.departmentId);
      if (item && itemDept === canonDept && Number(item.serialNumber || 0) === sn &&
          matchesPageIdForLock(pageId, targetPageNum, item.pageId, item.pageNumber)) {
        return item;
      }
    }
    return null;
  }

  function clearSlotTypingLock(deptId, pageId, serialNumber, deviceId) {
    var targetPageNum = extractPageNumberFromId(pageId, 0);
    Object.keys(activeTypingSlots).forEach(function (k) {
      var item = activeTypingSlots[k];
      if (!item) return;
      var sameDevice = deviceId && item.deviceId === deviceId;
      var sameDept = deptId && item.departmentId === deptId;
      var samePage = !pageId || matchesPageIdForLock(pageId, targetPageNum || item.pageNumber || 1, item.pageId, item.pageNumber);
      var sameSlot = Number(serialNumber || 0) > 0 && item.departmentId === deptId && Number(item.serialNumber || 0) === Number(serialNumber || 0) && samePage;
      if (sameSlot || (sameDevice && (Number(serialNumber || 0) <= 0 || (sameDept && samePage)))) {
        delete activeTypingSlots[k];
      }
    });
  }

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isSafeLogoUrl(raw) {
    var s = String(raw || "").trim();
    if (!s) return false;
    return /^data:image\/(png|jpe?g|webp|gif|bmp);base64,/i.test(s) || /^https?:\/\/.+/i.test(s);
  }

  function getAppLogoSrc() {
    var custom = state && state.hospital && state.hospital.logoDataUrl;
    return isSafeLogoUrl(custom) ? String(custom).trim() : "icons/icon-192.png";
  }

  function resizeLogoImageToDataUrl(rawSrc, callback) {
    var img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = function () {
      try {
        var maxDim = 256;
        var w = img.naturalWidth || img.width || 128;
        var h = img.naturalHeight || img.height || 128;
        var scale = Math.min(1, maxDim / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(h * scale));
        var canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        var ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, cw, ch);
        callback(canvas.toDataURL("image/png"), null);
      } catch (e) {
        if (/^data:image\//i.test(rawSrc) || /^https?:\/\//i.test(rawSrc)) {
          callback(rawSrc, null);
        } else {
          callback("", "Could not process image.");
        }
      }
    };
    img.onerror = function () {
      callback("", "Could not load that image. Check the link or choose a valid image file.");
    };
    img.src = rawSrc;
  }

  function applyNewAppLogo(rawSrc) {
    if (state.logoLocked) {
      showToast("Logo is locked. Tap Unlock Logo first.");
      return;
    }
    var clean = String(rawSrc || "").trim();
    if (!isSafeLogoUrl(clean)) {
      showToast("Paste a valid image or https:// image URL.");
      return;
    }
    if (/^data:image\//i.test(clean)) {
      resizeLogoImageToDataUrl(clean, function (finalUrl, err) {
        if (err || !finalUrl) {
          showToast(err || "Could not apply logo image.");
          return;
        }
        state.hospital.logoDataUrl = finalUrl;
        saveState();
        render();
        showToast("App logo updated. Tap Lock Logo to protect it.");
      });
    } else {
      state.hospital.logoDataUrl = clean;
      saveState();
      render();
      showToast("App logo updated from pasted link. Tap Lock Logo to protect it.");
    }
  }

  function renderLogoButtonHtml() {
    var logoSrc = getAppLogoSrc();
    var locked = Boolean(state.logoLocked);
    return '<button type="button" class="top-brand-logo-btn" data-action="open-logo-picker" title="' + (locked ? "App Logo (Locked)" : "Pick or Paste App Logo") + '" aria-label="' + (locked ? "App logo locked — tap to manage" : "Pick or paste app logo") + '">' +
      '<img src="' + esc(logoSrc) + '" alt="App Logo" />' +
      (locked ? '<span class="top-brand-logo-badge" aria-hidden="true">🔒</span>' : '') +
      '</button>';
  }

  function renderTopDropdownMenu(isSignedIn, installLabel) {
    var voiceOn = Boolean(state.voiceoverEnabled);
    var logoLocked = Boolean(state.logoLocked);
    var cuMenu = isSignedIn ? currentUser() : null;
    var isMenuAdmin = Boolean(cuMenu && cuMenu.role === "ADMIN");
    var menuHtml = '<div class="top-menu-wrap">' +
      '<button type="button" class="top-menu-trigger" data-action="toggle-top-menu" aria-expanded="' + (topMenuOpen ? "true" : "false") + '" aria-haspopup="menu">☰ Menu ▾</button>';
    if (topMenuOpen) {
      menuHtml += '<div class="top-menu-backdrop" data-action="close-top-menu" aria-hidden="true"></div>' +
        '<div class="top-dropdown-menu" role="menu">' +
        (isMenuAdmin
          ? '<button type="button" class="top-dropdown-item" role="menuitem" data-tab="ADMIN_DASHBOARD"><span>🛡️ Admin Page</span><span class="top-dropdown-status on">OPEN</span></button>'
          : '<button type="button" class="top-dropdown-item" role="menuitem" data-action="switch-to-admin-login"><span>🔑 Admin Page</span><span class="top-dropdown-status on">ADMIN</span></button>') +
        '<button type="button" class="top-dropdown-item" role="menuitem" data-action="open-logo-picker">' +
        '<span>🖼️ ' + (logoLocked ? "View App Logo" : "Logo Picker") + '</span>' +
        '<span class="top-dropdown-status ' + (logoLocked ? "" : "on") + '">' + (logoLocked ? "VIEW" : "EDIT") + '</span></button>' +
        '<button type="button" class="top-dropdown-item" role="menuitem" data-action="toggle-logo-lock" aria-pressed="' + (logoLocked ? "true" : "false") + '">' +
        '<span>' + (logoLocked ? "🔒 Logo Locked" : "🔓 Lock Logo") + '</span>' +
        '<span class="top-dropdown-status ' + (logoLocked ? "on" : "") + '">' + (logoLocked ? "ON" : "OFF") + '</span></button>' +
        '<button type="button" class="top-dropdown-item" role="menuitem" data-action="toggle-voiceover" aria-pressed="' + (voiceOn ? "true" : "false") + '">' +
        '<span>' + (voiceOn ? "🔊 Voice On" : "🔇 Voice Off") + '</span>' +
        '<span class="top-dropdown-status ' + (voiceOn ? "on" : "") + '">' + (voiceOn ? "ON" : "OFF") + '</span></button>' +
        (isSignedIn
          ? '<button type="button" class="top-dropdown-item" role="menuitem" data-tab="CHAT"><span>📊 Monitor &amp; Chat</span><span class="top-dropdown-status">LIVE</span></button>'
          : '') +
        '<button type="button" class="top-dropdown-item accent" role="menuitem" data-action="' + (state.updateInfo.available ? "apply-update" : "install-pwa") + '">' +
        '<span>📲 ' + esc(installLabel) + '</span>' +
        '<span class="top-dropdown-status on">' + (state.updateInfo.available ? "NEW" : "PWA") + '</span></button>' +
        (isSignedIn
          ? '<button type="button" class="top-dropdown-item" role="menuitem" data-action="sync-now"><span>↻ Sync</span><span class="top-dropdown-status">' + (state.isOnline ? "ONLINE" : "OFFLINE") + '</span></button>'
          : '') +
        (function () {
          var staffModeNow = isStaffMonitorMode();
          var modeLockedNow = isModeButtonLocked();
          var modeStatusClass = modeLockedNow ? "mode-locked" : (staffModeNow ? "mode-on-staff" : "mode-on-patient");
          var modeStatusLabel = modeLockedNow ? "LOCKED" : (staffModeNow ? "ALL OPEN" : "HIDDEN");
          return '<button type="button" class="top-dropdown-item" role="menuitem" data-action="toggle-device-mode" aria-pressed="' + (staffModeNow ? "true" : "false") + '" aria-disabled="' + (modeLockedNow ? "true" : "false") + '">' +
            '<span><strong>' + (staffModeNow ? "🖥 STAFF MODE" : "🔒 PATIENT MODE") + '</strong></span>' +
            '<span class="top-dropdown-status ' + modeStatusClass + '">' + modeStatusLabel + '</span></button>';
        })() +
        '<button type="button" class="top-dropdown-item" role="menuitem" data-action="open-app-qr-share"><span>📱 App Link &amp; QR</span><span class="top-dropdown-status on">SHARE</span></button>' +
        '<button type="button" class="top-dropdown-item" role="menuitem" data-action="toggle-fs"><span>⛶ Full-Screen</span></button>' +
        '<button type="button" class="top-dropdown-item danger-item" role="menuitem" data-action="exit-app"><span>⏻ Exit App</span><span class="top-dropdown-status">CLOSE</span></button>' +
        '</div>';
    }
    menuHtml += '</div>';
    return menuHtml;
  }

  function renderModePillButtonHtml(showSubLabel) {
    var staffOn = isStaffMonitorMode();
    var locked = isModeButtonLocked();
    var cls = (staffOn ? "mode-staff" : "mode-patient") + (locked ? " mode-locked" : "");
    var mainLabel = staffOn ? "STAFF MODE" : "PATIENT MODE";
    var icon = locked ? "🔒" : (staffOn ? "🖥" : "🔒");
    var subText = locked ? "LOCKED" : (staffOn ? "OPEN" : "HIDDEN");
    var titleText = locked
      ? "Mode switching is LOCKED for this department. Open My Account to turn the lock OFF."
      : (staffOn ? "STAFF MODE: All patient data is open. Click to switch to PATIENT MODE." : "PATIENT MODE: Patient data is hidden. Click to switch to STAFF MODE.");
    return '<button type="button" class="mode-pill-btn ' + cls + '" data-action="toggle-device-mode" aria-pressed="' + (staffOn ? "true" : "false") + '" aria-disabled="' + (locked ? "true" : "false") + '"' + (locked ? ' disabled="disabled"' : '') + ' title="' + esc(titleText) + '">' +
      '<span>' + icon + ' ' + mainLabel + '</span>' +
      (showSubLabel !== false ? '<span class="mode-pill-sub">' + subText + '</span>' : '') +
      '</button>';
  }

  function renderModeBannerHtml(stageKey) {
    var staffOn = isStaffMonitorMode();
    var cls = staffOn ? "mode-staff" : "mode-patient";
    var title = staffOn ? "🖥 STAFF MODE — ALL DATA OPEN" : "🔒 PATIENT MODE — PATIENT DATA HIDDEN";
    var desc = "";
    if (staffOn) {
      if (stageKey === "TIME_IN") {
        desc = "Every saved row shows full Name, ID Number, Phone, Time-In & referral tag. Active row accepts direct entry.";
      } else if (stageKey === "AWAITING") {
        desc = "Full Name, ID Number, Phone, exact Sign-In time, live wait & keystroke streaming are all open for staff.";
      } else if (stageKey === "UNPICKED_MEDICATION") {
        desc = "Full Name, Department, ID Number, Phone & continuous Day-1 wait are open across previous days.";
      } else {
        desc = "Full Name, Referring Unit, Bold ID, Phone, KPI Time-In & Sign-Out are open on TIME-OUT.";
      }
    } else {
      if (stageKey === "TIME_IN") {
        desc = "Patient records stay hidden after saving. Type Name, ID & Phone in the active row or tap + PATIENT NAME & ID.";
      } else if (stageKey === "AWAITING") {
        desc = "Full Name & Phone Number are hidden from patient view. Verify your bold ID Number to reveal & Sign-Out.";
      } else if (stageKey === "UNPICKED_MEDICATION") {
        desc = "Patient Names & Phone Numbers are hidden from patient view. Verify your bold ID Number to collect & Sign-Out.";
      } else {
        desc = "Patient Name, ID Number & Phone Number stay hidden from patient view on TIME-OUT.";
      }
    }
    return '<div class="mode-banner-strip ' + cls + '" role="status" aria-live="polite">' +
      '  <div><div class="mode-banner-title">' + title + '</div><div class="mode-banner-desc">' + desc + '</div></div>' +
      '  ' + renderModePillButtonHtml(true) +
      '</div>';
  }

  function isValidShareUrl(raw) {
    var s = String(raw || "").trim();
    return /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(s);
  }

  function isLegacyPreviewUrl(raw) {
    var s = String(raw || "").toLowerCase();
    return s.indexOf("ais-pre-") !== -1 ||
      s.indexOf("ais-dev-") !== -1 ||
      s.indexOf("mms-hospital-releases") !== -1 ||
      s.indexOf("mms-hospital-/releases") !== -1;
  }

  function getEffectiveWebAppUrl() {
    var custom = state && state.appShareWebUrl ? String(state.appShareWebUrl).trim() : "";
    if (custom && isValidShareUrl(custom) && !isLegacyPreviewUrl(custom)) return custom;
    return WEB_APP_URL;
  }

  function getEffectiveApkUrl() {
    var custom = state && state.appShareApkUrl ? String(state.appShareApkUrl).trim() : "";
    if (custom && isValidShareUrl(custom) && !isLegacyPreviewUrl(custom)) return custom;
    return APK_DOWNLOAD_URL;
  }

  function getQrUrlByKind(kind) {
    if (kind === "APK") return getEffectiveApkUrl();
    if (kind === "RELEASE") return RELEASES_PAGE_URL;
    return getEffectiveWebAppUrl();
  }

  function getQrLabelByKind(kind) {
    if (kind === "APK") return "Android Direct APK";
    if (kind === "RELEASE") return "Single Release (APK + PWA)";
    return "All Devices Web / PWA App";
  }

  function resolveQrKind(kind, url) {
    if (kind === "APK" || kind === "RELEASE" || kind === "WEB") return kind;
    var low = String(url || "").toLowerCase();
    if (low.indexOf(".apk") !== -1 || low.indexOf("/releases/latest/download/") !== -1) return "APK";
    if (low.indexOf("/releases") !== -1) return "RELEASE";
    return "WEB";
  }

  function getInstallGuideInfo(kind, url, isQr) {
    var k = resolveQrKind(kind, url);
    var clean = String(url || getQrUrlByKind(k)).trim();
    var hosp = (state && state.hospital && state.hospital.name) || "MEDBUTRACK";
    var ver = "v" + ((state && state.runningVersion) || "1.8");
    var header = isQr
      ? ("Scan this QR code to open/install " + hosp + " — MEDBUTRACK " + ver)
      : ("Open or install " + hosp + " — MEDBUTRACK " + ver);

    if (k === "APK") {
      return {
        kind: "APK",
        title: "Android Native APK — Install Guide",
        accent: "#059669",
        devices: "Android phones, tablets & ChromeOS (not iOS / Windows / Mac)",
        steps: [
          "Open the link to download MEDBUTRACK.apk directly.",
          "Tap the downloaded file and allow browser installs if prompted.",
          "Tap Install or Update — do NOT uninstall your old app first."
        ],
        posterLines: [
          "Devices: Android phones, tablets & ChromeOS (not iOS/PC/Mac)",
          "1. Open/scan link to download MEDBUTRACK.apk",
          "2. Tap file & allow installs from this browser if prompted",
          "3. Tap Install or Update (do NOT uninstall old version)"
        ],
        shareText: header + " [Android Native APK]:\n" + clean + "\n\n" +
          "SUPPORTED DEVICES:\n• Android phones, tablets & ChromeOS (with Android support)\n• Not for iPhone/iPad, Windows, or Mac\n\n" +
          "HOW TO INSTALL / UPDATE:\n1. Open the link to download MEDBUTRACK.apk.\n2. Open the downloaded file & allow installs from your browser if prompted.\n3. Tap Install or Update — do NOT uninstall your old version so saved records stay safe."
      };
    }

    if (k === "RELEASE") {
      return {
        kind: "RELEASE",
        title: "Single Release Page (APK + PWA) — Install Guide",
        accent: "#0B4F6C",
        devices: "Any device browser (choose APK for Android or PWA for all devices)",
        steps: [
          "Android / ChromeOS: Under Assets, tap MEDBUTRACK.apk & tap Update.",
          "iPhone / iPad / PC / Mac: Open the Live PWA link in the release notes.",
          "Windows: Run Install_MEDBUTRACK_Windows.cmd for a desktop shortcut."
        ],
        posterLines: [
          "Devices: Any device browser (choose your matching installer)",
          "• Android/ChromeOS: Download MEDBUTRACK.apk under Assets",
          "• iPhone/iPad/PC/Mac: Open Live PWA link in release notes",
          "• Windows PC: Use Install_MEDBUTRACK_Windows.cmd shortcut"
        ],
        shareText: header + " [Single Release — Both APK & PWA]:\n" + clean + "\n\n" +
          "SUPPORTED DEVICES:\n• Any browser (Android, iPhone/iPad, Windows, Mac, Linux, Chromebook)\n\n" +
          "HOW TO INSTALL:\n• Android / ChromeOS: Under Assets, download MEDBUTRACK.apk and tap Install/Update (do NOT uninstall old app).\n• iPhone / iPad: Open the Live PWA link in release notes → Safari Share → Add to Home Screen.\n• Windows / Mac / Chromebook: Open the Live PWA link → browser Install icon, or run Install_MEDBUTRACK_Windows.cmd on Windows."
      };
    }

    return {
      kind: "WEB",
      title: "Live PWA Web App — Install Guide",
      accent: "#0284C7",
      devices: "Android, iPhone, iPad, Windows, Mac, Linux & Chromebook",
      steps: [
        "Android (Chrome/Edge): Menu (⋮) → Install App / Add to Home Screen.",
        "iPhone / iPad (Safari): Share (□↑) → Add to Home Screen.",
        "Windows / Mac / Chromebook: Click the Install icon in the address bar."
      ],
      posterLines: [
        "Devices: Android, iPhone, iPad, Windows, Mac & Chromebook",
        "• Android Chrome/Edge: Menu (⋮) → Install App",
        "• iPhone/iPad Safari: Share (□↑) → Add to Home Screen",
        "• Desktop Chrome/Edge: Click Install icon in address bar"
      ],
      shareText: header + " [Live Auto-Updating PWA — All Devices]:\n" + clean + "\n\n" +
        "SUPPORTED DEVICES:\n• Android, iPhone, iPad, Windows, Mac, Linux & Chromebook\n\n" +
        "HOW TO INSTALL:\n• Android (Chrome / Edge): Tap menu (⋮) → Install App / Add to Home Screen.\n• iPhone / iPad (Safari): Tap Share (□↑) → Add to Home Screen.\n• Windows / Mac / Chromebook (Chrome / Edge): Click the Install icon in the address bar."
    };
  }

  function renderCompactInstallGuideHtml(kind, url) {
    var guide = getInstallGuideInfo(kind, url, false);
    var listItems = guide.steps.map(function (st) {
      return '<li style="margin:2px 0">' + esc(st) + '</li>';
    }).join("");
    return '<div style="width:100%;text-align:left;background:var(--surface-alt,#F8FAFC);border:1.5px solid ' + guide.accent + ';border-left:4px solid ' + guide.accent + ';border-radius:10px;padding:8px 10px;font-size:11px;line-height:1.4;color:var(--text,#0F172A)">' +
      '<div style="font-weight:800;color:' + guide.accent + ';margin-bottom:2px">Included with Share &amp; QR: ' + esc(guide.title) + '</div>' +
      '<div style="color:var(--muted,#475569);margin-bottom:4px"><strong>Devices:</strong> ' + esc(guide.devices) + '</div>' +
      '<ul style="margin:0;padding-left:16px">' + listItems + '</ul>' +
      '</div>';
  }

  function renderQrVisualHtml(url, sizePx, compact) {
    var clean = String(url || "").trim();
    var cls = compact ? "qr-frame compact" : "qr-frame";
    if (!isValidShareUrl(clean)) {
      return '<div class="' + cls + '"><div style="padding:18px;font-size:12px;color:var(--muted);font-weight:700">Enter a valid https:// link</div></div>';
    }
    try {
      if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.getQrDataUrl === "function") {
        var nativeUrl = window.MedbutrackNativeBridge.getQrDataUrl(clean, Math.max(240, Number(sizePx || 512)));
        if (nativeUrl && nativeUrl.indexOf("data:image/png;base64,") === 0) {
          return '<div class="' + cls + '"><img src="' + nativeUrl + '" alt="Scannable QR code for ' + esc(clean) + '" /></div>';
        }
      }
    } catch (e) {}
    if (window.MedbutrackQR && typeof window.MedbutrackQR.renderSvg === "function") {
      var svg = window.MedbutrackQR.renderSvg(clean, compact ? 112 : 210, "#000000", "#FFFFFF", 4);
      if (svg) return '<div class="' + cls + '">' + svg + '</div>';
    }
    return '<div class="' + cls + '"><div style="padding:18px;font-size:12px;color:var(--muted)">QR unavailable</div></div>';
  }

  function copyPlainUrl(url, label, kind) {
    var clean = String(url || "").trim();
    if (!isValidShareUrl(clean)) {
      showToast("Enter a valid https:// link first.");
      return;
    }
    var guide = getInstallGuideInfo(kind, clean, false);
    var payload = guide.shareText;
    var okMsg = (label || "App link") + " + install guide copied!";
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(payload).then(function () {
        showToast(okMsg);
      }).catch(function () {
        fallbackCopyText(payload, (label || "Link") + " + install guide");
      });
    } else {
      fallbackCopyText(payload, (label || "Link") + " + install guide");
    }
  }

  function fallbackCopyText(text, label) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "readonly");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast((label || "Link") + " copied!");
    } catch (e) {
      showToast("Copy link: " + text);
    }
  }

  function shareAppLink(url, label, kind) {
    var clean = String(url || "").trim();
    if (!isValidShareUrl(clean)) {
      showToast("Enter a valid https:// link first.");
      return;
    }
    var hosp = (state.hospital && state.hospital.name) || "MEDBUTRACK";
    var guide = getInstallGuideInfo(kind, clean, false);
    var title = hosp + " — MEDBUTRACK (" + (label || guide.title) + ")";
    var text = guide.shareText;
    try {
      if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.shareText === "function") {
        window.MedbutrackNativeBridge.shareText(title, text, clean);
        return;
      }
    } catch (e) {}
    if (navigator.share) {
      navigator.share({ title: title, text: text, url: clean }).catch(function (err) {
        if (err && err.name === "AbortError") return;
        copyPlainUrl(clean, label, guide.kind);
      });
      return;
    }
    copyPlainUrl(clean, label, guide.kind);
  }

  function triggerBlobDownload(blob, filename) {
    var objUrl = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(objUrl); }, 1500);
  }

  function shareAppQr(url, label, kind) {
    var clean = String(url || "").trim();
    if (!isValidShareUrl(clean)) {
      showToast("Enter a valid https:// link first.");
      return;
    }
    var hosp = (state.hospital && state.hospital.name) || "MEDBUTRACK";
    var guide = getInstallGuideInfo(kind, clean, true);
    var audience = label || getQrLabelByKind(guide.kind);
    try {
      if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.shareQrPng === "function") {
        window.MedbutrackNativeBridge.shareQrPng(hosp, clean, audience);
        return;
      }
    } catch (e) {}
    if (!window.MedbutrackQR || typeof window.MedbutrackQR.renderPosterPngBlob !== "function") {
      shareAppLink(clean, audience, guide.kind);
      return;
    }
    window.MedbutrackQR.renderPosterPngBlob(clean, {
      title: "MEDBUTRACK v" + state.runningVersion,
      subtitle: hosp + " • " + audience,
      guideTitle: guide.title,
      guideAccent: guide.accent,
      guideLines: guide.posterLines
    }, function (blob) {
      if (!blob) {
        shareAppLink(clean, audience, guide.kind);
        return;
      }
      var filename = "MEDBUTRACK_QR_" + (audience.replace(/[^a-z0-9]+/gi, "_")) + ".png";
      var file = (typeof File === "function") ? new File([blob], filename, { type: "image/png" }) : null;
      if (file && navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        navigator.share({
          title: hosp + " — MEDBUTRACK QR (" + audience + ")",
          text: guide.shareText,
          files: [file]
        }).catch(function (err) {
          if (err && err.name === "AbortError") return;
          triggerBlobDownload(blob, filename);
          showToast("QR image with install guide saved (" + filename + ").");
        });
      } else {
        triggerBlobDownload(blob, filename);
        showToast("QR PNG with install guide saved (" + filename + ") — ready to share!");
      }
    });
  }

  function downloadAppQrPng(url, label, kind) {
    var clean = String(url || "").trim();
    if (!isValidShareUrl(clean)) {
      showToast("Enter a valid https:// link first.");
      return;
    }
    var hosp = (state.hospital && state.hospital.name) || "MEDBUTRACK";
    var guide = getInstallGuideInfo(kind, clean, true);
    var audience = label || getQrLabelByKind(guide.kind);
    if (!window.MedbutrackQR || typeof window.MedbutrackQR.renderPosterPngBlob !== "function") {
      showToast("QR image export unavailable.");
      return;
    }
    window.MedbutrackQR.renderPosterPngBlob(clean, {
      title: "MEDBUTRACK v" + state.runningVersion,
      subtitle: hosp + " • " + audience,
      guideTitle: guide.title,
      guideAccent: guide.accent,
      guideLines: guide.posterLines
    }, function (blob) {
      if (!blob) {
        showToast("Could not generate QR PNG.");
        return;
      }
      var filename = "MEDBUTRACK_QR_" + (audience.replace(/[^a-z0-9]+/gi, "_")) + ".png";
      triggerBlobDownload(blob, filename);
      showToast("Downloaded " + filename + " with install guide.");
    });
  }

  function openExternalAppUrl(url) {
    var clean = String(url || "").trim();
    if (!isValidShareUrl(clean)) {
      showToast("Enter a valid https:// link first.");
      return;
    }
    try {
      if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.openExternalUrl === "function") {
        window.MedbutrackNativeBridge.openExternalUrl(clean);
        return;
      }
    } catch (e) {}
    window.open(clean, "_blank", "noopener,noreferrer");
  }

  function handleExitApp() {
    var confirmed = window.confirm("Exit MEDBUTRACK now? Any saved patient records remain safely stored.");
    if (!confirmed) return;
    try {
      if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.exitApp === "function") {
        window.MedbutrackNativeBridge.exitApp();
        return;
      }
    } catch (e) {}
    try {
      exitStageFullscreenIfAuto();
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(function () {});
      }
    } catch (e2) {}
    try {
      window.close();
    } catch (e3) {}
    // Fallback for regular browser tabs that block window.close()
    setTimeout(function () {
      showToast("You can close this browser tab to exit MEDBUTRACK.");
    }, 250);
  }

  function renderSingleQrShareCardHtml(kind, prefix) {
    var isApk = kind === "APK";
    var url = isApk ? getEffectiveApkUrl() : getEffectiveWebAppUrl();
    var defaultUrl = isApk ? APK_DOWNLOAD_URL : WEB_APP_URL;
    var badge = isApk ? "ANDROID APK • DIRECT INSTALL" : "ALL DEVICES • WEB / PWA";
    var heading = isApk ? "Android App (.apk)" : "Web / PWA App Link";
    var sub = isApk
      ? "Scan on Android phones or tablets for direct APK download."
      : "Scan on PC, Laptop, Tablet, iPad, iPhone & Android — always up to date.";
    var inputId = prefix + (isApk ? "ApkUrlInput" : "WebUrlInput");
    return '<div class="card qr-share-card">' +
      '<span class="chip ' + (isApk ? "chip-emerald" : "chip-sky") + '">' + badge + '</span>' +
      '<h3 style="margin:0;color:var(--brand)">' + heading + '</h3>' +
      '<div style="font-size:12px;color:var(--muted)">' + sub + '</div>' +
      renderQrVisualHtml(url, 512, false) +
      '<div class="qr-url-box">' + esc(url) + '</div>' +
      renderCompactInstallGuideHtml(kind, url) +
      '<div class="qr-actions-grid">' +
      '  <button type="button" class="btn btn-primary" data-action="share-qr-link" data-qr-kind="' + kind + '">📤 Share Link</button>' +
      '  <button type="button" class="btn btn-emerald" data-action="share-qr-image" data-qr-kind="' + kind + '">🖼️ Share QR</button>' +
      '  <button type="button" class="btn btn-outline" data-action="copy-qr-url" data-qr-kind="' + kind + '">📋 Copy Link</button>' +
      '  <button type="button" class="btn btn-soft" data-action="download-qr-png" data-qr-kind="' + kind + '">💾 Save QR PNG</button>' +
      '</div>' +
      '<button type="button" class="btn ' + (isApk ? "btn-emerald" : "btn-primary") + ' btn-full" data-action="open-qr-url" data-qr-kind="' + kind + '">' +
      (isApk ? "⬇ Download MEDBUTRACK.apk" : "🌐 Open Web App Link") + '</button>' +
      '<div style="width:100%;text-align:left;padding-top:8px;border-top:1px solid var(--border)">' +
      '  <label style="display:block;font-size:11px;font-weight:800;color:var(--muted);margin-bottom:4px">Update ' + (isApk ? "APK" : "App") + ' Link &amp; Regenerate QR</label>' +
      '  <input type="url" id="' + inputId + '" value="' + esc(url) + '" placeholder="' + esc(defaultUrl) + '" style="width:100%;min-height:44px;padding:8px 10px;border-radius:10px;border:1.5px solid var(--border);font-size:12px;margin-bottom:6px" />' +
      '  <div class="row-wrap">' +
      '    <button type="button" class="btn btn-teal" style="flex:1;min-height:44px" data-action="save-qr-url" data-qr-kind="' + kind + '" data-qr-input="' + inputId + '">Update Link &amp; QR</button>' +
      (url !== defaultUrl ? '<button type="button" class="btn btn-outline" style="min-height:44px" data-action="reset-qr-url" data-qr-kind="' + kind + '">Reset</button>' : '') +
      '  </div>' +
      '</div>' +
      '</div>';
  }

  function renderDualAppQrHubHtml(prefix) {
    var singleUrl = RELEASES_PAGE_URL;
    return '<div class="card" style="margin-bottom:12px;border:2px solid var(--brand);background:var(--sky-bg);text-align:center">' +
      '<span class="chip chip-emerald" style="margin-bottom:6px">SINGLE RELEASE LINK • BOTH APK &amp; PWA</span>' +
      '<h3 style="margin:0 0 4px;color:var(--brand)">MEDBUTRACK v' + esc(state.runningVersion) + ' (Build ' + esc(state.runningVersionCode) + ')</h3>' +
      '<div style="font-size:12px;color:var(--muted);margin-bottom:10px">One link containing both the latest Native Android APK and the synced PWA files.</div>' +
      '<div style="display:flex;flex-direction:column;align-items:center;gap:8px;max-width:600px;margin:0 auto">' +
      renderQrVisualHtml(singleUrl, 360, false) +
      '<div class="qr-url-box" style="width:100%">' + esc(singleUrl) + '</div>' +
      renderCompactInstallGuideHtml("RELEASE", singleUrl) +
      '<div class="qr-actions-grid" style="width:100%">' +
      '  <button type="button" class="btn btn-primary" data-action="share-qr-link" data-qr-kind="RELEASE">📤 Share Link</button>' +
      '  <button type="button" class="btn btn-emerald" data-action="share-qr-image" data-qr-kind="RELEASE">🖼️ Share QR</button>' +
      '  <button type="button" class="btn btn-outline" data-action="copy-qr-url" data-qr-kind="RELEASE">📋 Copy Link</button>' +
      '  <button type="button" class="btn btn-soft" data-action="download-qr-png" data-qr-kind="RELEASE">💾 Save QR PNG</button>' +
      '</div>' +
      '<div class="row-wrap" style="justify-content:center;gap:8px">' +
      '  <a class="btn btn-primary" href="' + esc(singleUrl) + '" target="_blank" rel="noopener noreferrer">🚀 Open Single Release Link</a>' +
      '  <a class="btn btn-emerald" href="' + esc(getEffectiveApkUrl()) + '" target="_blank" rel="noopener noreferrer">⬇ Direct APK</a>' +
      '  <a class="btn btn-outline" href="' + esc(getEffectiveWebAppUrl()) + '" target="_blank" rel="noopener noreferrer">🌐 Live PWA</a>' +
      '</div></div></div>' +
      '<div class="grid-2">' +
      renderSingleQrShareCardHtml("WEB", prefix) +
      renderSingleQrShareCardHtml("APK", prefix) +
      '</div>';
  }

  function uid(prefix) {
    if (window.crypto && window.crypto.randomUUID) {
      return window.crypto.randomUUID();
    }
    // RFC-4122 v4 fallback so record IDs match Supabase UUID primary keys 1:1 on all WebViews
    var bytes = new Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      var arr = new Uint8Array(16);
      window.crypto.getRandomValues(arr);
      for (var i = 0; i < 16; i++) bytes[i] = arr[i];
    } else {
      for (var j = 0; j < 16; j++) bytes[j] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = bytes.map(function (b) { return ("0" + (b & 0xff).toString(16)).slice(-2); }).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }

  function todayDisplay() {
    var d = new Date();
    var dd = String(d.getDate()).padStart(2, "0");
    var mm = String(d.getMonth() + 1).padStart(2, "0");
    var yy = String(d.getFullYear()).slice(-2);
    return dd + "/" + mm + "/" + yy;
  }

  function fmtLiveDate(dateObj) {
    var d = dateObj || new Date();
    return d.toLocaleDateString([], { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
  }

  function fmtLongDateFromDmy(dmy) {
    var m = String(dmy || "").match(/^(\d{2})\/(\d{2})\/(\d{2,4})$/);
    if (!m) return String(dmy || todayDisplay());
    var yr = m[3].length === 2 ? (2000 + Number(m[3])) : Number(m[3]);
    var d = new Date(yr, Number(m[2]) - 1, Number(m[1]));
    if (isNaN(d.getTime())) return String(dmy || todayDisplay());
    return fmtLiveDate(d);
  }

  function fmtDayName(dmy, fallbackMs) {
    var m = String(dmy || "").match(/^(\d{2})\/(\d{2})\/(\d{2,4})$/);
    var d = null;
    if (m) {
      var yr = m[3].length === 2 ? (2000 + Number(m[3])) : Number(m[3]);
      var parsed = new Date(yr, Number(m[2]) - 1, Number(m[1]));
      if (!isNaN(parsed.getTime())) d = parsed;
    }
    if (!d && fallbackMs) {
      var parsedMs = new Date(Number(fallbackMs));
      if (!isNaN(parsedMs.getTime())) d = parsedMs;
    }
    if (!d) return "—";
    return d.toLocaleDateString([], { weekday: "long" });
  }

  function isSameDayEpoch(epochMs, dayStr) {
    if (!epochMs || !Number(epochMs)) return false;
    var d = new Date(Number(epochMs));
    if (isNaN(d.getTime())) return false;
    var formatted = String(d.getDate()).padStart(2, "0") + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" + String(d.getFullYear()).slice(-2);
    return formatted === dayStr;
  }

  function isPreviousDayAwaitingFeedbackRecord(r, day) {
    if (!r || !recordHasFeedback(r) || isSameDayRecord(r, day)) return false;
    var st = normalizeRecordStatus(r.status, r.signedOutEpochMs);
    return st === "SIGNED_IN" ||
      isSameDayEpoch(r.feedbackSubmittedAtEpochMs, day) ||
      isSameDayEpoch(r.signedOutEpochMs, day);
  }

  function buildDailySummary(dateStr) {
    var day = dateStr || todayDisplay();
    var allRecs = Array.isArray(state.records) ? state.records : [];
    var dayRows = allRecs.filter(function (r) {
      return isSameDayRecord(r, day);
    });
    var prevAwaitingFeedbackRows = allRecs.filter(function (r) {
      return isPreviousDayAwaitingFeedbackRecord(r, day);
    });
    var awaitingCount = 0;
    var completedCount = 0;
    var waitSum = 0;
    var waitCount = 0;
    var pageSet = {};
    var fbCounts = {};
    FEEDBACK_OPTIONS.forEach(function (f) { fbCounts[f.key] = 0; });
    var currentDayFeedback = 0;
    var prevAwaitingFeedback = 0;
    var byDept = {};

    dayRows.forEach(function (r) {
      var st = normalizeRecordStatus(r.status, r.signedOutEpochMs);
      if (st === "SIGNED_OUT") completedCount++; else awaitingCount++;
      if (st === "SIGNED_OUT" && r.turnaroundMinutes != null && !isNaN(Number(r.turnaroundMinutes))) {
        waitSum += Number(r.turnaroundMinutes);
        waitCount++;
      }
      var pKey = String(r.pageId || ("page-" + resolveLocalDeptId(r.departmentId) + "-1"));
      pageSet[pKey] = true;
      if (recordHasFeedback(r)) {
        currentDayFeedback++;
        if (r.patientFeedback && fbCounts[r.patientFeedback] != null) fbCounts[r.patientFeedback]++;
      }
      var dId = resolveLocalDeptId(r.departmentId);
      if (!byDept[dId]) {
        var deptObj = getDepartmentById(dId);
        byDept[dId] = { id: dId, name: deptObj ? deptObj.name : dId, total: 0, awaiting: 0, completed: 0, pages: {} };
      }
      byDept[dId].total++;
      if (st === "SIGNED_OUT") byDept[dId].completed++; else byDept[dId].awaiting++;
      byDept[dId].pages[pKey] = true;
    });

    prevAwaitingFeedbackRows.forEach(function (r) {
      prevAwaitingFeedback++;
      if (r.patientFeedback && fbCounts[r.patientFeedback] != null) fbCounts[r.patientFeedback]++;
    });

    var departments = Object.keys(byDept).map(function (k) {
      var item = byDept[k];
      return {
        id: item.id,
        name: item.name,
        total: item.total,
        awaiting: item.awaiting,
        completed: item.completed,
        pageCount: Object.keys(item.pages).length
      };
    }).sort(function (a, b) { return b.total - a.total; });

    var totalFeedback = currentDayFeedback + prevAwaitingFeedback;
    return {
      date: day,
      dateLabel: fmtLongDateFromDmy(day),
      closedAt: Date.now(),
      totalPatients: dayRows.length,
      awaitingCount: awaitingCount,
      completedCount: completedCount,
      pagesUsed: Math.max(Object.keys(pageSet).length, dayRows.length > 0 ? 1 : 0),
      avgWaitMinutes: waitCount > 0 ? Number((waitSum / waitCount).toFixed(1)) : null,
      totalFeedback: totalFeedback,
      currentDayFeedback: currentDayFeedback,
      prevAwaitingFeedback: prevAwaitingFeedback,
      feedbackCounts: fbCounts,
      departments: departments
    };
  }

  function upsertDailySummary(summary) {
    if (!summary || !summary.date) return;
    if (!Array.isArray(state.dailySummaries)) state.dailySummaries = [];
    state.dailySummaries = [summary].concat(state.dailySummaries.filter(function (s) { return s && s.date !== summary.date; })).slice(0, 366);
  }

  function transferCompletedHistoryToArchive(reason) {
    var today = todayDisplay();
    if (!Array.isArray(state.archivedRecords)) state.archivedRecords = [];
    var archMap = {};
    state.archivedRecords.forEach(function (ar) {
      if (ar && ar.id) archMap[toStableUuid(ar.id)] = ar;
    });
    var remaining = [];
    var movedCount = 0;
    var nowMs = Date.now();
    (state.records || []).forEach(function (r) {
      if (!r) return;
      var st = normalizeRecordStatus(r.status, r.signedOutEpochMs);
      var sameDay = isSameDayRecord(r, today);
      if (st === "SIGNED_OUT" && !sameDay) {
        var cid = toStableUuid(r.id);
        archMap[cid] = Object.assign({}, r, {
          status: "SIGNED_OUT",
          archivedAtEpochMs: r.archivedAtEpochMs || nowMs,
          archiveReason: r.archiveReason || reason || "MIDNIGHT_TRANSFER"
        });
        movedCount++;
      } else {
        remaining.push(r);
      }
    });
    if (movedCount > 0) {
      state.records = harmonizeRecordsList(remaining, state.departments);
      state.archivedRecords = Object.keys(archMap).map(function (k) { return archMap[k]; }).sort(function (a, b) {
        return Number(b.signedOutEpochMs || b.signedInEpochMs || 0) - Number(a.signedOutEpochMs || a.signedInEpochMs || 0);
      });
    }
    return movedCount;
  }

  function saveHistoryBeforeMidnight() {
    var today = todayDisplay();
    var nowMs = Date.now();
    var cu = currentUser();
    var todayCompleted = (state.records || []).filter(function (r) {
      return isSameDayRecord(r, today) && normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT";
    });
    var snap = buildDailySummary(today);
    upsertDailySummary(snap);
    state.historyBatchStatus = {
      lastSavedAtMs: nowMs,
      dateDisplay: today,
      savedCount: todayCompleted.length,
      savedBy: (cu && cu.fullName) || "Staff"
    };
    saveState();
    emitLiveActivity("HISTORY", "SAVED", "HISTORY_BATCH", "", "", 0, "Pre-12:00 AM History saved (" + todayCompleted.length + " record(s) ready for 12:00 AM permanent Archive).");
    render();
    showToast("Saved " + todayCompleted.length + " today's History record(s) before 12:00 AM — will transfer permanently into Archive at midnight.");
    syncWithSupabase(false, true);
    return todayCompleted.length;
  }

  function autoSaveTodayHistorySnapshot(reason) {
    try {
      var today = todayDisplay();
      var nowMs = Date.now();
      var cu = currentUser();
      var todayCompleted = (state.records || []).filter(function (r) {
        return isSameDayRecord(r, today) && normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT";
      });
      var snap = buildDailySummary(today);
      upsertDailySummary(snap);
      state.historyBatchStatus = {
        lastSavedAtMs: nowMs,
        dateDisplay: today,
        savedCount: todayCompleted.length,
        savedBy: (cu && cu.fullName) ? (cu.fullName + " (Auto)") : "Auto-Save",
        autoSaved: true,
        reason: reason || "DAILY_ACTION"
      };
    } catch (err) {}
  }

  function checkMidnightRollover(isBoot) {
    var nowDate = todayDisplay();
    if (!state.lastActiveDate) {
      state.lastActiveDate = nowDate;
      transferCompletedHistoryToArchive("MIDNIGHT_SEPARATION");
      saveState();
      return false;
    }
    if (state.lastActiveDate === nowDate) {
      if (isBoot) {
        var bootMoved = transferCompletedHistoryToArchive("MIDNIGHT_SEPARATION");
        if (bootMoved > 0) saveState();
      }
      return false;
    }

    var prevDate = state.lastActiveDate;
    var summary = buildDailySummary(prevDate);
    upsertDailySummary(summary);
    state.lastMidnightBanner = summary;
    captureArchiveSnapshots(true);
    var movedToArchive = transferCompletedHistoryToArchive("MIDNIGHT_ROLLOVER");

    // Automatically open a brand-new sheet page for every department on the new day (pagination layout unchanged)
    state.departments.forEach(function (d) {
      var cur = state.deptPages[d.id] || { activePage: 1, totalPages: 1 };
      var nextTotal = Math.max(1, Number(cur.totalPages || 1)) + 1;
      state.deptPages[d.id] = { activePage: nextTotal, totalPages: nextTotal, openedAtDate: nowDate };
      if (!isBoot) {
        pushPageToCloud(d.id, nextTotal, nowDate);
      }
    });

    state.lastActiveDate = nowDate;
    state.activeIntakeRow = 1;
    state.timeInRangeStart = 1;
    state.inlineDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: state.activeDeptId || "", pageNumber: 1, serial: 1 };
    activeTypingSlots = {};
    liveEntriesByKey = {};
    saveState();

    if (!isBoot) {
      render();
    }
    showToast("12:00 AM Rollover (" + nowDate + "): Transferred " + movedToArchive + " History record(s) permanently to Archive; prior awaiting patients moved to Unpicked Medication.");
    return true;
  }

  function renderMidnightBannerHtml() {
    var b = state.lastMidnightBanner;
    if (!b) return "";
    return '<div class="midnight-banner" role="status">' +
      '  <div style="flex:1;min-width:200px">' +
      '    <div style="font-size:11px;font-weight:800;letter-spacing:0.6px;color:#7DD3FC">🕛 12:00 AM ARCHIVE TRANSFER &amp; NEW DAY PAGE</div>' +
      '    <div style="font-size:13px;font-weight:800;margin-top:2px">' + esc(b.dateLabel || b.date) + ' Summary: ' + b.totalPatients + ' total • ' + b.completedCount + ' transferred to Archive • ' + b.awaitingCount + ' carried to Unpicked Medication</div>' +
      '    <div style="font-size:11px;color:#CBD5E1;margin-top:2px">New ongoing day active: ' + esc(fmtLiveDate()) + ' • Fresh Sheet Page ready at S/N #1.</div>' +
      '  </div>' +
      '  <button type="button" class="pill-btn" data-action="dismiss-midnight-banner">Dismiss</button>' +
      '</div>';
  }

  function renderDailySummaryCardHtml(compact) {
    var today = todayDisplay();
    var todaySum = buildDailySummary(today);
    var archive = Array.isArray(state.dailySummaries) ? state.dailySummaries.filter(function (s) { return s && s.date !== today; }) : [];
    var html = '<div class="card">' +
      '<div class="row-between" style="gap:8px;flex-wrap:wrap;margin-bottom:10px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">📅 Daily Page Activity Summary</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">' + esc(fmtLiveDate()) + ' • Auto-closes &amp; opens a new page at 12:00 Midnight</div></div>' +
      '  <button type="button" class="btn btn-outline" style="min-height:44px;padding:6px 12px" data-action="save-daily-summary-now">Save Snapshot</button>' +
      '</div>' +
      '<div class="daily-summary-grid">' +
      '  <div class="daily-summary-stat"><div class="val">' + todaySum.totalPatients + '</div><div class="lbl">Today Total</div></div>' +
      '  <div class="daily-summary-stat"><div class="val" style="color:var(--amber-text)">' + todaySum.awaitingCount + '</div><div class="lbl">Awaiting Out</div></div>' +
      '  <div class="daily-summary-stat"><div class="val" style="color:var(--emerald-text)">' + todaySum.completedCount + '</div><div class="lbl">Completed</div></div>' +
      '  <div class="daily-summary-stat"><div class="val">' + todaySum.pagesUsed + '</div><div class="lbl">Pages Active</div></div>' +
      '  <div class="daily-summary-stat"><div class="val">' + (todaySum.avgWaitMinutes != null ? todaySum.avgWaitMinutes + 'm' : '—') + '</div><div class="lbl">Avg Wait</div></div>' +
      '  <div class="daily-summary-stat" data-testid="daily_summary_feedback_box"><div class="val" style="color:var(--brand)">' + todaySum.totalFeedback + '</div><div class="lbl">Feedback</div>' +
      (todaySum.prevAwaitingFeedback > 0
        ? '<div style="font-size:10px;font-weight:800;color:#6B21A8;margin-top:2px">Today: ' + todaySum.currentDayFeedback + ' • Prev: ' + todaySum.prevAwaitingFeedback + '</div>'
        : '<div style="font-size:10px;font-weight:700;color:var(--muted);margin-top:2px">Curr + Prev Awaiting</div>') +
      '</div>' +
      '</div>';
    if (!compact) {
      if (todaySum.departments.length > 0) {
        html += '<div style="font-size:12px;font-weight:800;color:var(--brand);margin:6px 0 4px">Today by Department</div>' +
          '<div class="row-wrap" style="margin-bottom:8px">' +
          todaySum.departments.map(function (d) {
            return '<span class="chip chip-sky">' + esc(d.name) + ': ' + d.total + ' (' + d.completed + ' done)</span>';
          }).join("") +
          '</div>';
      }
      if (archive.length > 0) {
        html += '<div style="font-size:12px;font-weight:800;color:var(--brand);margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">Archived Midnight Summaries (' + archive.length + ' day' + (archive.length === 1 ? '' : 's') + ')</div>';
        archive.slice(0, 7).forEach(function (s) {
          html += '<div class="daily-archive-row">' +
            '<div class="row-between" style="gap:8px;flex-wrap:wrap">' +
            '  <div><strong>' + esc(s.dateLabel || s.date) + '</strong> <span style="font-size:11px;color:var(--muted)">(' + esc(s.date) + ')</span></div>' +
            '  <div class="row-wrap" style="gap:6px">' +
            '    <span class="chip chip-sky">Total: ' + s.totalPatients + '</span>' +
            '    <span class="chip chip-emerald">Done: ' + s.completedCount + '</span>' +
            '    <span class="chip chip-amber">Awaiting: ' + s.awaitingCount + '</span>' +
            '    <span class="chip chip-sky">Pages: ' + s.pagesUsed + '</span>' +
            '  </div>' +
            '</div>' +
            (s.avgWaitMinutes != null || s.totalFeedback ? '<div style="font-size:11px;color:var(--muted);margin-top:4px">' +
              (s.avgWaitMinutes != null ? 'Avg Wait: ' + s.avgWaitMinutes + 'm • ' : '') +
              'Feedback received: ' + (s.totalFeedback || 0) + '</div>' : '') +
            '</div>';
        });
      } else {
        html += '<div style="font-size:12px;color:var(--muted);margin-top:6px">Previous days appear here automatically after 12:00 Midnight (or tap Save Snapshot).</div>';
      }
    } else if (archive.length > 0) {
      var last = archive[0];
      html += '<div class="daily-archive-row" style="font-size:12px"><strong>Last Midnight Summary (' + esc(last.date) + '):</strong> ' +
        last.totalPatients + ' total • ' + last.completedCount + ' completed • ' + last.awaitingCount + ' awaiting • ' + last.pagesUsed + ' page(s)</div>';
    }
    html += '</div>';
    return html;
  }

  function normalizeDateDisplay(raw, fallbackEpochMs) {
    var s = String(raw || "").trim();
    var iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return iso[3] + "/" + iso[2] + "/" + iso[1].slice(-2);
    var dmy4 = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (dmy4) return dmy4[1] + "/" + dmy4[2] + "/" + dmy4[3].slice(-2);
    if (/^\d{2}\/\d{2}\/\d{2}$/.test(s)) return s;
    if (fallbackEpochMs) {
      var d = new Date(Number(fallbackEpochMs));
      if (!isNaN(d.getTime())) {
        return String(d.getDate()).padStart(2, "0") + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" + String(d.getFullYear()).slice(-2);
      }
    }
    return todayDisplay();
  }

  function normalizeRecordStatus(rawStatus, signedOutMs) {
    if (signedOutMs && Number(signedOutMs) > 0) return "SIGNED_OUT";
    var s = String(rawStatus || "").trim().toUpperCase();
    if (s === "SIGNED_OUT" || s === "OUT" || s === "COMPLETED" || s === "DISCHARGED" || s === "TIMED_OUT") return "SIGNED_OUT";
    return "SIGNED_IN";
  }

  function normalizeTypingField(rawField) {
    var f = String(rawField || "").trim().toUpperCase();
    if (f === "ID" || f === "HOSPITAL_ID" || f === "HID" || f === "ID_NUMBER") return "ID";
    if (f === "PHONE" || f === "PHONE_NUMBER" || f === "TEL" || f === "MOBILE") return "PHONE";
    return "NAME";
  }

  // Pure-JS MD5 -> RFC 4122 UUID v3 matching Java/Kotlin UUID.nameUUIDFromBytes(raw.toByteArray(UTF_8))
  function toStableUuid(raw) {
    var str = String(raw || "");
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)) {
      return str.toLowerCase();
    }
    function cmn(q, a, b, x, s, t) { a = (((a + q) | 0) + ((x + t) | 0)) | 0; return ((((a << s) | (a >>> (32 - s))) + b) | 0); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | ((~b) & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & (~d)), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | (~d)), a, b, x, s, t); }
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else if (code < 0xd800 || code >= 0xe000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      else {
        i++;
        var cp = 0x10000 + (((code & 0x3ff) << 10) | (str.charCodeAt(i) & 0x3ff));
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    var n = bytes.length;
    var words = [];
    for (var j = 0; j < n; j++) words[j >> 2] |= bytes[j] << ((j % 4) * 8);
    words[n >> 2] |= 0x80 << ((n % 4) * 8);
    var totalWords = (((n + 8) >>> 6) + 1) * 16;
    while (words.length < totalWords) words.push(0);
    words[totalWords - 2] = n * 8;
    var a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (var k = 0; k < totalWords; k += 16) {
      var oa = a, ob = b, oc = c, od = d;
      a = ff(a, b, c, d, words[k + 0], 7, -680876936); d = ff(d, a, b, c, words[k + 1], 12, -389564586);
      c = ff(c, d, a, b, words[k + 2], 17, 606105819); b = ff(b, c, d, a, words[k + 3], 22, -1044525330);
      a = ff(a, b, c, d, words[k + 4], 7, -176418897); d = ff(d, a, b, c, words[k + 5], 12, 1200080426);
      c = ff(c, d, a, b, words[k + 6], 17, -1473231341); b = ff(b, c, d, a, words[k + 7], 22, -45705983);
      a = ff(a, b, c, d, words[k + 8], 7, 1770035416); d = ff(d, a, b, c, words[k + 9], 12, -1958414417);
      c = ff(c, d, a, b, words[k + 10], 17, -42063); b = ff(b, c, d, a, words[k + 11], 22, -1990404162);
      a = ff(a, b, c, d, words[k + 12], 7, 1804603682); d = ff(d, a, b, c, words[k + 13], 12, -40341101);
      c = ff(c, d, a, b, words[k + 14], 17, -1502002290); b = ff(b, c, d, a, words[k + 15], 22, 1236535329);
      a = gg(a, b, c, d, words[k + 1], 5, -165796510); d = gg(d, a, b, c, words[k + 6], 9, -1069501632);
      c = gg(c, d, a, b, words[k + 11], 14, 643717713); b = gg(b, c, d, a, words[k + 0], 20, -373897302);
      a = gg(a, b, c, d, words[k + 5], 5, -701558691); d = gg(d, a, b, c, words[k + 10], 9, 38016083);
      c = gg(c, d, a, b, words[k + 15], 14, -660478335); b = gg(b, c, d, a, words[k + 4], 20, -405537848);
      a = gg(a, b, c, d, words[k + 9], 5, 568446438); d = gg(d, a, b, c, words[k + 14], 9, -1019803690);
      c = gg(c, d, a, b, words[k + 3], 14, -187363961); b = gg(b, c, d, a, words[k + 8], 20, 1163531501);
      a = gg(a, b, c, d, words[k + 13], 5, -1444681467); d = gg(d, a, b, c, words[k + 2], 9, -51403784);
      c = gg(c, d, a, b, words[k + 7], 14, 1735328473); b = gg(b, c, d, a, words[k + 12], 20, -1926607734);
      a = hh(a, b, c, d, words[k + 5], 4, -378558); d = hh(d, a, b, c, words[k + 8], 11, -2022574463);
      c = hh(c, d, a, b, words[k + 11], 16, 1839030562); b = hh(b, c, d, a, words[k + 14], 23, -35309556);
      a = hh(a, b, c, d, words[k + 1], 4, -1530992060); d = hh(d, a, b, c, words[k + 4], 11, 1272893353);
      c = hh(c, d, a, b, words[k + 7], 16, -155497632); b = hh(b, c, d, a, words[k + 10], 23, -1094730640);
      a = hh(a, b, c, d, words[k + 13], 4, 681279174); d = hh(d, a, b, c, words[k + 0], 11, -358537222);
      c = hh(c, d, a, b, words[k + 3], 16, -722521979); b = hh(b, c, d, a, words[k + 6], 23, 76029189);
      a = hh(a, b, c, d, words[k + 9], 4, -640364487); d = hh(d, a, b, c, words[k + 12], 11, -421815835);
      c = hh(c, d, a, b, words[k + 15], 16, 530742520); b = hh(b, c, d, a, words[k + 2], 23, -995338651);
      a = ii(a, b, c, d, words[k + 0], 6, -198630844); d = ii(d, a, b, c, words[k + 7], 10, 1126891415);
      c = ii(c, d, a, b, words[k + 14], 15, -1416354905); b = ii(b, c, d, a, words[k + 5], 21, -57434055);
      a = ii(a, b, c, d, words[k + 12], 6, 1700485571); d = ii(d, a, b, c, words[k + 3], 10, -1894986606);
      c = ii(c, d, a, b, words[k + 10], 15, -1051523); b = ii(b, c, d, a, words[k + 1], 21, -2054922799);
      a = ii(a, b, c, d, words[k + 8], 6, 1873313359); d = ii(d, a, b, c, words[k + 15], 10, -30611744);
      c = ii(c, d, a, b, words[k + 6], 15, -1560198380); b = ii(b, c, d, a, words[k + 13], 21, 1309151649);
      a = ii(a, b, c, d, words[k + 4], 6, -145523070); d = ii(d, a, b, c, words[k + 11], 10, -1120210379);
      c = ii(c, d, a, b, words[k + 2], 15, 718787259); b = ii(b, c, d, a, words[k + 9], 21, -343485551);
      a = (a + oa) | 0; b = (b + ob) | 0; c = (c + oc) | 0; d = (d + od) | 0;
    }
    var out = new Array(16);
    [a, b, c, d].forEach(function (val, idx) {
      out[idx * 4] = val & 0xff;
      out[idx * 4 + 1] = (val >>> 8) & 0xff;
      out[idx * 4 + 2] = (val >>> 16) & 0xff;
      out[idx * 4 + 3] = (val >>> 24) & 0xff;
    });
    out[6] = (out[6] & 0x0f) | 0x30; // UUID version 3
    out[8] = (out[8] & 0x3f) | 0x80; // RFC 4122 variant
    var hex = out.map(function (bVal) { return ("0" + (bVal & 0xff).toString(16)).slice(-2); }).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
  }

  function resolveLocalDeptId(rawDeptId, departmentsList) {
    var depts = departmentsList || (typeof state !== "undefined" && state.departments) || [];
    var target = String(rawDeptId || "");
    if (!target) return target;
    var targetLower = target.toLowerCase();
    for (var i = 0; i < depts.length; i++) {
      if (depts[i].id === target ||
          (depts[i].cloudId && String(depts[i].cloudId).toLowerCase() === targetLower) ||
          toStableUuid(depts[i].id) === targetLower) {
        return depts[i].id;
      }
    }
    return target;
  }

  var remotePageMetaByUuid = {};

  function cloudPageIdFor(deptId, pageNumber) {
    var localDept = resolveLocalDeptId(deptId);
    var pgNum = Math.max(1, Number(pageNumber || 1));
    var map = (typeof state !== "undefined" && state && state.cloudPageIds) ? state.cloudPageIds : {};
    var known = map[localDept + "::" + pgNum];
    if (known && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(known))) {
      return String(known).toLowerCase();
    }
    return toStableUuid("page-" + localDept + "-" + pgNum);
  }

  function canonicalizePageIdForDept(rawPageId, deptId) {
    var localDept = resolveLocalDeptId(deptId);
    var raw = String(rawPageId || "").trim();
    if (!raw) return "page-" + localDept + "-1";
    var rawLower = raw.toLowerCase();
    var meta = remotePageMetaByUuid[rawLower];
    if (meta && Number(meta.pageNumber || 0) >= 1) {
      var metaDept = meta.deptId ? resolveLocalDeptId(meta.deptId) : localDept;
      return "page-" + (metaDept || localDept) + "-" + Number(meta.pageNumber);
    }
    if (typeof state !== "undefined" && state && state.cloudPageIds) {
      var cloudKeys = Object.keys(state.cloudPageIds);
      for (var ci = 0; ci < cloudKeys.length; ci++) {
        var ck = cloudKeys[ci];
        if (String(state.cloudPageIds[ck] || "").toLowerCase() === rawLower) {
          var ckParts = ck.split("::");
          if (ckParts.length === 2 && Number(ckParts[1]) >= 1) {
            return "page-" + resolveLocalDeptId(ckParts[0]) + "-" + Number(ckParts[1]);
          }
        }
      }
    }
    var directMatch = raw.match(/^page-(.+)-(\d+)$/);
    if (directMatch) {
      var pNum = Math.max(1, Number(directMatch[2] || 1));
      return "page-" + localDept + "-" + pNum;
    }
    for (var n = 1; n <= 200; n++) {
      var candidate = "page-" + localDept + "-" + n;
      if (raw === candidate || toStableUuid(candidate) === rawLower) {
        return candidate;
      }
    }
    return raw;
  }

  function logicalPageGroupKey(pageId, deptId) {
    var canon = canonicalizePageIdForDept(pageId, deptId);
    var m = String(canon).match(/^page-.*-(\d+)$/);
    if (m) return "p" + m[1];
    return "p1";
  }

  function harmonizeRecordsList(recordsList, departmentsList) {
    if (!Array.isArray(recordsList)) return [];
    var depts = departmentsList || (typeof state !== "undefined" && state.departments) || [];
    var byCanonId = {};
    recordsList.forEach(function (r) {
      if (!r || typeof r !== "object") return;
      var deptId = resolveLocalDeptId(r.departmentId, depts);
      var outMs = r.signedOutEpochMs ? Number(r.signedOutEpochMs) : null;
      if (outMs && isNaN(outMs)) outMs = null;
      var inMs = r.signedInEpochMs ? Number(r.signedInEpochMs) : Date.now();
      if (isNaN(inMs)) inMs = Date.now();
      var origInMs = r.originalSignedInEpochMs ? Number(r.originalSignedInEpochMs) : null;
      if (origInMs && isNaN(origInMs)) origInMs = null;
      var recheckMs = r.recheckedInEpochMs ? Number(r.recheckedInEpochMs) : null;
      if (recheckMs && isNaN(recheckMs)) recheckMs = null;
      var cleanDispStatus = String(r.dispensingStatus || "NONE").toUpperCase();
      if (cleanDispStatus === "OWED") cleanDispStatus = "PENDING_RX";
      var cleanNotes = String(r.notes || "").replace(/\[OWED MEDICATION\]/gi, "").replace(/^\s*•\s*|\s*•\s*$/g, "").trim();
      var norm = Object.assign({}, r, {
        departmentId: deptId,
        pageId: canonicalizePageIdForDept(r.pageId, deptId),
        serialNumber: Math.max(1, Number(r.serialNumber || 1)),
        dateDisplay: normalizeDateDisplay(r.dateDisplay, inMs),
        signedInEpochMs: inMs,
        signedOutEpochMs: outMs,
        originalSignedInEpochMs: origInMs,
        originalDateDisplay: r.originalDateDisplay ? normalizeDateDisplay(r.originalDateDisplay, origInMs || inMs) : "",
        recheckedInEpochMs: recheckMs,
        referringDepartmentName: String(r.referringDepartmentName || "").trim(),
        dispensingStatus: cleanDispStatus,
        notes: cleanNotes,
        status: normalizeRecordStatus(r.status, outMs)
      });
      var cid = toStableUuid(norm.id);
      var prev = byCanonId[cid];
      if (!prev) {
        byCanonId[cid] = norm;
      } else {
        var prevOut = prev.status === "SIGNED_OUT";
        var normOut = norm.status === "SIGNED_OUT";
        if ((normOut && !prevOut) || (normOut === prevOut && Number(norm.updatedAt || 0) >= Number(prev.updatedAt || 0))) {
          byCanonId[cid] = norm;
        }
      }
    });

    var deduped = Object.keys(byCanonId).map(function (k) { return byCanonId[k]; });
    var groups = {};
    deduped.forEach(function (r) {
      var gk = r.departmentId + "::" + r.dateDisplay + "::" + logicalPageGroupKey(r.pageId, r.departmentId);
      if (!groups[gk]) groups[gk] = [];
      groups[gk].push(r);
    });

    var harmonized = [];
    Object.keys(groups).forEach(function (gk) {
      var list = groups[gk].slice().sort(function (a, b) {
        var tDiff = Number(a.signedInEpochMs || 0) - Number(b.signedInEpochMs || 0);
        if (tDiff !== 0) return tDiff;
        return String(toStableUuid(a.id)).localeCompare(String(toStableUuid(b.id)));
      });
      var usedSerials = {};
      list.forEach(function (rec) {
        var desired = Math.max(1, Number(rec.serialNumber || 1));
        if (!usedSerials[desired]) {
          usedSerials[desired] = true;
          harmonized.push(rec);
        } else {
          var cand = 1;
          while (usedSerials[cand]) cand++;
          usedSerials[cand] = true;
          harmonized.push(Object.assign({}, rec, {
            serialNumber: cand,
            syncedToCloud: false,
            updatedAt: Math.max(Number(rec.updatedAt || 0), Date.now())
          }));
        }
      });
    });

    harmonized.sort(function (a, b) {
      return Number(b.signedInEpochMs || 0) - Number(a.signedInEpochMs || 0);
    });
    return harmonized;
  }

  function fmtTime(ms) {
    if (!ms) return "—";
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: !state.use24Hour });
  }

  function fmtExactTime(ms) {
    if (!ms) return "—";
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: !state.use24Hour });
  }

  function fmtWaitDifference(signedInMs, signedOutMs, nowMs) {
    var inMs = Number(signedInMs || 0);
    if (!inMs) return "—";
    var outMs = signedOutMs ? Number(signedOutMs) : Math.max(Number(nowMs || Date.now()), inMs);
    var diffSec = Math.max(0, Math.floor((outMs - inMs) / 1000));
    var days = Math.floor(diffSec / 86400);
    var hrs = Math.floor((diffSec % 86400) / 3600);
    var mins = Math.floor((diffSec % 3600) / 60);
    var secs = diffSec % 60;
    var decMins = (diffSec / 60).toFixed(1);
    var prefix = signedOutMs ? "" : "Live: ";
    if (days > 0) {
      return prefix + days + "d " + hrs + "h " + mins + "m " + String(secs).padStart(2, "0") + "s";
    }
    if (hrs > 0) {
      return prefix + hrs + "h " + mins + "m " + String(secs).padStart(2, "0") + "s (" + decMins + "m)";
    }
    return prefix + mins + "m " + String(secs).padStart(2, "0") + "s (" + decMins + "m)";
  }

  function fmtLiveClock() {
    var d = new Date();
    return d.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: !state.use24Hour
    });
  }

  function getFeedbackOption(keyOrLabel) {
    if (!keyOrLabel) return null;
    var norm = String(keyOrLabel).trim().toLowerCase();
    return FEEDBACK_OPTIONS.find(function (f) {
      return f.key.toLowerCase() === norm ||
        f.label.toLowerCase() === norm ||
        f.buttonLabel.toLowerCase() === norm;
    }) || null;
  }

  function isPharmacyDept(dept) {
    if (!dept) return false;
    var code = String(dept.code || "").toUpperCase();
    var name = String(dept.name || "").toLowerCase();
    return Boolean(dept.isPharmacyDept) || code === "PHARM" || code === "PHARMACY" || code === "RX" || name.indexOf("pharmacy") !== -1;
  }

  function isRecordsDept(dept) {
    if (!dept) return false;
    var code = String(dept.code || "").toUpperCase();
    var name = String(dept.name || "").toLowerCase();
    return Boolean(dept.isRecordsDept) || code.indexOf("RECORDS") !== -1 || name.indexOf("records") !== -1;
  }

  function isAccidentEmergencyDept(dept) {
    if (!dept) return false;
    var id = String(dept.id || "").toLowerCase();
    var code = String(dept.code || "").toUpperCase();
    var name = String(dept.name || "").toUpperCase();
    return id === "dept-ae" ||
      code.indexOf("ACCIDENT") !== -1 ||
      code.indexOf("EMERGENCY") !== -1 ||
      code === "AE" ||
      code === "A&E" ||
      name.indexOf("ACCIDENT") !== -1 ||
      name.indexOf("EMERGENCY") !== -1;
  }

  function findPharmacyDeptPwa() {
    return (state.departments || []).find(function (d) { return isPharmacyDept(d); }) || null;
  }

  function findAeDeptPwa() {
    return (state.departments || []).find(function (d) { return isAccidentEmergencyDept(d); }) || null;
  }

  function getPhoneBlueprint() {
    return window.MEDBUTRACK_PHONE_BLUEPRINT || {};
  }

  var BP = getPhoneBlueprint();
  var ROW_CAPACITY = Number(BP.rowCapacity || 500);
  var ANNUAL_PATIENT_CAPACITY = Number(BP.annualCapacity || 25000);

  function getNavConfigForRole(role) {
    var bp = getPhoneBlueprint();
    var nav = bp.navigation || {};
    var labels = nav.labels || {
      ACTIONS: "Actions",
      DEPARTMENT_PAGE: "Departments",
      ADMIN_DASHBOARD: "Admin",
      STAFF_ACCOUNTS: "Accounts",
      CHAT: "Monitor",
      MY_ACCOUNT: "My Account",
      ADMIN_LOGIN: "Admin",
      PATIENT_HISTORY: "History",
      APP_INSTALL_SHARE: "Install"
    };
    var fallbackAvail = role === "ADMIN"
      ? ["ACTIONS", "DEPARTMENT_PAGE", "ADMIN_DASHBOARD", "STAFF_ACCOUNTS", "CHAT", "APP_INSTALL_SHARE"]
      : role === "PATIENT"
        ? ["ACTIONS", "PATIENT_HISTORY", "APP_INSTALL_SHARE"]
        : ["ACTIONS", "DEPARTMENT_PAGE", "CHAT", "APP_INSTALL_SHARE"];
    var fallbackBar = role === "ADMIN"
      ? ["ACTIONS", "DEPARTMENT_PAGE", "ADMIN_DASHBOARD", "MY_ACCOUNT", "STAFF_ACCOUNTS", "CHAT", "APP_INSTALL_SHARE"]
      : role === "PATIENT"
        ? ["ACTIONS", "PATIENT_HISTORY", "MY_ACCOUNT", "ADMIN_LOGIN", "APP_INSTALL_SHARE"]
        : ["ACTIONS", "DEPARTMENT_PAGE", "CHAT", "MY_ACCOUNT", "ADMIN_LOGIN", "APP_INSTALL_SHARE"];
    var avail = (nav.availableTabs && Array.isArray(nav.availableTabs[role]) && nav.availableTabs[role].length)
      ? nav.availableTabs[role]
      : fallbackAvail;
    var bar = (nav.navBarTabs && Array.isArray(nav.navBarTabs[role]) && nav.navBarTabs[role].length)
      ? nav.navBarTabs[role]
      : fallbackBar;
    return { labels: labels, availableTabs: avail, navBarTabs: bar };
  }

  function tabIcon(tabId) {
    switch (tabId) {
      case "ACTIONS": return "⚡";
      case "DEPARTMENT_PAGE": return "🏥";
      case "ADMIN_DASHBOARD": return "🛡️";
      case "STAFF_ACCOUNTS": return "🔐";
      case "CHAT": return "💬";
      case "MY_ACCOUNT": return "👤";
      case "ADMIN_LOGIN": return "🔑";
      case "PATIENT_HISTORY": return "📜";
      case "APP_INSTALL_SHARE": return "📲";
      default: return "•";
    }
  }

  function normalizeTabId(rawTab) {
    var map = {
      DEPARTMENTS: "DEPARTMENT_PAGE",
      ADMIN: "ADMIN_DASHBOARD",
      INSTALL: "APP_INSTALL_SHARE",
      ACCOUNT: "MY_ACCOUNT",
      PHARMACY: "ACTIONS"
    };
    var mapped = map[rawTab] || rawTab;
    var valid = ["ACTIONS", "DEPARTMENT_PAGE", "ADMIN_DASHBOARD", "STAFF_ACCOUNTS", "CHAT", "MY_ACCOUNT", "ADMIN_LOGIN", "PATIENT_HISTORY", "APP_INSTALL_SHARE"];
    return valid.indexOf(mapped) !== -1 ? mapped : "ACTIONS";
  }

  function createDefaultDepartments() {
    var bp = getPhoneBlueprint();
    if (Array.isArray(bp.departments) && bp.departments.length) {
      return bp.departments.map(function (d) {
        return {
          id: d.id,
          hospitalId: d.hospitalId || "default-hospital",
          name: d.name,
          code: d.code,
          isRecordsDept: Boolean(d.isRecordsDept),
          isPharmacyDept: Boolean(d.isPharmacyDept)
        };
      });
    }
    return [
      { id: "dept-pharmacy", hospitalId: "default-hospital", name: "PHARMACY", code: "PHARMACY", isRecordsDept: false, isPharmacyDept: true },
      { id: "dept-lab", hospitalId: "default-hospital", name: "LABORATORY", code: "LABORATORY", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-theater", hospitalId: "default-hospital", name: "THEATER", code: "THEATER", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-radiology", hospitalId: "default-hospital", name: "RADIOLOGY", code: "RADIOLOGY", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-gopd", hospitalId: "default-hospital", name: "GOPD", code: "GOPD", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-records", hospitalId: "default-hospital", name: "HOSPITAL RECORDS", code: "HOSPITAL_RECORDS", isRecordsDept: true, isPharmacyDept: false },
      { id: "dept-ae", hospitalId: "default-hospital", name: "ACCIDENT & EMERGENCY", code: "ACCIDENT_EMERGENCY", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-icu", hospitalId: "default-hospital", name: "ICU (INTENSIVE CARE UNIT)", code: "ICU_INTENSIVE_CARE_UNIT", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-maternity", hospitalId: "default-hospital", name: "MATERNITY", code: "MATERNITY", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-paediatrics", hospitalId: "default-hospital", name: "PAEDIATRICS", code: "PAEDIATRICS", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-male-ward", hospitalId: "default-hospital", name: "MALE WARD", code: "MALE_WARD", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-female-ward", hospitalId: "default-hospital", name: "FEMALE WARD", code: "FEMALE_WARD", isRecordsDept: false, isPharmacyDept: false },
      { id: "dept-special-ward", hospitalId: "default-hospital", name: "SPECIAL WARD", code: "SPECIAL_WARD", isRecordsDept: false, isPharmacyDept: false }
    ];
  }

  function createDefaultProfiles() {
    return [
      { id: "user-admin", departmentId: null, fullName: "Hospital Administrator", email: "admin@medqueue.local", password: "Admin@123", role: "ADMIN", isDefault: true },
      { id: "user-records", departmentId: "dept-records", fullName: "Hospital Records Desk", email: "records@medqueue.local", password: "Dept@123", role: "DEPARTMENT", isDefault: true },
      { id: "user-pharmacy", departmentId: "dept-pharmacy", fullName: "Pharmacy Desk", email: "pharmacy@medqueue.local", password: "Dept@123", role: "DEPARTMENT", isDefault: true },
      { id: "user-gopd", departmentId: "dept-gopd", fullName: "GOPD Triage Desk", email: "gopd@medqueue.local", password: "Dept@123", role: "DEPARTMENT", isDefault: true },
      { id: "user-lab", departmentId: "dept-lab", fullName: "Laboratory Desk", email: "lab@medqueue.local", password: "Dept@123", role: "DEPARTMENT", isDefault: true }
    ];
  }

  function mergeBlueprintDepartments(savedDepts) {
    var defaults = createDefaultDepartments();
    if (!Array.isArray(savedDepts) || !savedDepts.length) return defaults;
    var byCode = {};
    savedDepts.forEach(function (d) {
      byCode[String(d.code || d.id).toUpperCase()] = d;
    });
    var merged = defaults.map(function (def) {
      var codeKey = String(def.code || def.id).toUpperCase();
      return byCode[codeKey] || savedDepts.find(function (d) { return d.id === def.id; }) || def;
    });
    savedDepts.forEach(function (d) {
      var exists = merged.some(function (m) {
        return m.id === d.id || String(m.code || "").toUpperCase() === String(d.code || "").toUpperCase();
      });
      if (!exists) merged.push(d);
    });
    return merged;
  }

  function loadInitialState() {
    var cfg = window.MEDBUTRACK_CONFIG || {};
    var bp = getPhoneBlueprint();
    var saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch (e) {
      saved = null;
    }
    if (!saved) {
      try {
        saved = JSON.parse(localStorage.getItem(BACKUP_STORAGE_KEY) || "null");
      } catch (e2) {
        saved = null;
      }
    }
    var departments = mergeBlueprintDepartments(saved && saved.departments);
    var recoveredRecords = harmonizeRecordsList((saved && Array.isArray(saved.records)) ? saved.records : [], departments);
    var recoveredArchivedRecords = harmonizeRecordsList((saved && Array.isArray(saved.archivedRecords)) ? saved.archivedRecords : [], departments);
    var defaultHospital = bp.hospital || {
      id: "default-hospital",
      name: "MEDBURY MEDICAL SERVICES",
      address: "Out-Patient Services Directorate"
    };

    return {
      hospital: (saved && saved.hospital) || defaultHospital,
      departments: departments,
      profiles: (saved && Array.isArray(saved.profiles) && saved.profiles.length)
        ? saved.profiles
        : createDefaultProfiles(),
      records: recoveredRecords,
      archivedRecords: recoveredArchivedRecords,
      cancelledPrevDayRecords: (saved && Array.isArray(saved.cancelledPrevDayRecords)) ? saved.cancelledPrevDayRecords : [],
      historyBatchStatus: (saved && saved.historyBatchStatus && typeof saved.historyBatchStatus === "object")
        ? saved.historyBatchStatus
        : { lastSavedAtMs: null, dateDisplay: "", savedCount: 0, savedBy: "" },
      pendingChatDispatches: (saved && Array.isArray(saved.pendingChatDispatches)) ? saved.pendingChatDispatches : [],
      currentUserId: saved ? saved.currentUserId : null,
      historyPassword: (saved && saved.historyPassword) || DEFAULT_HISTORY_LOCK,
      historyUnlocked: false,
      use24Hour: saved && typeof saved.use24Hour === "boolean" ? saved.use24Hour : true,
      logoLocked: Boolean(saved && saved.logoLocked),
      deviceMode: (saved && saved.deviceMode === "STAFF_MONITOR") ? "STAFF_MONITOR" : "PATIENT_KIOSK",
      modeButtonLockedByDept: (saved && saved.modeButtonLockedByDept && typeof saved.modeButtonLockedByDept === "object") ? saved.modeButtonLockedByDept : {},
      autoUpdateEnabled: saved && typeof saved.autoUpdateEnabled === "boolean" ? saved.autoUpdateEnabled : true,
      voiceoverEnabled: saved && typeof saved.voiceoverEnabled === "boolean" ? saved.voiceoverEnabled : true,
      chatInviteVoiceoverEnabled: saved && typeof saved.chatInviteVoiceoverEnabled === "boolean" ? saved.chatInviteVoiceoverEnabled : true,
      voiceoverDisabledDepts: (saved && saved.voiceoverDisabledDepts && typeof saved.voiceoverDisabledDepts === "object") ? saved.voiceoverDisabledDepts : {},
      isMinimized: false,
      runningVersion: String(cfg.APP_VERSION || bp.versionName || "1.8"),
      runningVersionCode: Number(cfg.VERSION_CODE || bp.versionCode || 9),
      runningBuild: String(cfg.PWA_BUILD || bp.pwaBuild || "1.8.0.local"),
      updateInfo: {
        checking: false,
        available: false,
        latestVersion: "",
        latestBuild: "",
        releaseNotes: "",
        checkedAt: null,
        error: ""
      },
      activeTab: normalizeTabId((saved && saved.activeTab) || "ACTIONS"),
      activeDeptId: (saved && saved.activeDeptId) || (departments[0] ? departments[0].id : ""),
      deptPages: (saved && saved.deptPages && typeof saved.deptPages === "object") ? saved.deptPages : {},
      lastActiveDate: (saved && saved.lastActiveDate) || todayDisplay(),
      dailySummaries: (saved && Array.isArray(saved.dailySummaries)) ? saved.dailySummaries : [],
      archiveLocks: (saved && saved.archiveLocks && typeof saved.archiveLocks === "object") ? saved.archiveLocks : {},
      archiveSnapshots: (saved && Array.isArray(saved.archiveSnapshots)) ? saved.archiveSnapshots : [],
      lastArchiveSlotKey: (saved && typeof saved.lastArchiveSlotKey === "string") ? saved.lastArchiveSlotKey : "",
      lastMidnightBanner: (saved && saved.lastMidnightBanner) || null,
      timeInRangeStart: 1,
      activeIntakeRow: 1,
      // Manual-save forms stay purely in memory until the user taps their manual Save button
      // (never restored from auto-saved storage so stale drafts cannot lock or trap rows).
      inlineDraft: { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: "", pageNumber: 1, serial: 1 },
      signInDraft: { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: "" },
      chatMessages: (saved && Array.isArray(saved.chatMessages)) ? saved.chatMessages : [],
      chatInvitations: (saved && Array.isArray(saved.chatInvitations)) ? saved.chatInvitations : [],
      selectedChatChannelId: (saved && saved.selectedChatChannelId) || "all-departments",
      collisionAlert: null,
      pharmacySubTab: "AWAITING_CONSULT",
      stageView: null, // { deptId, stage: 'TIME_IN' | 'AWAITING' | 'TIME_OUT', verifyHid, selectedFeedback, selectedStars, feedbackComment }
      modal: null,
      historyKpiPeriod: "DAILY",
      authMode: "DEPARTMENT", // 'DEPARTMENT' | 'ADMIN'
      supabaseUrl: ((saved && saved.supabaseUrl) || cfg.SUPABASE_URL || (window.MEDBUTRACK_NATIVE_CONFIG && window.MEDBUTRACK_NATIVE_CONFIG.SUPABASE_URL) || "").trim(),
      supabaseAnonKey: ((saved && saved.supabaseAnonKey) || cfg.SUPABASE_ANON_KEY || (window.MEDBUTRACK_NATIVE_CONFIG && window.MEDBUTRACK_NATIVE_CONFIG.SUPABASE_ANON_KEY) || "").trim(),
      appShareWebUrl: (saved && saved.appShareWebUrl && isValidShareUrl(saved.appShareWebUrl) && !isLegacyPreviewUrl(saved.appShareWebUrl)) ? saved.appShareWebUrl.trim() : WEB_APP_URL,
      appShareApkUrl: (saved && saved.appShareApkUrl && isValidShareUrl(saved.appShareApkUrl) && !isLegacyPreviewUrl(saved.appShareApkUrl)) ? saved.appShareApkUrl.trim() : APK_DOWNLOAD_URL,
      cloudHospitalId: (saved && saved.cloudHospitalId) || "",
      cloudSession: (saved && saved.cloudSession) || null,
      lastSyncAt: (saved && saved.lastSyncAt) || null,
      syncStatus: "Local-First Ready",
      isSyncing: false,
      isOnline: navigator.onLine !== false,
      toast: ""
    };
  }

  var state = loadInitialState();

  function buildSerializableStateObject(recordsLimit) {
    var recs = Array.isArray(state.records) ? state.records : [];
    var archRecs = Array.isArray(state.archivedRecords) ? state.archivedRecords : [];
    var limitedRecs = (typeof recordsLimit === "number" && recordsLimit >= 0 && recs.length > recordsLimit)
      ? recs.slice(0, recordsLimit)
      : recs;
    var limitedArchRecs = (typeof recordsLimit === "number" && recordsLimit >= 0 && archRecs.length > recordsLimit)
      ? archRecs.slice(0, recordsLimit)
      : archRecs;
    return {
      hospital: state.hospital,
      departments: state.departments,
      profiles: state.profiles,
      records: limitedRecs,
      archivedRecords: limitedArchRecs,
      cancelledPrevDayRecords: Array.isArray(state.cancelledPrevDayRecords) ? state.cancelledPrevDayRecords.slice(0, 500) : [],
      historyBatchStatus: state.historyBatchStatus || { lastSavedAtMs: null, dateDisplay: "", savedCount: 0, savedBy: "" },
      pendingChatDispatches: Array.isArray(state.pendingChatDispatches) ? state.pendingChatDispatches.slice(-100) : [],
      recordsDeferredToIdb: limitedRecs.length < recs.length,
      currentUserId: state.currentUserId,
      historyPassword: state.historyPassword,
      use24Hour: state.use24Hour,
      logoLocked: Boolean(state.logoLocked),
      deviceMode: state.deviceMode === "STAFF_MONITOR" ? "STAFF_MONITOR" : "PATIENT_KIOSK",
      modeButtonLockedByDept: (state.modeButtonLockedByDept && typeof state.modeButtonLockedByDept === "object") ? state.modeButtonLockedByDept : {},
      autoUpdateEnabled: state.autoUpdateEnabled,
      voiceoverEnabled: state.voiceoverEnabled,
      chatInviteVoiceoverEnabled: state.chatInviteVoiceoverEnabled !== false,
      voiceoverDisabledDepts: state.voiceoverDisabledDepts,
      activeTab: state.activeTab,
      activeDeptId: state.activeDeptId,
      deptPages: state.deptPages,
      cloudPageIds: state.cloudPageIds || {},
      cloudHospitalId: state.cloudHospitalId || "",
      lastActiveDate: state.lastActiveDate || todayDisplay(),
      dailySummaries: Array.isArray(state.dailySummaries) ? state.dailySummaries.slice(0, 366) : [],
      archiveLocks: state.archiveLocks && typeof state.archiveLocks === "object" ? state.archiveLocks : {},
      archiveSnapshots: Array.isArray(state.archiveSnapshots) ? state.archiveSnapshots : [],
      lastArchiveSlotKey: state.lastArchiveSlotKey || "",
      lastMidnightBanner: state.lastMidnightBanner || null,
      chatMessages: state.chatMessages,
      chatInvitations: state.chatInvitations,
      selectedChatChannelId: state.selectedChatChannelId,
      supabaseUrl: state.supabaseUrl,
      supabaseAnonKey: state.supabaseAnonKey,
      appShareWebUrl: state.appShareWebUrl || WEB_APP_URL,
      appShareApkUrl: state.appShareApkUrl || APK_DOWNLOAD_URL,
      cloudSession: state.cloudSession,
      lastSyncAt: state.lastSyncAt,
      savedAt: Date.now()
    };
  }

  // ---- Permanent Secret ARCHIVE Vault (Salted SHA-256 Password + Key Lock + 12:00 AM/PM Auto-Save) ----
  var archiveUnlockedScopes = {};
  var archiveFailState = {};
  var archiveSelectedPeriod = "ALL";
  var archiveDeptFilter = "ALL";
  var archiveTab = "RECORDS";
  var archiveRecordSearch = "";
  var adminArchiveEditScope = "ALL";

  function archiveRandomSaltHex() {
    var bytes = new Uint8Array(16);
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  function sha256HexSyncFallback(str) {
    // Pure-JS compact SHA-256 fallback (UTF-8 encoded) for non-HTTPS contexts without WebCrypto
    function rightRotate(v, amt) { return (v >>> amt) | (v << (32 - amt)); }
    var utf8 = unescape(encodeURIComponent(String(str)));
    var words = [];
    for (var i = 0; i < utf8.length; i++) {
      words[i >> 2] |= (utf8.charCodeAt(i) & 0xff) << (24 - (i % 4) * 8);
    }
    var bitLen = utf8.length * 8;
    words[bitLen >> 5] |= 0x80 << (24 - bitLen % 32);
    words[((bitLen + 64 >> 9) << 4) + 15] = bitLen;
    var K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
    ];
    var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    var w = new Array(64);
    for (var j = 0; j < words.length; j += 16) {
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (var t = 0; t < 64; t++) {
        if (t < 16) w[t] = words[j + t] | 0;
        else {
          var s0 = rightRotate(w[t - 15], 7) ^ rightRotate(w[t - 15], 18) ^ (w[t - 15] >>> 3);
          var s1 = rightRotate(w[t - 2], 17) ^ rightRotate(w[t - 2], 19) ^ (w[t - 2] >>> 10);
          w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
        }
        var S1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
        var ch = (e & f) ^ ((~e) & g);
        var temp1 = (h + S1 + ch + K[t] + w[t]) | 0;
        var S0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + temp1) | 0; d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map(function (n) { return ("00000000" + (n >>> 0).toString(16)).slice(-8); }).join("");
  }

  function archiveHashWithSalt(saltHex, secret) {
    var input = String(saltHex || "") + ":" + String(secret || "").trim();
    if (window.crypto && window.crypto.subtle && typeof TextEncoder !== "undefined") {
      return window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)).then(function (buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
      }).catch(function () {
        return sha256HexSyncFallback(input);
      });
    }
    return Promise.resolve(sha256HexSyncFallback(input));
  }

  function archiveConstTimeEqual(a, b) {
    var sa = String(a || "");
    var sb = String(b || "");
    if (sa.length !== sb.length) return false;
    var diff = 0;
    for (var i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
    return diff === 0;
  }

  function getCurrentArchiveSlotMeta(nowMs) {
    var d = new Date(nowMs || Date.now());
    var dateKey = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    var slot = d.getHours() >= 12 ? "12:00" : "00:00";
    return { dateKey: dateKey, slot: slot, slotKey: dateKey + "_" + slot };
  }

  function captureArchiveSnapshots(forceManual) {
    var nowMs = Date.now();
    var meta = getCurrentArchiveSlotMeta(nowMs);
    var cycleSlot = forceManual ? "MANUAL" : meta.slot;
    if (!forceManual && state.lastArchiveSlotKey === meta.slotKey) return 0;
    if (!Array.isArray(state.archiveSnapshots)) state.archiveSnapshots = [];
    var kpi = computeFullKpiAnalysis(state.records || [], state.departments || [], "DAILY");
    var dateDisp = todayDisplay();
    var byId = {};
    state.archiveSnapshots.forEach(function (s) { if (s && s.snapshotId) byId[s.snapshotId] = s; });
    var written = 0;
    (kpi.allPeriodSummaries || []).forEach(function (ps) {
      var allRecs = (state.records || []).filter(function (r) { return isRecordInKpiPeriod(r, ps.periodKey, nowMs); });
      var allFirstIn = allRecs.length ? allRecs.reduce(function (mn, r) { return Math.min(mn, Number(r.signedInEpochMs || mn)); }, Number(allRecs[0].signedInEpochMs || nowMs)) : null;
      var allOutRecs = allRecs.filter(function (r) { return r.signedOutEpochMs; });
      var allLastOut = allOutRecs.length ? allOutRecs.reduce(function (mx, r) { return Math.max(mx, Number(r.signedOutEpochMs || 0)); }, 0) : null;
      var allId = meta.dateKey + "_" + cycleSlot + (forceManual ? ("_" + nowMs) : "") + "_ALL_" + ps.periodKey;
      byId[allId] = {
        snapshotId: allId, dateKey: meta.dateKey, dateDisplay: dateDisp, cycleSlot: cycleSlot,
        periodKey: ps.periodKey, periodLabel: ps.label, retentionLabel: ps.retentionLabel,
        scopeKey: "ALL", departmentName: "All Departments (Hospital-Wide)",
        totalSignedIn: ps.totalSignedIn, totalSignedOut: ps.totalSignedOut, didNotSignOut: ps.didNotSignOut,
        less15: ps.less15, less15Pct: ps.less15Pct, greater15: ps.greater15, greater15Pct: ps.greater15Pct,
        ge15: ps.ge15, ge15Pct: ps.ge15Pct, avgWait: ps.avgWait,
        achieved100: ps.totalSignedIn > 0 && ps.less15 >= ps.totalSignedIn,
        firstSignInMs: allFirstIn, lastSignOutMs: allLastOut,
        feedbackCount: allRecs.filter(recordHasFeedback).length, capturedAtMs: nowMs
      };
      written++;
      (ps.deptPeriodKpis || []).forEach(function (dk) {
        var dId = meta.dateKey + "_" + cycleSlot + (forceManual ? ("_" + nowMs) : "") + "_" + dk.dept.id + "_" + ps.periodKey;
        var dRecs = allRecs.filter(function (r) { return r.departmentId === dk.dept.id; });
        byId[dId] = {
          snapshotId: dId, dateKey: meta.dateKey, dateDisplay: dateDisp, cycleSlot: cycleSlot,
          periodKey: ps.periodKey, periodLabel: ps.label, retentionLabel: ps.retentionLabel,
          scopeKey: dk.dept.id, departmentName: dk.dept.name,
          totalSignedIn: dk.totalSignedIn, totalSignedOut: dk.totalSignedOut, didNotSignOut: dk.didNotSignOut,
          less15: dk.less15, less15Pct: dk.less15Pct, greater15: dk.greater15, greater15Pct: dk.greater15Pct,
          ge15: dk.ge15, ge15Pct: dk.ge15Pct, avgWait: dk.avgWait,
          achieved100: dk.totalSignedIn > 0 && dk.less15 >= dk.totalSignedIn,
          firstSignInMs: dk.firstSignInMs, lastSignOutMs: dk.lastSignOutMs,
          feedbackCount: dRecs.filter(recordHasFeedback).length, capturedAtMs: nowMs
        };
        written++;
      });
    });
    state.archiveSnapshots = Object.keys(byId).map(function (k) { return byId[k]; }).sort(function (a, b) {
      return Number(b.capturedAtMs || 0) - Number(a.capturedAtMs || 0);
    });
    if (!forceManual) state.lastArchiveSlotKey = meta.slotKey;
    saveState();
    return written;
  }

  function checkTwelveHourArchive(isBoot) {
    var written = captureArchiveSnapshots(false);
    if (written > 0 && !isBoot) {
      var slotLbl = getCurrentArchiveSlotMeta(Date.now()).slot === "12:00" ? "12:00 PM" : "12:00 AM";
      showToast("Archive Auto-Save (" + slotLbl + "): Permanently stored " + written + " multi-period snapshots.");
    }
    return written;
  }

  function renderAdminArchiveLockCardHtml() {
    if (!state.archiveLocks || typeof state.archiveLocks !== "object") state.archiveLocks = {};
    var editScope = adminArchiveEditScope || "ALL";
    var isCfg = Boolean(state.archiveLocks[editScope]);
    var snapCount = Array.isArray(state.archiveSnapshots) ? state.archiveSnapshots.length : 0;
    var archRecCount = Array.isArray(state.archivedRecords) ? state.archivedRecords.length : 0;
    var editLabel = editScope === "ALL" ? "Master Admin (All Departments)" : ((getDepartmentById(editScope) || {}).name || editScope);
    var opts = '<option value="ALL"' + (editScope === "ALL" ? " selected" : "") + '>Master Admin (All Departments)' + (state.archiveLocks["ALL"] ? " 🔒" : "") + '</option>';
    (state.departments || []).forEach(function (d) {
      opts += '<option value="' + esc(d.id) + '"' + (editScope === d.id ? " selected" : "") + '>' + esc(d.name) + (state.archiveLocks[d.id] ? " 🔒" : "") + '</option>';
    });
    return '<div class="card" style="border-color:var(--brand)">' +
      '<div class="row-between" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">🔐 Secret ARCHIVE Vault &amp; Password/Key Locks</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">Permanent post-12:00 AM History records + Daily/Weekly/Monthly/Yearly snapshots • Separated from History</div></div>' +
      '  <span class="chip ' + (isCfg ? "chip-emerald" : "chip-amber") + '">' + (isCfg ? "LOCK SET" : "NOT SET") + '</span>' +
      '</div>' +
      '<div style="font-size:12px;font-family:monospace;font-weight:700;color:var(--brand);margin-bottom:10px">Archived Patient Records: ' + archRecCount + ' • Snapshots: ' + snapCount + ' • Last 12:00 Cycle: ' + esc(state.lastArchiveSlotKey || "Pending") + '</div>' +
      '<div class="row-wrap" style="margin-bottom:12px">' +
      '  <button type="button" class="btn btn-primary" data-open-archive="ALL">🔒 Open Secret ARCHIVE</button>' +
      '  <button type="button" class="btn btn-emerald" data-action="archive-all-now">💾 Archive Snapshots Now</button>' +
      '</div>' +
      '<form id="adminArchiveLockForm" style="border-top:1px solid var(--border);padding-top:10px">' +
      '  <div class="field"><label>Select Scope (Editing: ' + esc(editLabel) + ')</label><select id="admArchScope">' + opts + '</select></div>' +
      '  <div class="grid-2">' +
      '    <div class="field"><label>Archive Password (min 6 chars)</label><input type="password" id="admArchPw" minlength="6" placeholder="Set Archive password" required /></div>' +
      '    <div class="field"><label>Archive Secret Key (min 4 chars)</label><input type="password" id="admArchKey" minlength="4" placeholder="Set Secret key" required /></div>' +
      '  </div>' +
      '  <div class="row-wrap"><button type="submit" class="btn btn-primary">Save Password &amp; Key Lock</button>' +
      (editScope !== "ALL" ? '<button type="button" class="btn btn-outline" data-open-archive="' + esc(editScope) + '">Open Dept Archive</button>' : '') +
      '  </div></form></div>';
  }

  function idbOpen() {
    if (idbDbPromise) return idbDbPromise;
    if (typeof indexedDB === "undefined") {
      return Promise.resolve(null);
    }
    idbDbPromise = new Promise(function (resolve) {
      try {
        var req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = function (event) {
          var db = event.target.result;
          if (!db.objectStoreNames.contains("kv_state")) {
            db.createObjectStore("kv_state", { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains("attendance_records")) {
            db.createObjectStore("attendance_records", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("pages")) {
            db.createObjectStore("pages", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("offline_queue")) {
            var qStore = db.createObjectStore("offline_queue", { keyPath: "id" });
            qStore.createIndex("seq", "seq", { unique: false });
          }
        };
        req.onsuccess = function (event) {
          var db = event.target.result;
          db.onversionchange = function () {
            try { db.close(); } catch (e) {}
            idbDbPromise = null;
          };
          resolve(db);
        };
        req.onerror = function () { resolve(null); };
        req.onblocked = function () { resolve(null); };
      } catch (e) {
        resolve(null);
      }
    });
    return idbDbPromise;
  }

  function idbGetAll(storeName) {
    return idbOpen().then(function (db) {
      if (!db) return [];
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(storeName, "readonly");
          var store = tx.objectStore(storeName);
          var req = store.getAll();
          req.onsuccess = function () { resolve(Array.isArray(req.result) ? req.result : []); };
          req.onerror = function () { resolve([]); };
        } catch (e) {
          resolve([]);
        }
      });
    });
  }

  function idbGetOne(storeName, key) {
    return idbOpen().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(storeName, "readonly");
          var req = tx.objectStore(storeName).get(key);
          req.onsuccess = function () { resolve(req.result || null); };
          req.onerror = function () { resolve(null); };
        } catch (e) {
          resolve(null);
        }
      });
    });
  }

  function computeRecordsDirtySig(recs) {
    var list = Array.isArray(recs) ? recs : [];
    var maxU = 0;
    for (var i = 0; i < list.length; i++) {
      var u = Number((list[i] && (list[i].updatedAt || list[i].signedOutEpochMs || list[i].signedInEpochMs)) || 0);
      if (u > maxU) maxU = u;
    }
    return list.length + ":" + maxU;
  }

  function idbPersistSnapshot(stateObj, fullRecords) {
    var recs = Array.isArray(fullRecords) ? fullRecords : (Array.isArray(stateObj.records) ? stateObj.records : []);
    var recSig = computeRecordsDirtySig(recs);
    var shouldWriteRecords = (recSig !== idbLastRecordsSig);
    return idbOpen().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var stores = shouldWriteRecords ? ["kv_state", "attendance_records", "pages"] : ["kv_state", "pages"];
          var tx = db.transaction(stores, "readwrite");
          var kv = tx.objectStore("kv_state");
          var pgStore = tx.objectStore("pages");

          kv.put({ key: "app_state", value: stateObj, updatedAt: Date.now() });

          if (shouldWriteRecords) {
            var recStore = tx.objectStore("attendance_records");
            recStore.clear();
            for (var i = 0; i < recs.length; i++) {
              var r = recs[i];
              if (r && r.id) {
                recStore.put(Object.assign({}, r, { id: String(r.id) }));
              }
            }
          }

          pgStore.clear();
          var dPages = stateObj.deptPages || {};
          Object.keys(dPages).forEach(function (dId) {
            var info = dPages[dId] || { activePage: 1, totalPages: 1 };
            pgStore.put({
              id: String(dId),
              deptId: String(dId),
              activePage: Math.max(1, Number(info.activePage || 1)),
              totalPages: Math.max(1, Number(info.totalPages || 1)),
              openedAtDate: info.openedAtDate || todayDisplay(),
              updatedAt: Date.now()
            });
          });

          tx.oncomplete = function () {
            if (shouldWriteRecords) idbLastRecordsSig = recSig;
            resolve(true);
          };
          tx.onerror = function () { resolve(false); };
          tx.onabort = function () { resolve(false); };
        } catch (e) {
          resolve(false);
        }
      });
    });
  }

  function enqueueOfflineMutation(table, op, entityId, payload) {
    var cleanTable = String(table || "attendance_records").toLowerCase();
    var cleanOp = String(op || "UPSERT").toUpperCase();
    var cleanEntity = String(entityId || "");
    if (!cleanEntity) return Promise.resolve(false);
    var queueKey = cleanTable + "::" + cleanEntity;
    var item = {
      id: queueKey,
      seq: ++idbSeqCounter,
      table: cleanTable,
      op: cleanOp,
      entityId: cleanEntity,
      payload: payload || null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    return idbOpen().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction("offline_queue", "readwrite");
          var store = tx.objectStore("offline_queue");
          store.put(item);
          var cntReq = store.count();
          cntReq.onsuccess = function () {
            pendingOfflineQueueCount = Number(cntReq.result || 0);
            updateNonDestructiveChrome();
          };
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (e) {
          resolve(false);
        }
      });
    });
  }

  function getQueuedOfflineMutations() {
    return idbGetAll("offline_queue").then(function (items) {
      items.sort(function (a, b) {
        return Number(a.seq || 0) - Number(b.seq || 0);
      });
      pendingOfflineQueueCount = items.length;
      return items;
    });
  }

  function removeOfflineQueueKeys(keys) {
    if (!Array.isArray(keys) || !keys.length) return Promise.resolve(true);
    return idbOpen().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction("offline_queue", "readwrite");
          var store = tx.objectStore("offline_queue");
          for (var i = 0; i < keys.length; i++) {
            if (keys[i]) store.delete(keys[i]);
          }
          var cntReq = store.count();
          cntReq.onsuccess = function () {
            pendingOfflineQueueCount = Number(cntReq.result || 0);
            updateNonDestructiveChrome();
          };
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (e) {
          resolve(false);
        }
      });
    });
  }

  function clearOfflineQueueForEntityIds(table, entityIds) {
    if (!Array.isArray(entityIds) || !entityIds.length) return Promise.resolve(true);
    var keys = entityIds.map(function (eid) { return String(table || "attendance_records").toLowerCase() + "::" + String(eid); });
    return removeOfflineQueueKeys(keys);
  }

  function hydrateFromIndexedDb() {
    return Promise.all([
      idbGetOne("kv_state", "app_state"),
      idbGetAll("attendance_records"),
      idbGetAll("pages"),
      getQueuedOfflineMutations()
    ]).then(function (results) {
      idbHydrated = true;
      var kvDoc = results[0];
      var idbRecords = Array.isArray(results[1]) ? results[1] : [];
      var idbPages = Array.isArray(results[2]) ? results[2] : [];
      var queuedOps = Array.isArray(results[3]) ? results[3] : [];
      var changed = false;

      if (kvDoc && kvDoc.value && typeof kvDoc.value === "object") {
        var kvVal = kvDoc.value;
        if (!state.records.length && Array.isArray(kvVal.records) && kvVal.records.length) {
          state.records = harmonizeRecordsList(kvVal.records, state.departments);
          changed = true;
        }
        if ((!state.chatMessages || !state.chatMessages.length) && Array.isArray(kvVal.chatMessages) && kvVal.chatMessages.length) {
          state.chatMessages = kvVal.chatMessages;
          changed = true;
        }
        if ((!state.cloudSession || !state.cloudSession.accessToken) && kvVal.cloudSession && kvVal.cloudSession.accessToken) {
          state.cloudSession = kvVal.cloudSession;
          changed = true;
        }
        if (!state.currentUserId && kvVal.currentUserId) {
          state.currentUserId = kvVal.currentUserId;
          changed = true;
        }
        if (kvVal.cloudHospitalId && !state.cloudHospitalId) {
          state.cloudHospitalId = kvVal.cloudHospitalId;
          changed = true;
        }
        if ((!state.archivedRecords || !state.archivedRecords.length) && Array.isArray(kvVal.archivedRecords) && kvVal.archivedRecords.length) {
          state.archivedRecords = harmonizeRecordsList(kvVal.archivedRecords, state.departments);
          changed = true;
        }
        if ((!state.historyBatchStatus || !state.historyBatchStatus.lastSavedAtMs) && kvVal.historyBatchStatus && kvVal.historyBatchStatus.lastSavedAtMs) {
          state.historyBatchStatus = kvVal.historyBatchStatus;
        }
        if ((!state.pendingChatDispatches || !state.pendingChatDispatches.length) && Array.isArray(kvVal.pendingChatDispatches) && kvVal.pendingChatDispatches.length) {
          state.pendingChatDispatches = kvVal.pendingChatDispatches;
        }
        if (kvVal.cloudPageIds && typeof kvVal.cloudPageIds === "object") {
          state.cloudPageIds = Object.assign({}, kvVal.cloudPageIds, state.cloudPageIds || {});
        }
      }

      if (idbPages.length > 0) {
        idbPages.forEach(function (pg) {
          if (!pg || !pg.deptId) return;
          var cur = state.deptPages[pg.deptId];
          var pgTotal = Math.max(1, Number(pg.totalPages || 1));
          var pgActive = Math.max(1, Number(pg.activePage || 1));
          if (!cur || pgTotal > Number(cur.totalPages || 1)) {
            state.deptPages[pg.deptId] = {
              activePage: Math.min(pgTotal, cur ? Math.max(pgActive, Number(cur.activePage || 1)) : pgActive),
              totalPages: pgTotal,
              openedAtDate: pg.openedAtDate || todayDisplay()
            };
            changed = true;
          }
        });
      }

      var pendingDeleteMap = {};
      var pendingUpsertRecords = [];
      queuedOps.forEach(function (q) {
        if (!q || q.table !== "attendance_records") return;
        var canonQ = toStableUuid(q.entityId);
        if (q.op === "DELETE") {
          pendingDeleteMap[canonQ] = true;
        } else if (q.op === "UPSERT" && q.payload && typeof q.payload === "object") {
          pendingUpsertRecords.push(Object.assign({}, q.payload, { syncedToCloud: false }));
        }
      });

      if (idbRecords.length > 0 || pendingUpsertRecords.length > 0 || Object.keys(pendingDeleteMap).length > 0) {
        var byUuid = {};
        state.records.forEach(function (r) {
          if (!r || !r.id) return;
          var c = toStableUuid(r.id);
          if (!pendingDeleteMap[c]) byUuid[c] = r;
        });
        idbRecords.concat(pendingUpsertRecords).forEach(function (ir) {
          if (!ir || !ir.id) return;
          var c = toStableUuid(ir.id);
          if (pendingDeleteMap[c]) return;
          var cur = byUuid[c];
          if (!cur) {
            byUuid[c] = ir;
            changed = true;
          } else {
            var curOut = normalizeRecordStatus(cur.status, cur.signedOutEpochMs) === "SIGNED_OUT";
            var incOut = normalizeRecordStatus(ir.status, ir.signedOutEpochMs) === "SIGNED_OUT";
            if ((incOut && !curOut) || Number(ir.updatedAt || 0) > Number(cur.updatedAt || 0) || (ir.syncedToCloud === false && cur.syncedToCloud !== false)) {
              byUuid[c] = ir;
              changed = true;
            }
          }
        });
        var mergedIdbList = Object.keys(byUuid).map(function (k) { return byUuid[k]; });
        if (changed) {
          state.records = harmonizeRecordsList(mergedIdbList, state.departments);
        }
      }

      if (changed) {
        try {
          var serialized = JSON.stringify(buildSerializableStateObject(state.records.length > 2500 ? 1500 : undefined));
          localStorage.setItem(STORAGE_KEY, serialized);
          localStorage.setItem(BACKUP_STORAGE_KEY, serialized);
        } catch (e) {
          try {
            var compactSer = JSON.stringify(buildSerializableStateObject(500));
            localStorage.setItem(STORAGE_KEY, compactSer);
          } catch (e2) {}
        }
        refreshLiveQueuePreservingTyping();
      } else {
        updateNonDestructiveChrome();
      }
      return { changed: changed, queuedCount: queuedOps.length };
    });
  }

  function saveState() {
    var lsObj = buildSerializableStateObject(state.records.length > 2500 ? 1500 : undefined);
    try {
      var snapshot = JSON.stringify(lsObj);
      localStorage.setItem(STORAGE_KEY, snapshot);
      localStorage.setItem(BACKUP_STORAGE_KEY, snapshot);
    } catch (e) {
      try {
        var compact = JSON.stringify(buildSerializableStateObject(500));
        localStorage.setItem(STORAGE_KEY, compact);
        localStorage.setItem(BACKUP_STORAGE_KEY, compact);
      } catch (e2) {}
    }
    var idbMetaObj = buildSerializableStateObject(0);
    idbPersistSnapshot(idbMetaObj, state.records);
  }

  // Non-destructive toast overlay so typed Patient Name/ID inputs are NEVER wiped
  function renderToastHost() {
    var host = document.getElementById("toastHost");
    if (!host) {
      host = document.createElement("div");
      host.id = "toastHost";
      document.body.appendChild(host);
    }
    host.innerHTML = state.toast ? '<div class="toast">' + esc(state.toast) + '</div>' : '';
  }

  function showToast(msg) {
    state.toast = msg;
    renderToastHost();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      state.toast = "";
      renderToastHost();
    }, 3200);
  }

  function timeOfDayGreeting() {
    var hour = new Date().getHours();
    if (hour < 12) return "Good morning!";
    if (hour < 17) return "Good afternoon!";
    return "Good evening!";
  }

  function isDeptVoiceoverEnabled(deptId) {
    if (!deptId) return true;
    var map = state.voiceoverDisabledDepts;
    return !(map && map[deptId] === true);
  }

  function isVoiceoverActiveForDept(deptId) {
    if (!state.voiceoverEnabled) return false;
    var targetId = deptId || (state.stageView && state.stageView.deptId) || state.activeDeptId || "";
    return isDeptVoiceoverEnabled(targetId);
  }

  function speakVoiceover(text, interrupt, deptId) {
    if (!isVoiceoverActiveForDept(deptId)) return;
    var clean = String(text || "").trim();
    if (!clean) return;
    voiceLastGlobalSpeakMs = Date.now();
    // Prefer Android native TextToSpeech when running inside the unified APK shell
    if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.speakText === "function") {
      try {
        window.MedbutrackNativeBridge.speakText(clean, interrupt !== false);
        return;
      } catch (e) {}
    }
    if (!("speechSynthesis" in window) || typeof window.SpeechSynthesisUtterance !== "function") return;
    try {
      if (interrupt !== false) {
        window.speechSynthesis.cancel();
      }
      var utter = new window.SpeechSynthesisUtterance(clean);
      utter.rate = 0.96;
      utter.pitch = 1.0;
      utter.volume = 1.0;
      window.speechSynthesis.speak(utter);
    } catch (e) {}
  }

  function speakVoiceoverThrottled(key, text, cooldownMs, interrupt, deptId) {
    if (!isVoiceoverActiveForDept(deptId)) return;
    var now = Date.now();
    var cd = Number(cooldownMs || 7500);
    if (now - Number(voiceCooldownByKey[key] || 0) < cd) return;
    if (!interrupt && now - voiceLastGlobalSpeakMs < 2200) return;
    voiceCooldownByKey[key] = now;
    speakVoiceover(text, Boolean(interrupt), deptId);
  }

  function speakTimeInWelcome(deptId) {
    speakVoiceover("Welcome, type in your name, ID number, and phone number.", true, deptId);
  }

  function speakTimeOutPrompt(deptId) {
    speakVoiceover("kindly confirm your ID number and give us your feedback, thank you", true, deptId);
  }

  var announcedChatInviteIds = {};

  function speakChatInviteVoiceover(fromDepartmentName) {
    if (!isStaffMonitorMode()) return;
    if (!state || state.chatInviteVoiceoverEnabled === false) return;
    var u = currentUser();
    if (!u || u.role === "PATIENT") return;
    var deptLabel = String(fromDepartmentName || "another department").trim();
    var phrase = "Accept live chat invitation from " + deptLabel;
    if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.speakText === "function") {
      try {
        window.MedbutrackNativeBridge.speakText(phrase, true);
        return;
      } catch (e) {}
    }
    if (!("speechSynthesis" in window) || typeof window.SpeechSynthesisUtterance !== "function") return;
    try {
      window.speechSynthesis.cancel();
      var utter = new window.SpeechSynthesisUtterance(phrase);
      utter.rate = 0.96;
      utter.pitch = 1.0;
      utter.volume = 1.0;
      window.speechSynthesis.speak(utter);
    } catch (e) {}
  }

  function maybeAnnounceIncomingChatInvitations() {
    if (!isStaffMonitorMode()) return;
    if (!state || state.chatInviteVoiceoverEnabled === false) return;
    var pending = getPendingInvitationsForCurrentUser();
    for (var i = 0; i < pending.length; i++) {
      var inv = pending[i];
      if (!inv || !inv.id || announcedChatInviteIds[inv.id]) continue;
      announcedChatInviteIds[inv.id] = true;
      speakChatInviteVoiceover(inv.fromDepartmentName || "ANOTHER DEPARTMENT");
      break;
    }
  }

  function getTypingCue(category, field, isRemote) {
    var cat = String(category || "QUEUE").toUpperCase();
    var f = String(field || "NAME").toUpperCase();
    if (cat === "CHAT") return isRemote ? "Live chat message being typed." : "Typing message.";
    if (cat === "REFERRALS") return isRemote ? "Live referral details being entered." : "Entering referral details.";
    if (cat === "SHIFTS") return "Updating shift details.";
    if (cat === "PHARMACY") return "Updating pharmacy details.";
    if (cat === "ADMIN") return "Updating admin settings.";
    if (cat === "STAFF") return "Updating staff account details.";
    if (cat === "SECURITY") return "Updating security settings.";
    if (f === "ID") return isRemote ? "Patient ID number being entered." : "Typing ID number.";
    if (f === "PHONE") return isRemote ? "Patient phone number being entered." : "Typing phone number.";
    if (f === "NAME") return isRemote ? "Patient name being entered." : "Typing patient name.";
    return isRemote ? "Patient details being entered." : "Typing details.";
  }

  function isUserActivelyTyping() {
    var ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/i.test(ae.tagName || "")) {
      var appEl = document.getElementById("app");
      if (appEl && appEl.contains(ae)) return true;
    }
    if (state.modal && (state.modal.type === "SIGN_IN" || state.modal.type === "SIGN_OUT" || state.modal.type === "PHARM_CHECKIN" || state.modal.type === "EDIT_CRED" || state.modal.type === "EDIT_RECORD" || state.modal.type === "ADD_DEPT" || state.modal.type === "CANCEL_PREV_DAY")) {
      return true;
    }
    return false;
  }

  function updateNonDestructiveChrome() {
    var syncSub = document.getElementById("topSyncSub");
    var qBadge = pendingOfflineQueueCount > 0 ? (" • " + pendingOfflineQueueCount + " queued (IDB)") : "";
    if (syncSub) {
      var u = currentUser();
      syncSub.textContent = (u ? u.fullName + " • " : "") + state.syncStatus + qBadge;
    }
    var netLabel = document.getElementById("netStatusLabel");
    if (netLabel) {
      netLabel.textContent = state.isOnline
        ? (pendingOfflineQueueCount > 0 ? ("Syncing " + pendingOfflineQueueCount) : "Online")
        : (pendingOfflineQueueCount > 0 ? ("Offline (" + pendingOfflineQueueCount + " IDB)") : "Offline");
    }
    var netDot = document.getElementById("netStatusDot");
    if (netDot) {
      netDot.classList.toggle("offline", !state.isOnline);
    }
    var updateHost = document.getElementById("updateBannerHost");
    if (updateHost) {
      var nextBannerHtml = renderUpdateBanner();
      if (updateHost.innerHTML !== nextBannerHtml) {
        updateHost.innerHTML = nextBannerHtml;
      }
    }
    updateLiveActivityHosts();
  }

  function liveFieldLabel(field) {
    var f = String(field || "").toUpperCase();
    var labels = {
      NAME: "Patient Name",
      ID: "ID Number",
      PHONE: "Phone Number",
      MESSAGE: "Live Chat Message",
      INVITE: "Chat Alert",
      REFERRAL: "Patient Referral",
      SHIFT: "Shift Schedule",
      STAFF_LOG: "Staff Duty Log",
      RX: "Pharmacy Prescription",
      FEEDBACK: "Patient Feedback",
      NOTES: "Notes",
      DEPARTMENT: "Department Setup",
      BRANDING: "Hospital Branding",
      PAGE: "Sheet Page",
      SECURITY: "Security Settings",
      STORAGE: "Cloud Storage",
      EMR: "EMR Bridge",
      STAFF: "Staff Accounts",
      SETTINGS: "Settings"
    };
    return labels[f] || "Activity";
  }

  function liveCategoryLabel(category) {
    var c = String(category || "").toUpperCase();
    var labels = {
      CHAT: "Live Chat",
      REFERRALS: "Referrals",
      SHIFTS: "Shift Schedule",
      PHARMACY: "Pharmacy & EMR",
      HISTORY: "History",
      FEEDBACK: "Feedback Monitor",
      ADMIN: "Admin Center",
      STAFF: "Staff Accounts",
      SECURITY: "Cloud & Security",
      TIME_OUT: "Time-Out",
      QUEUE: "Queue Entry"
    };
    return labels[c] || c || "Live Update";
  }

  function renderLiveActivityBannerHtml() {
    var act = currentLiveActivity;
    if (!act || act.status === "IDLE") return "";
    var st = String(act.status || "TYPING").toUpperCase();
    var isTyping = st === "TYPING";
    var cat = String(act.category || "").toUpperCase();
    // Never show floating typing dots outside the table when watching the active TIME-IN sheet of that same department
    if (isTyping && Number(act.serialNumber || 0) > 0 && (cat === "QUEUE" || !cat) &&
        state.stageView && state.stageView.stage === "TIME_IN" &&
        (!act.departmentId || resolveLocalDeptId(act.departmentId) === state.stageView.deptId)) {
      return "";
    }
    var dept = act.departmentId ? getDepartmentById(resolveLocalDeptId(act.departmentId)) : null;
    var contextPart = Number(act.serialNumber || 0) > 0 ? "S/N #" + act.serialNumber : liveCategoryLabel(act.category);
    var deptPart = dept ? " • " + dept.name : "";
    var desc = act.summary
      ? act.summary
      : (st === "SAVED" && (!act.category || String(act.category).toUpperCase() === "QUEUE")
        ? contextPart + deptPart + " saved live — now visible in AWAITING-TIME-OUT."
        : (st === "SAVED"
          ? contextPart + deptPart + " saved live across all devices."
          : (st === "UPDATED"
            ? contextPart + deptPart + " updated live across all devices."
            : (st === "SENT"
              ? contextPart + deptPart + " sent live across all devices."
              : contextPart + deptPart + " — entering " + liveFieldLabel(act.field) + "…"))));
    var iconHtml = isTyping
      ? '<span class="live-dots" aria-hidden="true"><span></span><span></span><span></span></span>'
      : '<span style="font-size:17px;font-weight:900">' + (st === "UPDATED" ? "↻" : "✓") + '</span>';
    var inlineDots = isTyping ? ' <span class="live-dots sm" aria-hidden="true"><span></span><span></span><span></span></span>' : "";
    return '<div class="live-activity-banner ' + (isTyping ? "" : "saved") + '" role="status" aria-live="polite">' +
      iconHtml +
      '<div style="flex:1;min-width:0">' +
      '  <div class="live-activity-badge">' + esc(st) + inlineDots + '</div>' +
      '  <div style="font-size:12px;font-weight:700;margin-top:3px">' + esc(desc) + '</div>' +
      '</div></div>';
  }

  function renderSlotCellHtml(lock, colName, fallbackText) {
    if (!lock) return fallbackText;
    var activeField = normalizeTypingField(lock.field);
    if (activeField === colName) {
      return '<span class="inline-typing-pill"><span class="live-dots sm swing" aria-hidden="true"><span></span><span></span><span></span></span><span>TYPING</span></span>';
    }
    return '<span class="inline-lock-pill">🔒 IN USE</span>';
  }

  function showColumnCollisionPopup(deptId, pageId, blockedSerial) {
    var nextFree = findFirstFreeSerial(deptId, todayDisplay(), pageId);
    state.collisionAlert = {
      deptId: deptId,
      pageId: pageId,
      blockedSerial: Number(blockedSerial || 1),
      nextAvailableSerial: nextFree
    };
    render();
  }

  function isLocalInlineInputFocused() {
    var ae = document.activeElement;
    if (!ae) return false;
    return ae.id === "inlineName" || ae.id === "inlineHid" || ae.id === "inlinePhone";
  }

  function hasNonEmptyInlineDraft(deptId, pageNumber, serial) {
    var iName = document.getElementById("inlineName");
    var iHid = document.getElementById("inlineHid");
    var iPhone = document.getElementById("inlinePhone");
    if ((iName && String(iName.value || "").trim()) ||
        (iHid && String(iHid.value || "").trim()) ||
        (iPhone && String(iPhone.value || "").trim())) {
      return true;
    }
    var d = state.inlineDraft;
    if (!d) return false;
    if (deptId && resolveLocalDeptId(d.deptId) !== resolveLocalDeptId(deptId)) return false;
    if (pageNumber && Number(d.pageNumber || 1) !== Number(pageNumber)) return false;
    if (serial && Number(d.serial || 0) !== Number(serial)) return false;
    return Boolean(
      String(d.patientName || "").trim() ||
      String(d.hospitalIdNumber || "").trim() ||
      String(d.phoneNumber || "").trim()
    );
  }

  function emitActiveInlineIdle(deptId, pageId, serial) {
    var dId = resolveLocalDeptId(deptId || "");
    var sn = Number(serial || 0);
    if (!dId || sn <= 0) return;
    var pgState = getSheetPageState(dId);
    var pId = pageId || pgState.pageId;
    emitLiveActivity("QUEUE", "IDLE", "NONE", dId, pId, sn, "");
    emitLiveEntry(dId, pId, sn, "", "", "", false, "");
  }

  function maybeAutoAdvanceWatchedIntakeRow(deptId, incPageId, incPageNum, sn) {
    if (!state.stageView || state.stageView.stage !== "TIME_IN") return false;
    var curDept = resolveLocalDeptId(state.stageView.deptId);
    if (!curDept || curDept !== resolveLocalDeptId(deptId)) return false;
    var curActiveSn = Number(state.activeIntakeRow || 0);
    if (curActiveSn !== Number(sn || 0)) return false;
    if (isSlotManuallyOverridden(curDept, curActiveSn)) return false;
    var pgNow = getSheetPageState(curDept);
    if (!matchesPageIdForLock(pgNow.pageId, pgNow.activePage, incPageId, incPageNum)) return false;
    if (isLocalInlineInputFocused() || hasNonEmptyInlineDraft(curDept, pgNow.activePage, curActiveSn)) {
      return false;
    }
    var nextFree = findFirstFreeSerial(curDept, todayDisplay(), pgNow.pageId);
    if (nextFree && nextFree !== curActiveSn) {
      state.activeIntakeRow = nextFree;
      state.inlineDraft = {
        patientName: "",
        hospitalIdNumber: "",
        phoneNumber: "",
        deptId: curDept,
        pageNumber: pgNow.activePage,
        serial: nextFree
      };
      refreshLiveQueuePreservingTyping();
      return true;
    }
    return false;
  }

  function getActiveLiveEntryForSerial(deptId, pageIdOrSerial, maybeSerial) {
    var hasPageArg = (typeof maybeSerial !== "undefined");
    var pageId = hasPageArg ? pageIdOrSerial : "";
    var sn = Number(hasPageArg ? maybeSerial : pageIdOrSerial || 0);
    if (!deptId || sn <= 0) return null;
    var pgState = typeof getSheetPageState === "function" ? getSheetPageState(deptId) : { pageId: pageId, activePage: 1 };
    var targetPageId = pageId || pgState.pageId;
    var targetPageNum = extractPageNumberFromId(targetPageId, 0) || Math.max(1, Number(pgState.activePage || 1));
    var entries = getActiveLiveEntriesForDept(deptId);
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (Number(e.serial_number || 0) === sn &&
          matchesPageIdForLock(targetPageId, targetPageNum, e.page_id, e.page_number)) {
        return e;
      }
    }
    return null;
  }

  function renderTimeInLiveCellHtml(entry, lock, colName, fallbackHtml) {
    var activeField = "";
    if (entry && entry.active_field) {
      activeField = normalizeTypingField(entry.active_field);
    } else if (lock && lock.field) {
      activeField = normalizeTypingField(lock.field);
    }
    var staffMode = isStaffMonitorMode();
    if (staffMode && entry) {
      var val = colName === "NAME" ? String(entry.full_name || "")
        : (colName === "ID" ? String(entry.id_number || "") : String(entry.phone_number || ""));
      var valHtml = val
        ? ('<span class="live-cell-typing"' + (colName === "ID" ? ' style="font-family:monospace;font-weight:900"' : (colName === "PHONE" ? ' style="font-family:monospace"' : '')) + '>' + esc(val) + '</span>')
        : ('<span class="live-cell-empty">' + (colName === "NAME" ? "Typing name…" : (colName === "ID" ? "Typing ID…" : "Typing phone…")) + '</span>');
      if (activeField === colName) {
        return '<span class="live-inline-cell-wrap">' + valHtml + ' <span class="live-dots sm swing" aria-hidden="true"><span></span><span></span><span></span></span></span>';
      }
      return val ? valHtml : fallbackHtml;
    }
    if (lock) {
      if (activeField === colName) {
        return '<span class="inline-typing-pill"><span class="live-dots sm swing" aria-hidden="true"><span></span><span></span><span></span></span><span>TYPING</span></span>';
      }
      return '<span class="inline-lock-pill">🔒 IN USE</span>';
    }
    return fallbackHtml;
  }

  function updateTimeInLiveEntryDom(deptId) {
    var sv = state.stageView;
    if (!sv || sv.stage !== "TIME_IN") return;
    if (deptId && resolveLocalDeptId(sv.deptId) !== resolveLocalDeptId(deptId)) return;
    var pageState = getSheetPageState(sv.deptId);
    var pId = pageState.pageId;
    var rangeStart = Math.max(1, Math.min(401, Number(state.timeInRangeStart || 1)));
    var rangeEnd = Math.min(ROW_CAPACITY, rangeStart + 99);
    var staffMode = isStaffMonitorMode();

    for (var sn = rangeStart; sn <= rangeEnd; sn++) {
      var lock = getRemoteSlotTypingLock(sv.deptId, pId, sn);
      var liveEntry = staffMode ? getActiveLiveEntryForSerial(sv.deptId, pId, sn) : null;
      var rowEl = document.getElementById("slotRow_" + sn);
      if (!rowEl) continue;
      if (rowEl.classList.contains("active-intake-row")) {
        // Keep the user's selected active row & columns stable so remote activity never jumps focus or layout
        continue;
      }
      var hasSignal = Boolean(lock || liveEntry);
      rowEl.classList.toggle("remote-locked-row", hasSignal);
      rowEl.classList.toggle("live-entry-row", Boolean(staffMode && liveEntry));
      var activeField = (liveEntry && liveEntry.active_field)
        ? normalizeTypingField(liveEntry.active_field)
        : (lock ? normalizeTypingField(lock.field) : "");
      ["NAME", "ID", "PHONE"].forEach(function (col) {
        var cellEl = document.getElementById("slotCell_" + sn + "_" + col);
        if (!cellEl) return;
        cellEl.classList.toggle("live-cell-active", hasSignal && activeField === col);
        cellEl.innerHTML = renderTimeInLiveCellHtml(liveEntry, lock, col, '<span style="color:var(--muted)">—</span>');
        cellEl.setAttribute("data-pick-serial", String(sn));
        cellEl.setAttribute("data-pick-col", col);
        cellEl.style.cursor = "pointer";
      });
      var actCell = document.getElementById("slotCell_" + sn + "_ACT");
      if (actCell) {
        if (staffMode && liveEntry) {
          actCell.innerHTML = '<span class="live-entry-badge"><span class="live-entry-dot"></span>Live Entry…</span>';
        } else if (lock) {
          actCell.innerHTML = '<button type="button" class="inline-lock-pill" style="cursor:pointer" data-pick-serial="' + sn + '">🔒 BUSY #' + sn + '</button>';
        } else {
          actCell.innerHTML = '<button type="button" class="btn btn-outline" style="min-height:40px;padding:4px 10px;font-size:11px" data-pick-serial="' + sn + '">Fill #' + sn + '</button>';
        }
      }
    }
  }

  function updateLiveSlotHosts() {
    updateTimeInLiveEntryDom(state.stageView ? state.stageView.deptId : "");
  }

  function updateLiveActivityHosts() {
    var html = renderLiveActivityBannerHtml();
    ["liveActivityHost", "stageLiveActivityHost", "modalLiveActivityHost"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.innerHTML = html;
    });
    updateLiveSlotHosts();
  }

  function applyIncomingLiveActivity(data) {
    if (!data || (data.deviceId && data.deviceId === liveDeviceId)) return;
    var st = String(data.status || "TYPING").toUpperCase();
    var rawDeptId = data.departmentId || data.department_id || "";
    var dId = resolveLocalDeptId(rawDeptId);
    var rawPageId = data.pageId || data.page_id || "";
    var incPageNum = extractPageNumberFromId(rawPageId, data.pageNumber || data.page_number || 0);
    var pId = incPageNum > 0
      ? ("page-" + dId + "-" + incPageNum)
      : (rawPageId ? canonicalizePageIdForDept(rawPageId, dId) : (dId ? ("page-" + dId + "-1") : ""));
    var sn = Number(data.serialNumber || data.serial_number || 0);

    if (st === "IDLE") {
      clearSlotTypingLock(dId, pId, sn, data.deviceId || data.device_id || "");
      currentLiveActivity = null;
      updateLiveActivityHosts();
      return;
    }

    if (st === "TYPING" && dId && sn > 0) {
      pruneExpiredTypingSlots();
      activeTypingSlots[slotLockKey(dId, pId, sn)] = {
        departmentId: dId,
        pageId: pId,
        pageNumber: incPageNum || extractPageNumberFromId(pId, 0) || 1,
        serialNumber: sn,
        field: normalizeTypingField(data.field || data.active_field || "NAME"),
        category: data.category || "QUEUE",
        deviceId: data.deviceId || data.device_id || "",
        expiresAt: Date.now() + 7000
      };
      // Auto-advance idle watching devices away from the remotely occupied row so TYPING / Live Entry is visible immediately;
      // only warn with collision popup if the local user is actively editing that exact slot.
      if (!isSlotManuallyOverridden(dId, sn) &&
          state.stageView && state.stageView.stage === "TIME_IN" &&
          resolveLocalDeptId(state.stageView.deptId) === dId &&
          Number(state.activeIntakeRow || 0) === sn) {
        var pgNow = getSheetPageState(dId);
        if (matchesPageIdForLock(pgNow.pageId, pgNow.activePage, pId, incPageNum)) {
          if (isLocalInlineInputFocused() || hasNonEmptyInlineDraft(dId, pgNow.activePage, sn)) {
            if (isLocalInlineInputFocused()) {
              showColumnCollisionPopup(dId, pgNow.pageId, sn);
            }
          } else {
            maybeAutoAdvanceWatchedIntakeRow(dId, pId, incPageNum, sn);
          }
        }
      }
    } else if (st === "SAVED" || st === "UPDATED") {
      clearSlotTypingLock(dId, pId, sn, data.deviceId || data.device_id || "");
    }

    var allowed = { TYPING: 1, SAVED: 1, UPDATED: 1, SENT: 1 };
    currentLiveActivity = {
      departmentId: dId,
      pageId: pId,
      pageNumber: incPageNum || extractPageNumberFromId(pId, 0),
      serialNumber: sn,
      field: data.field || data.active_field || "NAME",
      category: data.category || "QUEUE",
      summary: data.summary || "",
      status: allowed[st] ? st : "TYPING",
      deviceId: data.deviceId || data.device_id || "",
      ts: Number(data.ts || Date.now())
    };
    updateLiveActivityHosts();
    if (st === "SAVED" || st === "UPDATED") {
      handleIncomingRecordChange();
    }
    clearTimeout(liveActivityClearTimer);
    var ttl = currentLiveActivity.status === "TYPING" ? 6500 : 10000;
    liveActivityClearTimer = setTimeout(function () {
      pruneExpiredTypingSlots();
      currentLiveActivity = null;
      updateLiveActivityHosts();
    }, ttl);
  }

  function mergeRecordsFromLocalStorageAndRefresh() {
    try {
      var saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (!saved) return;
      if (Array.isArray(saved.records)) state.records = saved.records;
      if (Array.isArray(saved.chatMessages)) state.chatMessages = saved.chatMessages;
      if (Array.isArray(saved.chatInvitations)) state.chatInvitations = saved.chatInvitations;
      if (Array.isArray(saved.departments) && saved.departments.length) state.departments = saved.departments;
      if (Array.isArray(saved.profiles) && saved.profiles.length) state.profiles = saved.profiles;
      if (saved.hospital && saved.hospital.name) state.hospital = saved.hospital;
      if (saved.deptPages && typeof saved.deptPages === "object") state.deptPages = saved.deptPages;
      if (typeof saved.historyPassword === "string" && saved.historyPassword.length >= 4) state.historyPassword = saved.historyPassword;
      if (typeof saved.use24Hour === "boolean") state.use24Hour = saved.use24Hour;
      if (saved.deviceMode === "STAFF_MONITOR" || saved.deviceMode === "PATIENT_KIOSK") state.deviceMode = saved.deviceMode;
      if (saved.modeButtonLockedByDept && typeof saved.modeButtonLockedByDept === "object") state.modeButtonLockedByDept = saved.modeButtonLockedByDept;
      if (typeof saved.autoUpdateEnabled === "boolean") state.autoUpdateEnabled = saved.autoUpdateEnabled;
      if (typeof saved.voiceoverEnabled === "boolean") state.voiceoverEnabled = saved.voiceoverEnabled;
      if (typeof saved.chatInviteVoiceoverEnabled === "boolean") state.chatInviteVoiceoverEnabled = saved.chatInviteVoiceoverEnabled;
      if (saved.voiceoverDisabledDepts && typeof saved.voiceoverDisabledDepts === "object") state.voiceoverDisabledDepts = saved.voiceoverDisabledDepts;
      refreshLiveQueuePreservingTyping();
      maybeAnnounceIncomingChatInvitations();
    } catch (e) {}
  }

  function refreshLiveQueuePreservingTyping() {
    // Update active views smoothly while preserving scroll offsets, focused inputs, cursor selection, and unsaved drafts
    if (state.modal || isPointerDown) {
      if (isPointerDown) deferredBackgroundRender = true;
      updateNonDestructiveChrome();
      return;
    }

    var focusedEl = document.activeElement;
    var focusedId = (focusedEl && focusedEl.id) ? focusedEl.id : "";
    var selStart = null;
    var selEnd = null;
    try {
      if (focusedEl && typeof focusedEl.selectionStart === "number") {
        selStart = focusedEl.selectionStart;
        selEnd = focusedEl.selectionEnd;
      }
    } catch (e) {}

    var savedWinY = window.scrollY || 0;
    var tableScrollOffsets = [];
    document.querySelectorAll(".table-scroll").forEach(function (sc) {
      tableScrollOffsets.push({ left: sc.scrollLeft || 0, top: sc.scrollTop || 0 });
    });

    if (state.stageView && (state.stageView.stage === "AWAITING" || state.stageView.stage === "UNPICKED_MEDICATION")) {
      var verifyVal = state.stageView ? (state.stageView.verifyHid || "") : "";
      var commentVal = state.stageView ? (state.stageView.feedbackComment || "") : "";
      render();
      var restoredVerify = document.getElementById("awaitVerifyId");
      if (restoredVerify) restoredVerify.value = verifyVal;
      var restoredComment = document.getElementById("awaitFeedbackComment");
      if (restoredComment) restoredComment.value = commentVal;
    } else if (state.stageView && state.stageView.stage === "TIME_IN") {
      var inDeptId = resolveLocalDeptId(state.stageView.deptId);
      var inPg = getSheetPageState(inDeptId);
      var inSn = Number(state.activeIntakeRow || 1);
      var inNameDom = document.getElementById("inlineName");
      var inHidDom = document.getElementById("inlineHid");
      var inPhoneDom = document.getElementById("inlinePhone");
      var preservedDraft = null;
      if (inNameDom || inHidDom || inPhoneDom) {
        preservedDraft = {
          patientName: inNameDom ? inNameDom.value : ((state.inlineDraft && state.inlineDraft.patientName) || ""),
          hospitalIdNumber: inHidDom ? inHidDom.value : ((state.inlineDraft && state.inlineDraft.hospitalIdNumber) || ""),
          phoneNumber: inPhoneDom ? inPhoneDom.value : ((state.inlineDraft && state.inlineDraft.phoneNumber) || ""),
          deptId: inDeptId,
          pageNumber: inPg.activePage,
          serial: inSn
        };
        state.inlineDraft = Object.assign({}, preservedDraft);
      }
      render();
      if (preservedDraft &&
          Number(state.activeIntakeRow || 0) === inSn &&
          getSheetPageState(inDeptId).activePage === inPg.activePage) {
        var rName = document.getElementById("inlineName");
        var rHid = document.getElementById("inlineHid");
        var rPhone = document.getElementById("inlinePhone");
        if (rName && preservedDraft.patientName) rName.value = preservedDraft.patientName;
        if (rHid && preservedDraft.hospitalIdNumber) rHid.value = preservedDraft.hospitalIdNumber;
        if (rPhone && preservedDraft.phoneNumber) rPhone.value = preservedDraft.phoneNumber;
      }
    } else {
      if (isUserActivelyTyping()) {
        updateNonDestructiveChrome();
        return;
      }
      render();
    }

    try { window.scrollTo(0, savedWinY); } catch (e) {}
    var restoredScrolls = document.querySelectorAll(".table-scroll");
    for (var si = 0; si < tableScrollOffsets.length && si < restoredScrolls.length; si++) {
      restoredScrolls[si].scrollLeft = tableScrollOffsets[si].left;
      restoredScrolls[si].scrollTop = tableScrollOffsets[si].top;
    }
    if (focusedId) {
      var refocusEl = document.getElementById(focusedId);
      if (refocusEl) {
        safeFocusNoScroll(refocusEl);
        if (selStart != null && selEnd != null) {
          try { refocusEl.setSelectionRange(selStart, selEnd); } catch (e) {}
        }
      }
    }
  }

  function scheduleDebouncedCloudReconcile() {
    clearTimeout(debouncedCloudReconcileTimer);
    debouncedCloudReconcileTimer = setTimeout(function () {
      if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
        syncWithSupabase(false, true);
      }
    }, 350);
  }

  function applyPostgresChangeEvent(payload) {
    if (!payload || typeof payload !== "object") {
      handleIncomingRecordChange();
      return;
    }
    var data = (payload.data && typeof payload.data === "object") ? payload.data : payload;
    var evType = String(data.type || data.eventType || payload.eventType || "").trim().toUpperCase();
    var table = String(data.table || payload.table || "").trim().toLowerCase();
    var newRow = data.record || data.new || null;
    var oldRow = data.old_record || data.old || null;

    if (table === "attendance_records") {
      if (evType === "DELETE") {
        var delId = (oldRow && oldRow.id) || (newRow && newRow.id) || "";
        if (delId) {
          var delUuid = toStableUuid(delId);
          var beforeLen = state.records.length;
          state.records = state.records.filter(function (r) {
            if (!r) return false;
            if (toStableUuid(r.id) === delUuid && r.syncedToCloud !== false) {
              return false;
            }
            return true;
          });
          var delDeptId = (oldRow && oldRow.department_id) ? resolveLocalDeptId(oldRow.department_id) : "";
          var delSerial = Number((oldRow && oldRow.serial_number) || 0);
          if (delDeptId && delSerial > 0) {
            clearSlotTypingLock(delDeptId, "", delSerial, "");
          }
          if (state.records.length !== beforeLen) {
            state.lastSyncAt = Date.now();
            state.syncStatus = "Live Sync (" + evType + " at " + fmtTime(state.lastSyncAt) + ")";
            saveState();
            refreshLiveQueuePreservingTyping();
            updateNonDestructiveChrome();
          }
        }
        scheduleDebouncedCloudReconcile();
        return;
      }

      if ((evType === "INSERT" || evType === "UPDATE") && newRow && newRow.id) {
        var mapped = mapSupabaseToRecord(newRow);
        var incUuid = toStableUuid(mapped.id);
        var lDept = resolveLocalDeptId(mapped.departmentId);
        clearSlotTypingLock(lDept, mapped.pageId, mapped.serialNumber, "");
        Object.keys(liveEntriesByKey).forEach(function (k) {
          var entry = liveEntriesByKey[k];
          if (entry && resolveLocalDeptId(entry.department_id) === lDept &&
              Number(entry.serial_number || 0) === Number(mapped.serialNumber || 0)) {
            delete liveEntriesByKey[k];
          }
        });
        var existingIdx = state.records.findIndex(function (r) {
          return r && (r.id === mapped.id || toStableUuid(r.id) === incUuid);
        });
        if (existingIdx >= 0) {
          var cur = state.records[existingIdx];
          var curOut = normalizeRecordStatus(cur.status, cur.signedOutEpochMs) === "SIGNED_OUT";
          var incOut = normalizeRecordStatus(mapped.status, mapped.signedOutEpochMs) === "SIGNED_OUT";
          if (cur.syncedToCloud === false && !incOut && curOut) {
            // Keep fresher local sign-out queued for push
          } else {
            state.records[existingIdx] = Object.assign({}, cur, mapped, { syncedToCloud: true });
            state.records = harmonizeRecordsList(state.records, state.departments);
          }
        } else {
          state.records = harmonizeRecordsList([mapped].concat(state.records), state.departments);
        }
        var pgM = String(canonicalizePageIdForDept(mapped.pageId, lDept)).match(/-(\d+)$/);
        if (pgM && lDept) {
          var pgNum = Math.max(1, Number(pgM[1] || 1));
          var curP = state.deptPages[lDept] || { activePage: 1, totalPages: 1, openedAtDate: todayDisplay() };
          if (pgNum > Number(curP.totalPages || 1)) {
            state.deptPages[lDept] = {
              activePage: curP.activePage === curP.totalPages ? pgNum : curP.activePage,
              totalPages: pgNum,
              openedAtDate: curP.openedAtDate || todayDisplay()
            };
          }
        }
        state.lastSyncAt = Date.now();
        state.syncStatus = "Live Sync (" + evType + " at " + fmtTime(state.lastSyncAt) + ")";
        saveState();
        refreshLiveQueuePreservingTyping();
        updateAwaitingLiveEntryDom(lDept);
        updateTimeInLiveEntryDom(lDept);
        updateNonDestructiveChrome();
        return;
      }
    }

    if (table === "pages" && (evType === "INSERT" || evType === "UPDATE") && newRow && newRow.id) {
      var pDept = resolveLocalDeptId(newRow.department_id);
      var pNum = Math.max(1, Number(newRow.page_number || 1));
      if (!state.cloudPageIds || typeof state.cloudPageIds !== "object") state.cloudPageIds = {};
      state.cloudPageIds[pDept + "::" + pNum] = newRow.id;
      remotePageMetaByUuid[String(newRow.id).toLowerCase()] = {
        id: newRow.id,
        deptId: pDept,
        pageNumber: pNum,
        sheetDate: newRow.sheet_date || "",
        canonPageId: "page-" + pDept + "-" + pNum
      };
      var existingP = state.deptPages[pDept] || { activePage: 1, totalPages: 1, openedAtDate: todayDisplay() };
      if (pNum > Number(existingP.totalPages || 1)) {
        state.deptPages[pDept] = {
          activePage: existingP.activePage === existingP.totalPages ? pNum : existingP.activePage,
          totalPages: pNum,
          openedAtDate: existingP.openedAtDate || todayDisplay()
        };
      }
      saveState();
      refreshLiveQueuePreservingTyping();
      return;
    }

    if (table === "hospitals" && (evType === "INSERT" || evType === "UPDATE") && newRow) {
      if (newRow.id) state.cloudHospitalId = newRow.id;
      if (newRow.name) state.hospital.name = newRow.name;
      if (newRow.address) state.hospital.address = newRow.address;
      saveState();
      refreshLiveQueuePreservingTyping();
      return;
    }

    if (table === "departments" && (evType === "INSERT" || evType === "UPDATE") && newRow && newRow.id) {
      var dCode = String(newRow.code || newRow.id).toUpperCase();
      var dIdx = state.departments.findIndex(function (d) {
        return d.id === newRow.id || String(d.code || "").toUpperCase() === dCode || toStableUuid(d.id) === String(newRow.id).toLowerCase();
      });
      var mappedDept = {
        id: dIdx >= 0 ? state.departments[dIdx].id : newRow.id,
        cloudId: newRow.id,
        hospitalId: newRow.hospital_id || state.cloudHospitalId || state.hospital.id,
        name: newRow.name || "Department",
        code: dCode,
        isRecordsDept: Boolean(newRow.is_records_dept),
        isPharmacyDept: Boolean(newRow.is_pharmacy_dept)
      };
      if (dIdx >= 0) state.departments[dIdx] = mappedDept;
      else state.departments.push(mappedDept);
      saveState();
      refreshLiveQueuePreservingTyping();
      return;
    }

    if (table === "chat_messages" && (evType === "INSERT" || evType === "UPDATE") && newRow && newRow.id) {
      var msgObj = {
        id: newRow.id,
        channelId: newRow.channel_id || "all-departments",
        senderId: newRow.sender_user_id || "",
        senderName: newRow.sender_name || "Staff",
        senderRole: newRow.sender_role || "DEPARTMENT",
        deptName: newRow.sender_department_name || "Hospital",
        text: newRow.message_text || "",
        sentAt: Number(newRow.sent_at_epoch_ms || Date.now())
      };
      var mIdx = state.chatMessages.findIndex(function (m) { return m.id === msgObj.id; });
      if (mIdx >= 0) state.chatMessages[mIdx] = msgObj;
      else state.chatMessages.push(msgObj);
      state.chatMessages.sort(function (a, b) { return Number(a.sentAt || 0) - Number(b.sentAt || 0); });
      if (state.chatMessages.length > 250) state.chatMessages = state.chatMessages.slice(-250);
      saveState();
      refreshLiveQueuePreservingTyping();
      return;
    }

    if (table === "chat_invitations" && (evType === "INSERT" || evType === "UPDATE") && newRow && newRow.id) {
      var invObj = {
        id: newRow.id,
        hospitalId: newRow.hospital_id || state.hospital.id,
        fromDepartmentId: newRow.from_department_id || "",
        fromDepartmentName: newRow.from_department_name || "Unit",
        targetDepartmentId: newRow.target_department_id || "all-departments",
        targetDepartmentName: newRow.target_department_name || "All Units",
        channelId: newRow.channel_id || "all-departments",
        previewMessage: newRow.preview_message || "",
        status: String(newRow.status || "PENDING").toUpperCase(),
        createdAtEpochMs: Number(newRow.created_at_epoch_ms || Date.now())
      };
      var ivIdx = (state.chatInvitations || []).findIndex(function (iv) { return iv.id === invObj.id; });
      if (ivIdx >= 0) state.chatInvitations[ivIdx] = invObj;
      else state.chatInvitations.unshift(invObj);
      if (state.chatInvitations.length > 60) state.chatInvitations = state.chatInvitations.slice(0, 60);
      saveState();
      maybeAnnounceIncomingChatInvitations();
      refreshLiveQueuePreservingTyping();
      return;
    }

    handleIncomingRecordChange();
  }

  function handleIncomingRecordChange() {
    if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
      syncWithSupabase(false, true);
    } else {
      mergeRecordsFromLocalStorageAndRefresh();
    }
  }

  function sendLiveWsEnvelope(topic, eventName, payload) {
    if (!liveWs || liveWs.readyState !== 1 || !liveWsJoined) return;
    try {
      liveWs.send(JSON.stringify({
        topic: topic,
        event: eventName,
        payload: payload,
        ref: String(liveWsRef++)
      }));
    } catch (e) {}
  }

  function connectLiveRealtime() {
    if (!hasSupabaseConfig() || !state.isOnline) return;
    if (liveWs && (liveWs.readyState === 0 || liveWs.readyState === 1)) return;
    clearTimeout(liveWsReconnectTimer);
    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    var wsUrl = cleanUrl.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://") +
      "/realtime/v1/websocket?apikey=" + encodeURIComponent(state.supabaseAnonKey.trim()) + "&vsn=1.0.0";
    try {
      liveWs = new WebSocket(wsUrl);
    } catch (e) {
      scheduleLiveWsReconnect();
      return;
    }
    liveWsJoined = false;
    liveWsLiveEntryJoined = false;
    liveWs.onopen = function () {
      liveWsConnected = true;
      liveWsReconnectAttempt = 0;
      var realtimeTables = [
        "attendance_records",
        "patients",
        "departments",
        "pages",
        "hospitals",
        "chat_messages",
        "chat_invitations",
        "department_shifts",
        "patient_referrals",
        "shift_staff_logs",
        "storage_transfer_logs",
        "security_audit_logs"
      ];
      var joinPayload = {
        config: {
          broadcast: { self: false, ack: false },
          postgres_changes: realtimeTables.map(function (tbl) {
            return { event: "*", schema: "public", table: tbl };
          })
        }
      };
      var liveEntryJoinPayload = {
        config: {
          broadcast: { self: false, ack: false }
        }
      };
      if (state.cloudSession && state.cloudSession.accessToken) {
        joinPayload.access_token = state.cloudSession.accessToken;
        liveEntryJoinPayload.access_token = state.cloudSession.accessToken;
      }
      try {
        liveWs.send(JSON.stringify({
          topic: "realtime:medbutrack_live",
          event: "phx_join",
          payload: joinPayload,
          ref: String(liveWsRef++)
        }));
        liveWs.send(JSON.stringify({
          topic: "realtime:live-entry",
          event: "phx_join",
          payload: liveEntryJoinPayload,
          ref: String(liveWsRef++)
        }));
      } catch (e) {}
      clearInterval(liveWsHeartbeatTimer);
      liveWsHeartbeatTimer = setInterval(function () {
        if (liveWs && liveWs.readyState === 1) {
          try {
            liveWs.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(liveWsRef++) }));
          } catch (e) {}
        }
      }, 25000);
    };
    liveWs.onmessage = function (ev) {
      var msg = null;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg) return;
      if (msg.event === "phx_reply" && msg.payload && msg.payload.status === "ok") {
        if (msg.topic === "realtime:medbutrack_live") {
          liveWsJoined = true;
          if (state.cloudSession && state.cloudSession.accessToken) {
            sendLiveWsEnvelope("realtime:medbutrack_live", "access_token", { access_token: state.cloudSession.accessToken });
            syncWithSupabase(false, true);
          }
        } else if (msg.topic === "realtime:live-entry") {
          liveWsLiveEntryJoined = true;
          if (state.cloudSession && state.cloudSession.accessToken) {
            try {
              liveWs.send(JSON.stringify({
                topic: "realtime:live-entry",
                event: "access_token",
                payload: { access_token: state.cloudSession.accessToken },
                ref: String(liveWsRef++)
              }));
            } catch (e) {}
          }
        }
        return;
      }
      if (msg.event === "broadcast" && msg.payload && msg.payload.payload) {
        var bEvent = msg.payload.event;
        var bData = msg.payload.payload;
        var senderDev = bData.deviceId || bData.device_id || "";
        if (senderDev && senderDev === liveDeviceId) return;
        if (bEvent === "postgres_changes") {
          applyPostgresChangeEvent(bData);
          return;
        }
        if (bEvent === "record_saved" || bEvent === "record-saved") {
          applyIncomingBroadcastRecord(bData);
        } else if (bEvent === "live-entry" || msg.topic === "realtime:live-entry") {
          applyIncomingLiveEntry(bData);
        } else if (bEvent === "patient_typing" || bEvent === "live_activity") {
          applyIncomingLiveActivity(bData);
        } else if (bEvent === "version_update") {
          if (state.autoUpdateEnabled && bData.pwaBuild && bData.pwaBuild !== state.runningBuild) {
            checkForPwaUpdate(true);
          }
        }
        return;
      }
      if (msg.event === "postgres_changes") {
        applyPostgresChangeEvent(msg.payload);
      }
    };
    liveWs.onclose = function () {
      liveWsConnected = false;
      liveWsJoined = false;
      liveWsLiveEntryJoined = false;
      clearInterval(liveWsHeartbeatTimer);
      liveWs = null;
      scheduleLiveWsReconnect();
    };
    liveWs.onerror = function () {
      try { if (liveWs) liveWs.close(); } catch (e) {}
    };
  }

  function scheduleLiveWsReconnect() {
    if (!hasSupabaseConfig() || !state.isOnline) return;
    clearTimeout(liveWsReconnectTimer);
    var delayMs = liveWsReconnectAttempt <= 0 ? 2000 : (liveWsReconnectAttempt === 1 ? 5000 : 10000);
    liveWsReconnectAttempt++;
    liveWsReconnectTimer = setTimeout(function () {
      connectLiveRealtime();
    }, delayMs);
  }

  function emitLiveTyping(departmentId, pageId, serialNumber, field, category, explicitPageNumber) {
    var cat = category || "QUEUE";
    var f = String(field || "NAME").toUpperCase();
    var sn = Number(serialNumber || 0);
    var canonDept = resolveLocalDeptId(departmentId || "");
    var pgNum = extractPageNumberFromId(pageId, explicitPageNumber);
    var canonPage = pgNum > 0
      ? ("page-" + canonDept + "-" + pgNum)
      : (pageId ? canonicalizePageIdForDept(pageId, canonDept) : ("page-" + canonDept + "-1"));
    if (!pgNum) pgNum = extractPageNumberFromId(canonPage, 0) || 1;
    var signature = canonDept + "|" + canonPage + "|" + pgNum + "|" + sn + "|" + f;
    var now = Date.now();
    if (signature === liveLastTypingSignature && now - liveLastTypingEmitMs < 300) return;
    liveLastTypingSignature = signature;
    liveLastTypingEmitMs = now;
    var activePageKey = (state.stageView && state.stageView.stage === "AWAITING")
      ? "awaiting_time_out"
      : ((state.stageView && state.stageView.stage === "TIME_OUT") ? "time_out" : "sign_in");
    var colIndex = f.indexOf("ID") !== -1 ? 2 : (f.indexOf("PHONE") !== -1 ? 3 : (f.indexOf("FEEDBACK") !== -1 ? 4 : 1));
    var cellId = canonDept + ":" + activePageKey + ":r" + sn + ":c" + colIndex;
    var payload = {
      department: canonDept,
      departmentId: canonDept,
      page: activePageKey,
      pageId: canonPage,
      pageNumber: pgNum,
      serial_number: sn,
      serialNumber: sn,
      row: sn,
      column: colIndex,
      cell_id: cellId,
      field: f,
      category: cat,
      status: "TYPING",
      is_typing: true,
      deviceId: liveDeviceId,
      ts: now
    };
    sendLiveWsEnvelope("realtime:medbutrack_live", "broadcast", {
      type: "broadcast",
      event: "patient_typing",
      payload: payload
    });
    if (liveWs && liveWs.readyState === 1 && liveWsLiveEntryJoined && canonDept && sn > 0) {
      try {
        liveWs.send(JSON.stringify({
          topic: "realtime:live-entry",
          event: "broadcast",
          payload: {
            type: "broadcast",
            event: "live-entry",
            payload: {
              department: canonDept,
              department_id: canonDept,
              page: activePageKey,
              page_id: canonPage,
              page_number: pgNum,
              serial_number: sn,
              row: sn,
              column: colIndex,
              cell_id: cellId,
              active_field: f,
              is_typing: true,
              device_id: liveDeviceId,
              active: true,
              ts: now
            }
          },
          ref: String(liveWsRef++)
        }));
      } catch (e) {}
    }
    if (liveBroadcastChannel) {
      try { liveBroadcastChannel.postMessage({ event: "patient_typing", payload: payload }); } catch (e) {}
    }
  }

  function emitLiveActivity(category, status, field, departmentId, pageId, serialNumber, summary, table, recordId) {
    var now = Date.now();
    var canonDept = resolveLocalDeptId(departmentId || "");
    var pgNum = extractPageNumberFromId(pageId, 0);
    var canonPage = pgNum > 0
      ? ("page-" + canonDept + "-" + pgNum)
      : (pageId ? canonicalizePageIdForDept(pageId, canonDept) : "");
    if (!pgNum && canonPage) pgNum = extractPageNumberFromId(canonPage, 0);
    if (status !== "TYPING") {
      liveLastTypingSignature = "";
      liveLastTypingEmitMs = 0;
    }
    var activityPayload = {
      departmentId: canonDept,
      pageId: canonPage,
      pageNumber: pgNum,
      serialNumber: Number(serialNumber || 0),
      field: field || "DONE",
      category: category || "QUEUE",
      summary: summary || "",
      status: status || "SAVED",
      deviceId: liveDeviceId,
      ts: now
    };
    sendLiveWsEnvelope("realtime:medbutrack_live", "broadcast", {
      type: "broadcast",
      event: "patient_typing",
      payload: activityPayload
    });
    if (liveBroadcastChannel) {
      try { liveBroadcastChannel.postMessage({ event: "patient_typing", payload: activityPayload }); } catch (e) {}
    }
    if (table) {
      var savedPayload = {
        table: table,
        departmentId: canonDept,
        pageId: canonPage,
        pageNumber: pgNum,
        serialNumber: Number(serialNumber || 0),
        recordId: recordId || "",
        status: status || "SAVED",
        deviceId: liveDeviceId,
        ts: now
      };
      sendLiveWsEnvelope("realtime:medbutrack_live", "broadcast", {
        type: "broadcast",
        event: "record_saved",
        payload: savedPayload
      });
      if (liveBroadcastChannel) {
        try { liveBroadcastChannel.postMessage({ event: "record_saved", payload: savedPayload }); } catch (e) {}
      }
    }
  }

  function emitLiveSaved(departmentId, pageId, serialNumber, recordId, recordStatus, category, summary) {
    emitLiveActivity(category || "QUEUE", "SAVED", "DONE", departmentId, pageId, serialNumber, summary || "", "attendance_records", recordId);
  }

  function isStaffMonitorMode() {
    return Boolean(state && state.deviceMode === "STAFF_MONITOR");
  }

  function getActiveModeLockScope() {
    var user = currentUser();
    if (user && user.role === "DEPARTMENT" && user.departmentId) {
      return resolveLocalDeptId(user.departmentId);
    }
    if (state && state.activeDeptId) {
      return resolveLocalDeptId(state.activeDeptId);
    }
    if (user && user.departmentId) {
      return resolveLocalDeptId(user.departmentId);
    }
    return "ADMIN";
  }

  function isModeButtonLocked(scopeKey) {
    if (!state || !state.modeButtonLockedByDept || typeof state.modeButtonLockedByDept !== "object") return false;
    var key = scopeKey ? resolveLocalDeptId(scopeKey) : getActiveModeLockScope();
    return Boolean(state.modeButtonLockedByDept[key]);
  }

  function getModeLockScopeLabel(scopeKey) {
    var key = scopeKey ? resolveLocalDeptId(scopeKey) : getActiveModeLockScope();
    var dept = getDepartmentById(key);
    return dept ? dept.name : (key === "ADMIN" ? "Admin Console" : "This Department");
  }

  function pruneExpiredLiveEntries() {
    var now = Date.now();
    Object.keys(liveEntriesByKey).forEach(function (k) {
      if (!liveEntriesByKey[k] || Number(liveEntriesByKey[k].expiresAt || 0) <= now) {
        delete liveEntriesByKey[k];
      }
    });
  }

  function getActiveLiveEntriesForDept(deptId) {
    pruneExpiredLiveEntries();
    var target = resolveLocalDeptId(deptId);
    var out = [];
    Object.keys(liveEntriesByKey).forEach(function (k) {
      var item = liveEntriesByKey[k];
      if (!item || !item.active) return;
      if (resolveLocalDeptId(item.department_id) === target) {
        out.push(item);
      }
    });
    out.sort(function (a, b) {
      return Number(a.serial_number || 0) - Number(b.serial_number || 0);
    });
    return out;
  }

  function emitLiveEntry(departmentId, pageId, serialNumber, fullName, idNumber, phoneNumber, activeFlag, activeField) {
    var cleanName = String(fullName || "");
    var cleanId = String(idNumber || "");
    var cleanPhone = String(phoneNumber || "");
    var isActive = Boolean(activeFlag) && (cleanName.trim().length > 0 || cleanId.trim().length > 0 || cleanPhone.trim().length > 0);
    var canonicalDept = resolveLocalDeptId(departmentId || "");
    var activeFieldNorm = isActive ? normalizeTypingField(activeField || "NAME") : "";

    // Dual-Channel Privacy: send full name / phone / typing state ONLY over local Wi-Fi P2P / BroadcastChannel
    if (window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.broadcastTyping === "function") {
      try {
        window.MedbutrackLocalRegistry.broadcastTyping({
          department: canonicalDept,
          serialNumber: Number(serialNumber || 0),
          fullName: isActive ? cleanName : "",
          hospitalIdNumber: isActive ? cleanId : "",
          phoneNumber: isActive ? cleanPhone : "",
          activeField: activeFieldNorm,
          active: isActive
        });
      } catch (e) {}
    }

    var resolvedPageNum = extractPageNumberFromId(pageId, 0) || 1;
    var resolvedPageId = pageId ? canonicalizePageIdForDept(pageId, canonicalDept) : ("page-" + canonicalDept + "-" + resolvedPageNum);
    var localPayload = {
      department_id: canonicalDept,
      page_id: resolvedPageId,
      page_number: resolvedPageNum,
      serial_number: Number(serialNumber || 0),
      full_name: isActive ? cleanName : "",
      id_number: isActive ? cleanId : "",
      phone_number: isActive ? cleanPhone : "",
      active_field: activeFieldNorm,
      device_id: liveDeviceId,
      active: isActive,
      ts: Date.now()
    };
    // Cloud WebSocket carries ONLY non-PII slot lock metadata (ZERO patient names or phone numbers)
    if (liveWs && liveWs.readyState === 1 && liveWsLiveEntryJoined) {
      try {
        liveWs.send(JSON.stringify({
          topic: "realtime:live-entry",
          event: "broadcast",
          payload: {
            type: "broadcast",
            event: "live-entry",
            payload: {
              department_id: localPayload.department_id,
              page_id: localPayload.page_id,
              page_number: localPayload.page_number,
              serial_number: localPayload.serial_number,
              active_field: localPayload.active_field,
              device_id: localPayload.device_id,
              active: localPayload.active,
              ts: localPayload.ts
            }
          },
          ref: String(liveWsRef++)
        }));
      } catch (e) {}
    }
    if (liveEntryBroadcastChannel) {
      try { liveEntryBroadcastChannel.postMessage({ event: "live-entry", payload: localPayload }); } catch (e) {}
    }
  }

  function renderLiveEntryRowCells(entry) {
    var nm = String(entry.full_name || "");
    var hid = String(entry.id_number || "");
    var ph = String(entry.phone_number || "");
    var af = entry.active_field ? normalizeTypingField(entry.active_field) : "";
    var dot = ' <span class="live-dots sm swing" aria-hidden="true"><span></span><span></span><span></span></span>';
    return {
      activeField: af,
      name: (nm ? ('<span class="live-cell-typing">' + esc(nm) + '</span>') : '<span class="live-cell-empty">Typing name…</span>') + (af === "NAME" ? dot : ""),
      id: (hid ? ('<span class="live-cell-typing" style="font-family:monospace;font-weight:900">' + esc(hid) + '</span>') : '<span class="live-cell-empty">Typing ID…</span>') + (af === "ID" ? dot : ""),
      phone: (ph ? ('<span class="live-cell-typing" style="font-family:monospace">' + esc(ph) + '</span>') : '<span class="live-cell-empty">Typing phone…</span>') + (af === "PHONE" ? dot : "")
    };
  }

  function renderLiveEntryRowHtml(entry, fallbackSerial) {
    var sn = Number(entry.serial_number || 0) > 0 ? Number(entry.serial_number) : Number(fallbackSerial || 1);
    var safeKey = String((entry.device_id || "remote")).replace(/[^a-zA-Z0-9_-]/g, "_");
    var cells = renderLiveEntryRowCells(entry);
    return '<tr class="live-entry-row" data-live-entry-row="' + esc(safeKey) + '" data-live-serial="' + sn + '">' +
      '<td><span class="sn-badge">#' + sn + '</span></td>' +
      '<td data-live-cell="name"' + (cells.activeField === "NAME" ? ' class="live-cell-active"' : '') + '>' + cells.name + '</td>' +
      '<td data-live-cell="id"' + (cells.activeField === "ID" ? ' class="live-cell-active"' : '') + '>' + cells.id + '</td>' +
      '<td data-live-cell="phone"' + (cells.activeField === "PHONE" ? ' class="live-cell-active"' : '') + '>' + cells.phone + '</td>' +
      '<td style="color:var(--muted);font-family:monospace;white-space:nowrap">' + esc(todayDisplay()) + '</td>' +
      '<td style="color:var(--muted);font-family:monospace">Typing…</td>' +
      '<td style="color:var(--muted);font-family:monospace">Live</td>' +
      '<td style="color:var(--muted);font-size:11px">Pending</td>' +
      '<td><span class="live-entry-badge"><span class="live-entry-dot"></span>Live Entry…</span></td>' +
      '</tr>';
  }

  function updateAwaitingLiveEntryDom(deptId) {
    if (!isStaffMonitorMode()) return;
    if (!state.stageView || state.stageView.stage !== "AWAITING") return;
    if (resolveLocalDeptId(state.stageView.deptId) !== resolveLocalDeptId(deptId)) return;
    var tbody = document.getElementById("awaitingTableBody");
    if (!tbody) return;
    var entries = getActiveLiveEntriesForDept(deptId);
    var today = todayDisplay();
    var pageState = getSheetPageState(deptId);
    var nextSn = nextSerialForDept(deptId, today, pageState.pageId);
    var savedSerials = {};
    tbody.querySelectorAll("tr[data-awaiting-serial]").forEach(function (tr) {
      savedSerials[Number(tr.getAttribute("data-awaiting-serial") || 0)] = true;
    });
    entries = entries.filter(function (entry) {
      var sn = Number(entry.serial_number || 0) > 0 ? Number(entry.serial_number) : nextSn;
      return !savedSerials[sn] && matchesPageIdForLock(pageState.pageId, pageState.activePage, entry.page_id, entry.page_number);
    });

    // Update or remove existing live rows cell-by-cell with zero flicker
    var existingMap = {};
    tbody.querySelectorAll("tr[data-live-entry-row]").forEach(function (tr) {
      existingMap[tr.getAttribute("data-live-entry-row")] = tr;
    });
    var activeKeys = {};
    entries.forEach(function (entry) {
      var safeKey = String((entry.device_id || "remote")).replace(/[^a-zA-Z0-9_-]/g, "_");
      activeKeys[safeKey] = true;
      var sn = Number(entry.serial_number || 0) > 0 ? Number(entry.serial_number) : nextSn;
      var tr = existingMap[safeKey];
      if (tr) {
        var cells = renderLiveEntryRowCells(entry);
        var snBadge = tr.querySelector(".sn-badge");
        if (snBadge) snBadge.textContent = "#" + sn;
        tr.setAttribute("data-live-serial", String(sn));
        var nCell = tr.querySelector('[data-live-cell="name"]');
        var iCell = tr.querySelector('[data-live-cell="id"]');
        var pCell = tr.querySelector('[data-live-cell="phone"]');
        if (nCell) { nCell.innerHTML = cells.name; nCell.classList.toggle("live-cell-active", cells.activeField === "NAME"); }
        if (iCell) { iCell.innerHTML = cells.id; iCell.classList.toggle("live-cell-active", cells.activeField === "ID"); }
        if (pCell) { pCell.innerHTML = cells.phone; pCell.classList.toggle("live-cell-active", cells.activeField === "PHONE"); }
      } else {
        var emptyRow = tbody.querySelector("tr[data-awaiting-empty]");
        if (emptyRow) emptyRow.remove();
        var temp = document.createElement("tbody");
        temp.innerHTML = renderLiveEntryRowHtml(entry, nextSn);
        if (temp.firstChild) tbody.appendChild(temp.firstChild);
      }
    });
    Object.keys(existingMap).forEach(function (k) {
      if (!activeKeys[k]) {
        existingMap[k].remove();
      }
    });
    var hasAnyRow = tbody.querySelectorAll("tr").length > 0;
    if (!hasAnyRow) {
      tbody.innerHTML = '<tr data-awaiting-empty="1"><td colspan="9" style="text-align:center;color:var(--muted);padding:24px">No patients awaiting sign-out right now.</td></tr>';
    }
  }

  function applyIncomingLiveEntry(payload) {
    if (!payload) return;
    var devId = payload.device_id || payload.deviceId || "";
    if (devId && devId === liveDeviceId) return;
    var deptId = resolveLocalDeptId(payload.department_id || payload.departmentId || "");
    if (!deptId) return;
    var rawPageId = payload.page_id || payload.pageId || "";
    var incPageNum = extractPageNumberFromId(rawPageId, payload.page_number || payload.pageNumber || 0);
    var canonPageId = incPageNum > 0
      ? ("page-" + deptId + "-" + incPageNum)
      : (rawPageId ? canonicalizePageIdForDept(rawPageId, deptId) : ("page-" + deptId + "-1"));
    var sn = Number(payload.serial_number || payload.serialNumber || 0);
    var key = deptId + "::" + (devId || "remote");
    var isActive = Boolean(payload.active);
    if (!isActive) {
      delete liveEntriesByKey[key];
      if (sn > 0) clearSlotTypingLock(deptId, canonPageId, sn, devId);
      updateAwaitingLiveEntryDom(deptId);
      updateTimeInLiveEntryDom(deptId);
      return;
    }
    var af = payload.active_field || payload.activeField || "";
    liveEntriesByKey[key] = {
      department_id: deptId,
      page_id: canonPageId,
      page_number: incPageNum || extractPageNumberFromId(canonPageId, 0) || 1,
      serial_number: sn,
      full_name: String(payload.full_name || payload.fullName || ""),
      id_number: String(payload.id_number || payload.idNumber || ""),
      phone_number: String(payload.phone_number || payload.phoneNumber || ""),
      active_field: af ? normalizeTypingField(af) : "",
      device_id: devId || "remote",
      active: true,
      ts: Number(payload.ts || Date.now()),
      expiresAt: Date.now() + 12000
    };
    if (sn > 0) {
      activeTypingSlots[slotLockKey(deptId, canonPageId, sn)] = {
        departmentId: deptId,
        pageId: canonPageId,
        pageNumber: incPageNum || extractPageNumberFromId(canonPageId, 0) || 1,
        serialNumber: sn,
        field: af ? normalizeTypingField(af) : "NAME",
        category: "QUEUE",
        deviceId: devId || "remote",
        expiresAt: Date.now() + 7000
      };
    }
    if (!maybeAutoAdvanceWatchedIntakeRow(deptId, canonPageId, incPageNum, sn)) {
      updateAwaitingLiveEntryDom(deptId);
      updateTimeInLiveEntryDom(deptId);
    }
    // Auto-clear stale live-entry if patient stops typing without saving
    setTimeout(function () {
      var cur = liveEntriesByKey[key];
      if (cur && cur.expiresAt <= Date.now()) {
        delete liveEntriesByKey[key];
        updateAwaitingLiveEntryDom(deptId);
        updateTimeInLiveEntryDom(deptId);
      }
    }, 12500);
  }

  if (liveEntryBroadcastChannel) {
    liveEntryBroadcastChannel.onmessage = function (ev) {
      var data = ev && ev.data;
      if (!data || !data.payload) return;
      if (data.event === "record-saved" || data.event === "record_saved") {
        applyIncomingBroadcastRecord(data.payload);
      } else if (data.event === "postgres_changes") {
        applyPostgresChangeEvent(data.payload);
      } else if (data.event === "live-entry") {
        applyIncomingLiveEntry(data.payload);
      }
    };
  }

  if (liveBroadcastChannel) {
    liveBroadcastChannel.onmessage = function (ev) {
      var data = ev && ev.data;
      if (!data || !data.payload) return;
      if (data.event === "patient_typing") {
        applyIncomingLiveActivity(data.payload);
      } else if (data.event === "postgres_changes") {
        applyPostgresChangeEvent(data.payload);
      } else if (data.event === "record_saved" || data.event === "record-saved") {
        if (data.payload.record || String(data.payload.status || "").toUpperCase() === "DELETE") {
          applyIncomingBroadcastRecord(data.payload);
        } else {
          mergeRecordsFromLocalStorageAndRefresh();
        }
      }
    };
  }

  window.addEventListener("storage", function (ev) {
    if (ev && ev.key === STORAGE_KEY) {
      mergeRecordsFromLocalStorageAndRefresh();
    }
  });

  function safeBackgroundRender() {
    if (state.stageView && !state.modal && !isPointerDown) {
      refreshLiveQueuePreservingTyping();
      return;
    }
    if (isUserActivelyTyping() || isPointerDown) {
      if (isPointerDown) deferredBackgroundRender = true;
      updateNonDestructiveChrome();
      return;
    }
    render();
  }

  function currentUser() {
    if (!state.currentUserId) return null;
    return state.profiles.find(function (p) { return p.id === state.currentUserId; }) || null;
  }

  function visibleDepartments() {
    var user = currentUser();
    if (!user) return [];
    if (user.role === "ADMIN") return state.departments;
    if (user.departmentId) {
      var own = state.departments.filter(function (d) { return d.id === user.departmentId; });
      if (own.length) return own;
    }
    return state.departments;
  }

  function getDepartmentById(id) {
    return state.departments.find(function (d) { return d.id === id; }) || null;
  }

  function getActiveDept() {
    var depts = visibleDepartments();
    if (!depts.length) return state.departments[0] || null;
    var found = depts.find(function (d) { return d.id === state.activeDeptId; });
    if (found) return found;
    state.activeDeptId = depts[0].id;
    return depts[0];
  }

  function getSheetPageState(deptId) {
    var cur = state.deptPages[deptId] || { activePage: 1, totalPages: 1 };
    var total = Math.max(1, Number(cur.totalPages || 1));
    var active = Math.min(total, Math.max(1, Number(cur.activePage || 1)));
    return {
      activePage: active,
      totalPages: total,
      pageId: "page-" + deptId + "-" + active
    };
  }

  function setSheetPage(deptId, activePage, totalPages) {
    var prev = getSheetPageState(deptId);
    var total = Math.max(1, Number(totalPages != null ? totalPages : prev.totalPages));
    var active = Math.min(total, Math.max(1, Number(activePage != null ? activePage : prev.activePage)));
    state.deptPages[deptId] = { activePage: active, totalPages: total };
    saveState();
  }

  function isSameDayRecord(r, dayStr) {
    var target = dayStr || todayDisplay();
    return normalizeDateDisplay(r && r.dateDisplay, r && r.signedInEpochMs) === target;
  }

  function recordMatchesDept(r, deptId) {
    if (!r || !deptId) return false;
    return resolveLocalDeptId(r.departmentId) === resolveLocalDeptId(deptId);
  }

  function recordMatchesPage(r, deptId, pageId) {
    if (!recordMatchesDept(r, deptId)) return false;
    var localDept = resolveLocalDeptId(deptId);
    var canonRPage = canonicalizePageIdForDept(r.pageId || ("page-" + localDept + "-1"), localDept);
    if (!pageId) return true;
    var canonTargetPage = canonicalizePageIdForDept(pageId, localDept);
    if (canonRPage === canonTargetPage || toStableUuid(canonRPage) === toStableUuid(canonTargetPage)) return true;
    var pgState = getSheetPageState(localDept);
    var rPageMatch = String(canonRPage).match(/-(\d+)$/);
    if (rPageMatch) {
      return Number(rPageMatch[1]) === pgState.activePage;
    }
    // Only recover truly legacy/unmapped UUIDs onto Page 1 so Page 2+ rows stay strictly separated
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(canonRPage))) {
      return pgState.activePage === 1;
    }
    return false;
  }

  function getDeptTodayRecords(deptId, dateStr) {
    var day = dateStr || todayDisplay();
    return state.records.filter(function (r) {
      return recordMatchesDept(r, deptId) && isSameDayRecord(r, day);
    }).sort(function (a, b) {
      return Number(a.serialNumber || 0) - Number(b.serialNumber || 0);
    });
  }

  function normalizePhoneDigits(raw) {
    return String(raw || "").replace(/[^0-9]/g, "");
  }

  function effectiveKpiStartEpochMs(r) {
    if (!r) return 0;
    return Number(r.recheckedInEpochMs || r.signedInEpochMs || 0);
  }

  function renderSentFromBadgeHtml(r) {
    var ref = String((r && r.referringDepartmentName) || "").trim();
    if (!ref) return "";
    return ' <span class="badge-sent-from">sent from ' + esc(ref) + '</span>';
  }

  function resolveReferringDeptForPatient(targetDeptId, patientName, hospitalIdNumber) {
    var cleanId = String(hospitalIdNumber || "").trim().toUpperCase();
    var cleanName = String(patientName || "").trim().toLowerCase();
    var nowMs = Date.now();
    var list = Array.isArray(state.pendingChatDispatches) ? state.pendingChatDispatches : [];
    for (var i = list.length - 1; i >= 0; i--) {
      var d = list[i];
      if (!d || !d.referringDepartmentName) continue;
      if (d.createdAtMs && nowMs - Number(d.createdAtMs) > 7 * 86400000) continue;
      var idOk = cleanId && String(d.hospitalIdNumber || "").trim().toUpperCase() === cleanId;
      var nameOk = cleanName && String(d.patientName || "").trim().toLowerCase() === cleanName;
      var deptOk = !d.targetDeptId || d.targetDeptId === "all-departments" || resolveLocalDeptId(d.targetDeptId) === resolveLocalDeptId(targetDeptId);
      if (deptOk && (idOk || nameOk)) {
        return String(d.referringDepartmentName).trim();
      }
    }
    var msgs = Array.isArray(state.chatMessages) ? state.chatMessages : [];
    for (var mIdx = msgs.length - 1; mIdx >= 0; mIdx--) {
      var msg = msgs[mIdx];
      if (!msg || !msg.text) continue;
      var txt = String(msg.text);
      var isDispatch = txt.indexOf("MEDICATION DISPATCH") !== -1 || txt.indexOf("[PATIENT MONITOR FOLLOW-UP]") !== -1;
      if (!isDispatch) continue;
      var upperTxt = txt.toUpperCase();
      var hitId = cleanId && upperTxt.indexOf("ID: " + cleanId) !== -1;
      var hitName = cleanName && txt.toLowerCase().indexOf("patient: " + cleanName) !== -1;
      if (hitId || hitName) {
        var fdMatch = txt.match(/From Dept:\s*([^\n|]+)/i);
        if (fdMatch && fdMatch[1]) return fdMatch[1].trim();
        if (msg.deptName) return String(msg.deptName).trim();
      }
    }
    return "";
  }

  function getMedicationCollectionLabels(r) {
    if (!r || normalizeRecordStatus(r.status, r.signedOutEpochMs) !== "SIGNED_OUT") return [];
    var notes = String(r.notes || "");
    var upper = notes.toUpperCase();
    var isUnpickedCollected = Boolean(r.originalSignedInEpochMs) ||
      upper.indexOf("UNPICKED MEDICATION COLLECTED") !== -1 ||
      upper.indexOf("UNPICKED RETURN") !== -1 ||
      upper.indexOf("SIGNED IN:") !== -1;
    return isUnpickedCollected ? ["UNPICKED MEDICATION COLLECTED"] : [];
  }

  function renderMedicationCollectionBadgesHtml(r) {
    var labels = getMedicationCollectionLabels(r);
    if (!labels.length) return "";
    return '<div style="display:flex;flex-direction:column;gap:3px;margin-top:4px">' +
      labels.map(function (lbl) {
        return '<span style="display:inline-block;width:fit-content;background:#F3E8FF;border:1px solid #C084FC;color:#6B21A8;font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:6px;white-space:nowrap">' + esc(lbl) + '</span>';
      }).join("") +
      '</div>';
  }

  function getDeptAwaitingRecords(deptId, dateStr) {
    var day = dateStr || todayDisplay();
    return state.records.filter(function (r) {
      return recordMatchesDept(r, deptId) &&
        isSameDayRecord(r, day) &&
        normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_IN";
    }).sort(function (a, b) {
      var snDiff = Number(a.serialNumber || 0) - Number(b.serialNumber || 0);
      if (snDiff !== 0) return snDiff;
      return effectiveKpiStartEpochMs(a) - effectiveKpiStartEpochMs(b);
    });
  }

  function getDeptTimedOutRecords(deptId, dateStr) {
    return getDeptTodayRecords(deptId, dateStr).filter(function (r) {
      return normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT";
    });
  }

  function getPreviousDaysAwaitingRecords(deptId, dateStr) {
    var day = dateStr || todayDisplay();
    var allDepts = !deptId || deptId === "ALL";
    var localDept = allDepts ? "" : resolveLocalDeptId(deptId);
    return state.records.filter(function (r) {
      return r &&
        normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_IN" &&
        !isSameDayRecord(r, day) &&
        (allDepts || recordMatchesDept(r, localDept));
    }).sort(function (a, b) {
      return Number(a.originalSignedInEpochMs || a.signedInEpochMs || 0) - Number(b.originalSignedInEpochMs || b.signedInEpochMs || 0);
    });
  }

  function findSavedPatientByHospitalId(deptId, hospitalIdNumber) {
    var cleanHid = String(hospitalIdNumber || "").trim().toUpperCase();
    if (cleanHid.length < 2) return null;
    var localDept = resolveLocalDeptId(deptId);
    var pool = (state.records || []).concat(state.archivedRecords || []);
    var matches = pool.filter(function (rec) {
      return rec && String(rec.hospitalIdNumber || "").trim().toUpperCase() === cleanHid;
    });
    if (!matches.length) return null;
    matches.sort(function (a, b) {
      var aPhone = String(a.phoneNumber || "").trim() ? 1 : 0;
      var bPhone = String(b.phoneNumber || "").trim() ? 1 : 0;
      if (aPhone !== bPhone) return bPhone - aPhone;
      var aDept = recordMatchesDept(a, localDept) ? 1 : 0;
      var bDept = recordMatchesDept(b, localDept) ? 1 : 0;
      if (aDept !== bDept) return bDept - aDept;
      return Number(b.updatedAt || b.signedInEpochMs || 0) - Number(a.updatedAt || a.signedInEpochMs || 0);
    });
    return matches[0];
  }

  function findMatchingUnpickedRecord(deptId, patientName, hospitalIdNumber, phoneNumber) {
    var cleanName = String(patientName || "").trim().replace(/\s+/g, " ").toLowerCase();
    var cleanHid = String(hospitalIdNumber || "").trim().toUpperCase();
    var cleanPhoneDigits = normalizePhoneDigits(phoneNumber);
    // Strict 3-field rule: ONLY match when Name, ID Number, AND Phone Number ALL match.
    if (!cleanName || !cleanHid || cleanPhoneDigits.length < 5) return null;
    var candidates = getPreviousDaysAwaitingRecords("ALL", todayDisplay());
    if (!candidates.length) return null;
    var localDept = resolveLocalDeptId(deptId);
    var exactAllThree = candidates.filter(function (rec) {
      var rName = String(rec.patientName || "").trim().replace(/\s+/g, " ").toLowerCase();
      var rHid = String(rec.hospitalIdNumber || "").trim().toUpperCase();
      var rPhone = normalizePhoneDigits(rec.phoneNumber);
      return rName === cleanName && rHid === cleanHid && rPhone.length >= 5 && rPhone === cleanPhoneDigits;
    });
    if (!exactAllThree.length) return null;
    return exactAllThree.find(function (m) { return recordMatchesDept(m, localDept); }) || exactAllThree[0];
  }

  var autoFilledPatientIdKey = "";

  function tryAutoFillUnpickedDraft(deptId, mode, draftObj, activeInputEl) {
    var curName = String((draftObj && draftObj.patientName) || "").trim();
    var curHid = String((draftObj && draftObj.hospitalIdNumber) || "").trim();
    var curPhone = String((draftObj && draftObj.phoneNumber) || "").trim();
    if (!curName && !curHid && !curPhone) {
      autoFilledUnpickedId = "";
      autoFilledPatientIdKey = "";
      dismissedUnpickedId = "";
      return null;
    }
    var nameId = mode === "MODAL" ? "siName" : "inlineName";
    var hidId = mode === "MODAL" ? "siHid" : "inlineHid";
    var phoneId = mode === "MODAL" ? "siPhone" : "inlinePhone";
    var matched = findMatchingUnpickedRecord(deptId, curName, curHid, curPhone);
    if (matched && matched.id !== dismissedUnpickedId) {
      if (autoFilledUnpickedId !== matched.id) {
        autoFilledUnpickedId = matched.id;
        autoFilledPatientIdKey = "";
        draftObj.patientName = matched.patientName || curName;
        draftObj.hospitalIdNumber = matched.hospitalIdNumber || curHid;
        draftObj.phoneNumber = matched.phoneNumber || curPhone;
        var nmEl = document.getElementById(nameId);
        var hidEl = document.getElementById(hidId);
        var phEl = document.getElementById(phoneId);
        if (nmEl && nmEl.value !== draftObj.patientName) nmEl.value = draftObj.patientName;
        if (hidEl && hidEl.value !== draftObj.hospitalIdNumber) hidEl.value = draftObj.hospitalIdNumber;
        if (phEl && phEl.value !== draftObj.phoneNumber) phEl.value = draftObj.phoneNumber;
        if (activeInputEl && typeof activeInputEl.setSelectionRange === "function") {
          try {
            var len = String(activeInputEl.value || "").length;
            activeInputEl.setSelectionRange(len, len);
          } catch (err) {}
        }
        var day1Date = matched.originalDateDisplay || normalizeDateDisplay(matched.dateDisplay, matched.signedInEpochMs);
        showToast("Exact match (Name, ID & Phone) in Previous Days Awaiting (" + day1Date + ") — auto-filled!");
      }
      return matched;
    }
    autoFilledPatientIdKey = "";
    return null;
  }

  function computeDeptMetrics(deptId, dateStr) {
    var day = dateStr || todayDisplay();
    var localDept = resolveLocalDeptId(deptId);
    var pageState = getSheetPageState(localDept);
    var todayRows = getDeptTodayRecords(localDept, day);
    var prevDaysAwaitingRows = getPreviousDaysAwaitingRecords(localDept, day);
    var allPrevDaysAwaitingCount = getPreviousDaysAwaitingRecords("ALL", day).length;
    var awaitingRows = [];
    var timedOutRows = [];
    var pageRows = [];
    for (var i = 0; i < todayRows.length; i++) {
      var r = todayRows[i];
      if (normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT") {
        timedOutRows.push(r);
      } else {
        awaitingRows.push(r);
      }
      if (recordMatchesPage(r, localDept, pageState.pageId)) {
        pageRows.push(r);
      }
    }
    var hospitalTodayCount = 0;
    var hospitalAwaitingCount = 0;
    var hospitalTimedOutCount = 0;
    for (var j = 0; j < state.records.length; j++) {
      var hr = state.records[j];
      if (!hr || !isSameDayRecord(hr, day)) continue;
      hospitalTodayCount++;
      if (normalizeRecordStatus(hr.status, hr.signedOutEpochMs) === "SIGNED_OUT") {
        hospitalTimedOutCount++;
      } else {
        hospitalAwaitingCount++;
      }
    }
    return {
      deptId: localDept,
      date: day,
      pageState: pageState,
      todayRows: todayRows,
      awaitingRows: awaitingRows,
      timedOutRows: timedOutRows,
      prevDaysAwaitingRows: prevDaysAwaitingRows,
      allPrevDaysAwaitingCount: allPrevDaysAwaitingCount,
      pageRows: pageRows,
      signedInCount: todayRows.length,
      awaitingCount: awaitingRows.length,
      timedOutCount: timedOutRows.length,
      prevDaysAwaitingCount: prevDaysAwaitingRows.length,
      pageRowCount: pageRows.length,
      hospitalTodayCount: hospitalTodayCount,
      hospitalAwaitingCount: hospitalAwaitingCount,
      hospitalTimedOutCount: hospitalTimedOutCount
    };
  }

  function nextSerialForDept(deptId, dateStr, pageId) {
    var day = dateStr || todayDisplay();
    var pId = pageId || getSheetPageState(deptId).pageId;
    var maxSerial = 0;
    state.records.forEach(function (r) {
      if (isSameDayRecord(r, day) && recordMatchesPage(r, deptId, pId)) {
        var sn = Number(r.serialNumber || 0);
        if (sn > maxSerial) maxSerial = sn;
      }
    });
    return Math.min(ROW_CAPACITY, maxSerial + 1);
  }

  function findFirstUnsavedSerial(deptId, dateStr, pageId) {
    var day = dateStr || todayDisplay();
    var pId = pageId || getSheetPageState(deptId).pageId;
    var occupied = {};
    state.records.forEach(function (r) {
      if (isSameDayRecord(r, day) && recordMatchesPage(r, deptId, pId)) {
        occupied[Number(r.serialNumber || 0)] = true;
      }
    });
    for (var s = 1; s <= ROW_CAPACITY; s++) {
      if (!occupied[s]) return s;
    }
    return ROW_CAPACITY;
  }

  function findFirstFreeSerial(deptId, dateStr, pageId) {
    var day = dateStr || todayDisplay();
    var pId = pageId || getSheetPageState(deptId).pageId;
    var occupied = {};
    state.records.forEach(function (r) {
      if (isSameDayRecord(r, day) && recordMatchesPage(r, deptId, pId)) {
        occupied[Number(r.serialNumber || 0)] = true;
      }
    });
    for (var s = 1; s <= ROW_CAPACITY; s++) {
      if (!occupied[s] && !getRemoteSlotTypingLock(deptId, pId, s)) return s;
    }
    return ROW_CAPACITY;
  }

  function getPharmacyPipeline() {
    var recDepts = state.departments.filter(isRecordsDept).map(function (d) { return d.id; });
    var pharmDepts = state.departments.filter(isPharmacyDept).map(function (d) { return d.id; });

    var pharmRecords = state.records.filter(function (r) {
      return pharmDepts.indexOf(r.departmentId) !== -1;
    });

    var recordsQueue = state.records
      .filter(function (r) {
        if (recDepts.indexOf(r.departmentId) === -1) return false;
        if (r.status !== "SIGNED_IN") return false;
        if (r.dispensingStatus === "PENDING_RX" || r.dispensingStatus === "DISPENSING" || r.dispensingStatus === "DISPENSED") {
          return false;
        }
        var hid = String(r.hospitalIdNumber || "").trim().toLowerCase();
        var alreadyAtPharm = pharmRecords.some(function (pr) {
          return String(pr.hospitalIdNumber || "").trim().toLowerCase() === hid &&
            Number(pr.signedInEpochMs || 0) >= Number(r.signedInEpochMs || 0) - 60000;
        });
        return !alreadyAtPharm;
      })
      .sort(function (a, b) { return Number(a.signedInEpochMs) - Number(b.signedInEpochMs); });

    var arrivedQueue = pharmRecords
      .filter(function (r) {
        return r.status === "SIGNED_IN" && r.dispensingStatus !== "DISPENSED";
      })
      .sort(function (a, b) { return Number(a.signedInEpochMs) - Number(b.signedInEpochMs); });

    var historyRows = pharmRecords
      .filter(function (r) {
        return r.status === "SIGNED_OUT" || r.dispensingStatus === "DISPENSED";
      })
      .sort(function (a, b) { return Number(b.signedOutEpochMs || b.updatedAt || 0) - Number(a.signedOutEpochMs || a.updatedAt || 0); });

    var allEmr = pharmRecords.slice().sort(function (a, b) {
      return Number(b.signedInEpochMs || 0) - Number(a.signedInEpochMs || 0);
    });

    return {
      awaitingConsult: recordsQueue,
      arrivedSignOut: arrivedQueue,
      history: historyRows,
      allEmr: allEmr,
      badgeCount: recordsQueue.length + arrivedQueue.length
    };
  }

  function ensureSupabaseConfigFromNative() {
    var cfg = window.MEDBUTRACK_CONFIG || {};
    var nativeCfg = window.MEDBUTRACK_NATIVE_CONFIG || {};
    if (!state.supabaseUrl || String(state.supabaseUrl).trim().indexOf("YOUR_SUPABASE") !== -1) {
      var candidateUrl = String(cfg.SUPABASE_URL || nativeCfg.SUPABASE_URL || "").trim();
      if (candidateUrl) state.supabaseUrl = candidateUrl;
    }
    if (!state.supabaseAnonKey || String(state.supabaseAnonKey).trim().length < 20) {
      var candidateKey = String(cfg.SUPABASE_ANON_KEY || nativeCfg.SUPABASE_ANON_KEY || "").trim();
      if (candidateKey) state.supabaseAnonKey = candidateKey;
    }
  }

  function hasSupabaseConfig() {
    ensureSupabaseConfigFromNative();
    var u = (state.supabaseUrl || "").trim().replace(/\/+$/, "");
    var k = (state.supabaseAnonKey || "").trim();
    return /^https:\/\//i.test(u) && k.length > 20 && u.indexOf("YOUR_SUPABASE") === -1;
  }

  function getSupabaseDashboardLinksPwa() {
    ensureSupabaseConfigFromNative();
    var u = String(state.supabaseUrl || "").trim();
    var match = /^https:\/\/([a-z0-9-]+)\.supabase\.co/i.exec(u);
    var ref = (match && match[1]) ? match[1] : "_";
    return {
      ref: ref,
      sqlEditor: "https://supabase.com/dashboard/project/" + ref + "/sql/new",
      tableEditor: "https://supabase.com/dashboard/project/" + ref + "/editor"
    };
  }

  async function supabaseAuthSignIn(email, password) {
    if (!hasSupabaseConfig()) return { ok: false, unconfigured: true };
    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    try {
      var res = await fetch(cleanUrl + "/auth/v1/token?grant_type=password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim()
        },
        body: JSON.stringify({ email: email, password: password })
      });
      var data = await res.json();
      if (!res.ok || !data.access_token) {
        return { ok: false, error: data.error_description || data.msg || "Cloud login rejected." };
      }
      var session = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || "",
        userId: (data.user && data.user.id) || "",
        email: (data.user && data.user.email) || email
      };
      var profRes = await fetch(cleanUrl + "/rest/v1/profiles?id=eq." + encodeURIComponent(session.userId) + "&select=*", {
        headers: {
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + session.accessToken
        }
      });
      var profRows = profRes.ok ? await profRes.json() : [];
      var remoteProfile = Array.isArray(profRows) && profRows[0] ? profRows[0] : null;
      return { ok: true, session: session, remoteProfile: remoteProfile };
    } catch (e) {
      return { ok: false, error: "Network unreachable. Switched to local offline mode." };
    }
  }

  function getCloudHospitalUuid() {
    if (state.cloudHospitalId && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(state.cloudHospitalId))) {
      return String(state.cloudHospitalId);
    }
    return toStableUuid(state.hospital.id || "default-hospital");
  }

  function getCloudDeptUuid(localDeptId) {
    var dept = getDepartmentById(localDeptId);
    if (dept && dept.cloudId && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(dept.cloudId))) {
      return String(dept.cloudId);
    }
    return toStableUuid(localDeptId);
  }

  function mapRecordToSupabase(r) {
    var fb = getFeedbackOption(r.patientFeedback);
    var localDeptId = resolveLocalDeptId(r.departmentId);
    var canonPageId = canonicalizePageIdForDept(r.pageId || ("page-" + localDeptId + "-1"), localDeptId);
    var pgMatch = String(canonPageId).match(/-(\d+)$/);
    var pgNum = pgMatch ? Math.max(1, Number(pgMatch[1])) : 1;
    var inMs = Number(r.signedInEpochMs || Date.now());
    var outMs = r.signedOutEpochMs ? Number(r.signedOutEpochMs) : null;
    return {
      id: toStableUuid(r.id),
      hospital_id: getCloudHospitalUuid(),
      department_id: getCloudDeptUuid(localDeptId),
      page_id: cloudPageIdFor(localDeptId, pgNum),
      serial_number: Number(r.serialNumber || 1),
      date_display: normalizeDateDisplay(r.dateDisplay, inMs),
      // Strict Data Separation: NEVER persist patient_name, phone_number, or feedback text in Supabase Postgres.
      // Real PII stays strictly in device-local JSON & ephemeral Realtime Broadcast.
      patient_name: "[LOCAL_ONLY]",
      hospital_id_number: r.hospitalIdNumber,
      phone_number: "",
      signed_in_at: new Date(inMs).toISOString(),
      signed_out_at: outMs ? new Date(outMs).toISOString() : null,
      turnaround_minutes: r.turnaroundMinutes != null ? Number(r.turnaroundMinutes) : null,
      status: normalizeRecordStatus(r.status, outMs) === "SIGNED_OUT" ? "signed_out" : "signed_in",
      patient_feedback: fb ? fb.buttonLabel : null,
      feedback_comment: "",
      feedback_star_rating: normalizeStarRating(r.feedbackStarRating),
      feedback_submitted_at: r.feedbackSubmittedAtEpochMs ? new Date(Number(r.feedbackSubmittedAtEpochMs)).toISOString() : null,
      notes: r.notes || "",
      triage_priority: r.triagePriority || "ROUTINE",
      shift_type: r.shiftType || "MORNING",
      dispensing_status: (String(r.dispensingStatus || "NONE").toUpperCase() === "OWED" ? "PENDING_RX" : (r.dispensingStatus || "NONE")),
      prescription_notes: r.prescriptionNotes || "",
      dispensed_by_staff: r.dispensedByStaff || "",
      dispensed_at: r.dispensedAtEpochMs ? new Date(Number(r.dispensedAtEpochMs)).toISOString() : null,
      referring_department_name: String(r.referringDepartmentName || "").trim(),
      original_signed_in_at: r.originalSignedInEpochMs ? new Date(Number(r.originalSignedInEpochMs)).toISOString() : null,
      original_date_display: r.originalDateDisplay || null,
      rechecked_in_at: r.recheckedInEpochMs ? new Date(Number(r.recheckedInEpochMs)).toISOString() : null
    };
  }

  function mapSupabaseToRecord(row) {
    var inMs = row.signed_in_at ? Date.parse(row.signed_in_at) : Date.now();
    if (isNaN(inMs)) inMs = Date.now();
    var outMs = row.signed_out_at ? Date.parse(row.signed_out_at) : null;
    if (outMs && isNaN(outMs)) outMs = null;
    var origInMs = row.original_signed_in_at ? Date.parse(row.original_signed_in_at) : null;
    if (origInMs && isNaN(origInMs)) origInMs = null;
    var recheckMs = row.rechecked_in_at ? Date.parse(row.rechecked_in_at) : null;
    if (recheckMs && isNaN(recheckMs)) recheckMs = null;
    var fb = getFeedbackOption(row.patient_feedback);
    var localDeptId = resolveLocalDeptId(row.department_id);
    var localPage = canonicalizePageIdForDept(row.page_id || ("page-" + localDeptId + "-1"), localDeptId);
    var rawDisp = String(row.dispensing_status || "NONE").toUpperCase();
    var cleanNotes = String(row.notes || "").replace(/\[OWED MEDICATION\]/gi, "").replace(/^\s*•\s*|\s*•\s*$/g, "").trim();
    // Preserve local JSON PII: never let empty / [LOCAL_ONLY] cloud values wipe real on-device patient details.
    var rawCloudName = String(row.patient_name || "").trim();
    var isRedactedName = !rawCloudName || rawCloudName === "[LOCAL_ONLY]";
    var cloudHid = String(row.hospital_id_number || row.id_number || "").trim();
    var localExisting = (state.records || []).find(function (lr) {
      return lr && (toStableUuid(lr.id) === toStableUuid(row.id) || (cloudHid && String(lr.hospitalIdNumber || "").trim().toUpperCase() === cloudHid.toUpperCase()));
    });
    var localRegHit = null;
    if (cloudHid && window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.getPatientByHospitalId === "function") {
      try { localRegHit = window.MedbutrackLocalRegistry.getPatientByHospitalId(cloudHid); } catch (e) {}
    }
    var resolvedName = !isRedactedName
      ? rawCloudName
      : ((localExisting && localExisting.patientName && localExisting.patientName !== "[LOCAL_ONLY]" ? localExisting.patientName : "") ||
         (localRegHit && localRegHit.full_name ? localRegHit.full_name : "") ||
         ("ID: " + (cloudHid || "UNKNOWN")));
    var rawCloudPhone = String(row.phone_number || "").trim();
    var resolvedPhone = rawCloudPhone ||
      (localExisting && localExisting.phoneNumber ? localExisting.phoneNumber : "") ||
      (localRegHit && localRegHit.phone_number ? localRegHit.phone_number : "");
    var rawCloudFbComment = String(row.feedback_comment || "").trim();
    var resolvedFbComment = rawCloudFbComment || (localExisting && localExisting.feedbackComment ? localExisting.feedbackComment : "");
    return {
      id: row.id,
      hospitalId: row.hospital_id || "default-hospital",
      departmentId: localDeptId,
      pageId: localPage,
      serialNumber: Number(row.serial_number || 1),
      dateDisplay: normalizeDateDisplay(row.date_display, inMs),
      patientName: resolvedName,
      hospitalIdNumber: cloudHid,
      phoneNumber: resolvedPhone,
      signedInEpochMs: inMs,
      signedOutEpochMs: outMs,
      originalSignedInEpochMs: origInMs,
      originalDateDisplay: row.original_date_display ? normalizeDateDisplay(row.original_date_display, origInMs || inMs) : "",
      recheckedInEpochMs: recheckMs,
      turnaroundMinutes: row.turnaround_minutes != null ? Number(row.turnaround_minutes) : null,
      within15Mins: row.within_15_mins != null ? Boolean(row.within_15_mins) : (row.turnaround_minutes != null ? Number(row.turnaround_minutes) <= 15 : null),
      status: normalizeRecordStatus(row.status, outMs),
      patientFeedback: fb ? fb.key : null,
      feedbackComment: resolvedFbComment,
      feedbackStarRating: normalizeStarRating(row.feedback_star_rating),
      feedbackSubmittedAtEpochMs: row.feedback_submitted_at ? Date.parse(row.feedback_submitted_at) : null,
      notes: cleanNotes,
      triagePriority: row.triage_priority || "ROUTINE",
      shift_type: row.shift_type || "MORNING",
      shiftType: row.shift_type || "MORNING",
      dispensingStatus: rawDisp === "OWED" ? "PENDING_RX" : rawDisp,
      prescriptionNotes: row.prescription_notes || "",
      dispensedByStaff: row.dispensed_by_staff || "",
      dispensedAtEpochMs: row.dispensed_at ? Date.parse(row.dispensed_at) : null,
      referringDepartmentName: String(row.referring_department_name || "").trim(),
      syncedToCloud: true,
      updatedAt: row.updated_at ? Date.parse(row.updated_at) : Date.now()
    };
  }

  function serializeRecordForBroadcast(rec) {
    if (!rec || typeof rec !== "object") return null;
    var canonDept = resolveLocalDeptId(rec.departmentId);
    var canonPage = canonicalizePageIdForDept(rec.pageId || ("page-" + canonDept + "-1"), canonDept);
    var pgNum = extractPageNumberFromId(canonPage, rec.pageNumber || 0) || 1;
    return {
      id: rec.id,
      hospitalId: rec.hospitalId || state.hospital.id,
      departmentId: canonDept,
      pageId: "page-" + canonDept + "-" + pgNum,
      pageNumber: pgNum,
      serialNumber: Number(rec.serialNumber || 1),
      dateDisplay: normalizeDateDisplay(rec.dateDisplay, rec.signedInEpochMs),
      patientName: String(rec.patientName || ""),
      hospitalIdNumber: String(rec.hospitalIdNumber || ""),
      phoneNumber: String(rec.phoneNumber || ""),
      signedInEpochMs: Number(rec.signedInEpochMs || Date.now()),
      signedOutEpochMs: rec.signedOutEpochMs ? Number(rec.signedOutEpochMs) : null,
      originalSignedInEpochMs: rec.originalSignedInEpochMs ? Number(rec.originalSignedInEpochMs) : null,
      originalDateDisplay: String(rec.originalDateDisplay || ""),
      recheckedInEpochMs: rec.recheckedInEpochMs ? Number(rec.recheckedInEpochMs) : null,
      turnaroundMinutes: rec.turnaroundMinutes != null ? Number(rec.turnaroundMinutes) : null,
      within15Mins: rec.within15Mins != null ? Boolean(rec.within15Mins) : null,
      status: normalizeRecordStatus(rec.status, rec.signedOutEpochMs),
      patientFeedback: rec.patientFeedback || null,
      feedbackComment: String(rec.feedbackComment || ""),
      feedbackStarRating: normalizeStarRating(rec.feedbackStarRating),
      feedbackSubmittedAtEpochMs: rec.feedbackSubmittedAtEpochMs ? Number(rec.feedbackSubmittedAtEpochMs) : null,
      notes: String(rec.notes || ""),
      triagePriority: rec.triagePriority || "ROUTINE",
      shiftType: rec.shiftType || "MORNING",
      dispensingStatus: String(rec.dispensingStatus || "NONE").toUpperCase() === "OWED" ? "PENDING_RX" : (rec.dispensingStatus || "NONE"),
      prescriptionNotes: String(rec.prescriptionNotes || ""),
      dispensedByStaff: String(rec.dispensedByStaff || ""),
      dispensedAtEpochMs: rec.dispensedAtEpochMs ? Number(rec.dispensedAtEpochMs) : null,
      referringDepartmentName: String(rec.referringDepartmentName || ""),
      syncedToCloud: Boolean(rec.syncedToCloud),
      updatedAt: Number(rec.updatedAt || Date.now())
    };
  }

  function applyIncomingBroadcastRecord(bData) {
    if (!bData) return;
    var rawRec = bData.record;
    var bTable = String(bData.table || "").trim().toLowerCase();
    var bStatus = String(bData.status || "").trim().toUpperCase();
    var deptId = resolveLocalDeptId(bData.departmentId || bData.department_id || (rawRec && (rawRec.departmentId || rawRec.department_id)) || "");
    var devId = bData.deviceId || bData.device_id || "";
    var broadcastPageNum = extractPageNumberFromId(
      bData.pageId || bData.page_id || (rawRec && (rawRec.pageId || rawRec.page_id)) || "",
      bData.pageNumber || bData.page_number || (rawRec && (rawRec.pageNumber || rawRec.page_number)) || 0
    );
    var broadcastSn = Number(bData.serialNumber || bData.serial_number || (rawRec && (rawRec.serialNumber || rawRec.serial_number)) || 0);
    if (deptId && devId) {
      delete liveEntriesByKey[deptId + "::" + devId];
    }
    if (deptId && broadcastSn > 0) {
      clearSlotTypingLock(deptId, broadcastPageNum > 0 ? ("page-" + deptId + "-" + broadcastPageNum) : "", broadcastSn, devId);
      Object.keys(liveEntriesByKey).forEach(function (k) {
        var entry = liveEntriesByKey[k];
        if (entry && resolveLocalDeptId(entry.department_id) === deptId &&
            Number(entry.serial_number || 0) === broadcastSn &&
            (broadcastPageNum <= 0 || matchesPageIdForLock("page-" + deptId + "-" + broadcastPageNum, broadcastPageNum, entry.page_id, entry.page_number))) {
          delete liveEntriesByKey[k];
        }
      });
    }
    if (bTable === "pages" && deptId && broadcastPageNum > 0) {
      var curPageSt = getSheetPageState(deptId);
      if (broadcastPageNum > curPageSt.totalPages) {
        var nextActivePg = (curPageSt.activePage === curPageSt.totalPages) ? broadcastPageNum : curPageSt.activePage;
        state.deptPages[deptId] = {
          activePage: nextActivePg,
          totalPages: broadcastPageNum,
          openedAtDate: todayDisplay()
        };
        saveState();
        refreshLiveQueuePreservingTyping();
      }
      handleIncomingRecordChange();
      return;
    }
    if (bStatus === "DELETE") {
      var delId = bData.recordId || bData.record_id || (rawRec && rawRec.id) || "";
      if (delId) {
        var delUuid = toStableUuid(delId);
        var beforeCount = state.records.length;
        state.records = state.records.filter(function (r) {
          return r && toStableUuid(r.id) !== delUuid;
        });
        if (state.records.length !== beforeCount) {
          saveState();
          refreshLiveQueuePreservingTyping();
          updateAwaitingLiveEntryDom(deptId);
          updateTimeInLiveEntryDom(deptId);
        }
      }
      handleIncomingRecordChange();
      return;
    }
    if (rawRec && rawRec.id) {
      // Accept both snake_case (from Native Android) and camelCase (from PWA) broadcast payloads
      var normalizedSource = (rawRec.signed_in_at !== undefined || rawRec.hospital_id_number !== undefined || rawRec.serial_number !== undefined)
        ? mapSupabaseToRecord(rawRec)
        : rawRec;
      var recDeptId = resolveLocalDeptId(normalizedSource.departmentId || deptId);
      var recPageNum = extractPageNumberFromId(normalizedSource.pageId, normalizedSource.pageNumber || broadcastPageNum);
      var recPageId = recPageNum > 0
        ? ("page-" + recDeptId + "-" + recPageNum)
        : canonicalizePageIdForDept(normalizedSource.pageId || ("page-" + recDeptId + "-1"), recDeptId);
      var incomingUuid = toStableUuid(normalizedSource.id);
      var existingIdx = state.records.findIndex(function (r) {
        return r.id === normalizedSource.id || toStableUuid(r.id) === incomingUuid;
      });
      var incomingNorm = harmonizeRecordsList([Object.assign({}, normalizedSource, {
        departmentId: recDeptId,
        pageId: recPageId,
        syncedToCloud: Boolean(normalizedSource.syncedToCloud)
      })], state.departments)[0];
      if (existingIdx >= 0) {
        var cur = state.records[existingIdx];
        var curStatus = normalizeRecordStatus(cur.status, cur.signedOutEpochMs);
        var incStatus = normalizeRecordStatus(incomingNorm.status, incomingNorm.signedOutEpochMs);
        var shouldReplace = (incStatus === "SIGNED_OUT" && curStatus !== "SIGNED_OUT") ||
          Number(incomingNorm.updatedAt || 0) >= Number(cur.updatedAt || 0);
        if (shouldReplace) {
          state.records[existingIdx] = Object.assign({}, cur, incomingNorm, {
            syncedToCloud: Boolean(cur.syncedToCloud || incomingNorm.syncedToCloud)
          });
        }
      } else {
        state.records = harmonizeRecordsList([incomingNorm].concat(state.records), state.departments);
      }
      var incPgNum = extractPageNumberFromId(incomingNorm.pageId, recPageNum);
      if (recDeptId && incPgNum > 0) {
        var curPgState = getSheetPageState(recDeptId);
        if (incPgNum > curPgState.totalPages) {
          var advanceActive = (curPgState.activePage === curPgState.totalPages) ? incPgNum : curPgState.activePage;
          state.deptPages[recDeptId] = {
            activePage: advanceActive,
            totalPages: incPgNum,
            openedAtDate: todayDisplay()
          };
        }
      }
      saveState();
      refreshLiveQueuePreservingTyping();
      updateAwaitingLiveEntryDom(recDeptId);
      updateTimeInLiveEntryDom(recDeptId);
    }
    // Also trigger a background cloud pull to reconcile permanent DB state
    handleIncomingRecordChange();
  }

  function emitRecordSavedBroadcast(table, departmentId, pageId, serialNumber, recordId, recordStatus, recordObj) {
    var now = Date.now();
    var canonDept = resolveLocalDeptId(departmentId || "");
    var pgNum = extractPageNumberFromId(pageId || (recordObj && recordObj.pageId) || "", recordObj && recordObj.pageNumber);
    var canonPage = pgNum > 0 ? ("page-" + canonDept + "-" + pgNum) : (pageId || "");
    var savedPayload = {
      table: table || "attendance_records",
      departmentId: canonDept,
      pageId: canonPage,
      pageNumber: pgNum,
      serialNumber: Number(serialNumber || 0),
      recordId: recordId || "",
      status: recordStatus || "SAVED",
      record: serializeRecordForBroadcast(recordObj),
      deviceId: liveDeviceId,
      ts: now
    };
    sendLiveWsEnvelope("realtime:medbutrack_live", "broadcast", {
      type: "broadcast",
      event: "record_saved",
      payload: savedPayload
    });
    if (liveWs && liveWs.readyState === 1 && liveWsLiveEntryJoined) {
      try {
        liveWs.send(JSON.stringify({
          topic: "realtime:live-entry",
          event: "broadcast",
          payload: {
            type: "broadcast",
            event: "record-saved",
            payload: savedPayload
          },
          ref: String(liveWsRef++)
        }));
      } catch (e) {}
    }
    if (liveBroadcastChannel) {
      try { liveBroadcastChannel.postMessage({ event: "record_saved", payload: savedPayload }); } catch (e) {}
    }
    if (liveEntryBroadcastChannel) {
      try { liveEntryBroadcastChannel.postMessage({ event: "record-saved", payload: savedPayload }); } catch (e) {}
    }
  }

  async function syncWithSupabase(manualTrigger, forceRefreshAwaiting) {
    if (state.isSyncing) {
      pendingSyncResync = true;
      if (forceRefreshAwaiting) pendingSyncForceRefresh = true;
      return;
    }
    if (!hasSupabaseConfig() || !state.cloudSession || !state.cloudSession.accessToken || !state.isOnline) {
      if (manualTrigger) {
        if (!hasSupabaseConfig()) {
          showToast("Configure Supabase URL & Anon Key in Actions -> Cloud Sync Setup first.");
        } else if (!state.isOnline) {
          showToast("Offline mode active. Changes are safely queued locally.");
        } else {
          var cuEmail = (currentUser() && currentUser().email) || "";
          state.modal = { type: "CLOUD_LOGIN", email: cuEmail, error: "" };
          render();
          showToast("Enter your Supabase password to connect live cloud sync.");
        }
      }
      return;
    }

    state.isSyncing = true;
    state.syncStatus = "Syncing with Supabase…";
    var beforeSyncSig = buildRenderDataSignature();
    updateNonDestructiveChrome();

    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    var headers = {
      "Content-Type": "application/json",
      "apikey": state.supabaseAnonKey.trim(),
      "Authorization": "Bearer " + state.cloudSession.accessToken
    };

    var uploadErrorMsg = "";
    try {
      // Helper to refresh an expired Supabase JWT silently
      async function tryRefreshJwt() {
        if (!state.cloudSession || !state.cloudSession.refreshToken) return false;
        try {
          var rfRes = await fetch(cleanUrl + "/auth/v1/token?grant_type=refresh_token", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "apikey": state.supabaseAnonKey.trim()
            },
            body: JSON.stringify({ refresh_token: state.cloudSession.refreshToken })
          });
          if (!rfRes.ok) return false;
          var rfData = await rfRes.json();
          if (!rfData || !rfData.access_token) return false;
          state.cloudSession.accessToken = rfData.access_token;
          if (rfData.refresh_token) state.cloudSession.refreshToken = rfData.refresh_token;
          headers.Authorization = "Bearer " + state.cloudSession.accessToken;
          saveState();
          return true;
        } catch (e) {
          return false;
        }
      }

      async function fetchPaginatedSupabase(pathWithQuery, pageSize) {
        var limit = Math.max(100, Number(pageSize || 1000));
        var allRows = [];
        var offset = 0;
        var ok = false;
        while (offset < 100000) {
          var sep = pathWithQuery.indexOf("?") !== -1 ? "&" : "?";
          var url = cleanUrl + pathWithQuery + sep + "limit=" + limit + "&offset=" + offset;
          var batchRes = await fetch(url, { headers: headers });
          if (batchRes.status === 401 && await tryRefreshJwt()) {
            batchRes = await fetch(url, { headers: headers });
          }
          if (!batchRes.ok) {
            ok = false;
            break;
          }
          var batch = await batchRes.json();
          if (!Array.isArray(batch)) {
            ok = false;
            break;
          }
          allRows = allRows.concat(batch);
          ok = true;
          if (batch.length < limit) break;
          offset += limit;
        }
        return { ok: ok, rows: allRows };
      }

      function indexRemotePageRow(rp) {
        if (!rp || !rp.id) return;
        var lDept = resolveLocalDeptId(rp.department_id);
        var pgNum = Math.max(1, Number(rp.page_number || 1));
        var canonId = "page-" + lDept + "-" + pgNum;
        var uuidLower = String(rp.id).toLowerCase();
        remotePageMetaByUuid[uuidLower] = {
          id: rp.id,
          deptId: lDept,
          pageNumber: pgNum,
          sheetDate: rp.sheet_date || "",
          canonPageId: canonId
        };
        if (!state.cloudPageIds || typeof state.cloudPageIds !== "object") state.cloudPageIds = {};
        state.cloudPageIds[lDept + "::" + pgNum] = rp.id;
      }

      // 0. Pull remote hospital, departments & pages first so UUIDs, active pages, and RLS align 1:1
      var preHospRes = await fetch(cleanUrl + "/rest/v1/hospitals?select=id,name,address&limit=5", { headers: headers });
      if (preHospRes.status === 401 && await tryRefreshJwt()) {
        preHospRes = await fetch(cleanUrl + "/rest/v1/hospitals?select=id,name,address&limit=5", { headers: headers });
      }
      if (preHospRes.ok) {
        var preHosps = await preHospRes.json();
        if (Array.isArray(preHosps) && preHosps[0] && preHosps[0].id) {
          state.cloudHospitalId = preHosps[0].id;
          if (preHosps[0].name) state.hospital.name = preHosps[0].name;
          if (preHosps[0].address) state.hospital.address = preHosps[0].address;
        }
      }
      var preDeptRes = await fetch(cleanUrl + "/rest/v1/departments?select=*", { headers: headers });
      if (preDeptRes.ok) {
        var preDepts = await preDeptRes.json();
        if (Array.isArray(preDepts) && preDepts.length > 0) {
          var preByCode = {};
          state.departments.forEach(function (d) {
            preByCode[String(d.code || d.id).toUpperCase()] = d;
          });
          preDepts.forEach(function (rd) {
            var cKey = String(rd.code || rd.id).toUpperCase();
            var existingD = preByCode[cKey] || state.departments.find(function (d) { return d.id === rd.id || toStableUuid(d.id) === String(rd.id).toLowerCase(); });
            preByCode[cKey] = {
              id: existingD ? existingD.id : rd.id,
              cloudId: rd.id,
              hospitalId: rd.hospital_id || state.cloudHospitalId || state.hospital.id,
              name: rd.name,
              code: rd.code,
              isRecordsDept: Boolean(rd.is_records_dept),
              isPharmacyDept: Boolean(rd.is_pharmacy_dept)
            };
          });
          state.departments = Object.keys(preByCode).map(function (k) { return preByCode[k]; });
        }
      }

      var pagesFetch = await fetchPaginatedSupabase("/rest/v1/pages?select=*&order=page_number.asc", 1000);
      if (pagesFetch.ok && Array.isArray(pagesFetch.rows)) {
        var todayDmy = todayDisplay();
        var dPartsNow = todayDmy.split("/");
        var todayIso = "20" + dPartsNow[2] + "-" + dPartsNow[1] + "-" + dPartsNow[0];
        var maxRemotePageByDept = {};
        var latestTodayRemotePageByDept = {};
        pagesFetch.rows.forEach(function (rp) {
          indexRemotePageRow(rp);
          var lDept = resolveLocalDeptId(rp.department_id);
          var pgNum = Math.max(1, Number(rp.page_number || 1));
          if (!maxRemotePageByDept[lDept] || pgNum > maxRemotePageByDept[lDept]) {
            maxRemotePageByDept[lDept] = pgNum;
          }
          if (String(rp.sheet_date || "").slice(0, 10) === todayIso) {
            if (!latestTodayRemotePageByDept[lDept] || pgNum > latestTodayRemotePageByDept[lDept]) {
              latestTodayRemotePageByDept[lDept] = pgNum;
            }
          }
        });
        Object.keys(maxRemotePageByDept).forEach(function (lDept) {
          var prev = state.deptPages[lDept] || { activePage: 1, totalPages: 1, openedAtDate: todayDmy };
          var prevTotal = Math.max(1, Number(prev.totalPages || 1));
          var prevActive = Math.max(1, Number(prev.activePage || 1));
          var remoteMax = maxRemotePageByDept[lDept];
          var remoteTodayMax = latestTodayRemotePageByDept[lDept] || remoteMax;
          var newTotal = Math.max(remoteMax, prevTotal);
          var newActive = prevActive;
          if (prev.openedAtDate !== todayDmy && remoteTodayMax) {
            newActive = remoteTodayMax;
          } else if (prevActive === prevTotal && remoteTodayMax > prevActive) {
            newActive = remoteTodayMax;
          }
          newActive = Math.min(newTotal, Math.max(1, newActive));
          state.deptPages[lDept] = {
            activePage: newActive,
            totalPages: newTotal,
            openedAtDate: todayDmy
          };
        });
      }

      // 1. Flush IndexedDB offline_queue & unsynced local entities in FK order (hospitals -> departments -> pages -> attendance_records -> chat_messages)
      var queuedOps = await getQueuedOfflineMutations();
      var queuedIdsToAck = [];
      var pendingDeleteUuidSet = {};
      var queuedAttUpsertByUuid = {};
      var queuedDeptPayloads = [];
      var queuedPagePayloads = [];
      var queuedHospPayload = null;
      var queuedChatPayloads = [];
      var queuedAttDeleteUuids = [];

      queuedOps.forEach(function (q) {
        if (!q || !q.id) return;
        if (q.table === "hospitals" && q.op === "UPSERT" && q.payload) {
          queuedHospPayload = q.payload;
          queuedIdsToAck.push(q.id);
        } else if (q.table === "departments" && q.op === "UPSERT" && q.payload) {
          queuedDeptPayloads.push(q.payload);
          queuedIdsToAck.push(q.id);
        } else if (q.table === "pages" && q.op === "UPSERT" && q.payload) {
          queuedPagePayloads.push(q.payload);
          queuedIdsToAck.push(q.id);
        } else if (q.table === "attendance_records") {
          var qCanon = toStableUuid(q.entityId);
          if (q.op === "DELETE") {
            pendingDeleteUuidSet[qCanon] = true;
            queuedAttDeleteUuids.push({ queueId: q.id, uuid: qCanon });
          } else if (q.op === "UPSERT" && q.payload) {
            queuedAttUpsertByUuid[qCanon] = { queueId: q.id, rec: Object.assign({}, q.payload, { syncedToCloud: false }) };
          }
        } else if (q.table === "chat_messages" && q.op === "UPSERT" && q.payload) {
          queuedChatPayloads.push({ queueId: q.id, msg: q.payload });
        }
      });

      var unsynced = state.records.filter(function (r) {
        var cId = toStableUuid(r.id);
        return !pendingDeleteUuidSet[cId] && (r.syncedToCloud === false || Boolean(queuedAttUpsertByUuid[cId]));
      });
      Object.keys(queuedAttUpsertByUuid).forEach(function (qCid) {
        var existsInUnsynced = unsynced.some(function (u) { return toStableUuid(u.id) === qCid; });
        if (!existsInUnsynced && !pendingDeleteUuidSet[qCid]) {
          unsynced.push(queuedAttUpsertByUuid[qCid].rec);
        }
      });

      var hospUuid = getCloudHospitalUuid();
      if (queuedHospPayload || unsynced.length > 0 || queuedDeptPayloads.length > 0 || queuedPagePayloads.length > 0) {
        await fetch(cleanUrl + "/rest/v1/hospitals?on_conflict=id", {
          method: "POST",
          headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates,return=minimal" }),
          body: JSON.stringify([queuedHospPayload || { id: hospUuid, name: state.hospital.name, address: state.hospital.address || "Out-Patient Services Directorate" }])
        }).catch(function () {});

        var deptPayloads = state.departments.map(function (d) {
          return {
            id: getCloudDeptUuid(d.id),
            hospital_id: hospUuid,
            name: d.name,
            code: String(d.code || d.id).toUpperCase(),
            is_records_dept: Boolean(d.isRecordsDept),
            is_pharmacy_dept: Boolean(d.isPharmacyDept)
          };
        });
        queuedDeptPayloads.forEach(function (qd) {
          if (!deptPayloads.some(function (dp) { return dp.id === qd.id; })) {
            deptPayloads.push(Object.assign({}, qd, { hospital_id: hospUuid }));
          }
        });
        await fetch(cleanUrl + "/rest/v1/departments?on_conflict=id", {
          method: "POST",
          headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates,return=minimal" }),
          body: JSON.stringify(deptPayloads)
        }).catch(function () {});

        var pageMap = {};
        queuedPagePayloads.forEach(function (qp) {
          var qDept = resolveLocalDeptId(qp.deptId || qp.department_id);
          var qPgNum = Math.max(1, Number(qp.pageNumber || qp.page_number || 1));
          var qUuid = cloudPageIdFor(qDept, qPgNum);
          var qParts = normalizeDateDisplay(qp.dateDisplay || todayDisplay(), Date.now()).split("/");
          pageMap[qUuid] = {
            id: qUuid,
            hospital_id: hospUuid,
            department_id: getCloudDeptUuid(qDept),
            page_number: qPgNum,
            sheet_date: "20" + qParts[2] + "-" + qParts[1] + "-" + qParts[0],
            max_capacity: ROW_CAPACITY
          };
        });
        unsynced.forEach(function (r) {
          var lDept = resolveLocalDeptId(r.departmentId);
          var rawP = canonicalizePageIdForDept(r.pageId || ("page-" + lDept + "-1"), lDept);
          var pgMatch = String(rawP).match(/-(\d+)$/);
          var pgNum = pgMatch ? Math.max(1, Number(pgMatch[1])) : 1;
          var pUuid = cloudPageIdFor(lDept, pgNum);
          var dParts = normalizeDateDisplay(r.dateDisplay, r.signedInEpochMs).split("/");
          var isoDate = "20" + dParts[2] + "-" + dParts[1] + "-" + dParts[0];
          pageMap[pUuid] = {
            id: pUuid,
            hospital_id: hospUuid,
            department_id: getCloudDeptUuid(lDept),
            page_number: pgNum,
            sheet_date: isoDate,
            max_capacity: ROW_CAPACITY
          };
        });
        var pagePayloads = Object.keys(pageMap).map(function (k) { return pageMap[k]; });
        if (pagePayloads.length > 0) {
          var pgPushRes = await fetch(cleanUrl + "/rest/v1/pages?on_conflict=id", {
            method: "POST",
            headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates,return=minimal" }),
            body: JSON.stringify(pagePayloads)
          }).catch(function () { return null; });
          if (pgPushRes && pgPushRes.status === 409) {
            var refreshPg = await fetchPaginatedSupabase("/rest/v1/pages?select=*&order=page_number.asc", 1000);
            if (refreshPg.ok) refreshPg.rows.forEach(indexRemotePageRow);
          }
        }
      }

      if (unsynced.length > 0) {
        var pushPayload = unsynced.map(mapRecordToSupabase);
        var pushRes = await fetch(cleanUrl + "/rest/v1/attendance_records?on_conflict=id", {
          method: "POST",
          headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates" }),
          body: JSON.stringify(pushPayload)
        });
        if (pushRes.status === 401 && await tryRefreshJwt()) {
          pushRes = await fetch(cleanUrl + "/rest/v1/attendance_records?on_conflict=id", {
            method: "POST",
            headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates" }),
            body: JSON.stringify(pushPayload)
          });
        }
        if (!pushRes.ok && pushRes.status === 400) {
          var errTxt = "";
          try { errTxt = await pushRes.text(); } catch (e) {}
          var needsSchemaStrip = errTxt.indexOf("PGRST204") !== -1 || errTxt.indexOf("feedback_comment") !== -1 || errTxt.indexOf("feedback_star_rating") !== -1 || errTxt.indexOf("referring_department_name") !== -1 || errTxt.indexOf("original_signed_in_at") !== -1 || errTxt.indexOf("rechecked_in_at") !== -1;
          var needsDispenseCompat = errTxt.indexOf("chk_attendance_dispensing_status") !== -1;
          if (needsSchemaStrip || needsDispenseCompat) {
            var legacyPayload = pushPayload.map(function (item) {
              var clone = Object.assign({}, item);
              if (needsSchemaStrip) {
                if (errTxt.indexOf("feedback_comment") !== -1 || errTxt.indexOf("PGRST204") !== -1) delete clone.feedback_comment;
                if (errTxt.indexOf("feedback_star_rating") !== -1 || errTxt.indexOf("PGRST204") !== -1) delete clone.feedback_star_rating;
                if (errTxt.indexOf("referring_department_name") !== -1 || errTxt.indexOf("PGRST204") !== -1) delete clone.referring_department_name;
                if (errTxt.indexOf("original_signed_in_at") !== -1 || errTxt.indexOf("PGRST204") !== -1) delete clone.original_signed_in_at;
                if (errTxt.indexOf("original_date_display") !== -1 || errTxt.indexOf("PGRST204") !== -1) delete clone.original_date_display;
                if (errTxt.indexOf("rechecked_in_at") !== -1 || errTxt.indexOf("PGRST204") !== -1) delete clone.rechecked_in_at;
              }
              if (needsDispenseCompat && clone.dispensing_status === "OWED") {
                clone.dispensing_status = "PENDING_RX";
              }
              return clone;
            });
            pushRes = await fetch(cleanUrl + "/rest/v1/attendance_records?on_conflict=id", {
              method: "POST",
              headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates" }),
              body: JSON.stringify(legacyPayload)
            });
          }
        }
        if (pushRes.ok) {
          var pushedIds = {};
          unsynced.forEach(function (u) {
            pushedIds[u.id] = true;
            pushedIds[toStableUuid(u.id)] = true;
            var qEntry = queuedAttUpsertByUuid[toStableUuid(u.id)];
            if (qEntry) queuedIdsToAck.push(qEntry.queueId);
          });
          state.records = state.records.map(function (r) {
            return (pushedIds[r.id] || pushedIds[toStableUuid(r.id)]) ? Object.assign({}, r, { syncedToCloud: true }) : r;
          });
        } else {
          // Per-record fallback so one conflicting row can NEVER trap other saved patients
          var recoveredIds = {};
          for (var ri = 0; ri < pushPayload.length; ri++) {
            try {
              var oneRes = await fetch(cleanUrl + "/rest/v1/attendance_records?on_conflict=id", {
                method: "POST",
                headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates" }),
                body: JSON.stringify([pushPayload[ri]])
              });
              if (!oneRes.ok && oneRes.status === 400 && pushPayload[ri].dispensing_status === "OWED") {
                var compatOne = Object.assign({}, pushPayload[ri], { dispensing_status: "PENDING_RX" });
                oneRes = await fetch(cleanUrl + "/rest/v1/attendance_records?on_conflict=id", {
                  method: "POST",
                  headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates" }),
                  body: JSON.stringify([compatOne])
                });
              }
              if (oneRes.ok) {
                recoveredIds[pushPayload[ri].id] = true;
                var qOne = queuedAttUpsertByUuid[toStableUuid(pushPayload[ri].id)];
                if (qOne) queuedIdsToAck.push(qOne.queueId);
              }
            } catch (oneErr) {}
          }
          var recoveredCount = Object.keys(recoveredIds).length;
          if (recoveredCount > 0) {
            state.records = state.records.map(function (r) {
              return recoveredIds[toStableUuid(r.id)] ? Object.assign({}, r, { syncedToCloud: true }) : r;
            });
          }
          if (recoveredCount < pushPayload.length) {
            uploadErrorMsg = "Upload pending (HTTP " + pushRes.status + ") — queued in IndexedDB";
          }
        }
      }

      for (var di = 0; di < queuedAttDeleteUuids.length; di++) {
        var delItem = queuedAttDeleteUuids[di];
        try {
          var delRes = await fetch(cleanUrl + "/rest/v1/attendance_records?id=eq." + encodeURIComponent(delItem.uuid), {
            method: "DELETE",
            headers: headers
          });
          if (delRes.ok || delRes.status === 404) {
            queuedIdsToAck.push(delItem.queueId);
            delete pendingDeleteUuidSet[delItem.uuid];
          }
        } catch (delErr) {}
      }

      for (var ci = 0; ci < queuedChatPayloads.length; ci++) {
        var chItem = queuedChatPayloads[ci];
        try {
          var chPushRes = await fetch(cleanUrl + "/rest/v1/chat_messages?on_conflict=id", {
            method: "POST",
            headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates,return=minimal" }),
            body: JSON.stringify([chItem.msg])
          });
          if (chPushRes.ok || chPushRes.status === 409) {
            queuedIdsToAck.push(chItem.queueId);
          }
        } catch (chErr) {}
      }

      if (queuedIdsToAck.length > 0) {
        await removeOfflineQueueKeys(queuedIdsToAck);
      }

      // 4. Pull user UI preferences (use_24_hour, auto_update_enabled) across devices
      var userMetaRes = await fetch(cleanUrl + "/auth/v1/user", { headers: headers });
      if (userMetaRes.ok) {
        var userMetaData = await userMetaRes.json();
        var meta = userMetaData && userMetaData.user_metadata;
        if (meta) {
          if (typeof meta.use_24_hour === "boolean") state.use24Hour = meta.use_24_hour;
          if (typeof meta.auto_update_enabled === "boolean") state.autoUpdateEnabled = meta.auto_update_enabled;
        }
      }

      // 5. Pull ALL live attendance_records via pagination so offline/powered-off devices catch every single page, row & cell
      var recFetch = await fetchPaginatedSupabase("/rest/v1/attendance_records?select=*&order=signed_in_at.desc,serial_number.asc", 1000);
      if (recFetch.ok && Array.isArray(recFetch.rows)) {
        var remoteRows = recFetch.rows;
        var localById = {};
        state.records.forEach(function (r) { localById[toStableUuid(r.id)] = r; });
        var mergedMap = {};
        remoteRows.forEach(function (row) {
          var canonId = toStableUuid(row.id);
          if (pendingDeleteUuidSet[canonId]) return;
          var localRow = localById[canonId];
          var mappedRemote = mapSupabaseToRecord(row);
          if (localRow && localRow.syncedToCloud === false) {
            var localOut = normalizeRecordStatus(localRow.status, localRow.signedOutEpochMs) === "SIGNED_OUT";
            var remoteOut = normalizeRecordStatus(mappedRemote.status, mappedRemote.signedOutEpochMs) === "SIGNED_OUT";
            // If another device already signed this patient out while we had an older unsynced edit, accept the remote sign-out
            mergedMap[canonId] = (remoteOut && !localOut) ? mappedRemote : localRow;
          } else {
            mergedMap[canonId] = mappedRemote;
          }
        });
        // Preserve any unsynced offline records not yet in the cloud; remove stale syncedToCloud orphans no longer in complete cloud pull
        state.records.forEach(function (r) {
          var canonId = toStableUuid(r.id);
          if (!pendingDeleteUuidSet[canonId] && !mergedMap[canonId] && r.syncedToCloud === false) {
            mergedMap[canonId] = r;
          }
        });
        var mergedList = Object.keys(mergedMap).map(function (k) { return mergedMap[k]; });
        var preHarmSerials = {};
        mergedList.forEach(function (r) { preHarmSerials[toStableUuid(r.id)] = Number(r.serialNumber || 0); });
        state.records = harmonizeRecordsList(mergedList, state.departments);
        // Ensure every department's totalPages covers the highest page number present in synced records
        state.records.forEach(function (r) {
          var lDept = resolveLocalDeptId(r.departmentId);
          var pgM = String(canonicalizePageIdForDept(r.pageId, lDept)).match(/-(\d+)$/);
          if (pgM) {
            var pNum = Math.max(1, Number(pgM[1] || 1));
            var curP = state.deptPages[lDept] || { activePage: 1, totalPages: 1, openedAtDate: todayDisplay() };
            if (pNum > Number(curP.totalPages || 1)) {
              state.deptPages[lDept] = {
                activePage: curP.activePage === curP.totalPages ? pNum : curP.activePage,
                totalPages: pNum,
                openedAtDate: curP.openedAtDate || todayDisplay()
              };
            }
          }
        });
        var harmonizedPending = state.records.filter(function (r) {
          return r.syncedToCloud === false && preHarmSerials[toStableUuid(r.id)] !== Number(r.serialNumber || 0);
        });
        if (harmonizedPending.length > 0) {
          try {
            var harmPayload = harmonizedPending.map(mapRecordToSupabase);
            var harmPushRes = await fetch(cleanUrl + "/rest/v1/attendance_records?on_conflict=id", {
              method: "POST",
              headers: Object.assign({}, headers, { "Prefer": "resolution=merge-duplicates" }),
              body: JSON.stringify(harmPayload)
            });
            if (harmPushRes.ok) {
              var harmIds = {};
              harmonizedPending.forEach(function (u) { harmIds[u.id] = true; });
              state.records = state.records.map(function (r) {
                return harmIds[r.id] ? Object.assign({}, r, { syncedToCloud: true }) : r;
              });
            }
          } catch (harmErr) {}
        }
      }

      // 6. Pull live chat messages & chat invitations so Department Chat & Alerts update real-time across Android & PWA
      var chatRes = await fetch(cleanUrl + "/rest/v1/chat_messages?select=*&order=sent_at_epoch_ms.desc&limit=300", { headers: headers });
      if (chatRes.ok) {
        var remoteChats = await chatRes.json();
        if (Array.isArray(remoteChats)) {
          var chatById = {};
          state.chatMessages.forEach(function (m) { chatById[m.id] = m; });
          remoteChats.forEach(function (rc) {
            chatById[rc.id] = {
              id: rc.id,
              channelId: rc.channel_id || "all-departments",
              senderId: rc.sender_user_id || "",
              senderName: rc.sender_name || "Staff",
              senderRole: rc.sender_role || "DEPARTMENT",
              deptName: rc.sender_department_name || "Hospital",
              text: rc.message_text || "",
              sentAt: Number(rc.sent_at_epoch_ms || Date.now())
            };
          });
          state.chatMessages = Object.keys(chatById).map(function (k) { return chatById[k]; })
            .sort(function (a, b) { return Number(a.sentAt || 0) - Number(b.sentAt || 0); })
            .slice(-250);
        }
      }

      var invRes = await fetch(cleanUrl + "/rest/v1/chat_invitations?select=*&order=created_at_epoch_ms.desc&limit=60", { headers: headers });
      if (invRes.ok) {
        var remoteInvs = await invRes.json();
        if (Array.isArray(remoteInvs)) {
          var invById = {};
          state.chatInvitations.forEach(function (iv) { invById[iv.id] = iv; });
          remoteInvs.forEach(function (ri) {
            invById[ri.id] = {
              id: ri.id,
              hospitalId: ri.hospital_id || state.hospital.id,
              fromDepartmentId: ri.from_department_id || "",
              fromDepartmentName: ri.from_department_name || "Unit",
              targetDepartmentId: ri.target_department_id || "all-departments",
              targetDepartmentName: ri.target_department_name || "All Units",
              channelId: ri.channel_id || "all-departments",
              previewMessage: ri.preview_message || "",
              status: String(ri.status || "PENDING").toUpperCase(),
              createdAtEpochMs: Number(ri.created_at_epoch_ms || Date.now())
            };
          });
          state.chatInvitations = Object.keys(invById).map(function (k) { return invById[k]; })
            .sort(function (a, b) { return Number(b.createdAtEpochMs || 0) - Number(a.createdAtEpochMs || 0); })
            .slice(0, 60);
          maybeAnnounceIncomingChatInvitations();
        }
      }

      state.lastSyncAt = Date.now();
      state.syncStatus = uploadErrorMsg ? uploadErrorMsg : ("Synced at " + fmtTime(state.lastSyncAt));
      saveState();
      if (manualTrigger) {
        showToast(uploadErrorMsg ? uploadErrorMsg : "Two-way cloud sync complete.");
      }
    } catch (err) {
      state.syncStatus = "Sync paused (Offline / RLS)";
      if (manualTrigger) showToast("Cloud sync deferred — records saved locally.");
    } finally {
      state.isSyncing = false;
      var shouldResync = pendingSyncResync;
      var shouldForceRefresh = forceRefreshAwaiting || pendingSyncForceRefresh;
      pendingSyncResync = false;
      pendingSyncForceRefresh = false;
      var afterSyncSig = buildRenderDataSignature();
      if (beforeSyncSig === afterSyncSig) {
        updateNonDestructiveChrome();
      } else if (shouldForceRefresh) {
        refreshLiveQueuePreservingTyping();
      } else {
        safeBackgroundRender();
      }
      if (shouldResync) {
        setTimeout(function () {
          syncWithSupabase(false, shouldForceRefresh);
        }, 120);
      }
    }
  }

  async function pushPageToCloud(deptId, pageNumber, dateDisplayStr) {
    if (!hasSupabaseConfig() || !state.cloudSession || !state.cloudSession.accessToken || !state.isOnline) return false;
    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    var lDept = resolveLocalDeptId(deptId);
    var pgNum = Math.max(1, Number(pageNumber || 1));
    var hospUuid = getCloudHospitalUuid();
    var deptUuid = getCloudDeptUuid(lDept);
    var dParts = normalizeDateDisplay(dateDisplayStr, Date.now()).split("/");
    var isoDate = "20" + dParts[2] + "-" + dParts[1] + "-" + dParts[0];
    var pUuid = cloudPageIdFor(lDept, pgNum);
    var headers = {
      "Content-Type": "application/json",
      "apikey": state.supabaseAnonKey.trim(),
      "Authorization": "Bearer " + state.cloudSession.accessToken,
      "Prefer": "resolution=merge-duplicates,return=minimal"
    };
    try {
      var res = await fetch(cleanUrl + "/rest/v1/pages?on_conflict=id", {
        method: "POST",
        headers: headers,
        body: JSON.stringify([{
          id: pUuid,
          hospital_id: hospUuid,
          department_id: deptUuid,
          page_number: pgNum,
          sheet_date: isoDate,
          max_capacity: ROW_CAPACITY
        }])
      });
      if (res.status === 409) {
        var existingRes = await fetch(
          cleanUrl + "/rest/v1/pages?department_id=eq." + encodeURIComponent(deptUuid) + "&page_number=eq." + pgNum + "&select=*",
          { headers: { "apikey": state.supabaseAnonKey.trim(), "Authorization": "Bearer " + state.cloudSession.accessToken } }
        );
        if (existingRes.ok) {
          var rows = await existingRes.json();
          if (Array.isArray(rows) && rows[0] && rows[0].id) {
            if (!state.cloudPageIds) state.cloudPageIds = {};
            state.cloudPageIds[lDept + "::" + pgNum] = rows[0].id;
            remotePageMetaByUuid[String(rows[0].id).toLowerCase()] = {
              id: rows[0].id,
              deptId: lDept,
              pageNumber: pgNum,
              sheetDate: rows[0].sheet_date || isoDate,
              canonPageId: "page-" + lDept + "-" + pgNum
            };
            saveState();
            return true;
          }
        }
      }
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  async function pushUiPreferencesToCloud() {
    if (!hasSupabaseConfig() || !state.cloudSession || !state.cloudSession.accessToken || !state.isOnline) return;
    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    try {
      await fetch(cleanUrl + "/auth/v1/user", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken
        },
        body: JSON.stringify({
          data: {
            use_24_hour: Boolean(state.use24Hour),
            auto_update_enabled: Boolean(state.autoUpdateEnabled)
          }
        })
      });
    } catch (e) {}
  }

  async function pushHospitalSettingsToCloud() {
    if (!hasSupabaseConfig() || !state.cloudSession || !state.cloudSession.accessToken || !state.isOnline) return;
    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    try {
      await fetch(cleanUrl + "/rest/v1/hospitals?on_conflict=id", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken,
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify({
          id: state.hospital.id === "default-hospital" ? "00000000-0000-0000-0000-000000000001" : state.hospital.id,
          name: state.hospital.name,
          address: state.hospital.address || "Out-Patient Services Directorate"
        })
      });
    } catch (e) {}
  }

  async function pushDepartmentToCloud(dept) {
    if (!dept || !hasSupabaseConfig() || !state.cloudSession || !state.cloudSession.accessToken || !state.isOnline) return;
    var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
    var hospUuid = state.hospital.id === "default-hospital" ? "00000000-0000-0000-0000-000000000001" : state.hospital.id;
    try {
      await fetch(cleanUrl + "/rest/v1/departments?on_conflict=hospital_id,code", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken,
          "Prefer": "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify({
          id: dept.id,
          hospital_id: hospUuid,
          name: dept.name,
          code: dept.code,
          is_records_dept: Boolean(dept.isRecordsDept),
          is_pharmacy_dept: Boolean(dept.isPharmacyDept)
        })
      });
    } catch (e) {}
  }

  function shouldAllowAutoReloadForBuild(buildKey) {
    try {
      if (window.location.protocol === "file:") return false;
      var raw = localStorage.getItem("medbutrack_sw_reload_meta");
      if (raw) {
        var meta = JSON.parse(raw);
        if (meta && meta.build === buildKey && (Date.now() - Number(meta.at || 0)) < 120000) {
          return false;
        }
      }
      localStorage.setItem("medbutrack_sw_reload_meta", JSON.stringify({ build: buildKey, at: Date.now() }));
      return true;
    } catch (e) {
      return false;
    }
  }

  async function applyPwaUpdateNow(targetBuild) {
    if (isApplyingReload) return;
    if (window.location.protocol === "file:") {
      showToast("New version available — tap Open Single Release Link to update the installed app.");
      return;
    }
    var buildId = String(targetBuild || state.updateInfo.latestBuild || activeSwCacheVersion || "auto");
    if (!shouldAllowAutoReloadForBuild(buildId)) {
      state.updateInfo.available = false;
      return;
    }
    isApplyingReload = true;
    saveState();
    try {
      var keepCacheName = activeSwCacheVersion || ("medbutrack-pwa-" + buildId);
      if ("caches" in window) {
        var keys = await caches.keys();
        await Promise.all(keys.filter(function (k) { return k !== keepCacheName; }).map(function (k) { return caches.delete(k); }));
      }
      if (swRegistration) {
        await swRegistration.update().catch(function () {});
        if (swRegistration.waiting) {
          swRegistration.waiting.postMessage({ type: "SKIP_WAITING" });
        }
      }
      if (targetBuild) {
        try { sessionStorage.setItem("medbutrack_reloaded_build", targetBuild); } catch (e) {}
      }
    } catch (e) {}
    showToast("Applying latest MEDBUTRACK update...");
    setTimeout(function () {
      window.location.reload();
    }, 350);
  }

  async function checkForPwaUpdate(silent) {
    if (!state.isOnline) {
      if (!silent) showToast("Offline — update check will run automatically when back online.");
      return;
    }
    var now = Date.now();
    if (silent && now - lastUpdateCheckMs < 12000) return;
    lastUpdateCheckMs = now;

    if (!silent) {
      state.updateInfo.checking = true;
      state.updateInfo.error = "";
      render();
    }

    var wasAvailable = Boolean(state.updateInfo.available);
    try {
      if (swRegistration) {
        await swRegistration.update().catch(function () {});
        if (swRegistration.waiting && state.autoUpdateEnabled && !state.modal && !state.stageView) {
          swRegistration.waiting.postMessage({ type: "SKIP_WAITING" });
        }
      }

      var remote = null;
      try {
        var res = await fetch("./version.json?t=" + now, { cache: "no-store" });
        if (res.ok) remote = await res.json();
      } catch (localErr) {}

      var remoteFallbackUrl = "https://deprosman-1.github.io/MEDBUTRACK-Releases/version.json?t=" + now;
      var localCode = remote && !remote.offline ? Number(remote.versionCode || 0) : 0;
      if ((!remote || remote.offline || localCode <= Number(state.runningVersionCode || 0)) && window.location.hostname !== "deprosman-1.github.io") {
        try {
          var fbRes = await fetch(remoteFallbackUrl, { cache: "no-store" });
          if (fbRes.ok) {
            var fbJson = await fbRes.json();
            if (fbJson && !fbJson.offline && (Number(fbJson.versionCode || 0) > localCode || (!remote && (fbJson.versionName || fbJson.pwaBuild)))) {
              remote = fbJson;
            }
          }
        } catch (fbErr) {}
      }

      if (remote && !remote.offline && (remote.versionName || remote.pwaBuild)) {
        var remoteBuild = String(remote.pwaBuild || (remote.versionName + "." + (remote.versionCode || 0)));
        var remoteCode = Number(remote.versionCode || 0);
        var isHigherCode = remoteCode > Number(state.runningVersionCode || 0);
        var isDifferentBuild = Boolean(remote.pwaBuild && remoteBuild !== state.runningBuild && (remoteBuild.indexOf(".local") === -1 || state.runningBuild.indexOf(".local") === -1));
        var alreadyReloaded = "";
        try { alreadyReloaded = sessionStorage.getItem("medbutrack_reloaded_build") || ""; } catch (e) {}

        state.updateInfo.checkedAt = Date.now();
        state.updateInfo.checking = false;

        if ((isHigherCode || isDifferentBuild) && alreadyReloaded !== remoteBuild) {
          state.updateInfo.available = true;
          state.updateInfo.latestVersion = String(remote.versionName || state.runningVersion);
          state.updateInfo.latestBuild = remoteBuild;
          state.updateInfo.releaseNotes = String(remote.releaseNotes || "");
          // Alert all other connected devices immediately via Realtime broadcast
          sendLiveWsEnvelope("realtime:medbutrack_live", "broadcast", {
            type: "broadcast",
            event: "version_update",
            payload: { pwaBuild: remoteBuild, versionName: state.updateInfo.latestVersion, versionCode: remoteCode, deviceId: liveDeviceId }
          });
          if (!wasAvailable) safeBackgroundRender();
          else updateNonDestructiveChrome();

          if (state.autoUpdateEnabled && !state.modal && !state.stageView && !isUserActivelyTyping()) {
            applyPwaUpdateNow(remoteBuild);
          } else if (!silent) {
            showToast("Update v" + state.updateInfo.latestVersion + " ready! Tap Apply Update.");
          }
          return;
        }
      }
      state.updateInfo.checking = false;
      state.updateInfo.available = false;
      state.updateInfo.checkedAt = Date.now();
      if (!silent) {
        showToast("MEDBUTRACK v" + state.runningVersion + " is up to date.");
        render();
      } else if (wasAvailable) {
        safeBackgroundRender();
      } else {
        updateNonDestructiveChrome();
      }
    } catch (err) {
      state.updateInfo.checking = false;
      state.updateInfo.error = "Unable to reach update server.";
      if (!silent) {
        showToast("Update check failed — check internet connection.");
        render();
      } else {
        updateNonDestructiveChrome();
      }
    }
  }

  async function handleLogin(email, password) {
    var cleanEmail = String(email || "").trim().toLowerCase();
    var cleanPw = String(password || "");
    if (!cleanEmail || !cleanPw) {
      showToast("Enter both email and password.");
      return;
    }

    // Try Supabase Auth when configured & online
    var cloudErrorMsg = "";
    if (hasSupabaseConfig() && state.isOnline) {
      var cloud = await supabaseAuthSignIn(cleanEmail, cleanPw);
      if (cloud.ok) {
        state.cloudSession = cloud.session;
        var matched = state.profiles.find(function (p) { return p.email.toLowerCase() === cleanEmail; });
        var rp = cloud.remoteProfile;
        if (rp && rp.hospital_id) {
          state.cloudHospitalId = rp.hospital_id;
        }
        if (!matched) {
          matched = {
            id: (rp && rp.id) || cloud.session.userId || uid("user"),
            departmentId: rp ? rp.department_id : null,
            fullName: (rp && rp.full_name) || cleanEmail.split("@")[0],
            email: cleanEmail,
            password: "",
            role: rp ? String(rp.role || "DEPARTMENT").toUpperCase() : "DEPARTMENT",
            isDefault: false
          };
          state.profiles.push(matched);
        } else if (rp) {
          matched.fullName = rp.full_name || matched.fullName;
          matched.departmentId = rp.department_id || matched.departmentId;
          matched.role = String(rp.role || matched.role).toUpperCase();
        }
        state.currentUserId = matched.id;
        state.stageView = null;
        state.modal = null;
        topMenuOpen = false;
        state.activeTab = (matched.role === "ADMIN" && (pendingAdminLanding || state.authMode === "ADMIN")) ? "ADMIN_DASHBOARD" : "ACTIONS";
        pendingAdminLanding = false;
        state.activeDeptId = matched.departmentId || (state.departments[0] ? state.departments[0].id : "");
        saveState();
        render();
        showToast("Signed in (Cloud Sync Active): " + matched.fullName);
        syncWithSupabase(false);
        if (liveWs && liveWs.readyState === 1 && state.cloudSession && state.cloudSession.accessToken) {
          if (liveWsJoined) {
            sendLiveWsEnvelope("realtime:medbutrack_live", "access_token", { access_token: state.cloudSession.accessToken });
          }
          if (liveWsLiveEntryJoined) {
            try {
              liveWs.send(JSON.stringify({
                topic: "realtime:live-entry",
                event: "access_token",
                payload: { access_token: state.cloudSession.accessToken },
                ref: String(liveWsRef++)
              }));
            } catch (e) {}
          }
        } else if (!liveWs || liveWs.readyState > 1) {
          connectLiveRealtime();
        }
        return;
      }
      cloudErrorMsg = cloud.error || "Supabase Auth rejected login.";
    }

    // Local-first offline login
    var localUser = state.profiles.find(function (p) {
      return p.email.toLowerCase() === cleanEmail && p.password === cleanPw;
    });
    if (!localUser) {
      showToast(cloudErrorMsg ? ("Cloud login failed: " + cloudErrorMsg) : "Invalid email or password. Use a quick login button or check Admin Credentials.");
      return;
    }
    state.cloudSession = null;
    state.currentUserId = localUser.id;
    state.stageView = null;
    state.modal = null;
    topMenuOpen = false;
    state.activeTab = (localUser.role === "ADMIN" && (pendingAdminLanding || state.authMode === "ADMIN")) ? "ADMIN_DASHBOARD" : "ACTIONS";
    pendingAdminLanding = false;
    state.activeDeptId = localUser.departmentId || (state.departments[0] ? state.departments[0].id : "");
    saveState();
    render();
    showToast(cloudErrorMsg
      ? ("Local login only — Supabase rejected: " + cloudErrorMsg)
      : ("Signed in: " + localUser.fullName));
  }

  function signInPatient(deptId, payload) {
    var canonicalDeptId = resolveLocalDeptId(deptId);
    var dept = getDepartmentById(canonicalDeptId);
    if (!dept) return false;
    var name = String(payload.patientName || "").trim();
    var hid = String(payload.hospitalIdNumber || "").trim();
    var phone = String(payload.phoneNumber || "").trim();
    if (!name || !hid) {
      showToast("Enter both Patient Name and Hospital ID Number.");
      return false;
    }
    if (!phone) {
      showToast("Phone Number is required.");
      return false;
    }
    var today = todayDisplay();
    var pageState = getSheetPageState(canonicalDeptId);
    var requestedSerial = Number(payload.serialNumber || 0);
    // Manual Save button always succeeds even if a transient typing indicator was present;
    // only actual saved records determine slot occupancy so manual saves are never trapped.
    if (requestedSerial > 0) {
      clearSlotTypingLock(canonicalDeptId, pageState.pageId, requestedSerial, "");
      clearManualOverrideSlot(canonicalDeptId, requestedSerial);
    }
    var isOccupied = requestedSerial > 0 && state.records.some(function (r) {
      return isSameDayRecord(r, today) && recordMatchesPage(r, canonicalDeptId, pageState.pageId) && Number(r.serialNumber || 0) === requestedSerial;
    });
    var assignedSerial = (requestedSerial >= 1 && requestedSerial <= ROW_CAPACITY && !isOccupied)
      ? requestedSerial
      : findFirstUnsavedSerial(canonicalDeptId, today, pageState.pageId);

    // If this patient is already in Previous Days Awaiting, promote/move that record instead of creating a duplicate
    if (!payload.skipUnpickedCarryOver) {
      var matchedPrior = (payload.unpickedRecordId
        ? state.records.find(function (r) {
            return r.id === payload.unpickedRecordId &&
              normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_IN" &&
              !isSameDayRecord(r, today);
          })
        : null) || findMatchingUnpickedRecord(canonicalDeptId, name, hid, phone, false);
      if (matchedPrior && matchedPrior.id !== dismissedUnpickedId) {
        return claimUnpickedToTodayAwaiting(
          matchedPrior.id,
          name,
          hid,
          phone || matchedPrior.phoneNumber || "",
          canonicalDeptId,
          assignedSerial
        );
      }
    }

    var referringDept = String(payload.referringDepartmentName || resolveReferringDeptForPatient(canonicalDeptId, name, hid) || "").trim();
    var rec = {
      id: uid("rec"),
      hospitalId: state.hospital.id,
      departmentId: canonicalDeptId,
      pageId: pageState.pageId,
      serialNumber: assignedSerial,
      dateDisplay: today,
      patientName: name,
      hospitalIdNumber: hid,
      phoneNumber: phone,
      signedInEpochMs: Date.now(),
      signedOutEpochMs: null,
      turnaroundMinutes: null,
      within15Mins: null,
      status: "SIGNED_IN",
      patientFeedback: null,
      feedbackComment: "",
      feedbackStarRating: null,
      feedbackSubmittedAtEpochMs: null,
      notes: String(payload.notes || "").trim(),
      triagePriority: payload.triagePriority || "ROUTINE",
      shiftType: payload.shiftType || "MORNING",
      dispensingStatus: isPharmacyDept(dept) ? "PENDING_RX" : "NONE",
      prescriptionNotes: "",
      dispensedByStaff: "",
      dispensedAtEpochMs: null,
      referringDepartmentName: referringDept,
      originalSignedInEpochMs: null,
      originalDateDisplay: "",
      recheckedInEpochMs: null,
      syncedToCloud: false,
      updatedAt: Date.now()
    };
    state.records = harmonizeRecordsList([rec].concat(state.records), state.departments);
    state.modal = null;
    state.signInDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: "" };
    clearManualOverrideSlot(canonicalDeptId, rec.serialNumber);
    var nextFree = findFirstUnsavedSerial(canonicalDeptId, today, pageState.pageId);
    state.activeIntakeRow = nextFree;
    state.timeInRangeStart = Math.floor((nextFree - 1) / 100) * 100 + 1;
    state.inlineDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: canonicalDeptId, pageNumber: pageState.activePage, serial: nextFree };
    // Automatically transition directly into AWAITING-TIME-OUT so saved patient data is NEVER trapped on Time-In
    state.activeDeptId = canonicalDeptId;
    state.stageView = {
      deptId: canonicalDeptId,
      stage: "AWAITING",
      verifyHid: "",
      selectedFeedback: "",
      selectedStars: null,
      feedbackComment: ""
    };
    // Persist patient PII strictly in isolated local IndexedDB + LAN Wi-Fi WebRTC sync
    if (window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.upsertPatient === "function") {
      try {
        window.MedbutrackLocalRegistry.upsertPatient({
          hospital_id_number: hid,
          full_name: name,
          phone_number: phone,
          updated_at: rec.updatedAt
        });
        window.MedbutrackLocalRegistry.clearTyping(canonicalDeptId, rec.serialNumber);
      } catch (e) {}
    }
    if (state.cloudSession && state.cloudSession.accessToken && window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.checkInByHospitalId === "function") {
      window.MedbutrackLocalRegistry.checkInByHospitalId({
        supabaseUrl: state.supabaseUrl,
        supabaseAnonKey: state.supabaseAnonKey,
        accessToken: state.cloudSession.accessToken
      }, hid, (dept && dept.name) || canonicalDeptId);
    }
    enqueueOfflineMutation("attendance_records", "UPSERT", toStableUuid(rec.id), rec);
    autoSaveTodayHistorySnapshot("SIGN_IN");
    saveState();
    render();
    emitLiveEntry(canonicalDeptId, pageState.pageId, rec.serialNumber, "", "", "", false);
    emitRecordSavedBroadcast("attendance_records", canonicalDeptId, pageState.pageId, rec.serialNumber, rec.id, "SAVED", rec);
    emitLiveSaved(canonicalDeptId, pageState.pageId, rec.serialNumber, rec.id, "SAVED");
    showToast("Saved S/N #" + rec.serialNumber + (referringDept ? (" (sent from " + referringDept + ")") : "") + " — moved automatically to AWAITING-TIME-OUT.");
    syncWithSupabase(false, true).then(function () {
      emitRecordSavedBroadcast("attendance_records", canonicalDeptId, pageState.pageId, rec.serialNumber, rec.id, "SAVED", rec);
    });
    return true;
  }

  function signOutPatient(recordId, verifyId, feedbackKey, rxNotes, feedbackComment, feedbackStarRating) {
    var rec = state.records.find(function (r) { return r.id === recordId; });
    if (!rec) return;
    if (String(verifyId || "").trim().toLowerCase() !== String(rec.hospitalIdNumber || "").trim().toLowerCase()) {
      showToast("WRONG ID NUMBER — enter the exact Hospital ID Number.");
      return;
    }
    var now = Date.now();
    var today = todayDisplay();
    var kpiStartMs = effectiveKpiStartEpochMs(rec) || now;
    var tat = Math.max(0.1, Number(((now - kpiStartMs) / 60000).toFixed(2)));
    var dept = getDepartmentById(rec.departmentId);
    var prevDate = normalizeDateDisplay(rec.dateDisplay, rec.signedInEpochMs);
    var wasPriorDayCarryOver = prevDate !== today || Boolean(rec.originalSignedInEpochMs);
    var cleanComment = String(feedbackComment || "").trim();
    var cleanStars = normalizeStarRating(feedbackStarRating);
    if (wasPriorDayCarryOver) {
      if (!rec.originalSignedInEpochMs) rec.originalSignedInEpochMs = rec.signedInEpochMs;
      if (!rec.originalDateDisplay) rec.originalDateDisplay = prevDate;
      if (prevDate !== today) {
        var targetPg = getSheetPageState(rec.departmentId);
        rec.pageId = targetPg.pageId;
        rec.serialNumber = findFirstUnsavedSerial(rec.departmentId, today, targetPg.pageId);
        rec.dateDisplay = today;
      }
      var mergedNotes = String(rec.notes || "").trim();
      var originNote = "Signed in: " + (rec.originalDateDisplay || prevDate);
      if (mergedNotes.indexOf(originNote) === -1) {
        mergedNotes = mergedNotes ? (originNote + " • " + mergedNotes) : originNote;
      }
      if (mergedNotes.toUpperCase().indexOf("UNPICKED MEDICATION COLLECTED") === -1) {
        mergedNotes = mergedNotes ? (mergedNotes + " • UNPICKED MEDICATION COLLECTED") : "UNPICKED MEDICATION COLLECTED";
      }
      rec.notes = mergedNotes;
    }
    rec.signedOutEpochMs = now;
    rec.turnaroundMinutes = tat;
    rec.within15Mins = tat <= 15.0;
    rec.status = "SIGNED_OUT";
    if (feedbackKey) rec.patientFeedback = feedbackKey;
    if (cleanComment) rec.feedbackComment = cleanComment;
    if (cleanStars != null) rec.feedbackStarRating = cleanStars;
    if (feedbackKey || cleanComment || cleanStars != null) {
      rec.feedbackSubmittedAtEpochMs = now;
    }
    if (isPharmacyDept(dept)) {
      rec.dispensingStatus = "DISPENSED";
      rec.dispensedAtEpochMs = now;
      var u = currentUser();
      rec.dispensedByStaff = (u && u.fullName) || "Pharmacy Staff";
      if (rxNotes) rec.prescriptionNotes = String(rxNotes).trim();
    }
    rec.syncedToCloud = false;
    rec.updatedAt = now;
    state.modal = null;
    if (state.stageView) {
      state.stageView.verifyHid = "";
      state.stageView.selectedFeedback = "";
      state.stageView.selectedStars = null;
      state.stageView.feedbackComment = "";
      if (state.stageView.stage === "UNPICKED_MEDICATION") {
        state.stageView.stage = "TIME_OUT";
      }
    }
    if (state.cloudSession && state.cloudSession.accessToken && window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.checkOutByHospitalId === "function") {
      window.MedbutrackLocalRegistry.checkOutByHospitalId({
        supabaseUrl: state.supabaseUrl,
        supabaseAnonKey: state.supabaseAnonKey,
        accessToken: state.cloudSession.accessToken
      }, rec.hospitalIdNumber, (dept && dept.name) || rec.departmentId);
    }
    enqueueOfflineMutation("attendance_records", "UPSERT", toStableUuid(rec.id), rec);
    autoSaveTodayHistorySnapshot("SIGN_OUT");
    saveState();
    render();
    emitRecordSavedBroadcast("attendance_records", rec.departmentId, rec.pageId || ("page-" + rec.departmentId + "-1"), rec.serialNumber, rec.id, "SIGNED_OUT", rec);
    emitLiveActivity("TIME_OUT", "SAVED", "DONE", rec.departmentId, rec.pageId || ("page-" + rec.departmentId + "-1"), rec.serialNumber, "S/N #" + rec.serialNumber + " signed out live — now in TIME-OUT & HISTORY.", "attendance_records", rec.id);
    showToast(
      wasPriorDayCarryOver
        ? ("Collected & signed out — removed from Previous Days Unpicked list and moved S/N #" + rec.serialNumber + " to today's TIME-OUT (" + today + ") & KPIs.")
        : ("Signed out S/N #" + rec.serialNumber + " " + rec.patientName + " (" + tat.toFixed(1) + " mins) — moved to today's History.")
    );
    syncWithSupabase(false).then(function () {
      emitRecordSavedBroadcast("attendance_records", rec.departmentId, rec.pageId || ("page-" + rec.departmentId + "-1"), rec.serialNumber, rec.id, "SIGNED_OUT", rec);
    });
  }

  function renderUnpickedMatchBannerHtml(deptId, patientName, hospitalIdNumber, phoneNumber) {
    var matched = findMatchingUnpickedRecord(deptId, patientName, hospitalIdNumber, phoneNumber, true);
    if (!matched || matched.id === dismissedUnpickedId) return "";
    var day1Ms = Number(matched.originalSignedInEpochMs || matched.signedInEpochMs || 0);
    var day1Date = matched.originalDateDisplay || normalizeDateDisplay(matched.dateDisplay, matched.signedInEpochMs);
    var originDept = getDepartmentById(matched.departmentId);
    return '<div class="unpicked-match-banner" role="region" aria-label="Previous day awaiting patient match">' +
      '<div class="row-between" style="gap:10px;align-items:center;flex-wrap:wrap">' +
      '  <div style="flex:1;min-width:210px">' +
      '    <div style="font-size:11px;font-weight:900;color:#6B21A8;letter-spacing:0.5px">💊 FOUND IN PREVIOUS DAYS AWAITING — ROW AUTO-FILLED</div>' +
      '    <div style="font-size:14px;font-weight:800;color:#0F172A;margin-top:2px">' + esc(matched.patientName) + ' • ID: ' + esc(matched.hospitalIdNumber) + renderSentFromBadgeHtml(matched) + '</div>' +
      '    <div style="font-size:12px;font-family:monospace;color:#475569;margin-top:3px">Origin: ' + esc(originDept ? originDept.name : matched.departmentId) + ' (' + esc(day1Date) + ') • Day-1 Wait: <strong data-live-wait-since="' + esc(day1Ms) + '">' + esc(fmtWaitDifference(day1Ms, null, Date.now())) + '</strong></div>' +
      '    <div style="font-size:11px;color:#065F46;font-weight:700;margin-top:3px">Saving moves this patient off Previous Days Awaiting into today\'s AWAITING-TIME-OUT with today\'s Sign-In time for KPI.</div>' +
      '  </div>' +
      '  <div class="row-wrap" style="gap:6px">' +
      '    <button type="button" class="btn btn-primary" style="background:#7E22CE;border-color:#6B21A8;min-height:48px;font-weight:900" data-claim-unpicked="' + esc(matched.id) + '" data-dept-id="' + esc(deptId || matched.departmentId) + '">Move to Today</button>' +
      '    <button type="button" class="btn btn-outline" style="min-height:48px;font-weight:700" data-dismiss-unpicked="' + esc(matched.id) + '">New Visit</button>' +
      '  </div>' +
      '</div></div>';
  }

  function claimUnpickedToTodayAwaiting(recordId, typedName, typedHid, typedPhone, targetDeptOverride, requestedSerial) {
    var rec = state.records.find(function (r) { return r.id === recordId; });
    if (!rec) return false;
    var cleanName = String(typedName || rec.patientName || "").trim();
    var cleanHid = String(typedHid || rec.hospitalIdNumber || "").trim();
    var cleanPhone = String(typedPhone || rec.phoneNumber || "").trim();
    if (!cleanName || !cleanHid) {
      showToast("Enter matching Patient Name and Hospital ID Number first.");
      return false;
    }
    if (!cleanPhone) {
      showToast("Phone Number is required.");
      return false;
    }
    var targetDeptId = resolveLocalDeptId(targetDeptOverride || state.activeDeptId || rec.departmentId);
    var today = todayDisplay();
    var now = Date.now();
    var targetPg = getSheetPageState(targetDeptId);
    var reqSn = Number(requestedSerial || 0);
    var isReqOccupied = reqSn > 0 && state.records.some(function (r) {
      return r.id !== rec.id && isSameDayRecord(r, today) && recordMatchesPage(r, targetDeptId, targetPg.pageId) && Number(r.serialNumber || 0) === reqSn;
    });
    var assignedSerial = (reqSn >= 1 && reqSn <= ROW_CAPACITY && !isReqOccupied)
      ? reqSn
      : findFirstUnsavedSerial(targetDeptId, today, targetPg.pageId);
    var day1Date = rec.originalDateDisplay || normalizeDateDisplay(rec.dateDisplay, rec.signedInEpochMs);
    var refDept = rec.referringDepartmentName || resolveReferringDeptForPatient(targetDeptId, cleanName, cleanHid) || "";

    rec.originalSignedInEpochMs = rec.originalSignedInEpochMs || rec.signedInEpochMs;
    rec.originalDateDisplay = day1Date;
    rec.departmentId = targetDeptId;
    rec.pageId = targetPg.pageId;
    rec.serialNumber = assignedSerial;
    rec.dateDisplay = today;
    rec.patientName = cleanName;
    rec.hospitalIdNumber = cleanHid;
    rec.phoneNumber = cleanPhone;
    rec.recheckedInEpochMs = now;
    rec.signedOutEpochMs = null;
    rec.turnaroundMinutes = null;
    rec.within15Mins = null;
    rec.status = "SIGNED_IN";
    rec.referringDepartmentName = refDept;
    var originTag = "Signed in: " + day1Date + " (Unpicked Return)";
    var oldNotes = String(rec.notes || "").trim();
    if (oldNotes.indexOf(originTag) === -1) {
      rec.notes = oldNotes ? (originTag + " • " + oldNotes) : originTag;
    }
    rec.syncedToCloud = false;
    rec.updatedAt = now;

    autoFilledUnpickedId = "";
    dismissedUnpickedId = "";
    state.records = harmonizeRecordsList(state.records, state.departments);
    state.modal = null;
    state.signInDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: "" };
    var nextFree = findFirstUnsavedSerial(targetDeptId, today, targetPg.pageId);
    state.activeIntakeRow = nextFree;
    state.timeInRangeStart = Math.floor((nextFree - 1) / 100) * 100 + 1;
    state.inlineDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: targetDeptId, pageNumber: targetPg.activePage, serial: nextFree };
    state.activeDeptId = targetDeptId;
    state.stageView = {
      deptId: targetDeptId,
      stage: "AWAITING",
      verifyHid: "",
      selectedFeedback: "",
      selectedStars: null,
      feedbackComment: ""
    };
    enqueueOfflineMutation("attendance_records", "UPSERT", toStableUuid(rec.id), rec);
    saveState();
    render();
    emitLiveEntry(targetDeptId, targetPg.pageId, rec.serialNumber, "", "", "", false);
    emitRecordSavedBroadcast("attendance_records", targetDeptId, targetPg.pageId, rec.serialNumber, rec.id, "SAVED", rec);
    emitLiveSaved(targetDeptId, targetPg.pageId, rec.serialNumber, rec.id, "SAVED");
    showToast("Removed from Previous Days Awaiting — moved S/N #" + rec.serialNumber + " to today's AWAITING-TIME-OUT with today's Sign-In time.");
    syncWithSupabase(false, true).then(function () {
      emitRecordSavedBroadcast("attendance_records", targetDeptId, targetPg.pageId, rec.serialNumber, rec.id, "SAVED", rec);
    });
    return true;
  }

  function updateSavedAttendanceRecord(recordId, newName, newHid, newPhone) {
    var rec = state.records.find(function (r) { return r && r.id === recordId; });
    if (!rec) {
      showToast("Record not found.");
      return false;
    }
    var cleanName = String(newName || "").trim();
    var cleanHid = String(newHid || "").trim();
    var cleanPhone = String(newPhone || "").trim();
    if (!cleanName || !cleanHid) {
      showToast("Enter both Patient Name and Hospital ID Number.");
      return false;
    }
    if (!cleanPhone) {
      showToast("Phone Number is required.");
      return false;
    }
    rec.patientName = cleanName;
    rec.hospitalIdNumber = cleanHid;
    rec.phoneNumber = cleanPhone;
    rec.syncedToCloud = false;
    rec.updatedAt = Date.now();
    state.records = harmonizeRecordsList(state.records, state.departments);
    state.modal = null;
    enqueueOfflineMutation("attendance_records", "UPSERT", toStableUuid(rec.id), rec);
    autoSaveTodayHistorySnapshot("UPDATE_RECORD");
    saveState();
    render();
    emitRecordSavedBroadcast("attendance_records", rec.departmentId, rec.pageId || ("page-" + rec.departmentId + "-1"), rec.serialNumber, rec.id, "UPDATED", rec);
    emitLiveActivity("QUEUE", "UPDATED", "EDIT", rec.departmentId, rec.pageId || ("page-" + rec.departmentId + "-1"), rec.serialNumber, "S/N #" + rec.serialNumber + " updated live across all devices.", "attendance_records", rec.id);
    showToast("Updated S/N #" + rec.serialNumber + " live.");
    syncWithSupabase(false, true);
    return true;
  }

  function cancelAndDeleteAttendanceRecord(recordId) {
    var rec = state.records.find(function (r) { return r && r.id === recordId; });
    if (!rec) return false;
    state.deleteConfirm = {
      recordId: rec.id,
      serialNumber: Number(rec.serialNumber || 0),
      label: rec.hospitalIdNumber || ("S/N #" + rec.serialNumber)
    };
    render();
    return false;
  }

  function executeConfirmedDeleteAttendanceRecord(recordId) {
    var rec = state.records.find(function (r) { return r && r.id === recordId; });
    state.deleteConfirm = null;
    if (!rec) {
      render();
      return false;
    }
    var delUuid = toStableUuid(rec.id);
    var deptId = rec.departmentId;
    var pgId = rec.pageId || ("page-" + deptId + "-1");
    var sn = Number(rec.serialNumber || 0);
    state.records = state.records.filter(function (r) { return r && r.id !== rec.id; });
    clearOfflineQueueForEntityIds("attendance_records", [delUuid]);
    enqueueOfflineMutation("attendance_records", "DELETE", delUuid, { id: rec.id, uuid: delUuid });
    clearSlotTypingLock(deptId, pgId, sn, "");
    var nextFree = findFirstUnsavedSerial(deptId, todayDisplay(), pgId);
    state.activeIntakeRow = nextFree;
    saveState();
    render();
    emitRecordSavedBroadcast("attendance_records", deptId, pgId, sn, rec.id, "DELETE", {
      id: rec.id,
      departmentId: deptId,
      pageId: pgId,
      serialNumber: sn
    });
    emitLiveActivity("QUEUE", "UPDATED", "DELETE", deptId, pgId, sn, "S/N #" + sn + " cancelled and slot freed live.", "attendance_records", rec.id);
    var delPgPayload = {
      type: "DELETE",
      table: "attendance_records",
      old_record: { id: delUuid, department_id: deptId, serial_number: sn }
    };
    if (liveWs && liveWsConnected && liveWsJoined) {
      try {
        liveWs.send(JSON.stringify({
          topic: "realtime:medbutrack_live",
          event: "broadcast",
          payload: {
            event: "postgres_changes",
            payload: delPgPayload
          },
          ref: String(liveWsRef++)
        }));
      } catch (e) {}
    }
    if (liveBroadcastChannel) {
      try { liveBroadcastChannel.postMessage({ event: "postgres_changes", payload: delPgPayload }); } catch (e) {}
    }
    if (liveEntryBroadcastChannel) {
      try { liveEntryBroadcastChannel.postMessage({ event: "postgres_changes", payload: delPgPayload }); } catch (e) {}
    }
    showToast("Cancelled S/N #" + sn + " — slot is now free.");
    if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
      var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
      fetch(cleanUrl + "/rest/v1/attendance_records?id=eq." + encodeURIComponent(delUuid), {
        method: "DELETE",
        headers: {
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken
        }
      }).catch(function () {});
    }
    return true;
  }

  function checkInAtPharmacy(patientName, hospitalIdNumber, phoneNumber, rxNotes) {
    var pharmDept = state.departments.find(isPharmacyDept);
    if (!pharmDept) {
      showToast("No Pharmacy department configured.");
      return;
    }
    var cleanName = String(patientName || "").trim();
    var cleanId = String(hospitalIdNumber || "").trim();
    if (!cleanName || !cleanId) {
      showToast("Enter Patient Name and Hospital ID Number.");
      return;
    }
    var today = todayDisplay();
    var pharmPage = getSheetPageState(pharmDept.id);
    var nextSerial = findFirstUnsavedSerial(pharmDept.id, today, pharmPage.pageId);
    var refDept = resolveReferringDeptForPatient(pharmDept.id, cleanName, cleanId) || "";

    var rec = {
      id: uid("rx"),
      hospitalId: state.hospital.id,
      departmentId: pharmDept.id,
      pageId: pharmPage.pageId,
      serialNumber: nextSerial,
      dateDisplay: today,
      patientName: cleanName,
      hospitalIdNumber: cleanId,
      phoneNumber: String(phoneNumber || "").trim(),
      signedInEpochMs: Date.now(),
      signedOutEpochMs: null,
      turnaroundMinutes: null,
      within15Mins: null,
      status: "SIGNED_IN",
      patientFeedback: null,
      feedbackComment: "",
      feedbackStarRating: null,
      feedbackSubmittedAtEpochMs: null,
      notes: "Checked in at Pharmacy from Records queue",
      triagePriority: "ROUTINE",
      shiftType: "MORNING",
      dispensingStatus: "PENDING_RX",
      prescriptionNotes: String(rxNotes || "").trim(),
      dispensedByStaff: "",
      dispensedAtEpochMs: null,
      referringDepartmentName: refDept,
      originalSignedInEpochMs: null,
      originalDateDisplay: "",
      recheckedInEpochMs: null,
      syncedToCloud: false,
      updatedAt: Date.now()
    };
    state.records = harmonizeRecordsList([rec].concat(state.records), state.departments);
    state.modal = null;
    enqueueOfflineMutation("attendance_records", "UPSERT", toStableUuid(rec.id), rec);
    saveState();
    render();
    emitRecordSavedBroadcast("attendance_records", pharmDept.id, pharmPage.pageId, rec.serialNumber, rec.id, "SAVED", rec);
    emitLiveSaved(pharmDept.id, pharmPage.pageId, rec.serialNumber, rec.id, "SAVED", "PHARMACY", "Pharmacy S/N #" + rec.serialNumber + " checked in live — visible in Awaiting Sign-Out.");
    showToast("S/N #" + rec.serialNumber + " " + cleanName + " moved to Pharmacy Arrived / Sign-Out.");
    syncWithSupabase(false, true).then(function () {
      emitRecordSavedBroadcast("attendance_records", pharmDept.id, pharmPage.pageId, rec.serialNumber, rec.id, "SAVED", rec);
    });
  }

  function buildShareRowsForScope(scopeKey, deptId) {
    if (scopeKey === "ARCHIVE_RECORDS") {
      return Array.isArray(state.archivedRecords) ? state.archivedRecords.slice() : [];
    }
    if (scopeKey === "DEPT" && deptId) {
      return state.records.filter(function (r) { return recordMatchesDept(r, deptId); });
    }
    if (scopeKey === "STAGE" && state.stageView) {
      if (state.stageView.stage === "UNPICKED_MEDICATION") {
        var prevScope = state.stageView.prevScope === "ALL" ? "ALL" : state.stageView.deptId;
        return getPreviousDaysAwaitingRecords(prevScope, todayDisplay());
      }
      var stageRows = getDeptTodayRecords(state.stageView.deptId, todayDisplay());
      if (state.stageView.stage === "TIME_OUT") {
        return stageRows
          .filter(function (r) { return r.status === "SIGNED_OUT"; })
          .map(function (r) {
            if (isStaffMonitorMode()) return r;
            return Object.assign({}, r, {
              patientName: "HIDDEN (HISTORY ONLY)",
              hospitalIdNumber: "••••••",
              phoneNumber: "••••••••••"
            });
          });
      }
      return stageRows;
    }
    if (scopeKey === "FEEDBACK") {
      return state.records.concat(state.archivedRecords || []).filter(function (r) { return recordHasFeedback(r); });
    }
    return state.records.slice();
  }

  function computeRowsKpiSummaryLine(rows) {
    var total = rows.length;
    var outRows = rows.filter(function (r) { return r.status === "SIGNED_OUT"; });
    var durRows = outRows.filter(function (r) { return r.turnaroundMinutes != null; });
    var avgMin = durRows.length
      ? durRows.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / durRows.length
      : 0;
    var w15 = durRows.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
    var o15 = durRows.filter(function (r) { return Number(r.turnaroundMinutes || 0) > 15; }).length;
    var ge15 = durRows.filter(function (r) { return Number(r.turnaroundMinutes || 0) >= 15; }).length;
    var pendingOut = Math.max(0, total - outRows.length);
    var w15Pct = durRows.length ? Math.round((w15 * 100) / durRows.length) : 0;
    var o15Pct = durRows.length ? Math.round((o15 * 100) / durRows.length) : 0;
    var ge15Pct = durRows.length ? Math.round((ge15 * 100) / durRows.length) : 0;
    var daily100 = total ? Math.round((w15 * 100) / total) : 0;
    var target100 = (total > 0 && daily100 >= 100) ? "ACHIEVED (100%)" : ("BELOW 100% (" + daily100 + "%)");
    return "Signed-In: " + total +
      " | Signed-Out: " + outRows.length +
      " | Pending Out: " + pendingOut +
      " | <15m: " + w15 + " (" + w15Pct + "%)" +
      " | >15m: " + o15 + " (" + o15Pct + "%)" +
      " | >=15m: " + ge15 + " (" + ge15Pct + "%)" +
      " | Mean Wait: " + avgMin.toFixed(1) + "m" +
      " | 100% Target: " + target100;
  }

  function formatSafeFilePrefix(scopeTitle) {
    return String(scopeTitle || "MEDBUTRACK_Report").replace(/[^A-Za-z0-9_-]+/g, "_");
  }

  function buildCsvBlob(rows) {
    var kpiSummary = computeRowsKpiSummaryLine(rows);
    var headers = ["Serial", "Date", "Department", "Patient Name", "Referring Dept", "Hospital ID", "Phone", "Time In", "Time Out", "Wait (mins)", "SLA (Service Level Agreement) <=15m", "Status", "Dispensing", "Feedback"];
    var lines = [
      '"Hospital","' + String(state.hospital.name || "MEDBUTRACK").replace(/"/g, '""') + '"',
      '"KPI Summary","' + kpiSummary.replace(/"/g, '""') + '"',
      "",
      headers.join(",")
    ];
    rows.forEach(function (r) {
      var dept = getDepartmentById(r.departmentId);
      var row = [
        r.serialNumber,
        r.dateDisplay,
        dept ? dept.name : r.departmentId,
        r.patientName,
        r.referringDepartmentName ? ("sent from " + r.referringDepartmentName) : "",
        r.hospitalIdNumber,
        r.phoneNumber || "",
        fmtTime(r.signedInEpochMs),
        fmtTime(r.signedOutEpochMs),
        r.turnaroundMinutes != null ? r.turnaroundMinutes.toFixed(1) : "",
        r.within15Mins == null ? "" : (r.within15Mins ? "YES" : "NO"),
        r.status + (getMedicationCollectionLabels(r).length ? (" (" + getMedicationCollectionLabels(r).join(" | ") + ")") : ""),
        r.dispensingStatus || "NONE",
        feedbackPlainSummary(r)
      ].map(function (cell) {
        return '"' + String(cell == null ? "" : cell).replace(/"/g, '""') + '"';
      });
      lines.push(row.join(","));
    });
    return new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  }

  function buildWordBlob(scopeTitle, rows) {
    var kpiSummary = computeRowsKpiSummaryLine(rows);
    var bodyRows = rows.map(function (r) {
      var dept = getDepartmentById(r.departmentId);
      var fbStr = feedbackPlainSummary(r) || "—";
      var waitStr = r.turnaroundMinutes != null ? r.turnaroundMinutes.toFixed(1) + "m" : "—";
      return "<tr>" +
        "<td>#" + esc(r.serialNumber) + "</td>" +
        "<td>" + esc(r.dateDisplay) + "</td>" +
        "<td>" + esc(dept ? dept.name : r.departmentId) + "</td>" +
        "<td><strong>" + esc(r.patientName) + "</strong>" + (r.referringDepartmentName ? (' <span style="color:#DC2626;font-weight:bold;font-size:8.5pt">[sent from ' + esc(r.referringDepartmentName) + ']</span>') : "") + "</td>" +
        "<td>" + esc(r.hospitalIdNumber) + "</td>" +
        "<td>" + esc(r.phoneNumber || "—") + "</td>" +
        "<td>" + esc(fmtTime(r.signedInEpochMs)) + "</td>" +
        "<td>" + esc(fmtTime(r.signedOutEpochMs)) + "</td>" +
        "<td>" + esc(waitStr) + "</td>" +
        "<td>" + esc(r.status) + renderMedicationCollectionBadgesHtml(r) + "</td>" +
        "<td>" + esc(fbStr) + "</td>" +
        "</tr>";
    }).join("");

    var docHtml = '<!DOCTYPE html><html><head><meta charset="utf-8">' +
      '<title>' + esc(scopeTitle) + '</title>' +
      '<style>body{font-family:Calibri,Arial,sans-serif;font-size:11pt;color:#0f172a}h1{color:#0B4F6C;margin:0}p{color:#475569;margin:4px 0 8px}.kpi{background:#f0f9ff;border:1px solid #bae6fd;padding:8px;font-size:9.5pt;margin-bottom:10px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #cbd5e1;padding:6px;text-align:left;font-size:9.5pt}th{background:#0B4F6C;color:#fff}</style>' +
      '</head><body>' +
      '<h1>' + esc(state.hospital.name || "MEDBUTRACK") + '</h1>' +
      '<p>Report: ' + esc(scopeTitle) + ' • Generated: ' + esc(todayDisplay()) + ' • Records: ' + rows.length + '</p>' +
      '<div class="kpi"><strong>KPI Summary:</strong> ' + esc(kpiSummary) + '</div>' +
      '<table><thead><tr><th>S/N</th><th>Date</th><th>Department</th><th>Patient Name</th><th>ID Number</th><th>Phone Number</th><th>Time-In</th><th>Time-Out</th><th>Wait</th><th>Status</th><th>Feedback</th></tr></thead>' +
      '<tbody>' + (bodyRows || '<tr><td colspan="11">No records</td></tr>') + '</tbody></table>' +
      '</body></html>';
    return new Blob(["\ufeff", docHtml], { type: "application/msword;charset=utf-8" });
  }

  function escapePdfStr(s) {
    return String(s || "").replace(/[^\x20-\x7E]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  }

  function buildPdfBlob(scopeTitle, rows) {
    var kpiSummary = computeRowsKpiSummaryLine(rows);
    var pdfRows = rows.slice(0, 2500);
    var headerLines = [
      (state.hospital.name || "MEDBUTRACK") + " - " + scopeTitle,
      "Date: " + todayDisplay() + "   Records: " + rows.length + (rows.length > pdfRows.length ? (" (first " + pdfRows.length + " in PDF; full in CSV/Word)") : ""),
      kpiSummary,
      "--------------------------------------------------------------------------------"
    ];
    var bodyLines = [];
    pdfRows.forEach(function (r) {
      var dept = getDepartmentById(r.departmentId);
      var fbSum = feedbackPlainSummary(r);
      var refStr = r.referringDepartmentName ? (" [sent from " + r.referringDepartmentName + "]") : "";
      bodyLines.push(
        "#" + r.serialNumber + " | " + r.dateDisplay + " | " + (dept ? dept.name : "Dept") +
        " | " + r.patientName + refStr + " | ID: " + r.hospitalIdNumber +
        " | Ph: " + (r.phoneNumber || "-") + " | IN:" + fmtTime(r.signedInEpochMs) +
        " OUT:" + fmtTime(r.signedOutEpochMs) +
        (getMedicationCollectionLabels(r).length ? (" | " + getMedicationCollectionLabels(r).join(" | ")) : "") +
        (fbSum ? " | " + fbSum : "")
      );
    });
    if (rows.length === 0) bodyLines.push("No records available for this view.");

    var linesPerPage = 46;
    var pagesLines = [];
    if (bodyLines.length === 0) {
      pagesLines.push(headerLines);
    } else {
      for (var pIdx = 0; pIdx < bodyLines.length; pIdx += linesPerPage) {
        var pageArr = pIdx === 0 ? headerLines.slice() : [
          (state.hospital.name || "MEDBUTRACK") + " - " + scopeTitle + " (cont.)",
          "--------------------------------------------------------------------------------"
        ];
        pagesLines.push(pageArr.concat(bodyLines.slice(pIdx, pIdx + linesPerPage)));
      }
    }

    var pageCount = pagesLines.length;
    var firstPageObjNum = 4;
    var kidsRefs = [];
    var objs = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "",
      "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n"
    ];
    for (var pi = 0; pi < pageCount; pi++) {
      var pageObjNum = firstPageObjNum + pi * 2;
      var contentObjNum = pageObjNum + 1;
      kidsRefs.push(pageObjNum + " 0 R");
      var sLines = ["BT", "/F1 9 Tf", "36 760 Td", "14 TL"];
      pagesLines[pi].forEach(function (ln, li) {
        var cmd = "(" + escapePdfStr(ln.slice(0, 108)) + ") Tj";
        sLines.push(li > 0 ? ("T* " + cmd) : cmd);
      });
      sLines.push("ET");
      var streamStr = sLines.join("\n");
      objs.push(pageObjNum + " 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents " + contentObjNum + " 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n");
      objs.push(contentObjNum + " 0 obj\n<< /Length " + streamStr.length + " >>\nstream\n" + streamStr + "\nendstream\nendobj\n");
    }
    objs[1] = "2 0 obj\n<< /Type /Pages /Kids [" + kidsRefs.join(" ") + "] /Count " + pageCount + " >>\nendobj\n";

    var pdf = "%PDF-1.4\n";
    var offsets = [0];
    objs.forEach(function (o) {
      offsets.push(pdf.length);
      pdf += o;
    });
    var xrefPos = pdf.length;
    pdf += "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
    for (var i = 1; i < offsets.length; i++) {
      pdf += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
    }
    pdf += "trailer\n<< /Size " + (objs.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xrefPos + "\n%%EOF";
    return new Blob([pdf], { type: "application/pdf" });
  }

  function buildShareSummaryText(scopeTitle, rows) {
    var head = (state.hospital.name || "MEDBUTRACK") + " — " + scopeTitle + "\n" +
      "Date: " + todayDisplay() + " • Total Records: " + rows.length + "\n" +
      computeRowsKpiSummaryLine(rows) + "\n\n";
    var detail = rows.slice(0, 20).map(function (r) {
      var dept = getDepartmentById(r.departmentId);
      var fbSum = feedbackPlainSummary(r);
      var refStr = r.referringDepartmentName ? (" [sent from " + r.referringDepartmentName + "]") : "";
      return "#" + r.serialNumber + " " + r.patientName + refStr +
        " | ID: " + r.hospitalIdNumber +
        " | Phone: " + (r.phoneNumber || "—") +
        " | " + (dept ? dept.name : "Dept") +
        " | IN " + fmtTime(r.signedInEpochMs) +
        (r.signedOutEpochMs ? (" / OUT " + fmtTime(r.signedOutEpochMs)) : " (Awaiting)") +
        (getMedicationCollectionLabels(r).length ? (" | " + getMedicationCollectionLabels(r).join(" | ")) : "") +
        (fbSum ? (" | " + fbSum) : "");
    }).join("\n");
    return head + (detail || "Hospital Attendance Live Update");
  }

  function downloadBlob(blob, filename) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1200);
  }

  function handleSaveFormatFile(scopeTitle, rows, format) {
    var base = formatSafeFilePrefix(scopeTitle) + "_" + todayDisplay().replace(/\//g, "-");
    if (format === "PDF") {
      downloadBlob(buildPdfBlob(scopeTitle, rows), base + ".pdf");
      showToast("Saved PDF: " + base + ".pdf");
    } else if (format === "WORD") {
      downloadBlob(buildWordBlob(scopeTitle, rows), base + ".doc");
      showToast("Saved Word file: " + base + ".doc");
    } else {
      downloadBlob(buildCsvBlob(rows), base + ".csv");
      showToast("Saved CSV file: " + base + ".csv");
    }
  }

  function handleShareFormatOrChannel(scopeTitle, rows, format, channelTarget) {
    var base = formatSafeFilePrefix(scopeTitle) + "_" + todayDisplay().replace(/\//g, "-");
    var summary = buildShareSummaryText(scopeTitle, rows);
    var blob = format === "WORD" ? buildWordBlob(scopeTitle, rows) : (format === "CSV" ? buildCsvBlob(rows) : buildPdfBlob(scopeTitle, rows));
    var ext = format === "WORD" ? ".doc" : (format === "CSV" ? ".csv" : ".pdf");
    var fileName = base + ext;

    if (channelTarget === "WHATSAPP") {
      downloadBlob(blob, fileName);
      window.open("https://wa.me/?text=" + encodeURIComponent(summary), "_blank", "noopener,noreferrer");
      showToast("Opened WhatsApp share & saved " + ext.toUpperCase() + " file.");
      return;
    }
    if (channelTarget === "GMAIL") {
      downloadBlob(blob, fileName);
      window.open("https://mail.google.com/mail/?view=cm&fs=1&su=" + encodeURIComponent("MEDBUTRACK: " + scopeTitle) + "&body=" + encodeURIComponent(summary), "_blank", "noopener,noreferrer");
      showToast("Opened Gmail compose & saved " + ext.toUpperCase() + " to attach.");
      return;
    }
    if (channelTarget === "ZOHO") {
      downloadBlob(blob, fileName);
      window.open("https://mail.zoho.com/zm/#compose?subject=" + encodeURIComponent("MEDBUTRACK: " + scopeTitle) + "&body=" + encodeURIComponent(summary), "_blank", "noopener,noreferrer");
      showToast("Opened Zoho Mail & saved " + ext.toUpperCase() + " to attach.");
      return;
    }

    try {
      var shareFile = new File([blob], fileName, { type: blob.type });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [shareFile] })) {
        navigator.share({ files: [shareFile], title: "MEDBUTRACK: " + scopeTitle, text: summary }).catch(function () {});
        showToast("Sharing " + fileName + "...");
        return;
      }
      if (navigator.share) {
        downloadBlob(blob, fileName);
        navigator.share({ title: "MEDBUTRACK: " + scopeTitle, text: summary }).catch(function () {});
        return;
      }
    } catch (e) {}
    downloadBlob(blob, fileName);
    showToast("Downloaded " + fileName + " for sharing.");
  }

  function shareReportToDepartmentsPwa(scopeTitle, rows, targetDeptIds, sendToAll) {
    var cu = currentUser();
    var senderDept = cu && cu.departmentId ? getDepartmentById(cu.departmentId) : null;
    var senderDeptName = senderDept ? senderDept.name : "ADMIN";
    var summary = buildShareSummaryText(scopeTitle, rows);
    var targets = sendToAll ? ["all-departments"] : (targetDeptIds && targetDeptIds.length ? targetDeptIds : ["all-departments"]);

    targets.forEach(function (ch) {
      var msg = {
        id: uid("msg"),
        channelId: ch,
        senderId: cu ? cu.id : "staff",
        senderName: cu ? cu.fullName : "Hospital Staff",
        senderRole: cu ? cu.role : "DEPARTMENT",
        deptName: senderDeptName,
        text: "📄 SHARED REPORT (" + scopeTitle + "):\n" + summary,
        sentAt: Date.now()
      };
      state.chatMessages.push(msg);
      if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
        var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
        fetch(cleanUrl + "/rest/v1/chat_messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "apikey": state.supabaseAnonKey.trim(),
            "Authorization": "Bearer " + state.cloudSession.accessToken
          },
          body: JSON.stringify({
            id: msg.id,
            hospital_id: state.hospital.id,
            channel_id: msg.channelId,
            sender_user_id: msg.senderId,
            sender_name: msg.senderName,
            sender_role: msg.senderRole,
            sender_department_name: msg.deptName,
            message_text: msg.text,
            sent_at_epoch_ms: msg.sentAt
          })
        }).catch(function () {});
      }
    });
    if (state.chatMessages.length > 250) state.chatMessages = state.chatMessages.slice(-250);
    saveState();
    emitLiveActivity("CHAT", "SENT", "SHARE", senderDept ? senderDept.id : "", "", 0, scopeTitle + " shared live with selected departments.", "chat_messages", "");
    showToast(sendToAll ? "Shared page live to ALL Departments." : ("Shared page live to " + targets.length + " selected department(s)."));
    render();
  }

  function directChannelIdPwa(d1, d2) {
    var a = String(d1 || "");
    var b = String(d2 || "");
    if (!a || !b || a === b) return a || b || "all-departments";
    return a < b ? ("dm::" + a + "::" + b) : ("dm::" + b + "::" + a);
  }

  function sendChatInvitationPwa(targetId, customNote) {
    var cu = currentUser();
    var fromId = (cu && cu.role === "ADMIN") ? "ADMIN" : ((cu && cu.departmentId) || state.activeDeptId || "ADMIN");
    var fromDept = fromId !== "ADMIN" ? getDepartmentById(fromId) : null;
    var fromName = fromId === "ADMIN" ? "Hospital Admin" : (fromDept ? fromDept.name : "Unit Desk");

    var targetDept = (targetId !== "ADMIN" && targetId !== "all-departments") ? getDepartmentById(targetId) : null;
    var targetName = targetId === "all-departments" ? "All Units" : (targetId === "ADMIN" ? "Hospital Admin" : (targetDept ? targetDept.name : "Unit"));
    var chId = targetId === "all-departments" ? "all-departments"
      : (targetId === "ADMIN" ? (fromId === "ADMIN" ? "all-departments" : fromId)
      : (fromId === "ADMIN" ? targetId : directChannelIdPwa(fromId, targetId)));

    var inv = {
      id: uid("inv"),
      hospitalId: state.hospital.id,
      fromDepartmentId: fromId,
      fromDepartmentName: fromName,
      targetDepartmentId: targetId,
      targetDepartmentName: targetName,
      channelId: chId,
      previewMessage: customNote || (fromName + " invited " + targetName + " to two-way live chat."),
      status: "PENDING",
      createdAtEpochMs: Date.now()
    };
    state.chatInvitations.unshift(inv);
    if (state.chatInvitations.length > 60) state.chatInvitations = state.chatInvitations.slice(0, 60);
    saveState();

    if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
      var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
      fetch(cleanUrl + "/rest/v1/chat_invitations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken
        },
        body: JSON.stringify({
          id: inv.id,
          hospital_id: inv.hospitalId,
          from_department_id: inv.fromDepartmentId,
          from_department_name: inv.fromDepartmentName,
          target_department_id: inv.targetDepartmentId,
          target_department_name: inv.targetDepartmentName,
          channel_id: inv.channelId,
          preview_message: inv.previewMessage,
          status: "PENDING",
          created_at_epoch_ms: inv.createdAtEpochMs
        })
      }).catch(function () {});
    }
    emitLiveActivity("CHAT", "SENT", "INVITE", targetId === "all-departments" || targetId === "ADMIN" ? "" : targetId, "", 0, "Live chat invitation sent from " + fromName + " to " + targetName + ".", "chat_invitations", inv.id);
    showToast("Sent invitation to " + targetName + ".");
    render();
  }

  function updateInvitationStatusPwa(invId, newStatus) {
    state.chatInvitations = state.chatInvitations.map(function (iv) {
      return iv.id === invId ? Object.assign({}, iv, { status: newStatus }) : iv;
    });
    saveState();
    if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
      var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
      fetch(cleanUrl + "/rest/v1/chat_invitations?id=eq." + encodeURIComponent(invId), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken
        },
        body: JSON.stringify({ status: newStatus })
      }).catch(function () {});
    }
    emitLiveActivity("CHAT", "UPDATED", "INVITE", "", "", 0, "Chat invitation " + newStatus.toLowerCase() + ".", "chat_invitations", invId);
  }

  function getPendingInvitationsForCurrentUser() {
    var u = currentUser();
    if (!u || u.role === "PATIENT") return [];
    var myDept = u.departmentId || state.activeDeptId || "";
    return (state.chatInvitations || []).filter(function (inv) {
      if (String(inv.status || "").toUpperCase() !== "PENDING") return false;
      if (u.role === "ADMIN") {
        return inv.targetDepartmentId === "ADMIN" ||
          inv.targetDepartmentId === state.activeDeptId ||
          (inv.targetDepartmentId === "all-departments" && inv.fromDepartmentId !== "ADMIN");
      }
      return inv.targetDepartmentId === myDept ||
        inv.targetDepartmentId === state.activeDeptId ||
        (inv.targetDepartmentId === "all-departments" && inv.fromDepartmentId !== myDept);
    });
  }

  function renderIncomingInviteBannerHtml() {
    var pending = getPendingInvitationsForCurrentUser();
    if (!pending.length) return "";
    var top = pending[0];
    return '<div class="invite-alert-banner" role="alert">' +
      '<div class="row-between" style="gap:8px;align-items:flex-start">' +
      '  <div><div style="font-size:11px;font-weight:900;color:#7DD3FC;letter-spacing:0.6px">🔔 INCOMING LIVE CHAT INVITATION • ' + esc(top.fromDepartmentName || "UNIT") + '</div>' +
      '  <div style="font-size:13px;font-weight:700;margin-top:4px">' + esc(top.previewMessage || "Invite to two-way live chat") + '</div></div>' +
      '  <button type="button" class="pill-btn" data-dismiss-invite="' + esc(top.id) + '" aria-label="Dismiss invitation">✕</button>' +
      '</div>' +
      '<div class="row-between" style="margin-top:10px;gap:8px">' +
      '  <span style="font-size:11px;opacity:0.85">' + (pending.length > 1 ? ("+" + (pending.length - 1) + " more waiting") : "Click ACCEPT INVITATION to open two-way WhatsApp-style chat") + '</span>' +
      '  <button type="button" class="btn-accept-invite" data-accept-invite="' + esc(top.id) + '">✓✓ ACCEPT INVITATION</button>' +
      '</div></div>';
  }

  function exportCsv() {
    handleSaveFormatFile("Attendance_Report", state.records, "CSV");
  }

  function downloadWindowsCmd() {
    var targetUrl = window.location.origin + window.location.pathname;
    if (!/^https?:/i.test(targetUrl)) {
      targetUrl = "https://deprosman-1.github.io/MEDBUTRACK-Releases/";
    }
    var lines = [
      "@echo off",
      "setlocal EnableExtensions DisableDelayedExpansion",
      "set \"APP_NAME=MEDBUTRACK\"",
      "set \"APP_URL=" + targetUrl + "\"",
      "set \"BROWSER_EXE=\"",
      "if exist \"%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe\" set \"BROWSER_EXE=%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe\"",
      "if not defined BROWSER_EXE if exist \"%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe\" set \"BROWSER_EXE=%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe\"",
      "if not defined BROWSER_EXE if exist \"%LocalAppData%\\Microsoft\\Edge\\Application\\msedge.exe\" set \"BROWSER_EXE=%LocalAppData%\\Microsoft\\Edge\\Application\\msedge.exe\"",
      "if not defined BROWSER_EXE if exist \"%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe\" set \"BROWSER_EXE=%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe\"",
      "if not defined BROWSER_EXE if exist \"%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe\" set \"BROWSER_EXE=%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe\"",
      "if not defined BROWSER_EXE ( start \"\" \"%APP_URL%\" & exit /b 0 )",
      "powershell -NoProfile -ExecutionPolicy Bypass -Command \"$ws = New-Object -ComObject WScript.Shell; $args = '--app=\"' + $env:APP_URL + '\" --start-fullscreen --no-first-run'; foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) { $sc = $ws.CreateShortcut((Join-Path $dir ($env:APP_NAME + '.lnk'))); $sc.TargetPath = $env:BROWSER_EXE; $sc.Arguments = $args; $sc.WorkingDirectory = Split-Path $env:BROWSER_EXE; $sc.Save(); }\"",
      "start \"\" \"%BROWSER_EXE%\" --app=\"%APP_URL%\" --start-fullscreen --no-first-run",
      "exit /b 0"
    ];
    var blob = new Blob([lines.join("\r\n") + "\r\n"], { type: "text/plain;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "Install_MEDBUTRACK_Windows.cmd";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    showToast("Downloaded Windows Full-Screen Shortcut (.cmd).");
  }

  function toggleFullscreen() {
    autoEnteredStageFullscreen = false;
    var active = document.fullscreenElement || document.webkitFullscreenElement;
    if (active) {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) Promise.resolve(exit.call(document)).catch(function () {});
    } else {
      var el = document.documentElement;
      var req = el.requestFullscreen || el.webkitRequestFullscreen;
      if (req) Promise.resolve(req.call(el)).catch(function () {});
    }
  }

  function enterStageFullscreen() {
    var active = document.fullscreenElement || document.webkitFullscreenElement;
    if (active) return;
    var el = document.documentElement;
    var req = el && (el.requestFullscreen || el.webkitRequestFullscreen);
    if (req) {
      Promise.resolve(req.call(el)).then(function () {
        autoEnteredStageFullscreen = true;
      }).catch(function () {});
    }
  }

  function exitStageFullscreenIfAuto() {
    if (!autoEnteredStageFullscreen) return;
    autoEnteredStageFullscreen = false;
    var active = document.fullscreenElement || document.webkitFullscreenElement;
    if (active) {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) Promise.resolve(exit.call(document)).catch(function () {});
    }
  }

  function feedbackSelectedClass(key) {
    if (key === "HAPPY" || key === "EXCEPTIONAL") return "selected-positive";
    if (key === "SATISFIED") return "selected-sky";
    if (key === "AVERAGE") return "selected-neutral";
    return "selected-negative";
  }

  function feedbackChipClass(key) {
    if (key === "HAPPY" || key === "EXCEPTIONAL") return "chip-emerald";
    if (key === "SATISFIED") return "chip-sky";
    if (key === "AVERAGE") return "chip-amber";
    return "chip-coral";
  }

  function normalizeStarRating(v) {
    var n = Number(v);
    if (!v || isNaN(n)) return null;
    var r = Math.round(n);
    return (r >= 1 && r <= 5) ? r : null;
  }

  function recordHasFeedback(r) {
    if (!r) return false;
    return Boolean(
      r.patientFeedback ||
      String(r.feedbackComment || "").trim()
    );
  }

  function feedbackPlainSummary(r) {
    if (!r) return "";
    var parts = [];
    var fb = getFeedbackOption(r.patientFeedback);
    if (fb) parts.push(fb.emoji + " " + fb.buttonLabel);
    var comment = String(r.feedbackComment || "").trim();
    if (comment) parts.push('"' + comment + '"');
    return parts.join(" | ");
  }

  function renderFeedbackChip(feedbackKey) {
    var fb = getFeedbackOption(feedbackKey);
    if (!fb) return '<span style="color:var(--muted)">—</span>';
    return '<span class="chip ' + feedbackChipClass(fb.key) + '">' + esc(fb.emoji + ' ' + fb.buttonLabel) + '</span>';
  }

  function renderFeedbackDisplayHtml(r) {
    if (!recordHasFeedback(r)) return '<span style="color:var(--muted)">—</span>';
    var comment = String(r.feedbackComment || "").trim();
    var html = '<div class="feedback-display-stack">';
    if (r.patientFeedback) {
      html += renderFeedbackChip(r.patientFeedback);
    }
    if (comment) {
      html += '<div class="feedback-comment-quote">“' + esc(comment) + '”</div>';
    }
    html += '</div>';
    return html;
  }

  function findReturningPatients(nameQuery, limit, hidQuery, phoneQuery) {
    var cleanName = String(nameQuery || "").trim().replace(/\s+/g, " ").toLowerCase();
    var cleanHid = String(hidQuery || "").trim().toUpperCase();
    var cleanPhoneDigits = normalizePhoneDigits(phoneQuery);
    // Strict 3-field rule: ONLY show auto-fill match when Name, ID Number, AND Phone Number ALL match.
    if (!cleanName || !cleanHid || cleanPhoneDigits.length < 5) return [];
    var maxItems = limit || 5;
    var sorted = state.records.slice().sort(function (a, b) {
      return Number(b.updatedAt || b.signedInEpochMs || 0) - Number(a.updatedAt || a.signedInEpochMs || 0);
    });
    var seenIds = {};
    var matches = [];
    for (var i = 0; i < sorted.length; i++) {
      var r = sorted[i];
      var name = String(r.patientName || "").trim();
      var hid = String(r.hospitalIdNumber || "").trim();
      var phone = String(r.phoneNumber || "").trim();
      if (!name || !hid || !phone) continue;
      var normName = name.replace(/\s+/g, " ").toLowerCase();
      var normHid = hid.toUpperCase();
      var normPhone = normalizePhoneDigits(phone);
      if (normName === cleanName && normHid === cleanHid && normPhone === cleanPhoneDigits) {
        var key = normHid + "|" + normName.toUpperCase() + "|" + normPhone;
        if (seenIds[key]) continue;
        seenIds[key] = true;
        matches.push({ patientName: name, hospitalIdNumber: hid, phoneNumber: phone, serialNumber: r.serialNumber });
        if (matches.length >= maxItems) break;
      }
    }
    return matches;
  }

  function renderAutofillPopupHtml(matches, targetMode) {
    if (!matches || !matches.length) return "";
    var html = '<div class="patient-autofill-popup" role="listbox" aria-label="Exact returning patient match">' +
      '<div class="patient-autofill-header">Exact Match (Name, ID &amp; Phone) — Tap to Auto-Fill</div>' +
      '<div class="patient-autofill-list">';
    matches.forEach(function (m) {
      html += '<button type="button" class="patient-autofill-item" data-autofill-target="' + esc(targetMode) + '" data-autofill-name="' + esc(m.patientName) + '" data-autofill-hid="' + esc(m.hospitalIdNumber) + '" data-autofill-phone="' + esc(m.phoneNumber) + '">' +
        '<div style="font-weight:800;font-size:13.5px;color:var(--text)">' + esc(m.patientName) + '</div>' +
        '<div style="font-size:12px;color:var(--brand);font-weight:700">ID: ' + esc(m.hospitalIdNumber) + ' • Phone: ' + esc(m.phoneNumber) + '</div>' +
        '</button>';
    });
    html += '</div></div>';
    return html;
  }

  var KPI_PERIODS = [
    { key: "DAILY", label: "Daily", retentionLabel: "Today" },
    { key: "WEEKLY", label: "Weekly", retentionLabel: "Last 7 Days" },
    { key: "MONTHLY", label: "Monthly", retentionLabel: "This Month" },
    { key: "QUARTERLY", label: "Quarterly", retentionLabel: "This Quarter" },
    { key: "BIANNUALLY", label: "Biannually", retentionLabel: "6 Months" },
    { key: "YEARLY", label: "Yearly", retentionLabel: "This Year" }
  ];

  function parseRecordDateDisplayMs(dateDisplay) {
    var m = String(dateDisplay || "").trim().match(/^(\d{2})\/(\d{2})\/(\d{2,4})$/);
    if (!m) return null;
    var dd = Number(m[1]);
    var mm = Number(m[2]) - 1;
    var yy = Number(m[3]);
    if (yy < 100) yy += 2000;
    var dt = new Date(yy, mm, dd, 12, 0, 0, 0);
    return isNaN(dt.getTime()) ? null : dt.getTime();
  }

  function isRecordInKpiPeriod(rec, periodKey, nowMs) {
    var today = todayDisplay();
    if (periodKey === "DAILY") {
      return rec.dateDisplay === today;
    }
    var ts = Math.max(Number(rec.recheckedInEpochMs || 0), Number(rec.signedInEpochMs || 0), Number(rec.signedOutEpochMs || 0));
    if (!ts) ts = parseRecordDateDisplayMs(rec.dateDisplay) || nowMs;
    var ref = new Date(nowMs);
    var recDate = new Date(ts);
    if (periodKey === "WEEKLY") {
      return ts >= nowMs - 6 * 86400000 && ts <= nowMs + 86400000;
    }
    if (periodKey === "MONTHLY") {
      return recDate.getFullYear() === ref.getFullYear() && recDate.getMonth() === ref.getMonth();
    }
    if (periodKey === "QUARTERLY") {
      var refQ = Math.floor(ref.getMonth() / 3);
      var recQ = Math.floor(recDate.getMonth() / 3);
      return recDate.getFullYear() === ref.getFullYear() && recQ === refQ;
    }
    if (periodKey === "BIANNUALLY") {
      return ts >= nowMs - 183 * 86400000 && ts <= nowMs + 86400000;
    }
    if (periodKey === "YEARLY") {
      return recDate.getFullYear() === ref.getFullYear();
    }
    return true;
  }

  function computeFullKpiAnalysis(records, departments, selectedPeriodKey) {
    var nowMs = Date.now();
    var today = todayDisplay();
    var todayRecs = records.filter(function (r) { return r.dateDisplay === today; });
    var totalDaily = todayRecs.length;
    var completedDaily = todayRecs.filter(function (r) { return r.status === "SIGNED_OUT" && r.turnaroundMinutes != null; });
    var avgDaily = completedDaily.length
      ? completedDaily.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / completedDaily.length
      : 0;
    var within15Daily = completedDaily.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
    var over15Daily = completedDaily.filter(function (r) { return Number(r.turnaroundMinutes || 0) > 15; }).length;
    var ge15Daily = completedDaily.filter(function (r) { return Number(r.turnaroundMinutes || 0) >= 15; }).length;
    var pctWithin15 = completedDaily.length ? Math.round((within15Daily * 100) / completedDaily.length) : 0;
    var pctOver15 = completedDaily.length ? Math.round((over15Daily * 100) / completedDaily.length) : 0;
    var pctGe15 = completedDaily.length ? Math.round((ge15Daily * 100) / completedDaily.length) : 0;
    var dailyPct = totalDaily ? Math.round((within15Daily * 100) / totalDaily) : 0;
    var required100 = totalDaily;
    var shortfall100 = Math.max(0, required100 - within15Daily);
    var achieved100 = totalDaily > 0 && within15Daily >= required100;
    var pendingDaily = todayRecs.filter(function (r) { return r.status === "SIGNED_IN"; }).length;

    var deptBreakdown = departments.map(function (dept) {
      var dr = todayRecs.filter(function (r) { return r.departmentId === dept.id; });
      var dc = dr.filter(function (r) { return r.status === "SIGNED_OUT" && r.turnaroundMinutes != null; });
      var dAvg = dc.length ? dc.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / dc.length : 0;
      var dw15 = dc.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
      var do15 = dc.filter(function (r) { return Number(r.turnaroundMinutes || 0) > 15; }).length;
      var dge15 = dc.filter(function (r) { return Number(r.turnaroundMinutes || 0) >= 15; }).length;
      var dPct = dc.length ? Math.round((dw15 * 100) / dc.length) : 0;
      var dDailyPct = dr.length ? Math.round((dw15 * 100) / dr.length) : 0;
      var dReq100 = dr.length;
      var dFirstIn = dr.length ? dr.reduce(function (mn, r) { return Math.min(mn, Number(r.signedInEpochMs || mn)); }, Number(dr[0].signedInEpochMs || nowMs)) : null;
      var dOutWithTs = dr.filter(function (r) { return r.signedOutEpochMs; });
      var dLastOut = dOutWithTs.length ? dOutWithTs.reduce(function (mx, r) { return Math.max(mx, Number(r.signedOutEpochMs || 0)); }, 0) : null;
      return {
        dept: dept,
        totalToday: dr.length,
        completed: dc.length,
        pending: dr.filter(function (r) { return r.status === "SIGNED_IN"; }).length,
        within15: dw15,
        over15: do15,
        ge15: dge15,
        within15Percent: dPct,
        dailyWithin15Percent: dDailyPct,
        achieved100: dr.length > 0 && dw15 >= dReq100,
        avgWait: dAvg,
        firstSignInMs: dFirstIn,
        lastSignOutMs: dLastOut
      };
    });

    function buildPeriodSummary(periodKey) {
      var recs = records.filter(function (r) { return isRecordInKpiPeriod(r, periodKey, nowMs); });
      var out = recs.filter(function (r) { return r.status === "SIGNED_OUT"; });
      var noOut = recs.filter(function (r) { return r.status === "SIGNED_IN"; }).length;
      var dur = out.filter(function (r) { return r.turnaroundMinutes != null; });
      var less15 = dur.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
      var greater15 = dur.filter(function (r) { return Number(r.turnaroundMinutes || 0) > 15; }).length;
      var ge15 = dur.filter(function (r) { return Number(r.turnaroundMinutes || 0) >= 15; }).length;
      var less15Pct = dur.length ? Math.round((less15 * 100) / dur.length) : 0;
      var greater15Pct = dur.length ? Math.round((greater15 * 100) / dur.length) : 0;
      var ge15Pct = dur.length ? Math.round((ge15 * 100) / dur.length) : 0;
      var avg = dur.length ? dur.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / dur.length : 0;
      var slaOfTotal = recs.length ? Math.round((less15 * 100) / recs.length) : 0;
      var deptPeriod = departments.map(function (dept) {
        var dp = recs.filter(function (r) { return r.departmentId === dept.id; });
        var dpOut = dp.filter(function (r) { return r.status === "SIGNED_OUT"; });
        var dpNoOut = dp.filter(function (r) { return r.status === "SIGNED_IN"; }).length;
        var dpDur = dpOut.filter(function (r) { return r.turnaroundMinutes != null; });
        var dpLess15 = dpDur.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
        var dpGreater15 = dpDur.filter(function (r) { return Number(r.turnaroundMinutes || 0) > 15; }).length;
        var dpGe15 = dpDur.filter(function (r) { return Number(r.turnaroundMinutes || 0) >= 15; }).length;
        var dpLess15Pct = dpDur.length ? Math.round((dpLess15 * 100) / dpDur.length) : 0;
        var dpGreater15Pct = dpDur.length ? Math.round((dpGreater15 * 100) / dpDur.length) : 0;
        var dpGe15Pct = dpDur.length ? Math.round((dpGe15 * 100) / dpDur.length) : 0;
        var dpAvg = dpDur.length ? dpDur.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / dpDur.length : 0;
        var dpFirstIn = dp.length ? dp.reduce(function (mn, r) { return Math.min(mn, Number(r.signedInEpochMs || mn)); }, Number(dp[0].signedInEpochMs || nowMs)) : null;
        var dpOutWithTs = dp.filter(function (r) { return r.signedOutEpochMs; });
        var dpLastOut = dpOutWithTs.length ? dpOutWithTs.reduce(function (mx, r) { return Math.max(mx, Number(r.signedOutEpochMs || 0)); }, 0) : null;
        return {
          dept: dept,
          totalSignedIn: dp.length,
          totalSignedOut: dpOut.length,
          didNotSignOut: dpNoOut,
          signedInMinusSignedOut: dp.length - dpOut.length,
          less15: dpLess15,
          less15Pct: dpLess15Pct,
          greater15: dpGreater15,
          greater15Pct: dpGreater15Pct,
          ge15: dpGe15,
          ge15Pct: dpGe15Pct,
          slaOfTotal: dp.length ? Math.round((dpLess15 * 100) / dp.length) : 0,
          avgWait: dpAvg,
          firstSignInMs: dpFirstIn,
          lastSignOutMs: dpLastOut
        };
      });
      var meta = KPI_PERIODS.find(function (p) { return p.key === periodKey; }) || KPI_PERIODS[0];
      return {
        periodKey: periodKey,
        label: meta.label,
        retentionLabel: meta.retentionLabel,
        totalSignedIn: recs.length,
        totalSignedOut: out.length,
        didNotSignOut: noOut,
        signedInMinusSignedOut: recs.length - out.length,
        less15: less15,
        less15Pct: less15Pct,
        greater15: greater15,
        greater15Pct: greater15Pct,
        ge15: ge15,
        ge15Pct: ge15Pct,
        slaOfTotal: slaOfTotal,
        avgWait: avg,
        deptPeriodKpis: deptPeriod
      };
    }

    var allPeriodSummaries = KPI_PERIODS.map(function (p) { return buildPeriodSummary(p.key); });
    var activeSummary = allPeriodSummaries.find(function (s) { return s.periodKey === selectedPeriodKey; }) || allPeriodSummaries[0];

    return {
      today: today,
      allTimeTotal: records.length,
      totalDaily: totalDaily,
      completedDaily: completedDaily.length,
      pendingDaily: pendingDaily,
      signedInMinusSignedOut: totalDaily - completedDaily.length,
      avgDaily: avgDaily,
      within15Daily: within15Daily,
      over15Daily: over15Daily,
      ge15Daily: ge15Daily,
      pctWithin15: pctWithin15,
      pctOver15: pctOver15,
      pctGe15: pctGe15,
      dailyPct: dailyPct,
      required100: required100,
      shortfall100: shortfall100,
      achieved100: achieved100,
      deptBreakdown: deptBreakdown,
      periodSummary: activeSummary,
      allPeriodSummaries: allPeriodSummaries
    };
  }

  function renderKpiPieSvg(less15, greaterOrEq15, pending, unTimedOut, total, sizePx, strokePx, centerTop, centerSub) {
    var sz = sizePx || 136;
    var sw = strokePx || 22;
    var r = (sz - sw) / 2;
    var cx = sz / 2;
    var cy = sz / 2;
    var circ = 2 * Math.PI * r;
    var svg = '<svg viewBox="0 0 ' + sz + ' ' + sz + '" width="' + sz + '" height="' + sz + '" role="img" aria-label="KPI Outcome Pie Chart" style="display:block;flex-shrink:0">';
    svg += '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="var(--border)" stroke-width="' + sw + '" opacity="0.5"/>';
    if (total > 0) {
      var segs = [
        { count: less15, color: "#0D9488" },
        { count: greaterOrEq15, color: "#BE123C" },
        { count: pending, color: "#B45309" },
        { count: unTimedOut, color: "#0369A1" }
      ];
      var sumActive = segs.reduce(function (a, s) { return a + Math.max(0, s.count); }, 0) || 1;
      var offset = 0;
      segs.forEach(function (s) {
        if (s.count > 0) {
          var len = (s.count / sumActive) * circ;
          svg += '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + s.color + '" stroke-width="' + sw + '" ' +
            'stroke-dasharray="' + len.toFixed(2) + ' ' + circ.toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) + '" ' +
            'transform="rotate(-90 ' + cx + ' ' + cy + ')"/>';
          offset += len;
        }
      });
    }
    var topFont = sz >= 110 ? 20 : 12;
    var subFont = sz >= 110 ? 10.5 : 9;
    svg += '<text x="' + cx + '" y="' + (cy - 2) + '" text-anchor="middle" font-size="' + topFont + '" font-weight="800" fill="var(--text)" font-family="monospace">' + esc(centerTop) + '</text>';
    svg += '<text x="' + cx + '" y="' + (cy + (sz >= 110 ? 14 : 10)) + '" text-anchor="middle" font-size="' + subFont + '" font-weight="700" fill="var(--muted)">' + esc(centerSub) + '</text>';
    svg += '</svg>';
    return svg;
  }

  function renderKpiPieSectionHtml(ps, pMeta) {
    var total = ps.totalSignedIn;
    var unTimedOut = Math.max(0, ps.totalSignedOut - (ps.less15 + ps.ge15));
    var slaPct = ps.slaOfTotal;
    var denom = Math.max(1, total);
    var timedDenom = Math.max(1, ps.less15 + ps.ge15);
    var legendItems = [
      { label: "Below 15 min (<15m)", count: ps.less15, color: "#0D9488", detail: total === 0 ? "0%" : Math.round((ps.less15 * 100) / denom) + "% of visits" + ((ps.less15 + ps.ge15) > 0 ? " (" + Math.round((ps.less15 * 100) / timedDenom) + "% of timed)" : "") },
      { label: "Greater / Equal 15m (≥15m • >15m: " + ps.greater15 + ")", count: ps.ge15, color: "#BE123C", detail: total === 0 ? "0%" : Math.round((ps.ge15 * 100) / denom) + "% of visits" + ((ps.less15 + ps.ge15) > 0 ? " (" + Math.round((ps.ge15 * 100) / timedDenom) + "% of timed)" : "") },
      { label: "Did Not Sign Out", count: ps.didNotSignOut, color: "#B45309", detail: total === 0 ? "0%" : Math.round((ps.didNotSignOut * 100) / denom) + "% pending" }
    ];
    if (unTimedOut > 0) {
      legendItems.push({ label: "Signed Out (No Timer)", count: unTimedOut, color: "#0369A1", detail: Math.round((unTimedOut * 100) / denom) + "% of visits" });
    }
    var badgeClass = total === 0 ? "chip-sky" : (slaPct >= 100 ? "chip-emerald" : (slaPct >= 60 ? "chip-amber" : "chip-coral"));
    var html = '<div style="padding:12px;border:1px solid var(--border);border-radius:12px;margin-bottom:12px;background:var(--surface)">' +
      '<div class="row-between" style="margin-bottom:10px">' +
      '  <div><strong style="font-size:13.5px;color:var(--brand)">' + esc(pMeta.label) + ' Outcome Pie Chart</strong>' +
      '  <div style="font-size:11px;color:var(--muted)">' + esc(pMeta.retentionLabel) + ' • Mean Wait: ' + ps.avgWait.toFixed(1) + 'm • Target: 100% &lt;15m</div></div>' +
      '  <span class="chip ' + badgeClass + '">' + (total === 0 ? "NO DATA" : (slaPct + "% <15m")) + '</span>' +
      '</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:center">' +
      renderKpiPieSvg(ps.less15, ps.ge15, ps.didNotSignOut, unTimedOut, total, 138, 22, total === 0 ? "0" : (slaPct + "%"), total === 0 ? "No visits" : "Target 100%") +
      '<div style="flex:1;min-width:200px;display:flex;flex-direction:column;gap:8px">';
    legendItems.forEach(function (item) {
      html += '<div class="row-between" style="gap:8px">' +
        '<div style="display:flex;align-items:center;gap:8px;min-width:0">' +
        '  <span style="width:11px;height:11px;border-radius:999px;background:' + item.color + ';flex-shrink:0"></span>' +
        '  <div><div style="font-size:12px;font-weight:700">' + esc(item.label) + '</div>' +
        '  <div style="font-size:10.5px;color:var(--muted)">' + esc(item.detail) + '</div></div>' +
        '</div>' +
        '<strong style="font-family:monospace;font-size:14px;color:' + item.color + '">' + item.count + '</strong>' +
        '</div>';
    });
    html += '</div></div>';

    if (ps.deptPeriodKpis && ps.deptPeriodKpis.length > 0) {
      html += '<div style="border-top:1px solid var(--border);margin-top:12px;padding-top:10px">' +
        '<div style="font-size:12px;font-weight:800;color:var(--brand);margin-bottom:8px">Department Outcome Pies (' + esc(pMeta.label) + ')</div>' +
        '<div style="display:flex;gap:10px;overflow-x:auto;padding-bottom:4px">';
      ps.deptPeriodKpis.forEach(function (dk) {
        var dUnTimed = Math.max(0, dk.totalSignedOut - (dk.less15 + dk.ge15));
        var dShare = total > 0 ? Math.round((dk.totalSignedIn * 100) / total) : 0;
        html += '<div style="min-width:136px;max-width:152px;padding:9px;border:1px solid var(--border);border-radius:12px;background:var(--surface-alt);display:flex;flex-direction:column;align-items:center;gap:5px;text-align:center">' +
          '<div style="font-size:11.5px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:128px">' + esc(dk.dept.name) + '</div>' +
          renderKpiPieSvg(dk.less15, dk.ge15, dk.didNotSignOut, dUnTimed, dk.totalSignedIn, 72, 11, dk.totalSignedIn === 0 ? "—" : (dk.slaOfTotal + "%"), dk.totalSignedIn + " pts") +
          '<div style="font-family:monospace;font-size:10px;color:var(--muted)">&lt;15: ' + dk.less15 + ' • ≥15: ' + dk.ge15 + '</div>' +
          '<div style="font-size:10px;font-weight:700;color:var(--brand)">Mean: ' + dk.avgWait.toFixed(1) + 'm • ' + dShare + '%</div>' +
          '</div>';
      });
      html += '</div></div>';
    }
    html += '</div>';
    return html;
  }

  function renderWaitTimeHistogramHtml(records, title, subtitle) {
    var list = Array.isArray(records) ? records : [];
    var awaitingCount = list.filter(function (r) { return normalizeRecordStatus(r.status, r.signedOutEpochMs) !== "SIGNED_OUT"; }).length;
    var timed = list.filter(function (r) { return normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT" && r.turnaroundMinutes != null; });
    var bins = [
      { label: "0–5m", color: "#059669", slaOk: true, count: 0 },
      { label: "5–10m", color: "#0D9488", slaOk: true, count: 0 },
      { label: "10–15m", color: "#14B8A6", slaOk: true, count: 0 },
      { label: "15–20m", color: "#D97706", slaOk: false, count: 0 },
      { label: "20–30m", color: "#EA580C", slaOk: false, count: 0 },
      { label: "30+m", color: "#BE123C", slaOk: false, count: 0 }
    ];
    timed.forEach(function (r) {
      var m = Number(r.turnaroundMinutes || 0);
      if (m < 5) bins[0].count++;
      else if (m < 10) bins[1].count++;
      else if (m < 15) bins[2].count++;
      else if (m < 20) bins[3].count++;
      else if (m < 30) bins[4].count++;
      else bins[5].count++;
    });
    var maxCount = Math.max(1, bins.reduce(function (mx, b) { return Math.max(mx, b.count); }, 0));
    var w = 600, h = 186, padTop = 24, padBot = 28, usableH = h - padTop - padBot, baseY = padTop + usableH;
    var slotW = w / bins.length;
    var bw = Math.min(54, slotW * 0.62);
    var cutoffX = slotW * 3;

    var svg = '<svg viewBox="0 0 ' + w + ' ' + h + '" width="100%" style="max-height:192px;display:block" role="img" aria-label="Wait-Time Histogram Chart">';
    [0, 0.5, 1].forEach(function (f) {
      var gy = baseY - usableH * f;
      svg += '<line x1="0" y1="' + gy.toFixed(1) + '" x2="' + w + '" y2="' + gy.toFixed(1) + '" stroke="var(--border)" stroke-width="1"/>';
    });
    // Vertical dashed 15m SLA cutoff line between 10-15m and 15-20m
    svg += '<line x1="' + cutoffX.toFixed(1) + '" y1="8" x2="' + cutoffX.toFixed(1) + '" y2="' + baseY.toFixed(1) + '" stroke="#0F766E" stroke-width="2" stroke-dasharray="5,4"/>';
    svg += '<text x="' + (cutoffX - 6).toFixed(1) + '" y="16" text-anchor="end" font-size="9.5" font-weight="800" fill="#059669">&lt;15m SLA ✓</text>';
    svg += '<text x="' + (cutoffX + 6).toFixed(1) + '" y="16" text-anchor="start" font-size="9.5" font-weight="800" fill="#BE123C">≥15m Delayed</text>';

    bins.forEach(function (b, idx) {
      var cx = slotW * idx + slotW / 2;
      var barH = b.count > 0 ? Math.max(8, (b.count / maxCount) * usableH) : 3;
      var barY = baseY - barH;
      var pct = timed.length ? Math.round((b.count * 100) / timed.length) : 0;
      svg += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + barY.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + barH.toFixed(1) + '" rx="6" fill="' + b.color + '" opacity="' + (b.count > 0 ? "0.92" : "0.25") + '"/>';
      if (b.count > 0) {
        svg += '<text x="' + cx.toFixed(1) + '" y="' + Math.max(12, barY - 4).toFixed(1) + '" text-anchor="middle" font-size="10" font-weight="800" fill="var(--text)" font-family="monospace">' + b.count + ' (' + pct + '%)</text>';
      }
      svg += '<text x="' + cx.toFixed(1) + '" y="' + (baseY + 15).toFixed(1) + '" text-anchor="middle" font-size="10.5" font-weight="800" fill="var(--muted)">' + esc(b.label) + '</text>';
    });
    svg += '</svg>';

    var compliantCount = bins[0].count + bins[1].count + bins[2].count;
    var breachCount = bins[3].count + bins[4].count + bins[5].count;
    return '<div style="padding:12px;border:1px solid var(--border);border-radius:12px;margin-bottom:12px;background:var(--surface)">' +
      '<div class="row-between" style="margin-bottom:6px;gap:8px;flex-wrap:wrap">' +
      '  <div><strong style="font-size:13.5px;color:var(--brand)">' + esc(title || "KPI Wait-Time Distribution Histogram (6 Bins)") + '</strong>' +
      '  <div style="font-size:11px;color:var(--muted)">' + esc(subtitle || "Timed exits grouped into 6 wait-time bins • Vertical dashed line marks 15-min SLA cutoff") + '</div></div>' +
      '  <div class="row-wrap" style="gap:6px"><span class="chip chip-emerald">&lt;15m: ' + compliantCount + '</span><span class="chip chip-coral">≥15m: ' + breachCount + '</span><span class="chip chip-sky">Active Queue: ' + awaitingCount + '</span></div>' +
      '</div>' + svg + '</div>';
  }

  function renderFlowExplanationHtml() {
    var steps = [
      { n: "1. TIME-IN", col: "#0284C7", desc: "Enter Name, ID & Phone. Matching prior-day Awaiting rows unlock \"UNPICKED MEDICATION\"; live-chat referrals show red \"sent from <Dept>\"." },
      { n: "2. AWAITING-TIME-OUT", col: "#D97706", desc: "Records mask for privacy (unmasked in Staff Mode). Returned unpicked visits measure today's KPI speed while Day-1 wait keeps counting." },
      { n: "3. TIME-OUT & HISTORY", col: "#059669", desc: "Confirm bold ID, write feedback & Sign-Out -> removes Unpicked tag, enters TIME-OUT + today's History (saves before 12:00 AM)." },
      { n: "4. 12:00 AM ARCHIVE", col: "#6B21A8", desc: "At 12:00 AM midnight, saved History moves permanently to Password + Key Archive; unresolved rows roll to Previous Days Awaiting." }
    ];
    return '<div style="padding:12px;border:1px solid var(--sky-border);border-radius:12px;margin-bottom:12px;background:var(--sky-bg)">' +
      '<div style="font-size:13px;font-weight:900;color:var(--brand);margin-bottom:8px">📘 Clinical Queue, KPI &amp; Midnight Archive Flow</div>' +
      '<div class="flow-step-grid">' +
      steps.map(function (st) {
        return '<div class="flow-step-box">' +
          '<div style="font-size:11.5px;font-weight:900;color:' + st.col + ';margin-bottom:4px">' + esc(st.n) + '</div>' +
          '<div style="font-size:11.5px;color:var(--text);line-height:1.4">' + esc(st.desc) + '</div></div>';
      }).join("") +
      '</div></div>';
  }

  var MOOD_DEFAULT_DEPARTMENTS = [
    "Admin",
    "Outpatient",
    "Emergency",
    "Inpatient / Wards",
    "Pharmacy",
    "Laboratory",
    "Radiology",
    "Maternity",
    "Pediatrics",
    "Billing & Records"
  ];
  var MOOD_META = [
    { key: "very_happy", label: "Very Happy Mood", emoji: "😀", color: "#005F73", tint: "#E0F2F1", text: "#004757", pos: true },
    { key: "happy", label: "Happy Mood", emoji: "😊", color: "#52B7B2", tint: "#E6F7F6", text: "#0F6B68", pos: true },
    { key: "sad", label: "Sad Mood", emoji: "😕", color: "#D97706", tint: "#FEF3C7", text: "#92400E", pos: false },
    { key: "very_sad", label: "Very Sad", emoji: "☹️", color: "#B91C1C", tint: "#FEE2E2", text: "#991B1B", pos: false }
  ];
  var MOOD_TIMEFRAMES = [
    { key: "DAILY", label: "Daily", days: 1 },
    { key: "WEEKLY", label: "Weekly", days: 7 },
    { key: "MONTHLY", label: "Monthly", days: 30 },
    { key: "QUARTERLY", label: "Quarterly", days: 90 },
    { key: "BIANNUALLY", label: "Biannually", days: 180 },
    { key: "YEARLY", label: "Yearly", days: 365 }
  ];
  var moodDashState = {
    role: null,
    deptPreview: null,
    timeframe: "MONTHLY",
    unitFilter: "__OVERALL__",
    selectedMood: null,
    selectedUnitFromBar: null,
    tooltipText: "",
    search: "",
    showAll: false,
    timeOutKpiOpen: false,
    showCancelledPrevTable: false
  };

  function mapLegacyFeedbackToMoodKey(fbKey) {
    if (fbKey === "EXCEPTIONAL" || fbKey === "SATISFIED") return "very_happy";
    if (fbKey === "HAPPY") return "happy";
    if (fbKey === "AVERAGE" || fbKey === "POOR_SERVICE") return "sad";
    if (fbKey === "SAD") return "very_sad";
    return null;
  }

  function mapAttendanceRecordsToMood(records) {
    return (Array.isArray(records) ? records : []).map(function (r) {
      var m = mapLegacyFeedbackToMoodKey(r.patientFeedback);
      if (!m) return null;
      var ms = r.feedbackSubmittedAtEpochMs || r.signedOutEpochMs || r.signedInEpochMs || Date.now();
      var deptObj = getDepartmentById(r.departmentId);
      var deptName = (deptObj && deptObj.name) ? deptObj.name : (r.departmentId || "Pharmacy");
      var meta = MOOD_META.find(function (x) { return x.key === m; });
      var note = String(r.feedbackComment || "").trim() || ((meta ? meta.label : "HAPPY OR NOT") + " recorded.");
      return { id: "live_" + r.id, mood: m, comment: note, department: deptName, createdAt: new Date(ms).toISOString(), ms: ms };
    }).filter(Boolean);
  }

  function computeMoodBarRow(key, label, recs, pinned) {
    var vh = 0, h = 0, s = 0, vs = 0;
    recs.forEach(function (r) {
      if (r.mood === "very_happy") vh++;
      else if (r.mood === "happy") h++;
      else if (r.mood === "sad") s++;
      else if (r.mood === "very_sad") vs++;
    });
    var total = vh + h + s + vs;
    return {
      key: key,
      label: label,
      pinned: Boolean(pinned),
      total: total,
      very_happy: vh,
      happy: h,
      sad: s,
      very_sad: vs,
      posPct: total ? Math.round(((vh + h) * 100) / total) : 0,
      critPct: total ? Math.round((vs * 100) / total) : 0,
      pct: {
        very_happy: total ? (vh * 100) / total : 0,
        happy: total ? (h * 100) / total : 0,
        sad: total ? (s * 100) / total : 0,
        very_sad: total ? (vs * 100) / total : 0
      }
    };
  }

  function buildMoodTrendRowsPwa(recs, tfKey, nowMs) {
    var dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    var monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    if (tfKey === "DAILY") {
      return [
        { lbl: "00:00–07:59", lo: 0, hi: 7 },
        { lbl: "08:00–11:59", lo: 8, hi: 11 },
        { lbl: "12:00–15:59", lo: 12, hi: 15 },
        { lbl: "16:00–19:59", lo: 16, hi: 19 },
        { lbl: "20:00–23:59", lo: 20, hi: 23 }
      ].map(function (b) {
        return computeMoodBarRow("tr_" + b.lbl, b.lbl, recs.filter(function (r) {
          var hr = new Date(r.ms).getHours();
          return hr >= b.lo && hr <= b.hi;
        }), false);
      });
    }
    if (tfKey === "WEEKLY") {
      var wRows = [];
      for (var d = 6; d >= 0; d--) {
        var dt = new Date(nowMs - d * 86400000);
        var y = dt.getFullYear(), m = dt.getMonth(), day = dt.getDate();
        wRows.push(computeMoodBarRow("tr_d" + d, d === 0 ? "Today" : dayNames[dt.getDay()], recs.filter(function (r) {
          var rd = new Date(r.ms);
          return rd.getFullYear() === y && rd.getMonth() === m && rd.getDate() === day;
        }), false));
      }
      return wRows;
    }
    if (tfKey === "MONTHLY") {
      var mRows = [];
      for (var wk = 3; wk >= 0; wk--) {
        var end = nowMs - wk * 7 * 86400000;
        var start = end - 7 * 86400000;
        mRows.push(computeMoodBarRow("tr_w" + wk, "Week " + (4 - wk), recs.filter(function (r) {
          return r.ms >= start && r.ms <= end;
        }), false));
      }
      return mRows;
    }
    var nMonths = tfKey === "QUARTERLY" ? 3 : tfKey === "BIANNUALLY" ? 6 : 12;
    var rows = [];
    for (var mi = nMonths - 1; mi >= 0; mi--) {
      var md = new Date(nowMs);
      md.setDate(1);
      md.setMonth(md.getMonth() - mi);
      var my = md.getFullYear(), mm = md.getMonth();
      rows.push(computeMoodBarRow("tr_m" + mi, monthNames[mm], recs.filter(function (r) {
        var rd = new Date(r.ms);
        return rd.getFullYear() === my && rd.getMonth() === mm;
      }), false));
    }
    return rows;
  }

  function renderMoodFeedbackDashboardHtml(records, opts) {
    var o = opts || {};
    var defaultRole = o.role || "admin";
    var role = moodDashState.role || defaultRole;
    var defaultDept = o.currentDepartment || "Pharmacy";
    var activeDept = moodDashState.deptPreview || defaultDept;
    var tfObj = MOOD_TIMEFRAMES.find(function (t) { return t.key === moodDashState.timeframe; }) || MOOD_TIMEFRAMES[2];
    var title = o.title || "HAPPY OR NOT — Mood Feedback Dashboard";
    if (title.indexOf("HAPPY OR NOT") === -1) title = "HAPPY OR NOT • " + title;
    var nowMs = Date.now();

    var liveRecs = mapAttendanceRecordsToMood(records);
    var sourceRecs = liveRecs.slice().sort(function (a, b) { return b.ms - a.ms; });

    var unitSet = {};
    MOOD_DEFAULT_DEPARTMENTS.forEach(function (u) { unitSet[u] = true; });
    (state.departments || []).forEach(function (d) { if (d && d.name) unitSet[d.name] = true; });
    sourceRecs.forEach(function (r) { if (r.department) unitSet[r.department] = true; });
    var allUnits = Object.keys(unitSet);

    var startMs;
    if (tfObj.key === "DAILY") {
      var ds = new Date(nowMs);
      ds.setHours(0, 0, 0, 0);
      startMs = ds.getTime();
    } else {
      startMs = nowMs - tfObj.days * 86400000;
    }
    var tfRecs = sourceRecs.filter(function (r) { return r.ms >= startMs && r.ms <= nowMs + 60000; });

    var scopedRecs = role === "department"
      ? tfRecs.filter(function (r) { return r.department.toLowerCase() === activeDept.toLowerCase(); })
      : (moodDashState.unitFilter === "__OVERALL__"
          ? tfRecs
          : tfRecs.filter(function (r) { return r.department.toLowerCase() === moodDashState.unitFilter.toLowerCase(); }));

    var overallLabel = role === "department"
      ? activeDept
      : (moodDashState.unitFilter === "__OVERALL__" ? "Overall Hospital" : moodDashState.unitFilter);
    var overallRow = computeMoodBarRow("overall", overallLabel, scopedRecs, true);

    var unitBars = allUnits.map(function (u) {
      return computeMoodBarRow("u_" + u, u, tfRecs.filter(function (r) { return r.department.toLowerCase() === u.toLowerCase(); }), false);
    }).filter(function (b) { return b.total > 0; }).sort(function (a, b) {
      if (b.posPct !== a.posPct) return b.posPct - a.posPct;
      return b.total - a.total;
    });

    var chartRows = role === "admin"
      ? (moodDashState.unitFilter === "__OVERALL__" ? [overallRow].concat(unitBars) : [overallRow])
      : [overallRow].concat(buildMoodTrendRowsPwa(scopedRecs, tfObj.key, nowMs));

    var topUnit = unitBars.length ? unitBars[0] : null;
    var lowUnit = unitBars.length >= 2 ? unitBars[unitBars.length - 1] : null;

    var q = String(moodDashState.search || "").trim().toLowerCase();
    var filteredNotes = scopedRecs.filter(function (r) {
      var okMood = !moodDashState.selectedMood || r.mood === moodDashState.selectedMood;
      var okUnit = role === "department" || !moodDashState.selectedUnitFromBar || moodDashState.selectedUnitFromBar === "Overall Hospital" || r.department.toLowerCase() === moodDashState.selectedUnitFromBar.toLowerCase();
      var okQ = !q || r.comment.toLowerCase().indexOf(q) !== -1 || r.department.toLowerCase().indexOf(q) !== -1 || r.mood.replace("_", " ").indexOf(q) !== -1;
      return okMood && okUnit && okQ;
    });

    function segHtml(row, moodKey, bg, labelTxt, count, pct, isPinned) {
      if (pct <= 0.05) return "";
      var dim = moodDashState.selectedMood && moodDashState.selectedMood !== moodKey ? " dim" : "";
      var unitAttr = (!isPinned && role === "admin" && moodDashState.unitFilter === "__OVERALL__") ? row.label : "";
      var tip = row.label + " • " + labelTxt + ": " + Math.round(pct) + "% (n=" + count + ")";
      return '<button type="button" class="mood-seg' + dim + '" style="width:' + pct.toFixed(2) + '%;background:' + bg + '" title="' + esc(tip) + '" data-md-seg="' + esc(moodKey) + '" data-md-unit="' + esc(unitAttr) + '" data-md-tip="' + esc(tip) + '">' + (pct >= 14 ? Math.round(pct) + "%" : "") + '</button>';
    }

    var badgeText = "LIVE (" + liveRecs.length + ")";

    var html = '<div class="mood-dash-card">' +
      '<div class="mood-dash-head">' +
      '  <div><strong style="font-size:15px;color:var(--brand)">' + esc(title) + '</strong>' +
      '  <div style="font-size:11.5px;color:var(--muted)">' + esc(role === "admin" ? ("Hospital-wide 100% diverging mood analysis • " + tfObj.label) : (activeDept + " unit view & " + tfObj.label.toLowerCase() + " trend • Isolated scope")) + '</div></div>' +
      '  <span class="chip chip-emerald">' + esc(badgeText) + '</span>' +
      '</div>' +
      '<div class="mood-dash-controls">' +
      '  <button type="button" class="mood-chip-btn ' + (role === "admin" ? "active" : "") + '" data-md-role="admin">Admin View</button>' +
      '  <button type="button" class="mood-chip-btn ' + (role === "department" ? "active" : "") + '" data-md-role="department">Department View</button>' +
      '</div>' +
      '<div class="mood-dash-controls">' +
      MOOD_TIMEFRAMES.map(function (t) {
        return '<button type="button" class="mood-chip-btn ' + (t.key === tfObj.key ? "active" : "") + '" data-md-tf="' + esc(t.key) + '">' + esc(t.label) + '</button>';
      }).join("");

    if (role === "admin") {
      html += '<select id="moodDashUnitSelect" class="mood-select" aria-label="Unit Filter">' +
        '<option value="__OVERALL__"' + (moodDashState.unitFilter === "__OVERALL__" ? " selected" : "") + '>Overall Hospital</option>' +
        '<option value="Admin"' + (moodDashState.unitFilter === "Admin" ? " selected" : "") + '>Admin Only</option>' +
        allUnits.filter(function (u) { return u.toLowerCase() !== "admin"; }).map(function (u) {
          return '<option value="' + esc(u) + '"' + (moodDashState.unitFilter === u ? " selected" : "") + '>' + esc(u) + '</option>';
        }).join("") +
        '</select>';
    } else {
      html += '<select id="moodDashDeptSelect" class="mood-select" aria-label="Department Preview">' +
        allUnits.map(function (u) {
          return '<option value="' + esc(u) + '"' + (activeDept.toLowerCase() === u.toLowerCase() ? " selected" : "") + '>Unit: ' + esc(u) + '</option>';
        }).join("") +
        '</select>';
    }
    html += '</div>';

    // KPI Summary Cards
    html += '<div class="mood-kpi-grid">' +
      '<div class="mood-kpi-tile"><div class="mood-kpi-label">Total Responses (n)</div><div class="mood-kpi-val" style="color:var(--brand)">' + overallRow.total + '</div><div class="mood-kpi-sub">' + esc(tfObj.label) + ' window</div></div>' +
      '<div class="mood-kpi-tile positive"><div class="mood-kpi-label">Overall Positive %</div><div class="mood-kpi-val">' + overallRow.posPct + '%</div><div class="mood-kpi-sub" style="color:#004757">😀 ' + overallRow.very_happy + ' + 😊 ' + overallRow.happy + '</div></div>' +
      '<div class="mood-kpi-tile critical"><div class="mood-kpi-label">Critical Alert %</div><div class="mood-kpi-val">' + overallRow.critPct + '%</div><div class="mood-kpi-sub" style="color:#991B1B">☹️ ' + overallRow.very_sad + ' Very Sad</div></div>' +
      '</div>';

    if (role === "admin" && topUnit) {
      html += '<div class="mood-perf-strip">' +
        '<div><div style="font-size:10px;font-weight:900;color:#004757">TOP PERFORMING UNIT</div><div style="font-size:12.5px;font-weight:800">' + esc(topUnit.label) + ' • ' + topUnit.posPct + '% pos (n=' + topUnit.total + ')</div></div>' +
        (lowUnit ? '<div><div style="font-size:10px;font-weight:900;color:#991B1B">LOWEST PERFORMING UNIT</div><div style="font-size:12.5px;font-weight:800">' + esc(lowUnit.label) + ' • ' + lowUnit.posPct + '% pos (n=' + lowUnit.total + ')</div></div>' : '') +
        '</div>';
    }

    // Legend (clickable)
    html += '<div class="mood-legend-row">' + MOOD_META.map(function (m) {
      var active = moodDashState.selectedMood === m.key;
      return '<button type="button" class="mood-legend-pill" data-md-legend="' + esc(m.key) + '" style="background:' + (active ? m.color : m.tint) + ';color:' + (active ? "#fff" : m.text) + ';border-color:' + m.color + '">' +
        '<span class="mood-legend-dot" style="background:' + (active ? "#fff" : m.color) + '"></span>' + esc(m.emoji + " " + m.label) + '</button>';
    }).join("") + '</div>';

    if (moodDashState.tooltipText && moodDashState.selectedMood) {
      var activeMeta = MOOD_META.find(function (m) { return m.key === moodDashState.selectedMood; }) || MOOD_META[0];
      html += '<div class="mood-tooltip-bar" style="background:' + activeMeta.tint + ';color:' + activeMeta.text + ';border:1px solid ' + activeMeta.color + '">' +
        '<span>' + esc(moodDashState.tooltipText) + '</span>' +
        '<button type="button" class="mood-chip-btn" style="min-height:34px;padding:4px 10px" data-md-clear="1">Clear</button></div>';
    }

    // 100% Diverging Stacked Bar Chart
    html += '<div class="mood-chart-box">' +
      '<div class="row-between" style="margin-bottom:6px;flex-wrap:wrap;gap:6px"><strong style="font-size:12.5px">' + esc(role === "admin" ? "100% Diverging Sentiment by Unit (Sorted by Positivity)" : (activeDept + " — 100% Diverging Trend (" + tfObj.label + ")")) + '</strong><span style="font-size:10.5px;color:var(--muted)">Hover or click any segment to filter notes</span></div>' +
      '<div class="mood-chart-axis"><span style="color:#991B1B">← Negative (100%)</span><span style="font-family:monospace">0%</span><span style="color:#004757">Positive (100%) →</span></div>' +
      '<div class="mood-bars-scroll">';

    chartRows.forEach(function (row) {
      html += '<div class="mood-bar-row">' +
        '<div class="mood-bar-meta' + (row.pinned ? " pinned" : "") + '"><span>' + esc((row.pinned ? "★ " : "") + row.label) + '</span><span style="font-family:monospace;color:var(--muted)">' + row.posPct + '% pos • n=' + row.total + '</span></div>' +
        '<div class="mood-diverge-track">' +
        '  <div class="mood-half left">' +
             segHtml(row, "very_sad", "#B91C1C", "☹️ Very Sad", row.very_sad, row.pct.very_sad, row.pinned) +
             segHtml(row, "sad", "#D97706", "😕 Sad", row.sad, row.pct.sad, row.pinned) +
        '  </div>' +
        '  <div class="mood-center-axis"></div>' +
        '  <div class="mood-half right">' +
             segHtml(row, "happy", "#52B7B2", "😊 Happy", row.happy, row.pct.happy, row.pinned) +
             segHtml(row, "very_happy", "#005F73", "😀 Very Happy", row.very_happy, row.pct.very_happy, row.pinned) +
        '  </div>' +
        '</div></div>';
      if (row.pinned && chartRows.length > 1) {
        html += '<hr style="border:0;border-top:1px solid var(--border);margin:2px 0"/>';
      }
    });
    html += '</div></div>';

    // Mandatory Comment Feed & Search
    var hasFilter = Boolean(moodDashState.selectedMood || moodDashState.selectedUnitFromBar || q);
    var shownNotes = moodDashState.showAll ? filteredNotes : filteredNotes.slice(0, 12);
    html += '<div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--border)">' +
      '<div class="row-between"><strong style="font-size:13.5px;color:var(--brand)">Patient Feedback Notes (' + filteredNotes.length + ')</strong>' +
      (hasFilter ? '<button type="button" class="mood-chip-btn" style="min-height:34px;padding:4px 10px" data-md-clear="1">Clear Filter</button>' : '') + '</div>' +
      '<input id="moodDashSearchInput" class="mood-search-input" type="search" value="' + esc(moodDashState.search) + '" placeholder="Search comments, units, or mood..."/>';

    if (!shownNotes.length) {
      html += '<div style="padding:18px;text-align:center;color:var(--muted);border:1px dashed var(--border);border-radius:10px">No matching feedback comments. Try another search or clear the filter.</div>';
    } else {
      html += '<div class="mood-comment-list">';
      shownNotes.forEach(function (n) {
        var meta = MOOD_META.find(function (x) { return x.key === n.mood; }) || MOOD_META[0];
        var dtStr = new Date(n.ms).toLocaleString();
        html += '<div class="mood-comment-card" style="border-color:' + meta.color + '55">' +
          '<div class="mood-comment-top">' +
          '  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
          '    <span class="mood-badge" style="background:' + meta.tint + ';color:' + meta.text + '">' + esc(meta.emoji + " " + meta.label) + '</span>' +
          '    <strong style="font-size:12px;color:var(--brand)">' + esc(n.department) + '</strong>' +
          '  </div>' +
          '  <span style="font-size:10.5px;font-family:monospace;color:var(--muted)">' + esc(dtStr) + '</span>' +
          '</div>' +
          '<div style="font-size:13px;line-height:1.45">' + esc(n.comment) + '</div>' +
          '</div>';
      });
      html += '</div>';
      if (filteredNotes.length > 12) {
        html += '<button type="button" class="btn btn-outline btn-full" style="min-height:42px" data-md-show-all="1">' + (moodDashState.showAll ? "Show Fewer Notes" : ("Show All " + filteredNotes.length + " Feedback Notes")) + '</button>';
      }
    }
    html += '</div></div>';
    return html;
  }

  function renderKpiPerformanceNoteHtml(kpi, pMeta) {
    var ps = kpi.periodSummary;
    var total = ps.totalSignedIn;
    var req100 = total;
    var shortfall = Math.max(0, req100 - ps.less15);
    var achieved100 = total > 0 && ps.less15 >= req100;
    var activeDepts = (ps.deptPeriodKpis || []).filter(function (d) { return d.totalSignedIn > 0; });

    var topDept = activeDepts.length ? activeDepts.slice().sort(function (a, b) {
      if (b.slaOfTotal !== a.slaOfTotal) return b.slaOfTotal - a.slaOfTotal;
      if (a.avgWait !== b.avgWait) return a.avgWait - b.avgWait;
      return b.totalSignedIn - a.totalSignedIn;
    })[0] : null;
    var focusDept = activeDepts.length >= 2 ? activeDepts.slice().sort(function (a, b) {
      if (a.slaOfTotal !== b.slaOfTotal) return a.slaOfTotal - b.slaOfTotal;
      if (b.didNotSignOut !== a.didNotSignOut) return b.didNotSignOut - a.didNotSignOut;
      return b.avgWait - a.avgWait;
    })[0] : (activeDepts.length === 1 && activeDepts[0].less15 < activeDepts[0].totalSignedIn ? activeDepts[0] : null);

    var execNote = total === 0
      ? ("No patient visits have been recorded for the " + pMeta.label.toLowerCase() + " window (" + pMeta.retentionLabel + ") yet. As soon as patients sign in and sign out, this performance note will summarize wait times, 100% SLA (Service Level Agreement) target compliance, Mean Wait Time, and bottlenecks.")
      : ((achieved100
          ? ("The hospital MET its 100% <15-minute target waiting time (" + ps.less15 + " of " + total + " patients, 100%).")
          : ("The hospital is at " + ps.slaOfTotal + "% of total visits <15 min (" + ps.less15 + " of " + total + ") and needs " + shortfall + " more timely sign-outs to achieve the 100% target (" + req100 + "/" + total + ").")) +
        ((ps.less15 + ps.ge15) > 0
          ? (" Among completed timed visits, " + ps.less15 + " (<15m, " + ps.less15Pct + "%), " + ps.greater15 + " (>15m, " + ps.greater15Pct + "%), and " + ps.ge15 + " (≥15m, " + ps.ge15Pct + "%), with Mean Waiting Time = " + ps.avgWait.toFixed(1) + " minutes.")
          : " None of the recorded visits have completed timed sign-outs yet.") +
        (ps.didNotSignOut > 0
          ? (" " + ps.didNotSignOut + " patient" + (ps.didNotSignOut === 1 ? " has" : "s have") + " not signed out yet.")
          : " All signed-in patients have completed sign-out (0 pending)."));

    var periodsWithData = (kpi.allPeriodSummaries || []).filter(function (s) { return s.totalSignedIn > 0; });
    var trendNote = !periodsWithData.length
      ? "Multi-Period Trend (Daily → Yearly): Waiting for first recorded patient visit to build longitudinal trends and Mean Waiting Time indicators."
      : ("Multi-Period Trend — " + (kpi.allPeriodSummaries || []).map(function (s) {
          return s.label + ": " + s.totalSignedIn + " (" + (s.totalSignedIn > 0 ? (s.slaOfTotal + "% <15m, Mean " + s.avgWait.toFixed(1) + "m") : "—") + ")";
        }).join(" • "));

    var html = '<div style="padding:12px;border:1.2px solid var(--brand);border-radius:12px;margin-bottom:12px;background:var(--surface)">' +
      '<div class="row-between" style="margin-bottom:8px">' +
      '  <div><strong style="font-size:13.5px;color:var(--brand)">' + esc(pMeta.label) + ' Performance Note (100% Target)</strong>' +
      '  <div style="font-size:11px;color:var(--muted)">Automated narrative from live recorded hospital data</div></div>' +
      '  <span class="chip ' + (total === 0 ? "chip-sky" : (achieved100 ? "chip-emerald" : "chip-amber")) + '">' + (total === 0 ? "PENDING DATA" : (achieved100 ? "100% MET" : "ACTION NEEDED")) + '</span>' +
      '</div>' +
      '<div style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface-alt);margin-bottom:10px">' +
      '  <div style="font-size:12px;font-weight:800;margin-bottom:4px">Hospital Executive Summary (' + esc(pMeta.label) + ')</div>' +
      '  <div style="font-size:12px;line-height:1.45;margin-bottom:6px">' + esc(execNote) + '</div>' +
      '  <div style="border-top:1px solid var(--border);padding-top:6px;font-size:11px;color:var(--muted);line-height:1.4">' + esc(trendNote) + '</div>' +
      '</div>';

    if (topDept || focusDept) {
      html += '<div class="grid-2" style="margin-bottom:10px">';
      if (topDept) {
        html += '<div style="padding:9px;border:1px solid var(--emerald-border);border-radius:10px;background:var(--emerald-bg)">' +
          '<div style="font-size:10.5px;font-weight:800;color:var(--emerald-text)">TOP PERFORMER</div>' +
          '<div style="font-size:12.5px;font-weight:800">' + esc(topDept.dept.name) + '</div>' +
          '<div style="font-family:monospace;font-size:11px;color:var(--emerald-text)">' + topDept.slaOfTotal + '% &lt;15m • Mean ' + topDept.avgWait.toFixed(1) + 'm</div></div>';
      }
      if (focusDept) {
        html += '<div style="padding:9px;border:1px solid var(--coral-border);border-radius:10px;background:var(--coral-bg)">' +
          '<div style="font-size:10.5px;font-weight:800;color:var(--coral-text)">NEEDS ATTENTION</div>' +
          '<div style="font-size:12.5px;font-weight:800">' + esc(focusDept.dept.name) + '</div>' +
          '<div style="font-family:monospace;font-size:11px;color:var(--coral-text)">' + focusDept.slaOfTotal + '% &lt;15m • ≥15m: ' + focusDept.ge15 + ' • ' + focusDept.didNotSignOut + ' pending</div></div>';
      }
      html += '</div>';
    }

    if (ps.deptPeriodKpis && ps.deptPeriodKpis.length > 0) {
      html += '<div style="font-size:12px;font-weight:800;margin-bottom:6px">Department-by-Department Performance Notes (' + esc(pMeta.label) + ')</div>';
      ps.deptPeriodKpis.forEach(function (dk) {
        var dTot = dk.totalSignedIn;
        var dGap = Math.max(0, dTot - dk.less15);
        var bText, bBg, bCol, dNote;
        if (dTot === 0) {
          bText = "NO DATA"; bBg = "var(--surface-alt)"; bCol = "var(--muted)";
          dNote = "No patients signed in for " + dk.dept.name + " during this " + pMeta.label.toLowerCase() + " window.";
        } else if (dk.less15 >= dTot) {
          bText = "100% MET"; bBg = "var(--emerald-bg)"; bCol = "var(--emerald-text)";
          dNote = dTot + " signed in, " + dk.totalSignedOut + " out. 100% (" + dk.less15 + "/" + dTot + ") attended <15m, Mean Wait " + dk.avgWait.toFixed(1) + "m.";
        } else if (dk.slaOfTotal >= 60) {
          bText = "ON TRACK"; bBg = "var(--amber-bg)"; bCol = "var(--amber-text)";
          dNote = dTot + " signed in, " + dk.totalSignedOut + " out, " + dk.didNotSignOut + " pending. " + dk.slaOfTotal + "% <15m (≥15m: " + dk.ge15 + ", >15m: " + dk.greater15 + ", Mean " + dk.avgWait.toFixed(1) + "m). Needs " + dGap + " more <15m to reach 100%.";
        } else {
          bText = "NEEDS FOCUS"; bBg = "var(--coral-bg)"; bCol = "var(--coral-text)";
          dNote = dTot + " signed in, " + dk.totalSignedOut + " out, " + dk.didNotSignOut + " pending. " + dk.slaOfTotal + "% <15m (≥15m: " + dk.ge15 + ", >15m: " + dk.greater15 + ", Mean " + dk.avgWait.toFixed(1) + "m). Gap of " + dGap + " to reach 100% target.";
        }
        html += '<div style="padding:8px 10px;border:1px solid var(--border);border-radius:10px;background:var(--surface-alt);margin-bottom:6px">' +
          '<div class="row-between" style="margin-bottom:3px"><strong style="font-size:12px">' + esc(dk.dept.name) + '</strong>' +
          '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:6px;background:' + bBg + ';color:' + bCol + '">' + bText + '</span></div>' +
          '<div style="font-size:11.5px;color:var(--muted);line-height:1.4">' + esc(dNote) + '</div></div>';
      });
    }
    html += '</div>';
    return html;
  }

  function renderFullKpiAnalysisHtml(records, departments, selectedPeriodKey) {
    var pKey = selectedPeriodKey || "DAILY";
    var kpi = computeFullKpiAnalysis(records || [], departments || [], pKey);
    var pMeta = KPI_PERIODS.find(function (p) { return p.key === pKey; }) || KPI_PERIODS[0];
    var progressPct = Math.min(100, kpi.dailyPct);
    var maxDeptPts = Math.max(1, kpi.deptBreakdown.reduce(function (mx, d) { return Math.max(mx, d.totalToday); }, 1));

    var html = '<div class="card" style="border-color:var(--brand);background:var(--surface)">' +
      '<div class="row-between" style="margin-bottom:10px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">Full KPI Data Analysis (100% Target)</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">Date: ' + esc(kpi.today) + ' • All-Time Recorded: ' + kpi.allTimeTotal + ' • Daily, Multi-Period &amp; Mean Time KPIs</div></div>' +
      '  <span class="chip ' + (kpi.achieved100 ? "chip-emerald" : "chip-sky") + '">' + (kpi.totalDaily === 0 ? "LIVE KPI" : (kpi.achieved100 ? "100% SLA ✓" : (kpi.dailyPct + "% / 100%"))) + '</span>' +
      '</div>' +
      '<div class="grid-2" style="margin-bottom:12px">' +
      '  <div class="card" style="background:var(--surface-alt);padding:12px"><div style="font-size:11px;font-weight:800;color:var(--muted)">TOTAL DAILY ATTENDANCE</div>' +
      '    <div style="font-size:24px;font-weight:800;color:var(--brand)">' + kpi.totalDaily + ' <span style="font-size:13px;font-weight:700;color:var(--muted)">(' + kpi.completedDaily + ' out)</span></div>' +
      '    <div style="font-size:11px;color:var(--muted)">Pending: ' + kpi.pendingDaily + ' • In − Out: ' + kpi.signedInMinusSignedOut + '</div></div>' +
      '  <div class="card" style="background:var(--surface-alt);padding:12px"><div style="font-size:11px;font-weight:800;color:var(--muted)">DAILY MEAN WAIT TIME</div>' +
      '    <div style="font-size:24px;font-weight:800;color:var(--sky-text)">' + kpi.avgDaily.toFixed(1) + ' min</div>' +
      '    <div style="font-size:11px;color:var(--muted)">&lt;15m: ' + kpi.within15Daily + ' (' + kpi.pctWithin15 + '%) • &gt;15m: ' + kpi.over15Daily + ' (' + kpi.pctOver15 + '%) • ≥15m: ' + kpi.ge15Daily + ' (' + kpi.pctGe15 + '%)</div></div>' +
      '</div>';

    // Multi-Period Retention Selector + Metrics
    html += '<div style="padding:12px;border:1px solid var(--border);border-radius:12px;margin-bottom:12px;background:var(--surface-alt)">' +
      '<div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:4px">Departmental KPI Retention Dashboard (' + esc(pMeta.retentionLabel) + ')</div>' +
      '<div class="range-strip" style="padding:4px 0 10px">';
    KPI_PERIODS.forEach(function (p) {
      html += '<button type="button" class="range-chip ' + (p.key === pKey ? "active" : "") + '" data-kpi-period="' + p.key + '">' + esc(p.label) + '</button>';
    });
    var ps = kpi.periodSummary;
    html += '</div>' +
      '<div class="grid-3" style="margin-bottom:10px">' +
      '  <div style="padding:8px;background:var(--surface);border:1px solid var(--border);border-radius:10px"><div style="font-size:11px;color:var(--muted)">Total Signed-In</div><strong style="font-size:16px">' + ps.totalSignedIn + '</strong></div>' +
      '  <div style="padding:8px;background:var(--surface);border:1px solid var(--border);border-radius:10px"><div style="font-size:11px;color:var(--muted)">Total Signed-Out</div><strong style="font-size:16px;color:var(--emerald-text)">' + ps.totalSignedOut + '</strong></div>' +
      '  <div style="padding:8px;background:var(--surface);border:1px solid var(--border);border-radius:10px"><div style="font-size:11px;color:var(--muted)">Did Not Sign Out</div><strong style="font-size:16px;color:var(--amber-text)">' + ps.didNotSignOut + '</strong></div>' +
      '  <div style="padding:8px;background:var(--surface);border:1px solid var(--border);border-radius:10px"><div style="font-size:11px;color:var(--muted)">Below 15m (&lt; 15m)</div><strong style="font-size:16px;color:var(--emerald-text)">' + ps.less15 + ' (' + ps.less15Pct + '%)</strong></div>' +
      '  <div style="padding:8px;background:var(--surface);border:1px solid var(--border);border-radius:10px"><div style="font-size:11px;color:var(--muted)">Above 15m (&gt; 15m)</div><strong style="font-size:16px;color:#BE123C">' + ps.greater15 + ' (' + ps.greater15Pct + '%)</strong></div>' +
      '  <div style="padding:8px;background:var(--surface);border:1px solid var(--border);border-radius:10px"><div style="font-size:11px;color:var(--muted)">Greater/Equal 15m (≥ 15m)</div><strong style="font-size:16px;color:var(--amber-text)">' + ps.ge15 + ' (' + ps.ge15Pct + '%)</strong></div>' +
      '</div>' +
      '<div style="font-size:12px;font-weight:800;color:var(--brand);margin-bottom:8px">' + esc(pMeta.label) + ' Hospital Mean Wait Time — All Departments: ' + ps.avgWait.toFixed(1) + ' min</div>';

    if (ps.deptPeriodKpis.length > 0) {
      html += '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>Department</th><th>In</th><th>Out</th><th>No-Out</th><th>Exact Sign-In Time</th><th>Exact Signed-Out Time</th><th>&lt;15m</th><th>&gt;15m</th><th>≥15m</th><th>Mean Wait</th></tr></thead><tbody>';
      ps.deptPeriodKpis.forEach(function (dk) {
        html += '<tr><td><strong>' + esc(dk.dept.name) + '</strong></td>' +
          '<td>' + dk.totalSignedIn + '</td><td>' + dk.totalSignedOut + '</td><td>' + dk.didNotSignOut + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace;font-weight:700;color:var(--brand)">' + esc(dk.firstSignInMs ? fmtExactTime(dk.firstSignInMs) : "—") + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace;font-weight:700;color:var(--emerald-text)">' + esc(dk.lastSignOutMs ? fmtExactTime(dk.lastSignOutMs) : "—") + '</td>' +
          '<td style="color:var(--emerald-text);font-weight:700">' + dk.less15 + ' (' + dk.less15Pct + '%)</td>' +
          '<td style="color:#BE123C">' + dk.greater15 + ' (' + dk.greater15Pct + '%)</td>' +
          '<td>' + dk.ge15 + ' (' + dk.ge15Pct + '%)</td>' +
          '<td><strong>' + dk.avgWait.toFixed(1) + 'm</strong></td></tr>';
      });
      html += '</tbody></table></div>';
    }
    html += '</div>';

    // Wait-Time Histogram, Patient Feedback Histogram, Workflow Explanation, Pie Charts & Performance Note
    var periodRecsForCharts = (records || []).filter(function (r) { return isRecordInKpiPeriod(r, pKey, Date.now()); });
    html += renderWaitTimeHistogramHtml(periodRecsForCharts, pMeta.label + " Wait-Time Distribution Histogram", "6 wait-time bins • <15m SLA compliant vs >=15m delayed");
    html += renderFlowExplanationHtml();
    html += renderMoodFeedbackDashboardHtml(records, { role: "admin", title: "Patient Mood Feedback Dashboard (Hospital-Wide)" });
    html += renderKpiPieSectionHtml(ps, pMeta);
    html += renderKpiPerformanceNoteHtml(kpi, pMeta);

    // Daily 100% Target Achievement Summary
    var slaNote = kpi.totalDaily === 0
      ? "No daily patient attendance recorded yet for " + kpi.today + "."
      : kpi.achieved100
        ? "TARGET MET: " + kpi.within15Daily + " of " + kpi.totalDaily + " daily patients (100%) attended below 15 minutes."
        : "PROGRESS TO 100% TARGET: " + kpi.within15Daily + " of " + kpi.totalDaily + " daily patients (" + kpi.dailyPct + "%) attended <15 min. Need " + kpi.shortfall100 + " more to reach 100% (" + kpi.required100 + "/" + kpi.totalDaily + ").";
    html += '<div style="padding:12px;border:1px solid ' + (kpi.achieved100 ? "var(--emerald-border)" : "var(--amber-border)") + ';border-radius:12px;background:' + (kpi.achieved100 ? "var(--emerald-bg)" : "var(--amber-bg)") + ';margin-bottom:12px">' +
      '<div class="row-between" style="margin-bottom:6px"><strong style="font-size:13px;color:' + (kpi.achieved100 ? "var(--emerald-text)" : "var(--amber-text)") + '">Daily 15-Min SLA (Service Level Agreement) &amp; 100% Achievement Summary</strong>' +
      '<span class="chip ' + (kpi.achieved100 ? "chip-emerald" : "chip-amber") + '">' + (kpi.totalDaily === 0 ? "NO VISITS" : (kpi.achieved100 ? "100% ACHIEVED ✓" : (kpi.dailyPct + "% / 100%"))) + '</span></div>' +
      '<div style="font-size:12px;font-weight:600;margin-bottom:8px">' + esc(slaNote) + '</div>' +
      '<div class="page-progress"><div class="page-progress-fill" style="width:' + progressPct + '%"></div></div>' +
      '</div>';

    // Multi-Department SLA Bar Chart
    if (kpi.deptBreakdown.length > 0) {
      html += '<div style="padding:12px;border:1px solid var(--border);border-radius:12px">' +
        '<div class="row-between" style="margin-bottom:8px"><strong style="font-size:13px;color:var(--brand)">Multi-Department SLA (Service Level Agreement) Performance</strong><span style="font-size:11px;color:var(--emerald-text);font-weight:700">Target = 100% &lt;15m</span></div>';
      kpi.deptBreakdown.forEach(function (st) {
        var barW = Math.round((st.totalToday * 100) / maxDeptPts);
        html += '<div style="margin-bottom:8px"><div class="row-between" style="font-size:12px;margin-bottom:3px"><span><strong>' + esc(st.dept.name) + '</strong></span>' +
          '<span style="font-family:monospace">' + st.totalToday + ' pts • ' + st.within15Percent + '% &lt;15m • Mean ' + st.avgWait.toFixed(1) + 'm</span></div>' +
          '<div class="page-progress" style="margin-top:0;height:8px"><div class="page-progress-fill" style="width:' + (st.totalToday ? Math.max(4, Math.round((barW * st.within15Percent) / 100)) : 0) + '%"></div></div></div>';
      });
      html += '</div>';
    }

    html += '</div>';
    return html;
  }

  var PHARMACY_MOODS = [
    { key: "EXCEPTIONAL", emoji: "😀", title: "Very happy mood", cls: "fb-mood-very-happy", isPositive: true, bg: "#DCFCE7", border: "#16A34A", text: "#14532D", activeBg: "#15803D" },
    { key: "HAPPY", emoji: "😊", title: "Happy mood", cls: "fb-mood-happy", isPositive: true, bg: "#ECFCCB", border: "#84CC16", text: "#365314", activeBg: "#65A30D" },
    { key: "POOR_SERVICE", emoji: "😕", title: "Sad mood", cls: "fb-mood-sad", isPositive: false, bg: "#FCE7F3", border: "#EC4899", text: "#831843", activeBg: "#DB2777" },
    { key: "SAD", emoji: "☹️", title: "Very sad", cls: "fb-mood-very-sad", isPositive: false, bg: "#FEE2E2", border: "#991B1B", text: "#7F1D1D", activeBg: "#991B1B" }
  ];
  var POSITIVE_PHARMACY_REASONS = [
    { code: "(A)", label: "Pharmacist professionalism" },
    { code: "(B)", label: "Med counseling and advice" },
    { code: "(C)", label: "Prescribed medications availability" },
    { code: "(D)", label: "Prompt service" },
    { code: "(E)", label: "Courtesy of staff" },
    { code: "(F)", label: "Medication use explanation" }
  ];
  var IMPROVE_PHARMACY_REASONS = [
    { code: "(A)", label: "Waiting time for medication" },
    { code: "(B)", label: "Medication availability" },
    { code: "(C)", label: "Medication brand consistency" },
    { code: "(D)", label: "Better medication explanation" },
    { code: "(E)", label: "Improve queue management" },
    { code: "(F)", label: "Enhance staff responsiveness" }
  ];

  function getFeedbackFlowTarget(prefix) {
    if (prefix === "so" && state.modal && state.modal.type === "SIGN_OUT") return state.modal;
    return state.stageView || null;
  }

  function renderFeedbackBadges(selectedKey, selectedStars, feedbackComment, idPrefix) {
    var prefix = idPrefix || "fb";
    var target = getFeedbackFlowTarget(prefix) || {};
    var step = Number(target.feedbackStep || 0);
    var chosenReason = String(target.feedbackReason || "");
    var activeMood = PHARMACY_MOODS.find(function (m) { return m.key === selectedKey; }) || null;
    if (!activeMood && selectedKey === "SATISFIED") activeMood = PHARMACY_MOODS[0];
    if (!activeMood && selectedKey === "AVERAGE") activeMood = PHARMACY_MOODS[2];

    if (step === 1 && activeMood) {
      var reasons = activeMood.isPositive ? POSITIVE_PHARMACY_REASONS : IMPROVE_PHARMACY_REASONS;
      var headerText = activeMood.isPositive
        ? "WHAT STOOD OUT MOST ABOUT YOUR PHARMACY EXPERIENCE"
        : "WHAT SHOULD WE IMPROVE FIRST IN THE PHARMACY";
      var html1 = '<div class="fb-reason-header" style="background:' + activeMood.bg + ';border-color:' + activeMood.border + ';color:' + activeMood.text + '">' +
        '<span style="font-size:22px">' + esc(activeMood.emoji) + '</span><span>' + esc(headerText) + '</span></div>' +
        '<div class="fb-vertical-list">';
      reasons.forEach(function (item) {
        var full = item.code + " " + item.label;
        html1 += '<button type="button" class="fb-reason-btn" data-fb-prefix="' + esc(prefix) + '" data-fb-reason="' + esc(full) + '">' +
          '<span class="fb-reason-code" style="color:' + activeMood.text + '">' + esc(item.code) + '</span>' +
          '<span>' + esc(item.label) + '</span></button>';
      });
      html1 += '</div>' +
        '<button type="button" class="btn btn-outline btn-full" style="min-height:48px" data-fb-prefix="' + esc(prefix) + '" data-fb-step="0">← Back to Moods</button>';
      return html1;
    }

    if (step === 2 && activeMood) {
      var noteVal = String(target.feedbackDraftNote != null ? target.feedbackDraftNote : "");
      return '<div class="fb-reason-header" style="background:' + activeMood.bg + ';border-color:' + activeMood.border + ';color:' + activeMood.text + '">' +
        '<span style="font-size:20px">' + esc(activeMood.emoji) + '</span><span>' + esc(activeMood.title) + (chosenReason ? (' • ' + esc(chosenReason)) : '') + '</span></div>' +
        '<div style="margin:8px 0">' +
        '<label for="' + esc(prefix) + 'FeedbackComment" style="display:block;font-size:12px;font-weight:800;color:var(--brand);margin-bottom:4px">Feedback Note</label>' +
        '<textarea id="' + esc(prefix) + 'FeedbackComment" data-feedback-comment-pad="' + esc(prefix) + '" class="feedback-comment-pad" placeholder="Type your feedback note here...">' + esc(noteVal) + '</textarea>' +
        '</div>' +
        '<div class="row-wrap" style="gap:10px">' +
        '  <button type="button" class="btn btn-emerald" style="flex:1;min-height:50px;background:' + activeMood.activeBg + ';border-color:' + activeMood.activeBg + '" data-fb-prefix="' + esc(prefix) + '" data-fb-submit="1">SUBMIT</button>' +
        '  <button type="button" class="btn btn-outline" style="flex:1;min-height:50px" data-fb-prefix="' + esc(prefix) + '" data-fb-skip="1">Skip</button>' +
        '</div>' +
        '<button type="button" class="btn btn-outline btn-full" style="min-height:48px;margin-top:8px" data-fb-prefix="' + esc(prefix) + '" data-fb-step="1">← Back to Options</button>';
    }

    var savedBanner = target.feedbackSavedBanner
      ? ('<div class="chip chip-emerald" style="margin-bottom:8px;display:inline-flex">' + esc(target.feedbackSavedBanner) + '</div>')
      : (activeMood
          ? ('<div class="chip chip-emerald" style="margin-bottom:8px;display:inline-flex">Selected: ' + esc(activeMood.emoji + ' ' + activeMood.title + (chosenReason ? (' • ' + chosenReason) : '')) + '</div>')
          : '');
    var html0 = '<div style="font-size:14px;font-weight:900;color:var(--brand);margin-bottom:6px;letter-spacing:0.4px">HAPPY OR NOT</div>' +
      savedBanner +
      '<div class="fb-vertical-list">';
    PHARMACY_MOODS.forEach(function (m) {
      var isSel = selectedKey === m.key;
      html0 += '<button type="button" class="fb-mood-btn ' + m.cls + (isSel ? ' active' : '') + '" data-fb-prefix="' + esc(prefix) + '" data-fb-mood="' + esc(m.key) + '">' +
        '<span class="fb-mood-emoji">' + esc(m.emoji) + '</span>' +
        '<span class="fb-mood-label">' + esc(m.title) + '</span>' +
        (isSel ? '<span aria-hidden="true">✓</span>' : '') +
        '</button>';
    });
    html0 += '</div>';
    return html0;
  }

  function renderSignOutRevealHtml(rec, typedId) {
    if (!rec) return "";
    var clean = String(typedId || "").trim().toUpperCase();
    var target = String(rec.hospitalIdNumber || "").trim().toUpperCase();
    if (!clean) {
      return '<div style="font-size:12px;color:var(--muted);margin-bottom:12px">Patient Name and Phone Number stay hidden until you enter the exact ID Number.</div>';
    }
    if (clean === target) {
      var nowMsR = Date.now();
      return '<div class="reveal-card">' +
        '<div style="font-size:11px;font-weight:800;color:var(--emerald-text);margin-bottom:4px">✓ ID MATCHED • S/N #' + rec.serialNumber + ' • CONFIRM IDENTITY</div>' +
        '<div style="font-size:19px;font-weight:800;color:var(--text)">' + esc(rec.patientName) + '</div>' +
        '<div style="font-family:monospace;font-size:15px;font-weight:900;color:var(--brand);margin-top:4px">ID Number: ' + esc(rec.hospitalIdNumber) + '</div>' +
        '<div style="font-family:monospace;font-size:14px;font-weight:700;color:var(--text);margin-top:3px">Phone: ' + esc(rec.phoneNumber || "Not provided") + '</div>' +
        '<div style="font-size:12px;font-family:monospace;font-weight:700;color:var(--emerald-text);margin-top:4px">Signed In: ' + esc(rec.dateDisplay) + ' ' + esc(fmtExactTime(rec.signedInEpochMs)) + ' • Spent: <span data-live-wait-since="' + esc(rec.signedInEpochMs) + '">' + esc(fmtWaitDifference(rec.signedInEpochMs, null, nowMsR)) + '</span></div>' +
        '</div>';
    }
    if (target.indexOf(clean) !== 0) {
      return '<div class="error-card">Wrong ID Number</div>';
    }
    return '<div style="font-size:12px;color:var(--sky-text);font-weight:700;margin-bottom:12px">Keep typing exact ID Number…</div>';
  }

  function renderAwaitRevealHtml(pendingRows, typedId, selectedFeedback, selectedStars, feedbackComment) {
    var clean = String(typedId || "").trim().toUpperCase();
    if (!clean) {
      return '<div style="font-size:12px;color:var(--muted)">Type your exact Bold ID Number above to reveal Patient Name, Phone Number, and Feedback options.</div>';
    }
    var matched = pendingRows.find(function (r) {
      return String(r.hospitalIdNumber || "").trim().toUpperCase() === clean;
    });
    if (matched) {
      var nowMsAw = Date.now();
      var kpiAwMs = effectiveKpiStartEpochMs(matched) || matched.signedInEpochMs;
      var day1AwMs = Number(matched.originalSignedInEpochMs || matched.signedInEpochMs || kpiAwMs);
      var hasTwoClocksAw = Boolean(matched.recheckedInEpochMs && matched.originalSignedInEpochMs && Number(matched.recheckedInEpochMs) !== day1AwMs);
      return '<div class="reveal-card" style="margin-bottom:0">' +
        '<div style="font-size:11px;font-weight:800;color:var(--emerald-text);margin-bottom:4px">✓ ID MATCHED • S/N #' + matched.serialNumber + '</div>' +
        '<div style="font-size:19px;font-weight:800;color:var(--text)">' + esc(matched.patientName) + renderSentFromBadgeHtml(matched) + '</div>' +
        '<div style="font-family:monospace;font-size:14px;font-weight:700;color:var(--text);margin-top:4px">Phone: ' + esc(matched.phoneNumber || "Not provided") + '</div>' +
        '<div style="font-family:monospace;font-size:13px;font-weight:700;color:var(--text);margin-top:3px">Day: ' + esc(fmtDayName(matched.dateDisplay, matched.signedInEpochMs)) + ' • Date: ' + esc(matched.dateDisplay) + '</div>' +
        '<div style="font-size:12px;font-family:monospace;font-weight:700;color:var(--emerald-text);margin:6px 0 12px">' +
          (hasTwoClocksAw
            ? ('Today KPI Start: ' + esc(fmtExactTime(kpiAwMs)) + ' • Today: <span data-live-wait-since="' + esc(kpiAwMs) + '">' + esc(fmtWaitDifference(kpiAwMs, null, nowMsAw)) + '</span> • Day-1 Elapsed (' + esc(matched.originalDateDisplay || "") + '): <span data-live-wait-since="' + esc(day1AwMs) + '">' + esc(fmtWaitDifference(day1AwMs, null, nowMsAw)) + '</span>')
            : ('Exact Sign-In: ' + esc(fmtExactTime(kpiAwMs)) + ' • Spent: <span data-live-wait-since="' + esc(kpiAwMs) + '">' + esc(fmtWaitDifference(kpiAwMs, null, nowMsAw)) + '</span>')) +
          ' • Out Date: ' + esc(todayDisplay()) + '</div>' +
        '<div id="awaitFeedbackArea">' + renderFeedbackBadges(selectedFeedback || "", selectedStars || null, feedbackComment || "", "await") + '</div>' +
        '<div class="row-wrap" style="gap:8px;margin-top:10px">' +
        '  <button type="button" class="btn-row-edit" style="flex:1;min-height:48px" data-edit-saved-row="' + esc(matched.id) + '" aria-label="Edit/Update row S/N ' + matched.serialNumber + '">✎ Edit/Update</button>' +
        '  <button type="button" class="btn-row-cancel" style="flex:1;min-height:48px" data-cancel-saved-row="' + esc(matched.id) + '" aria-label="Delete row S/N ' + matched.serialNumber + '">🗑 Delete</button>' +
        '</div>' +
        '<button type="button" class="btn btn-emerald btn-full" style="margin-top:10px" data-await-signout="' + esc(matched.id) + '">Time Out</button>' +
        '</div>';
    }
    var prefixOk = pendingRows.some(function (r) {
      return String(r.hospitalIdNumber || "").trim().toUpperCase().indexOf(clean) === 0;
    });
    if (!prefixOk) {
      return '<div class="error-card" style="margin-bottom:0">Wrong ID Number</div>';
    }
    return '<div style="font-size:12px;color:var(--sky-text);font-weight:700">Keep typing exact ID Number…</div>';
  }

  function renderAuthScreen() {
    var adminProf = state.profiles.find(function (p) { return p.role === "ADMIN"; });
    var recProf = state.profiles.find(function (p) { return p.departmentId === "dept-records"; });
    var pharmProf = state.profiles.find(function (p) { return p.departmentId === "dept-pharmacy"; });
    var isAdminMode = state.authMode === "ADMIN";
    var prefillEmail = isAdminMode ? (adminProf ? adminProf.email : "") : (recProf ? recProf.email : "");
    var prefillPw = isAdminMode && adminProf && adminProf.isDefault ? adminProf.password : "";

    return '<div class="content-wrap" style="max-width:560px;padding-top:24px;padding-bottom:calc(36px + var(--sys-bottom-safe))">' +
      '<div class="card card-hero">' +
      '  <div class="row-wrap"><img src="' + esc(getAppLogoSrc()) + '" alt="MEDBUTRACK" style="width:52px;height:52px;border-radius:12px;object-fit:cover" />' +
      '  <div><div style="font-size:11px;font-weight:800;opacity:0.85">MEDBURY MEDICAL SERVICES • PWA + ANDROID</div>' +
      '  <h1 style="margin:2px 0 0;font-size:24px">MEDBUTRACK Sign In</h1></div></div>' +
      '  <p style="margin:12px 0 0;font-size:13px;color:#E2E8F0">Full-screen Hospital OPD Attendance, Pharmacy EMR &amp; Queue Monitoring across Desktop, Laptop, Tablet &amp; Phone.</p>' +
      '</div>' +
      '<div class="card">' +
      '  <div class="row-wrap" style="margin-bottom:12px">' +
      '    <button type="button" class="btn ' + (!isAdminMode ? "btn-primary" : "btn-outline") + '" style="flex:1" data-auth-mode="DEPARTMENT">Department Sign In</button>' +
      '    <button type="button" class="btn ' + (isAdminMode ? "btn-primary" : "btn-outline") + '" style="flex:1" data-auth-mode="ADMIN">Admin Shortcut</button>' +
      '  </div>' +
      '  <form id="loginForm">' +
      '    <div class="field"><label>Staff / Department Email</label><input type="email" id="loginEmail" value="' + esc(prefillEmail) + '" required placeholder="department@hospital.org" /></div>' +
      '    <div class="field"><label>Password</label><input type="password" id="loginPassword" value="' + esc(prefillPw) + '" required placeholder="Enter password" /></div>' +
      '    <button type="submit" class="btn btn-emerald btn-full">Sign In Full-Screen</button>' +
      '  </form>' +
      '  <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">' +
      '    <div style="font-size:12px;font-weight:800;color:var(--muted);margin-bottom:8px">Quick Desk Access (Synced Emails):</div>' +
      '    <div class="row-wrap">' +
      (adminProf ? '<button type="button" class="btn btn-soft" style="flex:1" data-quick-login="' + esc(adminProf.id) + '">Admin (' + esc(adminProf.email) + ')</button>' : '') +
      (recProf ? '<button type="button" class="btn btn-soft" style="flex:1" data-quick-login="' + esc(recProf.id) + '">Records (' + esc(recProf.email) + ')</button>' : '') +
      (pharmProf ? '<button type="button" class="btn btn-soft" style="flex:1" data-quick-login="' + esc(pharmProf.id) + '">Pharmacy (' + esc(pharmProf.email) + ')</button>' : '') +
      '    </div>' +
      '  </div>' +
      '</div>' +
      '<div class="card">' +
      '  <div class="row-wrap" style="align-items:center;gap:14px">' +
      '    ' + renderQrVisualHtml(getEffectiveWebAppUrl(), 260, true) +
      '    <div style="flex:1;min-width:180px">' +
      '      <div style="font-weight:800;font-size:14px;color:var(--brand)">Share App Link &amp; QR Code</div>' +
      '      <div style="font-size:11px;font-family:monospace;color:var(--muted);word-break:break-all;margin:4px 0 8px">' + esc(getEffectiveWebAppUrl()) + '</div>' +
      '      <div class="row-wrap" style="gap:6px">' +
      '        <button type="button" class="btn btn-primary" style="min-height:42px;padding:6px 12px" data-action="share-qr-link" data-qr-kind="WEB">📤 Share Link</button>' +
      '        <button type="button" class="btn btn-emerald" style="min-height:42px;padding:6px 12px" data-action="share-qr-image" data-qr-kind="WEB">🖼️ Share QR</button>' +
      '        <button type="button" class="btn btn-outline" style="min-height:42px;padding:6px 12px" data-action="copy-qr-url" data-qr-kind="WEB">📋 Copy</button>' +
      '        <button type="button" class="btn btn-soft" style="min-height:42px;padding:6px 12px" data-action="open-app-qr-share">QR &amp; Edit</button>' +
      '      </div>' +
      '    </div>' +
      '  </div>' +
      '  <div class="row-wrap" style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border)">' +
      '    <button type="button" class="btn btn-emerald" style="flex:1" data-action="install-pwa">' + (deferredInstallPrompt ? '1-Tap Install PWA' : 'Install App (PWA)') + '</button>' +
      '    <a class="btn btn-soft" href="' + esc(getEffectiveApkUrl()) + '" target="_blank" rel="noopener noreferrer">Android APK</a>' +
      '    <button type="button" class="btn btn-outline" data-action="toggle-fs">Full-Screen</button>' +
      '    <button type="button" class="btn btn-coral" data-action="exit-app">⏻ Exit</button>' +
      '  </div>' +
      '</div>' +
      '</div>';
  }

  function renderDepartmentsTab() {
    var depts = visibleDepartments();
    var dept = getActiveDept();
    var today = todayDisplay();
    if (!dept) {
      return '<div class="card">No department available yet.</div>';
    }
    var deptIdx = Math.max(0, depts.findIndex(function (d) { return d.id === dept.id; }));
    var metrics = computeDeptMetrics(dept.id, today);
    var pageState = metrics.pageState;
    var pageRecords = metrics.pageRows;
    var allDeptToday = metrics.todayRows;
    var awaiting = metrics.awaitingRows;
    var timedOut = metrics.timedOutRows;
    var nextSn = nextSerialForDept(dept.id, today, pageState.pageId);
    var pctUsed = Math.min(100, Math.round((metrics.pageRowCount * 100) / ROW_CAPACITY));

    var tag = isRecordsDept(dept)
      ? '<span class="chip chip-sky">RECORDS SOURCE</span>'
      : (isPharmacyDept(dept) ? '<span class="chip chip-emerald">PHARMACY EMR</span>' : '<span class="chip chip-sky">UNIT ' + (deptIdx + 1) + ' OF ' + depts.length + '</span>');

    var deptVoiceOn = isVoiceoverActiveForDept(dept.id);
    var html = '<div class="card card-hero">' +
      '<div class="row-between" style="flex-wrap:wrap;gap:8px"><div>' +
      '<div style="font-size:11px;font-weight:800;opacity:0.85">' + esc(state.hospital.name) + ' • ' + esc(today) + '</div>' +
      '<h2 style="margin:2px 0 0;font-size:22px">' + esc(dept.name) + '</h2>' +
      '<div style="font-size:12px;color:#E2E8F0;margin-top:3px">Page ' + pageState.activePage + ' of ' + pageState.totalPages + ' • Next S/N #' + nextSn + ' • ' + metrics.signedInCount + ' Today</div></div>' +
      '<div class="row-wrap" style="align-items:center;gap:8px">' +
      '<button type="button" class="pill-btn" data-open-share-page="DEPT" data-share-title="' + esc(dept.name + " Page") + '" style="min-height:48px;font-weight:800">📤 Share</button>' +
      '<button type="button" class="pill-btn" data-dept-voiceover="' + esc(dept.id) + '" aria-pressed="' + (deptVoiceOn ? "true" : "false") + '" style="min-height:48px;font-weight:800;background:' + (deptVoiceOn ? "#059669" : "#475569") + ';color:#fff;border-color:rgba(255,255,255,0.45)">' + (deptVoiceOn ? "🔊 Voice: ON" : "🔇 Voice: OFF") + '</button>' +
      tag + '</div></div>';

    if (depts.length > 1) {
      html += '<div class="row-wrap" style="margin-top:12px">' +
        '<button type="button" class="pill-btn" data-dept-prev="1">← Prev Dept</button>' +
        '<select id="deptHubSelect" style="flex:1;min-width:160px;min-height:48px;border-radius:10px;border:1px solid rgba(255,255,255,0.35);background:rgba(255,255,255,0.14);color:#fff;font-weight:700;padding:8px 10px">' +
        depts.map(function (d, i) {
          return '<option value="' + esc(d.id) + '" style="color:#0F172A"' + (d.id === dept.id ? ' selected' : '') + '>' + (i + 1) + '. ' + esc(d.name) + '</option>';
        }).join("") +
        '</select>' +
        '<button type="button" class="pill-btn" data-dept-next="1">Next Dept →</button>' +
        '</div>';
    }
    html += '</div>';
    html += renderMidnightBannerHtml();
    html += renderIncomingInviteBannerHtml();
    html += renderDailySummaryCardHtml(true);

    // Dark prism hologram card matching Android DepartmentSubPageButtonBar (Strictly TIME-IN, AWAITING-TIME-OUT, TIME-OUT)
    html += '<div class="hologram-card" style="margin-bottom:12px">' +
      '<div class="row-between" style="margin-bottom:10px;gap:8px;flex-wrap:wrap">' +
      '  <div><div class="holo-kicker">PATIENT ACTION BUTTONS</div>' +
      '  <div class="holo-sub">Tap any button to open full-screen patient page</div></div>' +
      '  ' + renderModePillButtonHtml(true) +
      '</div>' +
      '<div class="hologram-row" style="margin-top:0">' +
      '  <button type="button" class="holo-btn holo-in" data-open-stage="TIME_IN" data-dept-id="' + esc(dept.id) + '"><span>TIME-IN</span><span class="holo-count-pill">' + metrics.signedInCount + ' / ' + ROW_CAPACITY + '</span></button>' +
      '  <button type="button" class="holo-btn holo-await" data-open-stage="AWAITING" data-dept-id="' + esc(dept.id) + '"><span>AWAITING-TIME-OUT</span><span class="holo-count-pill">' + metrics.awaitingCount + '</span></button>' +
      '  <button type="button" class="holo-btn holo-out" data-open-stage="TIME_OUT" data-dept-id="' + esc(dept.id) + '"><span>TIME-OUT</span><span class="holo-count-pill">' + metrics.timedOutCount + '</span></button>' +
      '</div>' +
      '</div>';

    // Real clickable quick entry strip + Comprehensive Previous Days Awaiting Time-Out (Unpicked) Directory
    html += '<div class="quick-entry-strip" style="margin-bottom:12px">' +
      '<button type="button" class="btn btn-primary btn-full" data-open-signin="' + esc(dept.id) + '">+ PATIENT NAME &amp; ID (S/N #' + nextSn + ')</button>' +
      '<button type="button" class="btn btn-teal btn-full" data-open-stage="AWAITING" data-dept-id="' + esc(dept.id) + '">AWAITING (' + metrics.awaitingCount + ')</button>' +
      '<button type="button" class="btn btn-outline btn-full" style="border-color:#7E22CE;color:#6B21A8" data-open-stage="UNPICKED_MEDICATION" data-dept-id="' + esc(dept.id) + '">🕒 Prev Days Awaiting (' + metrics.prevDaysAwaitingCount + ' / ' + metrics.allPrevDaysAwaitingCount + ')</button>' +
      '</div>';

    // Sheet Page Pagination Card (500 rows per sheet page)
    html += '<div class="card">' +
      '<div class="row-between"><div><div style="font-weight:800;color:var(--brand)">Sheet Page ' + pageState.activePage + ' of ' + pageState.totalPages + '</div>' +
      '<div style="font-size:12px;color:var(--muted)">' + metrics.pageRowCount + ' / ' + ROW_CAPACITY + ' rows used on Page ' + pageState.activePage + ' • ' + metrics.signedInCount + ' signed in • ' + metrics.awaitingCount + ' awaiting • ' + metrics.timedOutCount + ' timed out</div></div>' +
      '<span class="sn-badge">S/N #' + nextSn + '</span></div>' +
      '<div class="page-progress"><div class="page-progress-fill" style="width:' + pctUsed + '%"></div></div>' +
      '<div class="row-wrap" style="margin-top:12px">' +
      '<button type="button" class="btn btn-outline" data-page-prev="' + esc(dept.id) + '"' + (pageState.activePage <= 1 ? ' disabled' : '') + '>← Prev Page</button>' +
      '<button type="button" class="btn btn-outline" data-page-next="' + esc(dept.id) + '"' + (pageState.activePage >= pageState.totalPages ? ' disabled' : '') + '>Next Page →</button>' +
      '<button type="button" class="btn btn-emerald" style="margin-left:auto" data-page-new="' + esc(dept.id) + '">+ NEW PAGE</button>' +
      '</div></div>';

    if (isPharmacyDept(dept)) {
      html += renderPharmacyTab();
    }

    if (depts.length > 1) {
      html += '<div class="card"><div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:8px">All Hospital Departments (' + depts.length + ') — Exact Phone Order</div>' +
        '<div class="row-wrap">';
      depts.forEach(function (d, idx) {
        var dMetrics = computeDeptMetrics(d.id, today);
        html += '<button type="button" class="btn ' + (d.id === dept.id ? "btn-primary" : "btn-outline") + '" style="min-height:48px;font-size:12px" data-dept-switch="' + esc(d.id) + '">' +
          (idx + 1) + '. ' + esc(d.name) + (dMetrics.awaitingCount ? ' (' + dMetrics.awaitingCount + ')' : '') + '</button>';
      });
      html += '</div></div>';
    }
    return html;
  }

  function renderPharmacyTab() {
    var pipe = getPharmacyPipeline();
    var sub = state.pharmacySubTab;
    var rows = sub === "AWAITING_CONSULT" ? pipe.awaitingConsult
      : sub === "ARRIVED" ? pipe.arrivedSignOut
      : sub === "HISTORY" ? pipe.history
      : pipe.allEmr;

    var html = '<div class="card card-hero">' +
      '<div class="row-between"><div><div style="font-size:11px;font-weight:800;opacity:0.85">HOSPITAL RECORDS → PHARMACY EMR → HISTORY</div>' +
      '<h2 style="margin:2px 0 0;font-size:20px">Pharmacy Live Queue &amp; Dispensing</h2></div>' +
      '<button type="button" class="btn btn-emerald" data-action="open-pharm-checkin">+ Sign In Arriving Patient (Name &amp; ID)</button></div>' +
      '</div>';

    html += '<div class="grid-3">' +
      '<button type="button" class="card" style="text-align:left;cursor:pointer;border-color:' + (sub === "AWAITING_CONSULT" ? "var(--brand)" : "var(--border)") + '" data-pharm-tab="AWAITING_CONSULT">' +
      '  <div style="font-size:12px;font-weight:800;color:var(--muted)">1. AWAITING CONSULTATION (RECORDS)</div>' +
      '  <div style="font-size:26px;font-weight:800;color:var(--brand)">' + pipe.awaitingConsult.length + '</div></button>' +
      '<button type="button" class="card" style="text-align:left;cursor:pointer;border-color:' + (sub === "ARRIVED" ? "var(--emerald)" : "var(--border)") + '" data-pharm-tab="ARRIVED">' +
      '  <div style="font-size:12px;font-weight:800;color:var(--muted)">2. ARRIVED / AWAITING SIGN-OUT</div>' +
      '  <div style="font-size:26px;font-weight:800;color:var(--emerald-text)">' + pipe.arrivedSignOut.length + '</div></button>' +
      '<button type="button" class="card" style="text-align:left;cursor:pointer;border-color:' + (sub === "HISTORY" ? "var(--teal)" : "var(--border)") + '" data-pharm-tab="HISTORY">' +
      '  <div style="font-size:12px;font-weight:800;color:var(--muted)">3. PHARMACY HISTORY</div>' +
      '  <div style="font-size:26px;font-weight:800;color:var(--text)">' + pipe.history.length + '</div></button>' +
      '</div>';

    html += '<div class="card"><div class="row-between" style="margin-bottom:10px">' +
      '<div style="font-weight:800">' + (sub === "AWAITING_CONSULT" ? "Incoming from Hospital Records" : sub === "ARRIVED" ? "At Pharmacy — Awaiting Sign-Out" : sub === "HISTORY" ? "Completed Dispensing History" : "All Pharmacy EMR Records") + '</div>' +
      '<button type="button" class="btn btn-outline" data-pharm-tab="ALL">All EMR (' + pipe.allEmr.length + ')</button></div>';

    if (rows.length === 0) {
      html += '<div style="padding:20px;text-align:center;color:var(--muted)">No patients in this stage yet.</div>';
    } else {
      html += renderTableSummaryStripHtml(rows, "Pharmacy") +
        '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>Serial</th><th>Patient Name</th><th>Hospital ID</th><th>Time In</th><th>Time Out</th><th>Status</th><th>Feedback</th><th>Action</th></tr></thead><tbody>';
      rows.forEach(function (r) {
        var actionBtn = sub === "AWAITING_CONSULT"
          ? '<button type="button" class="btn btn-emerald" style="min-height:40px;padding:6px 12px" data-pharm-arrive="' + esc(r.id) + '">Arrived Pharmacy</button>'
          : (r.status === "SIGNED_IN"
              ? '<button type="button" class="btn btn-primary" style="min-height:40px;padding:6px 12px" data-open-signout="' + esc(r.id) + '">Sign Out</button>'
              : '<span class="chip chip-emerald">Dispensed</span>');
        var hidePharmIdentity = sub === "ARRIVED" && r.status === "SIGNED_IN" && !isStaffMonitorMode();
        html += '<tr><td>#' + r.serialNumber + '</td>' +
          '<td>' + (hidePharmIdentity ? '<span class="hidden-mask">🔒 HIDDEN (VERIFY ID)</span>' : ('<strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r))) + '</td>' +
          '<td><span class="bold-hid-badge" style="font-size:13px;padding:4px 8px;cursor:default">' + esc(r.hospitalIdNumber) + '</span></td>' +
          '<td>' + esc(fmtTime(r.signedInEpochMs)) + '</td><td>' + esc(fmtTime(r.signedOutEpochMs)) + '</td>' +
          '<td><span class="chip ' + (r.status === "SIGNED_OUT" ? "chip-emerald" : "chip-amber") + '">' + esc(r.dispensingStatus || r.status) + '</span>' + renderMedicationCollectionBadgesHtml(r) + '</td>' +
          '<td>' + renderFeedbackDisplayHtml(r) + '</td><td>' + actionBtn + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    html += '</div>';
    return html;
  }

  function renderActionsTab() {
    var today = todayDisplay();
    var todayFeedbackRows = state.records.filter(function (r) {
      return (isSameDayRecord(r, today) && recordHasFeedback(r)) || isPreviousDayAwaitingFeedbackRecord(r, today);
    });
    var prevAwaitingFeedbackCount = todayFeedbackRows.filter(function (r) { return !isSameDayRecord(r, today); }).length;
    var activeDept = getActiveDept();
    var depts = visibleDepartments();
    var activeMetrics = activeDept ? computeDeptMetrics(activeDept.id, today) : null;
    var pageState = activeMetrics ? activeMetrics.pageState : { activePage: 1, totalPages: 1, pageId: "" };
    var primarySignedIn = activeMetrics ? activeMetrics.signedInCount : 0;
    var primaryAwaiting = activeMetrics ? activeMetrics.awaitingCount : 0;
    var primaryTimedOut = activeMetrics ? activeMetrics.timedOutCount : 0;
    var nextSn = activeDept ? nextSerialForDept(activeDept.id, today, pageState.pageId) : 1;
    var pipe = getPharmacyPipeline();

    var html = '<div class="card card-hero"><div class="row-between"><div>' +
      '<div style="font-size:11px;font-weight:800;opacity:0.85">' + esc(state.hospital.name) + ' • UNIFIED PHONE + PWA</div>' +
      '<h2 style="margin:2px 0 0;font-size:21px">Action Center</h2>' +
      '<div style="font-size:13px;color:#E2E8F0;margin-top:4px">Patient Queue, Serial Numbering, History Lock, Pharmacy EMR, Live Chat, Settings &amp; Auto-Updates</div></div>' +
      '<span class="chip chip-emerald">v' + esc(state.runningVersion) + '</span></div></div>';

    // Section 1 (TOP): Current Day Activity History
    html += renderMidnightBannerHtml();
    html += renderDailySummaryCardHtml(false);

    // Section 2: Patient Queue & Actions
    if (activeDept) {
      var prevDeptAwaiting = activeMetrics ? activeMetrics.prevDaysAwaitingCount : 0;
      var prevAllAwaiting = activeMetrics ? activeMetrics.allPrevDaysAwaitingCount : 0;
      html += '<div class="card"><div class="row-between" style="margin-bottom:8px;gap:8px;flex-wrap:wrap">' +
        '<div><h3 style="margin:0;color:var(--brand)">Patient Queue — ' + esc(activeDept.name) + '</h3>' +
        '<div style="font-size:12px;color:var(--muted)">Sheet Page ' + pageState.activePage + ' of ' + pageState.totalPages + ' • Next S/N #' + nextSn + '</div></div>' +
        '<div class="row-wrap" style="gap:6px;align-items:center">' +
        '  ' + renderModePillButtonHtml(true) +
        '  <span class="chip chip-emerald">' + esc(today) + '</span>' +
        '</div></div>' +
        '<div class="row-wrap" style="margin-bottom:10px;gap:8px">' +
        '  <button type="button" class="btn btn-primary" style="flex:2;min-width:220px" data-open-signin="' + esc(activeDept.id) + '">+ NEW PATIENT SIGN-IN (PATIENT NAME &amp; ID • S/N #' + nextSn + ')</button>' +
        '  <button type="button" class="btn btn-outline" style="flex:1;min-width:190px;border-color:#7E22CE;color:#6B21A8" data-open-stage="UNPICKED_MEDICATION" data-dept-id="' + esc(activeDept.id) + '">🕒 Prev Days Awaiting (' + prevDeptAwaiting + ' / ' + prevAllAwaiting + ')</button>' +
        '</div>' +
        '<div class="hologram-card">' +
        '<div class="hologram-row" style="margin-top:0">' +
        '  <button type="button" class="holo-btn holo-in" data-open-stage="TIME_IN" data-dept-id="' + esc(activeDept.id) + '"><span>TIME-IN</span><span class="holo-count-pill">' + primarySignedIn + ' / ' + ROW_CAPACITY + '</span></button>' +
        '  <button type="button" class="holo-btn holo-await" data-open-stage="AWAITING" data-dept-id="' + esc(activeDept.id) + '"><span>AWAITING-TIME-OUT</span><span class="holo-count-pill">' + primaryAwaiting + '</span></button>' +
        '  <button type="button" class="holo-btn holo-out" data-open-stage="TIME_OUT" data-dept-id="' + esc(activeDept.id) + '"><span>TIME-OUT</span><span class="holo-count-pill">' + primaryTimedOut + '</span></button>' +
        '</div></div>' +
        '</div>';
    }

    // Section 3: Department & Sheet Pages
    if (activeDept) {
      html += '<div class="card"><div class="row-between" style="margin-bottom:8px">' +
        '<h3 style="margin:0;color:var(--brand)">Department &amp; Sheet Pages</h3>' +
        '<span class="chip chip-sky">' + depts.length + ' Unit(s)</span></div>' +
        '<div class="row-wrap">' +
        (depts.length > 1 ? '<button type="button" class="btn btn-outline" data-dept-prev="1">← Prev Dept</button><button type="button" class="btn btn-outline" data-dept-next="1">Next Dept →</button>' : '') +
        '<button type="button" class="btn btn-soft" data-tab="DEPARTMENT_PAGE">Open Department Hub</button>' +
        '<button type="button" class="btn btn-emerald" data-page-new="' + esc(activeDept.id) + '">+ NEW PAGE</button>' +
        ((isAccidentEmergencyDept(activeDept) || (currentUser() && currentUser().role === "ADMIN")) && findPharmacyDeptPwa()
          ? '<button type="button" class="btn btn-primary" style="background:#0F766E" data-ae-pharmacy-chat="1">🚑 A&amp;E → Pharmacy Live Chat (Send Patient &amp; Rx)</button>'
          : '') +
        '<button type="button" class="btn btn-outline" data-tab="CHAT">Live Chat (' + state.chatMessages.length + ')</button>' +
        '</div></div>';
    }

    // Section 4: Daily Patient Feedback Monitor + Feedback Histogram (Current + Previous Day Awaiting)
    var fbMonitorSubtitle = prevAwaitingFeedbackCount > 0
      ? (todayFeedbackRows.length + ' total • ' + (todayFeedbackRows.length - prevAwaitingFeedbackCount) + ' today • ' + prevAwaitingFeedbackCount + ' prev day awaiting')
      : (todayFeedbackRows.length + ' today');
    html += '<div class="card"><div class="row-between" style="margin-bottom:10px;gap:8px;flex-wrap:wrap"><h3 style="margin:0;color:var(--brand)">HAPPY OR NOT — Daily Monitor (' + esc(fbMonitorSubtitle) + ')</h3></div>';
    html += renderMoodFeedbackDashboardHtml(todayFeedbackRows, { role: "department", currentDepartment: activeDept ? activeDept.name : "Pharmacy", title: "HAPPY OR NOT" });
    html += '<div class="grid-2" style="margin-top:10px">';
    PHARMACY_MOODS.forEach(function (m) {
      var cnt = todayFeedbackRows.filter(function (r) {
        if (m.key === "EXCEPTIONAL") return r.patientFeedback === "EXCEPTIONAL" || r.patientFeedback === "SATISFIED";
        if (m.key === "POOR_SERVICE") return r.patientFeedback === "POOR_SERVICE" || r.patientFeedback === "AVERAGE";
        return r.patientFeedback === m.key;
      }).length;
      html += '<div class="card" style="padding:12px;background:' + m.bg + ';border-color:' + m.border + '"><div style="font-size:14px;font-weight:800;color:' + m.text + '">' + esc(m.emoji + " " + m.title) + '</div>' +
        '<div style="font-size:22px;font-weight:800;color:' + m.text + ';margin-top:4px">' + cnt + '</div></div>';
    });
    html += '</div>';
    if (todayFeedbackRows.length > 0) {
      html += '<div style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px">' +
        '<div style="font-size:12px;font-weight:800;color:var(--brand);margin-bottom:8px">Recent Patient Feedback (Name, ID &amp; Rating)</div>' +
        '<div class="grid-2">';
      todayFeedbackRows.slice(0, 12).forEach(function (r) {
        var rDept = getDepartmentById(r.departmentId);
        var isPrevRow = !isSameDayRecord(r, today);
        html += '<div style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface-alt)">' +
          '<div class="row-between" style="gap:8px;flex-wrap:wrap">' +
          '<div><strong>' + esc(r.patientName) + '</strong>' + (isPrevRow ? ' <span class="chip chip-amber" style="font-size:10px">Prev Day Awaiting</span>' : '') + renderSentFromBadgeHtml(r) +
          '<div style="font-size:11px;font-weight:700;color:var(--brand)">S/N #' + r.serialNumber + ' • ID: ' + esc(r.hospitalIdNumber) + ' • ' + esc(rDept ? rDept.name : r.departmentId) + (isPrevRow ? (' • ' + esc(r.dateDisplay || '')) : '') + '</div></div>' +
          renderFeedbackDisplayHtml(r) +
          '</div></div>';
      });
      html += '</div></div>';
    }
    html += '</div>';
    html += renderDualChannelPrivacyCardHtml();

    // Section 5: Pharmacy EMR Pipeline preview inside Actions (mirrors phone flow)
    html += '<div class="card"><div class="row-between" style="margin-bottom:8px">' +
      '<h3 style="margin:0;color:var(--brand)">Pharmacy EMR Queue (' + pipe.badgeCount + ' active)</h3>' +
      '<button type="button" class="btn btn-emerald" data-action="open-pharm-checkin">+ Pharmacy Check-In</button></div>' +
      '<div class="row-wrap">' +
      '<span class="chip chip-sky">Awaiting Consult: ' + pipe.awaitingConsult.length + '</span>' +
      '<span class="chip chip-amber">Arrived Pharmacy: ' + pipe.arrivedSignOut.length + '</span>' +
      '<span class="chip chip-emerald">Dispensed History: ' + pipe.history.length + '</span>' +
      '</div></div>';

    // Section 6: Supabase Sync & Unified Device Settings
    html += '<div class="card">' +
      '  <div class="row-between" style="margin-bottom:6px"><h3 style="margin:0;color:var(--brand)">Supabase Cloud Sync Setup</h3>' +
      '  <span class="chip ' + (state.cloudSession && state.cloudSession.accessToken ? "chip-emerald" : "chip-amber") + '">' + (state.cloudSession && state.cloudSession.accessToken ? "● CLOUD LIVE" : "○ LOCAL ONLY") + '</span></div>' +
      '  <p style="margin:0 0 10px;font-size:12px;color:var(--muted)">Status: <strong id="syncStatusText">' + esc(state.syncStatus) + '</strong>' + (state.cloudSession && state.cloudSession.email ? (' • ' + esc(state.cloudSession.email)) : '') + '</p>' +
      '  <div class="field"><label>Supabase Project URL</label><input type="url" id="cfgSupabaseUrl" value="' + esc(state.supabaseUrl) + '" placeholder="https://your-project.supabase.co" /></div>' +
      '  <div class="field"><label>Supabase Anon Key</label><input type="text" id="cfgSupabaseKey" value="' + esc(state.supabaseAnonKey) + '" placeholder="eyJhbGci..." /></div>' +
      '  <div class="row-wrap"><button type="button" class="btn btn-emerald" style="flex:1" data-action="save-cloud-cfg">Save &amp; Sync Now</button>' +
      '  <button type="button" class="btn btn-soft" data-open-share-page="ALL" data-share-title="Actions Report">📤 Share &amp; Save (PDF/Word)</button></div>' +
      (currentUser() && currentUser().role === "ADMIN"
        ? (function () {
            var supLinks = getSupabaseDashboardLinksPwa();
            return '<div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">' +
              '<div style="font-size:11.5px;font-weight:800;color:var(--brand);margin-bottom:6px">Direct Entry to Supabase SQL &amp; Tables</div>' +
              '<div class="row-wrap">' +
              '  <a class="btn btn-outline" style="flex:1;text-decoration:none" href="' + esc(supLinks.sqlEditor) + '" target="_blank" rel="noopener noreferrer">🗄 Open SQL Editor</a>' +
              '  <a class="btn btn-outline" style="flex:1;text-decoration:none" href="' + esc(supLinks.tableEditor) + '" target="_blank" rel="noopener noreferrer">📊 Open SQL Tables</a>' +
              '</div></div>';
          })()
        : '') +
      '</div>';

    html += '<div class="card"><div class="row-between" style="margin-bottom:8px"><h3 style="margin:0;color:var(--brand)">Unified Device Settings &amp; Auto-Updates</h3>' +
      '<span class="chip chip-sky">v' + esc(state.runningVersion) + ' (Build ' + esc(state.runningVersionCode) + ')</span></div>' +
      '<div class="row-wrap">' +
      '<button type="button" class="btn btn-outline" data-action="toggle-clock">Clock: ' + (state.use24Hour ? "24H" : "12H") + '</button>' +
      '<button type="button" class="btn ' + (state.autoUpdateEnabled ? "btn-emerald" : "btn-outline") + '" data-action="toggle-auto-update">Auto-Update: ' + (state.autoUpdateEnabled ? "ON" : "OFF") + '</button>' +
      '<button type="button" class="btn btn-soft" data-action="check-updates">' + (state.updateInfo.checking ? "Checking…" : "Check for Updates") + '</button>' +
      '<button type="button" class="btn btn-outline" data-action="toggle-fs">Full-Screen</button>' +
      '<button type="button" class="btn btn-soft" data-tab="APP_INSTALL_SHARE">Install &amp; QR</button>' +
      '<button type="button" class="btn btn-primary" data-action="sync-now">Sync Cloud Now</button>' +
      '<button type="button" class="btn btn-coral" data-action="sign-out">Sign Out</button>' +
      '<button type="button" class="btn btn-coral" data-action="exit-app">⏻ Exit App</button>' +
      '</div></div>';

    // Section 7 (BOTTOM): All History & Secret Archive
    var archRecsCount = Array.isArray(state.archivedRecords) ? state.archivedRecords.length : 0;
    var hbStatus = state.historyBatchStatus;
    html += '<div class="card">' +
      '  <h3 style="margin:0 0 8px;color:var(--brand)">HISTORY (PRE-12:00 AM ONGOING) &amp; ARCHIVE</h3>' +
      '  <p style="margin:0 0 12px;font-size:13px;color:var(--muted)">Stores today\'s ongoing data before 12:00 AM, then transfers permanently into Password-Locked Archive (' + archRecsCount + ' archived). Default lock: <code>HIST@123</code>.</p>' +
      (state.historyUnlocked
        ? '<div class="row-wrap" style="gap:8px"><button type="button" class="btn btn-emerald" style="flex:1" data-action="save-history-before-midnight">💾 Save Before 12:00 AM</button><button type="button" class="btn btn-outline" data-action="lock-history">Lock History</button></div>'
        : '<div class="row-wrap"><input type="password" id="historyUnlockInput" placeholder="Enter History password" style="flex:1;min-height:48px;padding:10px;border:1px solid var(--border);border-radius:10px" />' +
          '<button type="button" class="btn btn-primary" data-action="unlock-history">Unlock History</button></div>') +
      (hbStatus && hbStatus.lastSavedAtMs ? ('<div style="font-size:11px;color:var(--emerald-text);font-weight:700;margin-top:6px">Last Pre-Midnight Save: ' + esc(fmtExactTime(hbStatus.lastSavedAtMs)) + ' (' + hbStatus.savedCount + ' records)</div>') : '') +
      (currentUser() && currentUser().role !== "PATIENT"
        ? '<button type="button" class="btn btn-outline btn-full" style="margin-top:10px;border-color:var(--brand);color:var(--brand)" data-open-archive="' + esc(currentUser().role === "ADMIN" ? "ALL" : (currentUser().departmentId || (activeDept && activeDept.id) || "")) + '">🔐 Open Secret ARCHIVE (' + archRecsCount + ' Permanent Records)</button>'
        : '') +
      '</div>';

    if (state.historyUnlocked) {
      var combinedKpiRecords = (state.records || []).concat(state.archivedRecords || []);
      html += renderFullKpiAnalysisHtml(combinedKpiRecords, state.departments, state.historyKpiPeriod || "DAILY") +
        renderHistoryTableCard("Unlocked Ongoing Pre-12:00 AM History (" + today + ")");
    }
    return html;
  }

  function renderTableSummaryStripHtml(rows, scopeLabel) {
    var list = Array.isArray(rows) ? rows : [];
    var total = list.length;
    var signedOut = 0, awaiting = 0, withFb = 0, within15 = 0;
    var waitSum = 0, waitCount = 0;
    list.forEach(function (r) {
      if (!r) return;
      var st = normalizeRecordStatus(r.status, r.signedOutEpochMs);
      if (st === "SIGNED_OUT") signedOut++; else awaiting++;
      if (recordHasFeedback(r)) withFb++;
      if (r.turnaroundMinutes != null && !isNaN(Number(r.turnaroundMinutes))) {
        var w = Number(r.turnaroundMinutes);
        waitSum += w; waitCount++;
        if (w < 15) within15++;
      }
    });
    var avg = waitCount ? (waitSum / waitCount).toFixed(1) + "m" : "0.0m";
    return '<div class="table-summary-strip">' +
      '<span class="table-summary-pill">Total ' + esc(scopeLabel || "Records") + ': ' + total + '</span>' +
      '<span class="table-summary-pill">Signed-In: ' + total + '</span>' +
      '<span class="table-summary-pill">Signed-Out: ' + signedOut + '</span>' +
      '<span class="table-summary-pill">Awaiting: ' + awaiting + '</span>' +
      '<span class="table-summary-pill">Feedback: ' + withFb + '</span>' +
      '<span class="table-summary-pill">&lt;15m SLA: ' + within15 + '/' + waitCount + '</span>' +
      '<span class="table-summary-pill">Avg Wait: ' + esc(avg) + '</span>' +
      '</div>';
  }

  function renderHistoryTableCard(heading) {
    var today = todayDisplay();
    // Show ALL completed actions from today's daily pages immediately (auto-saved before 12:00 AM transfer to Archive), newest first.
    var completedRows = state.records.filter(function (r) {
      return isSameDayRecord(r, today) && normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT";
    }).sort(function (a, b) {
      var timeDiff = Number(b.signedOutEpochMs || b.updatedAt || b.signedInEpochMs || 0) - Number(a.signedOutEpochMs || a.updatedAt || a.signedInEpochMs || 0);
      if (timeDiff !== 0) return timeDiff;
      return Number(b.serialNumber || 0) - Number(a.serialNumber || 0);
    });
    var archCount = Array.isArray(state.archivedRecords) ? state.archivedRecords.length : 0;
    var hb = state.historyBatchStatus;
    var deptMeanMap = {};
    var deptSlaMap = {};
    (state.departments || []).forEach(function (d) {
      var dDone = completedRows.filter(function (r) { return r.departmentId === d.id && r.turnaroundMinutes != null; });
      deptMeanMap[d.id] = dDone.length ? (dDone.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / dDone.length) : 0;
      var dLess15 = dDone.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
      deptSlaMap[d.id] = dDone.length ? Math.round((dLess15 * 100) / dDone.length) : 0;
    });
    var html = '<div class="card"><div class="row-between" style="margin-bottom:8px;gap:8px;flex-wrap:wrap">' +
      '<div><h3 style="margin:0;color:var(--brand)">' + esc(heading) + ' (' + completedRows.length + ' today)</h3>' +
      '<div style="font-size:11.5px;color:var(--muted)">Auto-saved immediately before 12:00 AM • ' + archCount + ' older record(s) stored permanently in Password-Locked Archive' + (hb && hb.lastSavedAtMs ? (' • Auto-saved ' + esc(fmtExactTime(hb.lastSavedAtMs))) : '') + '</div></div>' +
      '<div class="row-wrap" style="gap:6px">' +
      '  <button type="button" class="btn btn-emerald" style="min-height:48px" data-action="save-history-before-midnight">💾 Save Before 12:00 AM</button>' +
      '  <button type="button" class="btn btn-outline" style="min-height:48px;border-color:var(--brand);color:var(--brand)" data-open-archive="ALL">🔐 Open Archive (' + archCount + ')</button>' +
      '  <button type="button" class="btn btn-primary" style="min-height:48px" data-open-share-page="ALL" data-share-title="' + esc(heading) + '">📤 Share / Save (PDF • Word)</button>' +
      '</div></div>' +
      '<div class="excel-sheet-banner"><span>📊 Sheet: HISTORY_TODAY (' + esc(today) + ')</span><span>' + completedRows.length + ' Row(s) • 13 Columns • Newest First</span></div>' +
      renderTableSummaryStripHtml(completedRows, "History Today") +
      '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>S/N</th><th>Date</th><th>Department</th><th>Full Name</th><th>ID Number</th><th>Phone Number</th><th>Time In</th><th>Time Out</th><th>Wait Duration</th><th>Mean Wait Time</th><th>KPI Analysis Data</th><th>Status</th><th>Feedback</th></tr></thead><tbody>';
    if (completedRows.length === 0) {
      html += '<tr><td colspan="13" style="text-align:center;color:var(--muted);padding:18px;background:var(--surface)">No completed actions for today yet. Every daily page sign-out auto-saves here immediately before 12:00 AM archive rollover.</td></tr>';
    } else {
      completedRows.slice(0, historyDisplayLimit).forEach(function (r) {
        var rDept = getDepartmentById(r.departmentId);
        var meanVal = deptMeanMap[r.departmentId] || 0;
        var rowWait = r.turnaroundMinutes != null ? Number(r.turnaroundMinutes) : null;
        var deltaStr = rowWait != null ? ((rowWait - meanVal >= 0 ? "+" : "") + (rowWait - meanVal).toFixed(1) + "m") : "—";
        var kpiBadge = rowWait == null
          ? '<span class="chip chip-sky">Pending</span>'
          : rowWait < 15
            ? '<span class="chip chip-emerald">&lt;15m SLA ✓</span>'
            : (rowWait === 15 ? '<span class="chip chip-amber">≥15m Exact</span>' : '<span class="chip chip-coral">&gt;15m / ≥15m</span>');
        var slaPct = deptSlaMap[r.departmentId] || 0;
        var kpiInTime = effectiveKpiStartEpochMs(r) || r.signedInEpochMs;
        html += '<tr><td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
          '<td style="white-space:nowrap;font-family:monospace">' + esc(r.dateDisplay || today) + '</td>' +
          '<td style="white-space:nowrap"><strong>' + esc(rDept ? rDept.name : r.departmentId) + '</strong></td>' +
          '<td><strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r) + '</td>' +
          '<td><span class="bold-id-cell">' + esc(r.hospitalIdNumber) + '</span></td>' +
          '<td><span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span></td>' +
          '<td style="white-space:nowrap;font-family:monospace">' + esc(fmtExactTime(kpiInTime)) + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace;font-weight:800;color:var(--emerald-text)">' + esc(fmtExactTime(r.signedOutEpochMs)) + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace;font-weight:700">' + esc(fmtWaitDifference(kpiInTime, r.signedOutEpochMs)) + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace"><strong>' + meanVal.toFixed(1) + 'm</strong><div style="font-size:10px;color:var(--muted)">Δ ' + deltaStr + '</div></td>' +
          '<td style="white-space:nowrap">' + kpiBadge + '<div style="font-size:10px;color:var(--muted);margin-top:2px">Dept &lt;15m: ' + slaPct + '%</div>' + renderMedicationCollectionBadgesHtml(r) + '</td>' +
          '<td style="white-space:nowrap"><span class="chip chip-emerald">Completed</span></td>' +
          '<td>' + renderFeedbackDisplayHtml(r) + '</td></tr>';
      });
    }
    html += '</tbody></table></div>' +
      (completedRows.length > historyDisplayLimit
        ? ('<button type="button" class="btn btn-outline" style="width:100%;margin-top:10px" data-action="load-more-history">Load More History (' + Math.min(historyDisplayLimit, completedRows.length) + ' of ' + completedRows.length + ' shown)</button>')
        : '') +
      '</div>';
    return html;
  }

  function computeMonitorScopeMetrics(records) {
    var list = records || [];
    var completed = list.filter(function (r) { return r.status === "SIGNED_OUT" && r.turnaroundMinutes != null; });
    var below15 = completed.filter(function (r) { return Number(r.turnaroundMinutes || 0) < 15; }).length;
    var above15 = completed.filter(function (r) { return Number(r.turnaroundMinutes || 0) > 15; }).length;
    var ge15 = completed.filter(function (r) { return Number(r.turnaroundMinutes || 0) >= 15; }).length;
    var meanWait = completed.length
      ? completed.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / completed.length
      : 0;
    var sla100Pct = list.length ? Math.round((below15 * 100) / list.length) : 0;
    return {
      total: list.length,
      completed: completed.length,
      pending: Math.max(0, list.length - completed.length),
      below15: below15,
      above15: above15,
      ge15: ge15,
      meanWait: meanWait,
      sla100Pct: sla100Pct,
      achieved100: list.length > 0 && below15 >= list.length
    };
  }

  function startPatientLiveChatPwa(rec, targetDeptId, customNote, rxInfo) {
    if (!rec) return;
    var cu = currentUser();
    if (!cu || cu.role === "PATIENT") return;
    var myDept = cu.departmentId ? getDepartmentById(cu.departmentId) : null;
    var channelId = targetDeptId === "all-departments"
      ? "all-departments"
      : ((!myDept || cu.role === "ADMIN" || myDept.id === targetDeptId) ? targetDeptId : directChannelIdPwa(myDept.id, targetDeptId));
    var srcDept = getDepartmentById(rec.departmentId);
    var srcDeptName = srcDept ? srcDept.name : (rec.sourceDeptName || (myDept ? myDept.name : (rec.departmentId || "Department")));
    var targetDept = targetDeptId === "all-departments" ? null : getDepartmentById(targetDeptId);
    var targetDeptName = targetDeptId === "all-departments" ? "All Departments" : (targetDept ? targetDept.name : "Department");
    var isTargetPharm = isPharmacyDept(targetDept);
    var isFromAe = isAccidentEmergencyDept(myDept) || isAccidentEmergencyDept(srcDept) ||
      String(srcDeptName).toUpperCase().indexOf("ACCIDENT") !== -1 ||
      String(srcDeptName).toUpperCase().indexOf("EMERGENCY") !== -1;
    var rx = rxInfo || {};
    var cleanPrescribed = String(rx.prescribed || "").trim();
    var cleanGiven = String(rx.givenQty || "").trim();
    var cleanNotGiven = String(rx.notGivenQty || "").trim();
    var hasRxPayload = Boolean(cleanPrescribed || cleanGiven || cleanNotGiven);
    var isPharmDispatch = isTargetPharm && (isFromAe || hasRxPayload);

    var inStr = rec.exactInOverride || fmtExactTime(rec.signedInEpochMs);
    var outStr = rec.exactOutOverride || (rec.signedOutEpochMs ? fmtExactTime(rec.signedOutEpochMs) : "Awaiting Sign-Out");
    var waitDiffStr = rec.waitDiffOverride || fmtWaitDifference(rec.signedInEpochMs, rec.signedOutEpochMs, Date.now());
    var phoneStr = rec.phoneNumber || "Not Provided";
    var cleanNote = String(customNote || "").trim();

    var header = isPharmDispatch
      ? (isFromAe ? "[A&E → PHARMACY MEDICATION DISPATCH]\n" : "[PHARMACY MEDICATION DISPATCH]\n")
      : "[PATIENT MONITOR FOLLOW-UP]\n";
    var rxBlock = isPharmDispatch
      ? ("\nPrescribed Medications: " + (cleanPrescribed || "See attached note / prescription") +
         "\nQuantity Already Given: " + (cleanGiven || "None given yet") +
         "\nQuantity NOT Given (Pharmacy to Dispense): " + (cleanNotGiven || "Pending verification"))
      : "";
    var msgText = header +
      "Patient: " + rec.patientName + " | ID: " + rec.hospitalIdNumber + " | Phone: " + phoneStr + "\n" +
      "From Dept: " + srcDeptName + " | Time-In: " + inStr + " | Time-Out: " + outStr + " | Wait Diff: " + waitDiffStr +
      rxBlock +
      (cleanNote ? ("\nNote: " + cleanNote) : "");

    if (!Array.isArray(state.pendingChatDispatches)) state.pendingChatDispatches = [];
    if (targetDeptId !== "all-departments" && resolveLocalDeptId(targetDeptId) !== resolveLocalDeptId(srcDept ? srcDept.id : "")) {
      state.pendingChatDispatches.push({
        id: uid("disp"),
        patientName: rec.patientName,
        hospitalIdNumber: rec.hospitalIdNumber,
        phoneNumber: rec.phoneNumber || "",
        referringDepartmentName: srcDeptName,
        targetDeptId: targetDeptId,
        createdAtMs: Date.now()
      });
      if (state.pendingChatDispatches.length > 100) {
        state.pendingChatDispatches = state.pendingChatDispatches.slice(-100);
      }
    }

    var newChatMsg = {
      id: uid("msg"),
      channelId: channelId,
      senderId: cu.id || "",
      senderName: cu.fullName || "Admin / Customer Care",
      senderRole: cu.role || "ADMIN",
      deptName: cu.role === "ADMIN" ? "ADMIN / CUSTOMER CARE" : (myDept ? myDept.name : "Hospital"),
      text: msgText,
      sentAt: Date.now()
    };
    state.chatMessages.push(newChatMsg);
    if (state.chatMessages.length > 250) state.chatMessages = state.chatMessages.slice(-250);
    state.selectedChatChannelId = channelId;
    state.activeTab = "CHAT";
    state.modal = null;

    var chatRowPayload = {
      id: newChatMsg.id,
      hospital_id: getCloudHospitalUuid(),
      channel_id: newChatMsg.channelId,
      sender_user_id: newChatMsg.senderId || "staff",
      sender_name: newChatMsg.senderName,
      sender_role: newChatMsg.senderRole,
      sender_department_name: newChatMsg.deptName,
      message_text: newChatMsg.text,
      sent_at_epoch_ms: newChatMsg.sentAt
    };
    enqueueOfflineMutation("chat_messages", "UPSERT", newChatMsg.id, chatRowPayload);
    saveState();
    render();
    emitLiveActivity(
      "CHAT",
      "SENT",
      isPharmDispatch ? "AE_PHARMACY_RX_DISPATCH" : "PATIENT_MONITOR",
      targetDeptId === "all-departments" ? "" : targetDeptId,
      "",
      0,
      (isPharmDispatch ? "Medication dispatch sent for " : "Patient follow-up chat started for ") + rec.patientName + " -> " + targetDeptName,
      "chat_messages",
      newChatMsg.id
    );
    if (targetDeptId !== "all-departments") {
      var invitePreview = isPharmDispatch
        ? ("Rx Pickup: " + rec.patientName + " (" + rec.hospitalIdNumber + ")" + (cleanNotGiven ? (" — Not Given: " + cleanNotGiven) : ""))
        : ("Follow-up for " + rec.patientName + " (" + rec.hospitalIdNumber + ")");
      sendChatInvitationPwa(targetDeptId, invitePreview);
    }
    if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
      var cleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
      fetch(cleanUrl + "/rest/v1/chat_messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": state.supabaseAnonKey.trim(),
          "Authorization": "Bearer " + state.cloudSession.accessToken
        },
        body: JSON.stringify(chatRowPayload)
      }).then(function (res) {
        if (res && res.ok) clearOfflineQueueForEntityIds("chat_messages", [newChatMsg.id]);
      }).catch(function () {});
    }
    showToast((isPharmDispatch ? "Sent medication dispatch to " : "Live chat commenced with ") + targetDeptName + " for " + rec.patientName + ".");
    setTimeout(function () {
      var threadEl = document.getElementById("chatThread");
      if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
      var msgBox = document.getElementById("chatMessageInput");
      if (msgBox) safeFocusNoScroll(msgBox);
    }, 60);
  }

  function renderChatTab() {
    var user = currentUser();
    var nowMs = Date.now();
    var myDept = user && user.departmentId ? getDepartmentById(user.departmentId) : null;
    if (!monitorDeptFilter || (monitorDeptFilter !== "all-departments" && !getDepartmentById(monitorDeptFilter))) {
      monitorDeptFilter = "all-departments";
    }
    var activeMonitorDept = monitorDeptFilter === "all-departments" ? null : getDepartmentById(monitorDeptFilter);
    var deptScopedRecs = (monitorDeptFilter === "all-departments"
      ? state.records.slice()
      : state.records.filter(function (r) { return r.departmentId === monitorDeptFilter; })
    ).sort(function (a, b) { return Number(b.signedInEpochMs || 0) - Number(a.signedInEpochMs || 0); });

    var mq = String(monitorSearchQuery || "").trim().toLowerCase();
    var visibleMonitorRecs = deptScopedRecs.filter(function (r) {
      if (!mq) return true;
      var rd = getDepartmentById(r.departmentId);
      return String(r.patientName || "").toLowerCase().indexOf(mq) !== -1 ||
        String(r.hospitalIdNumber || "").toLowerCase().indexOf(mq) !== -1 ||
        String(r.phoneNumber || "").toLowerCase().indexOf(mq) !== -1 ||
        String((rd && rd.name) || "").toLowerCase().indexOf(mq) !== -1;
    });
    var scopeM = computeMonitorScopeMetrics(deptScopedRecs);

    var activeCh = state.selectedChatChannelId || "all-departments";
    var chTitle = activeCh === "all-departments" ? "All Departments Broadcast"
      : (activeCh.indexOf("dm::") === 0 ? "Two-Way Direct Chat"
      : ((getDepartmentById(activeCh) && getDepartmentById(activeCh).name) || "Department Channel"));
    var pharmDept = state.departments.find(isPharmacyDept);
    var recDept = state.departments.find(isRecordsDept);
    var filteredMsgs = state.chatMessages.filter(function (msg) {
      var mCh = msg.channelId || "all-departments";
      return activeCh === "all-departments" ? mCh === "all-departments" : (mCh === activeCh || mCh === "all-departments");
    });

    var html = renderIncomingInviteBannerHtml();

    // 1. Rearranged Hero Header: ADMIN/CUSTOMER CARE MONITORING DASHBOARD + Live Time Flow
    html += '<div class="card card-hero monitor-hero">' +
      '<div class="row-between" style="align-items:flex-start">' +
      '  <div>' +
      '    <div style="font-size:11px;font-weight:800;letter-spacing:0.6px;color:#A7F3D0">REAL-TIME PATIENT ANALYTICS &amp; INTER-DEPT DISPATCH</div>' +
      '    <h2 style="margin:2px 0 4px;font-size:19px;font-weight:900;letter-spacing:0.3px">ADMIN/CUSTOMER CARE MONITORING DASHBOARD</h2>' +
      '    <div class="live-flow-pill"><span class="live-flow-dot"></span><span>LIVE TIME FLOW: <strong id="monitorLiveDateTime">' + esc(fmtLiveDate() + " • " + fmtLiveClock()) + '</strong></span></div>' +
      '  </div>' +
      '  <div class="row-wrap" style="gap:6px">' +
      '    <button type="button" class="wa-quick-chip" data-open-share-page="ALL" data-share-title="Admin Customer Care Monitoring Dashboard">📤 Share Page</button>' +
      '    <button type="button" class="wa-quick-chip" data-action="refresh-chat">↻ Sync</button>' +
      '  </div>' +
      '</div></div>';

    // 2. Attendance Analytic Summary (100% Target, <15m, >15m, >=15m, Mean Waiting Time)
    html += '<div class="card" style="border-color:var(--brand)">' +
      '<div class="row-between" style="margin-bottom:10px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">Attendance Analytic Dashboard — ' + esc(activeMonitorDept ? activeMonitorDept.name : "All Departments") + '</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">100% Waiting Time Target (&lt; 15 min) • Exact Signed-In/Out &amp; Time Difference</div></div>' +
      '  <span class="chip ' + (scopeM.achieved100 ? "chip-emerald" : "chip-amber") + '">' + (scopeM.total === 0 ? "0% / 100%" : (scopeM.sla100Pct + "% / 100%")) + '</span>' +
      '</div>' +
      '<div class="page-progress" style="margin-bottom:12px"><div class="page-progress-fill" style="width:' + Math.min(100, scopeM.sla100Pct) + '%"></div></div>' +
      '<div class="monitor-kpi-grid">' +
      '  <div class="monitor-stat-tile"><div class="monitor-stat-label">TOTAL SIGNED IN</div><div class="monitor-stat-val" style="color:var(--brand)">' + scopeM.total + '</div><div class="monitor-stat-sub">' + scopeM.pending + ' awaiting out</div></div>' +
      '  <div class="monitor-stat-tile emerald"><div class="monitor-stat-label">BELOW 15 MIN (&lt; 15m)</div><div class="monitor-stat-val">' + scopeM.below15 + '</div><div class="monitor-stat-sub">100% Target bucket</div></div>' +
      '  <div class="monitor-stat-tile coral"><div class="monitor-stat-label">ABOVE 15 MIN (&gt; 15m)</div><div class="monitor-stat-val">' + scopeM.above15 + '</div><div class="monitor-stat-sub">Delayed visits</div></div>' +
      '  <div class="monitor-stat-tile amber"><div class="monitor-stat-label">GREATER / EQUAL (≥ 15m)</div><div class="monitor-stat-val">' + scopeM.ge15 + '</div><div class="monitor-stat-sub">Threshold breaches</div></div>' +
      '  <div class="monitor-stat-tile sky"><div class="monitor-stat-label">MEAN WAITING TIME</div><div class="monitor-stat-val">' + scopeM.meanWait.toFixed(1) + 'm</div><div class="monitor-stat-sub">Completed avg</div></div>' +
      '</div></div>';

    // 3. KPI Wait-Time Histogram, Workflow Explanation & Patient Feedback Histogram
    html += renderWaitTimeHistogramHtml(
      deptScopedRecs,
      "KPI Wait-Time Histogram — " + (activeMonitorDept ? activeMonitorDept.name : "All Departments"),
      "6 wait-time bins • Vertical dashed line marks 15-min SLA cutoff"
    );
    html += renderFlowExplanationHtml();
    html += renderMoodFeedbackDashboardHtml(deptScopedRecs, {
      role: activeMonitorDept ? "department" : "admin",
      currentDepartment: activeMonitorDept ? activeMonitorDept.name : "Pharmacy",
      title: "Patient Mood Feedback Dashboard — " + (activeMonitorDept ? activeMonitorDept.name : "All Departments")
    });

    // 4. Clickable Department Buttons -> Opens Each Patient's Info on All Metrics
    html += '<div class="card">' +
      '<div class="row-between" style="margin-bottom:8px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">Departments — Click Any Department Button to View Patients</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">Click a Patient Name below to commence a Live Chat with any department</div></div>' +
      '  <span class="chip chip-sky">' + visibleMonitorRecs.length + ' patient(s)</span>' +
      '</div>' +
      '<div class="monitor-dept-grid">' +
      '  <button type="button" class="monitor-dept-btn ' + (monitorDeptFilter === "all-departments" ? "active" : "") + '" data-monitor-dept="all-departments">' +
      '    <strong>ALL DEPARTMENTS</strong><span>' + state.records.length + ' pts • Mean ' + computeMonitorScopeMetrics(state.records).meanWait.toFixed(1) + 'm</span>' +
      '  </button>' +
      state.departments.map(function (d) {
        var dRows = state.records.filter(function (r) { return r.departmentId === d.id; });
        var dm = computeMonitorScopeMetrics(dRows);
        return '<button type="button" class="monitor-dept-btn ' + (monitorDeptFilter === d.id ? "active" : "") + '" data-monitor-dept="' + esc(d.id) + '">' +
          '<strong>' + esc(d.name) + '</strong>' +
          '<span>' + dm.total + ' pts • &lt;15m: ' + dm.below15 + ' • ≥15m: ' + dm.ge15 + ' • Mean ' + dm.meanWait.toFixed(1) + 'm</span>' +
          '</button>';
      }).join("") +
      '</div>' +
      '<div class="field" style="margin:10px 0"><input type="text" id="monitorSearchInput" value="' + esc(monitorSearchQuery) + '" placeholder="Filter by Patient Name, ID Number, or Phone Number..." /></div>' +
      '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr>' +
      '<th>S/N</th><th>DEPARTMENT</th><th>PATIENT NAME (Click to Live Chat)</th><th>ID NUMBER</th><th>PHONE NUMBER</th><th>SIGNED IN</th><th>SIGNED OUT</th><th>TIME DIFF (Actual Wait)</th><th>STATUS</th>' +
      '</tr></thead><tbody>';

    if (!visibleMonitorRecs.length) {
      html += '<tr><td colspan="9" style="text-align:center;color:var(--muted);padding:18px">No patient attendance records in this department filter yet.</td></tr>';
    } else {
      visibleMonitorRecs.slice(0, monitorDisplayLimit).forEach(function (r) {
        var rDept = getDepartmentById(r.departmentId);
        var kpiInMs = effectiveKpiStartEpochMs(r) || r.signedInEpochMs;
        var inStr = fmtExactTime(kpiInMs);
        var isOut = r.status === "SIGNED_OUT" && r.signedOutEpochMs;
        var outStr = isOut ? fmtExactTime(r.signedOutEpochMs) : "Awaiting Sign-Out";
        var diffStr = fmtWaitDifference(kpiInMs, r.signedOutEpochMs, nowMs);
        var tMin = r.turnaroundMinutes != null ? Number(r.turnaroundMinutes) : null;
        var statusChip = !isOut || tMin == null
          ? '<span class="chip chip-sky">AWAITING</span>'
          : (tMin < 15
              ? '<span class="chip chip-emerald">&lt; 15m ✓</span>'
              : (tMin === 15
                  ? '<span class="chip chip-amber">= 15m (≥15m)</span>'
                  : '<span class="chip chip-coral">&gt; 15m (≥15m)</span>'));
        html += '<tr>' +
          '<td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
          '<td><strong>' + esc(rDept ? rDept.name : r.departmentId) + '</strong></td>' +
          '<td><button type="button" class="patient-chat-link-btn" data-start-patient-chat="' + esc(r.id) + '" title="Click to start live chat with any department">💬 ' + esc(r.patientName) + '</button>' + renderSentFromBadgeHtml(r) + '</td>' +
          '<td><span class="bold-id-cell">' + esc(r.hospitalIdNumber) + '</span></td>' +
          '<td><span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span></td>' +
          '<td style="white-space:nowrap;font-family:monospace">' + esc(inStr) + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace">' + esc(outStr) + '</td>' +
          '<td style="white-space:nowrap;font-family:monospace;font-weight:800"' + (!isOut ? (' data-live-wait-since="' + esc(kpiInMs) + '"') : '') + '>' + esc(diffStr) + '</td>' +
          '<td>' + statusChip + '</td>' +
          '</tr>';
      });
    }
    html += '</tbody></table></div>' +
      (visibleMonitorRecs.length > monitorDisplayLimit
        ? ('<button type="button" class="btn btn-outline" style="width:100%;margin-top:10px" data-action="load-more-monitor">Load More Patients (' + Math.min(monitorDisplayLimit, visibleMonitorRecs.length) + ' of ' + visibleMonitorRecs.length + ' shown)</button>')
        : '') +
      '</div>';

    // 5. WhatsApp-Style Live Two-Way Inter-Department Chat Workspace
    html += '<div class="wa-chat-shell">' +
      '<div class="wa-header">' +
      '  <div><div style="font-size:15px;font-weight:800">💬 ' + esc(chTitle) + '</div>' +
      '  <div style="font-size:11px;opacity:0.86">Customer Care &amp; Inter-Department Live Two-Way Chat</div></div>' +
      '  <div class="row-wrap" style="gap:6px">' +
      '    <button type="button" class="wa-quick-chip" data-action="refresh-chat">↻ Sync Chat</button>' +
      '  </div>' +
      '</div>' +
      '<div class="wa-quick-bar">' +
      '  <span style="font-size:11px;font-weight:800;color:#A7F3D0">Invite Desk:</span>' +
      '  <button type="button" class="wa-quick-chip" data-quick-invite="ADMIN">+ Admin</button>' +
      (pharmDept && (isAccidentEmergencyDept(myDept) || (user && user.role === "ADMIN")) ? '<button type="button" class="wa-quick-chip" style="background:#0F766E;color:#fff;border-color:#5EEAD4" data-ae-pharmacy-chat="1">💊 Send Patient Rx to Pharmacy</button>' : '') +
      (pharmDept ? '<button type="button" class="wa-quick-chip" data-quick-invite="' + esc(pharmDept.id) + '">+ Pharmacy</button>' : '') +
      (recDept ? '<button type="button" class="wa-quick-chip" data-quick-invite="' + esc(recDept.id) + '">+ Hospital Records</button>' : '') +
      '  <button type="button" class="wa-quick-chip" data-quick-invite="all-departments">+ All Depts</button>' +
      '</div>' +
      '<div style="background:#FFFFFF;padding:8px 10px;display:flex;gap:6px;overflow-x:auto;border-bottom:1px solid #CBD5E1">' +
      '  <button type="button" class="range-chip ' + (activeCh === "all-departments" ? "active" : "") + '" data-select-chat-channel="all-departments">All Depts</button>' +
      state.departments.map(function (d) {
        var chId = (!user || user.role === "ADMIN" || !myDept || myDept.id === d.id) ? d.id : directChannelIdPwa(myDept.id, d.id);
        return '<button type="button" class="range-chip ' + (activeCh === chId ? "active" : "") + '" data-select-chat-channel="' + esc(chId) + '">' + esc(d.name) + '</button>';
      }).join("") +
      '</div>' +
      '<div class="wa-canvas" id="chatThread">';

    if (!filteredMsgs.length) {
      html += '<div style="margin:auto;text-align:center;background:#fff;padding:14px 18px;border-radius:14px;color:#475569;font-size:13px">No messages in this channel yet. Click any <strong>Patient Name</strong> above to start a live chat with any department, or send a message below.</div>';
    } else {
      filteredMsgs.forEach(function (msg) {
        var isMe = user && (msg.senderId === user.id || (myDept && msg.deptName === myDept.name && msg.senderName === user.fullName));
        var isPharmDispatchMsg = String(msg.text || "").toUpperCase().indexOf("PHARMACY MEDICATION DISPATCH") !== -1;
        html += '<div class="wa-bubble ' + (isMe ? "out" : "in") + '"' + (isPharmDispatchMsg ? ' style="border:1.5px solid #E11D48"' : '') + '>' +
          '<div class="wa-bubble-sender">' + esc(msg.senderName || "Staff") + ' • ' + esc(msg.deptName || "Unit") + '</div>' +
          (isPharmDispatchMsg ? '<div style="display:inline-block;margin:3px 0 4px;padding:2px 7px;border-radius:6px;background:#FFE4E6;border:1px solid #E11D48;color:#9F1239;font-size:10px;font-weight:900;font-family:monospace">PHARMACY RX PICKUP DISPATCH</div>' : '') +
          '<div>' + esc(msg.text).replace(/\n/g, "<br/>") + '</div>' +
          '<div class="wa-bubble-time"><span>' + esc(fmtExactTime(msg.sentAt)) + '</span>' + (isMe ? '<span class="wa-ticks">✓✓</span>' : '') + '</div></div>';
      });
    }
    html += '</div>' +
      '<form id="chatForm" class="wa-composer">' +
      '<input type="text" id="chatMessageInput" placeholder="Message ' + esc(chTitle) + '..." required autocomplete="off" />' +
      '<button type="submit" class="wa-send-btn" aria-label="Send message">➤</button>' +
      '</form></div>';
    return html;
  }

  function renderStaffAccountsTab() {
    var user = currentUser();
    if (!user || user.role !== "ADMIN") {
      return '<div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Admin Access Required</h3>' +
        '<p style="font-size:13px;color:var(--muted)">Sign in as Hospital Administrator to edit department emails and passwords.</p>' +
        '<button type="button" class="btn btn-primary" data-action="switch-to-admin-login">Switch to Admin Sign-In</button></div>';
    }
    var html = '<div class="card card-hero"><h2 style="margin:0;font-size:20px">Department &amp; Admin Accounts</h2>' +
      '<div style="font-size:12px;color:#E2E8F0;margin-top:4px">Manage real staff credentials across every hospital department</div></div>' +
      '<div class="grid-2">';
    state.profiles.forEach(function (p) {
      var dept = p.departmentId ? getDepartmentById(p.departmentId) : null;
      var badge = p.isDefault ? '<span class="chip chip-amber">DEFAULT</span>' : '<span class="chip chip-emerald">ACTIVE</span>';
      html += '<div class="card"><div class="row-between"><div><strong>' + esc(p.fullName) + '</strong>' +
        '<div style="font-size:12px;color:var(--muted)">' + esc(p.email) + (dept ? " • " + esc(dept.name) : " • ADMIN") + '</div></div>' + badge + '</div>' +
        '<button type="button" class="btn btn-outline btn-full" style="margin-top:10px" data-edit-cred="' + esc(p.id) + '">Edit Email &amp; Password</button></div>';
    });
    html += '</div>';
    return html;
  }

  function renderPatientHistoryTab() {
    var archCount = Array.isArray(state.archivedRecords) ? state.archivedRecords.length : 0;
    var allKpiRecs = (state.records || []).concat(state.archivedRecords || []);
    return '<div class="card card-hero"><div class="row-between"><div><h2 style="margin:0;font-size:20px">Patient Attendance History (Pre-12:00 AM)</h2>' +
      '<div style="font-size:12px;color:#E2E8F0;margin-top:4px">Today\'s Ongoing Pre-12:00 AM Records • Transfers Permanently to Password-Locked Archive at 12:00 AM</div></div>' +
      '<div class="row-wrap"><button type="button" class="btn btn-soft" data-open-archive="ALL">🔐 Archive (' + archCount + ')</button>' +
      '<button type="button" class="btn btn-emerald" data-open-share-page="ALL" data-share-title="Patient History">📤 Share &amp; Export</button></div></div></div>' +
      (state.historyUnlocked
        ? '<div class="card"><div class="row-wrap">' +
          '<button type="button" class="btn btn-outline" data-action="lock-history">🔒 Lock History</button>' +
          '<button type="button" class="btn btn-emerald" data-action="save-history-before-midnight">💾 Save Before 12:00 AM</button>' +
          '<button type="button" class="btn btn-primary" data-open-archive="ALL">🗄️ Open Secret Archive (' + archCount + ')</button>' +
          '</div></div>' +
          renderFullKpiAnalysisHtml(allKpiRecs, state.departments, state.historyKpiPeriod || "DAILY") +
          renderHistoryTableCard("Ongoing Pre-12:00 AM Attendance & Feedback Log")
        : '<div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Enter History Password</h3>' +
          '<p style="margin:0 0 10px;font-size:13px;color:var(--muted)">Default lock: <code>HIST@123</code></p>' +
          '<div class="row-wrap"><input type="password" id="historyUnlockInput" placeholder="Enter History password" style="flex:1;min-height:48px;padding:10px;border:1px solid var(--border);border-radius:10px" />' +
          '<button type="button" class="btn btn-primary" data-action="unlock-history">Unlock History</button></div></div>');
  }

  function renderAdminTab() {
    var user = currentUser();
    if (!user || user.role !== "ADMIN") {
      return '<div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Admin Shortcut Sign-In</h3>' +
        '<p style="font-size:13px;color:var(--muted)">Sign in with your Hospital Admin account to access KPIs, add units, and edit default department emails &amp; passwords.</p>' +
        '<button type="button" class="btn btn-primary" data-action="switch-to-admin-login">Open Full-Screen Admin Sign-In</button></div>';
    }

    var allCombinedRecs = (state.records || []).concat(state.archivedRecords || []);
    var completed = allCombinedRecs.filter(function (r) { return normalizeRecordStatus(r.status, r.signedOutEpochMs) === "SIGNED_OUT"; });
    var within15 = completed.filter(function (r) { return r.within15Mins === true; });
    var slaPct = completed.length ? Math.round((within15.length * 100) / completed.length) : 0;

    var html = '<div class="card card-hero"><div class="row-between"><div><h2 style="margin:0;font-size:20px">Admin Control Center</h2>' +
      '<div style="font-size:12px;color:#E2E8F0">Hospital KPIs • Synced Branding &amp; Settings • Editable Logins</div></div>' +
      '<div class="row-wrap">' +
      '<button type="button" class="btn btn-soft" data-open-share-page="ALL" data-share-title="Admin Hospital Overview">📤 Share Page</button>' +
      '<button type="button" class="btn btn-emerald" data-action="open-add-dept">+ Add Department</button></div></div></div>';

    html += renderIncomingInviteBannerHtml();
    // Current Day Activity History relocated to TOP
    html += renderDailySummaryCardHtml(false);

    var adminNowMs = Date.now();
    var yearlyRecords = allCombinedRecs.filter(function (r) { return isRecordInKpiPeriod(r, "YEARLY", adminNowMs); });
    var annualPct = Math.min(100, Math.round((yearlyRecords.length * 100) / ANNUAL_PATIENT_CAPACITY));
    html += '<div class="card"><div class="row-between" style="margin-bottom:6px"><strong style="color:var(--brand)">Annual Attendance Capacity &amp; Storage</strong><span class="chip chip-emerald">' + yearlyRecords.length + ' / ' + ANNUAL_PATIENT_CAPACITY.toLocaleString() + ' patients/yr</span></div>' +
      '<div style="font-size:12px;color:var(--muted);margin-bottom:8px">All-Time Stored: ' + allCombinedRecs.length.toLocaleString() + ' records (' + state.records.length + ' active + ' + (state.archivedRecords || []).length + ' archived) • IndexedDB + Cloud Sync ready</div>' +
      '<div class="page-progress"><div class="page-progress-fill" style="width:' + annualPct + '%"></div></div></div>';

    html += '<div class="grid-3">' +
      '<div class="card"><div style="font-size:12px;font-weight:800;color:var(--muted)">TOTAL PATIENTS</div><div style="font-size:26px;font-weight:800">' + allCombinedRecs.length + '</div></div>' +
      '<div class="card"><div style="font-size:12px;font-weight:800;color:var(--muted)">SIGNED OUT</div><div style="font-size:26px;font-weight:800;color:var(--emerald-text)">' + completed.length + '</div></div>' +
      '<div class="card"><div style="font-size:12px;font-weight:800;color:var(--muted)">SLA (Service Level Agreement) &lt; 15 MINS</div><div style="font-size:26px;font-weight:800;color:var(--brand)">' + slaPct + '%</div></div>' +
      '</div>';

    html += '<div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Hospital Branding &amp; Security Settings (Syncs Across Devices)</h3>' +
      '<form id="adminHospitalSettingsForm"><div class="grid-2">' +
      '<div class="field"><label>Hospital Name</label><input type="text" id="admHospName" value="' + esc(state.hospital.name) + '" required /></div>' +
      '<div class="field"><label>History Lock Password</label><input type="text" id="admHistPw" value="' + esc(state.historyPassword) + '" minlength="4" required /></div>' +
      '</div><div class="row-wrap"><button type="submit" class="btn btn-primary">Save &amp; Sync Settings</button>' +
      '<button type="button" class="btn btn-outline" data-action="open-logo-picker">🖼️ Pick / Paste Logo</button>' +
      '<button type="button" class="btn ' + (state.logoLocked ? "btn-amber" : "btn-emerald") + '" data-action="toggle-logo-lock">' + (state.logoLocked ? "🔒 Logo Locked" : "🔓 Lock Logo") + '</button></div></form></div>';

    html += renderDualChannelPrivacyCardHtml();

    // Per-Department Voiceover ON/OFF Controls
    html += '<div class="card"><h3 style="margin:0 0 6px;color:var(--brand)">Department Voiceover Controls (ON / OFF)</h3>' +
      '<p style="margin:0 0 12px;font-size:13px;color:var(--muted)">Activate or deactivate voiceover independently for each hospital department at will.</p>' +
      '<div class="grid-2">';
    state.departments.forEach(function (d) {
      var dVoiceOn = isVoiceoverActiveForDept(d.id);
      html += '<div class="card" style="background:var(--surface-alt);padding:12px"><div class="row-between" style="gap:8px">' +
        '<div><strong>' + esc(d.name) + '</strong><div style="font-size:11px;color:var(--muted)">Code: ' + esc(d.code || d.id) + '</div></div>' +
        '<button type="button" class="btn ' + (dVoiceOn ? "btn-emerald" : "btn-outline") + '" style="min-height:48px;min-width:110px" data-dept-voiceover="' + esc(d.id) + '" aria-pressed="' + (dVoiceOn ? "true" : "false") + '">' + (dVoiceOn ? "🔊 ON" : "🔇 OFF") + '</button>' +
        '</div></div>';
    });
    html += '</div></div>';

    // Always-visible Editable Department & Admin Logins section
    html += '<div class="card"><h3 style="margin:0 0 6px;color:var(--brand)">Editable Department &amp; Admin Logins</h3>' +
      '<p style="margin:0 0 12px;font-size:13px;color:var(--muted)">Replace default department emails &amp; passwords with your real department credentials. Quick-access buttons update automatically without exposing new passwords.</p>' +
      '<div class="grid-2">';
    state.profiles.forEach(function (p) {
      var dept = p.departmentId ? getDepartmentById(p.departmentId) : null;
      var badge = p.isDefault ? '<span class="chip chip-amber">DEFAULT</span>' : '<span class="chip chip-emerald">ACTIVE</span>';
      html += '<div class="card" style="background:var(--surface-alt)"><div class="row-between"><div><strong>' + esc(p.fullName) + '</strong>' +
        '<div style="font-size:12px;color:var(--muted)">' + esc(p.email) + (dept ? " • " + esc(dept.name) : " • ADMIN") + '</div></div>' + badge + '</div>' +
        '<button type="button" class="btn btn-outline btn-full" style="margin-top:10px" data-edit-cred="' + esc(p.id) + '">Edit Email &amp; Password</button></div>';
    });
    html += '</div></div>';

    // All History & Archive relocated to BOTTOM
    html += renderAdminArchiveLockCardHtml();

    // Patient Feedback History (Name, ID, Phone & Feedback) for Admin
    var ratedRecords = state.records.filter(function (r) { return recordHasFeedback(r); }).slice(0, 40);
    html += '<div class="card"><h3 style="margin:0 0 6px;color:var(--brand)">Patient Feedback History — Name, ID, Phone &amp; Feedback (' + ratedRecords.length + ')</h3>' +
      '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>S/N</th><th>Date</th><th>Department</th><th>Patient Name</th><th>ID Number</th><th>Phone Number</th><th>Feedback</th></tr></thead><tbody>';
    if (ratedRecords.length === 0) {
      html += '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:16px">No patient feedback recorded yet.</td></tr>';
    } else {
      ratedRecords.forEach(function (r) {
        var rDept = getDepartmentById(r.departmentId);
        html += '<tr><td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
          '<td>' + esc(r.dateDisplay) + '</td>' +
          '<td>' + esc(rDept ? rDept.name : r.departmentId) + '</td>' +
          '<td><strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r) + '</td>' +
          '<td><span style="font-family:monospace;font-weight:800;color:var(--brand)">' + esc(r.hospitalIdNumber) + '</span></td>' +
          '<td><span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span></td>' +
          '<td>' + renderFeedbackDisplayHtml(r) + '</td></tr>';
      });
    }
    html += '</tbody></table></div></div>';

    // Full Patient History Table (Name, ID Number, Phone Number) inside Admin Page
    var aq = String(adminHistQuery || "").trim().toLowerCase();
    var adminMatchedHist = state.records.filter(function (r) {
      if (!aq) return true;
      var rd = getDepartmentById(r.departmentId);
      return String(r.patientName || "").toLowerCase().indexOf(aq) !== -1 ||
        String(r.hospitalIdNumber || "").toLowerCase().indexOf(aq) !== -1 ||
        String(r.phoneNumber || "").toLowerCase().indexOf(aq) !== -1 ||
        String(r.feedbackComment || "").toLowerCase().indexOf(aq) !== -1 ||
        String((rd && rd.name) || "").toLowerCase().indexOf(aq) !== -1;
    });
    var adminFilteredHist = adminMatchedHist.slice(0, adminHistLimit);
    html += '<div class="card"><div class="row-between" style="margin-bottom:8px"><div><h3 style="margin:0;color:var(--brand)">Hospital Patient History Log (' + adminMatchedHist.length + ')</h3>' +
      '<div style="font-size:12px;color:var(--muted)">Showing ' + adminFilteredHist.length + ' of ' + adminMatchedHist.length + ' active records (older completed records live in Secret Archive)</div></div>' +
      '<button type="button" class="btn btn-primary" data-open-share-page="ALL" data-share-title="Admin Patient History">📤 Share / Save</button></div>' +
      '<div class="field" style="margin-bottom:10px"><input type="text" id="adminHistSearch" value="' + esc(adminHistQuery) + '" placeholder="Search Patient Name, ID Number, Phone, Unit..." /></div>' +
      '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>S/N</th><th>Date</th><th>Unit</th><th>Patient Name</th><th>ID Number</th><th>Phone Number</th><th>Time-In / Out</th><th>Status</th><th>Feedback</th></tr></thead><tbody>';
    if (adminFilteredHist.length === 0) {
      html += '<tr><td colspan="9" style="text-align:center;color:var(--muted);padding:16px">No patient records found.</td></tr>';
    } else {
      adminFilteredHist.forEach(function (r) {
        var rDept = getDepartmentById(r.departmentId);
        html += '<tr><td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
          '<td>' + esc(r.dateDisplay) + '</td>' +
          '<td>' + esc(rDept ? rDept.name : r.departmentId) + '</td>' +
          '<td><strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r) + '</td>' +
          '<td><span style="font-family:monospace;font-weight:800;color:var(--brand)">' + esc(r.hospitalIdNumber) + '</span></td>' +
          '<td><span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span></td>' +
          '<td style="white-space:nowrap">' + esc(fmtTime(r.signedInEpochMs)) + ' / ' + esc(fmtTime(r.signedOutEpochMs)) + '</td>' +
          '<td><span class="chip ' + (r.status === "SIGNED_OUT" ? "chip-emerald" : "chip-sky") + '">' + esc(r.status === "SIGNED_OUT" ? "TIMED OUT" : "AWAITING") + '</span></td>' +
          '<td>' + renderFeedbackDisplayHtml(r) + '</td></tr>';
      });
    }
    html += '</tbody></table></div>' +
      (adminMatchedHist.length > adminHistLimit
        ? ('<button type="button" class="btn btn-outline" style="width:100%;margin-top:10px" data-action="load-more-admin-history">Load More History (' + Math.min(adminHistLimit, adminMatchedHist.length) + ' of ' + adminMatchedHist.length + ' shown)</button>')
        : '') +
      '</div>';
    return html;
  }

  function renderInstallTab() {
    var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    return '<div class="card card-hero"><div class="row-between"><div><h2 style="margin:0;font-size:20px">Install &amp; Automatic Updates</h2>' +
      '<div style="font-size:13px;color:#E2E8F0;margin-top:4px">One unified app across Windows PCs, Laptops, Tablets, iPads &amp; Phones — new releases apply automatically on all devices.</div></div>' +
      '<span class="chip chip-emerald">v' + esc(state.runningVersion) + ' • Build ' + esc(state.runningVersionCode) + '</span></div></div>' +
      '<div class="card"><div class="row-between" style="margin-bottom:8px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">Automatic Cross-Device Update Engine</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">Running Build: <code>' + esc(state.runningBuild) + '</code>' +
      (state.updateInfo.checkedAt ? ' • Last checked: ' + esc(fmtTime(state.updateInfo.checkedAt)) : '') + '</div></div>' +
      (state.updateInfo.available ? '<span class="chip chip-emerald">Update v' + esc(state.updateInfo.latestVersion) + ' Ready</span>' : '<span class="chip chip-sky">Up to Date</span>') +
      '</div>' +
      '<div class="row-wrap">' +
      '<button type="button" class="btn ' + (state.autoUpdateEnabled ? "btn-emerald" : "btn-outline") + '" data-action="toggle-auto-update">Automatic Updates: ' + (state.autoUpdateEnabled ? "ON" : "OFF") + '</button>' +
      '<button type="button" class="btn btn-primary" data-action="check-updates">' + (state.updateInfo.checking ? "Checking…" : "Check for Updates Now") + '</button>' +
      (state.updateInfo.available ? '<button type="button" class="btn btn-emerald" data-action="apply-update">Apply Update v' + esc(state.updateInfo.latestVersion) + '</button>' : '') +
      '</div></div>' +
      '<div class="grid-2">' +
      '<div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Windows, Laptop, Tablet &amp; Phone Install</h3>' +
      '<p style="font-size:13px;color:var(--muted)">Install MEDBUTRACK directly from your browser onto your Desktop, Taskbar, or Home Screen for instant full-screen operation.</p>' +
      '<div class="row-wrap">' +
      '<button type="button" class="btn btn-emerald" data-action="install-pwa">' + (deferredInstallPrompt ? '1-Tap Install PWA App' : 'Install App / Add to Home Screen') + '</button>' +
      '<button type="button" class="btn btn-primary" data-action="toggle-fs">Enter / Exit Full-Screen (F11)</button>' +
      '<button type="button" class="btn btn-outline" data-action="download-cmd">Download Windows Shortcut (.cmd)</button>' +
      '</div>' +
      (isIos ? '<div style="margin-top:12px;padding:10px;border-radius:10px;background:var(--amber-bg);color:var(--amber-text);font-size:12px"><strong>iPhone / iPad Safari:</strong> Tap Share → Add to Home Screen for full-screen app mode.</div>' : '') +
      '</div>' +
      '<div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Native Android APK (Direct Download)</h3>' +
      '<p style="font-size:13px;color:var(--muted)">Download the matching signed APK directly onto ward phones or tablets. All releases: <a href="' + esc(RELEASES_PAGE_URL) + '" target="_blank" rel="noopener noreferrer">GitHub Releases</a>.</p>' +
      '<a class="btn btn-emerald btn-full" href="' + esc(getEffectiveApkUrl()) + '" target="_blank" rel="noopener noreferrer">Download MEDBUTRACK.apk</a>' +
      '</div></div>' +
      '<div style="margin-top:12px">' + renderDualAppQrHubHtml("inst") + '</div>';
  }

  function renderAccountTab() {
    var user = currentUser();
    var dept = user && user.departmentId ? getDepartmentById(user.departmentId) : null;
    var isAdmin = user && user.role === "ADMIN";
    var isPatient = user && user.role === "PATIENT";
    var modeLockHtml = "";
    if (!isPatient) {
      var lockDepts = isAdmin
        ? (Array.isArray(state.departments) ? state.departments : [])
        : (dept ? [dept] : (state.activeDeptId && getDepartmentById(state.activeDeptId) ? [getDepartmentById(state.activeDeptId)] : []));
      var rowsHtml = lockDepts.map(function (d) {
        var locked = isModeButtonLocked(d.id);
        return '<div class="mode-lock-row">' +
          '<div style="min-width:180px;flex:1">' +
          '<div style="font-weight:800;font-size:14px;color:var(--brand)">' + esc(d.name) + '</div>' +
          '<div style="font-size:12px;color:var(--muted)">' +
          (locked
            ? 'LOCKED — Front <strong>STAFF MODE</strong> &amp; <strong>PATIENT MODE</strong> buttons cannot be switched.'
            : 'UNLOCKED — Front <strong>STAFF MODE</strong> &amp; <strong>PATIENT MODE</strong> buttons can switch freely.') +
          '</div>' +
          '</div>' +
          '<button type="button" class="mode-lock-btn ' + (locked ? 'is-locked' : 'is-unlocked') + '" data-action="toggle-mode-button-lock" data-dept-id="' + esc(d.id) + '" aria-pressed="' + (locked ? 'true' : 'false') + '">' +
          (locked ? '🔒 LOCK: ON' : '🔓 LOCK: OFF') +
          '</button>' +
          '</div>';
      }).join("");
      if (isAdmin) {
        var adminLocked = isModeButtonLocked("ADMIN");
        rowsHtml = '<div class="mode-lock-row">' +
          '<div style="min-width:180px;flex:1">' +
          '<div style="font-weight:800;font-size:14px;color:var(--brand)">Admin Console</div>' +
          '<div style="font-size:12px;color:var(--muted)">' +
          (adminLocked
            ? 'LOCKED — Front mode button stays frozen until turned OFF.'
            : 'UNLOCKED — Front mode button can switch freely.') +
          '</div>' +
          '</div>' +
          '<button type="button" class="mode-lock-btn ' + (adminLocked ? 'is-locked' : 'is-unlocked') + '" data-action="toggle-mode-button-lock" data-dept-id="ADMIN" aria-pressed="' + (adminLocked ? 'true' : 'false') + '">' +
          (adminLocked ? '🔒 LOCK: ON' : '🔓 LOCK: OFF') +
          '</button>' +
          '</div>' + rowsHtml;
      }
      if (!rowsHtml) {
        var fallbackScope = getActiveModeLockScope();
        var fallbackLocked = isModeButtonLocked(fallbackScope);
        rowsHtml = '<div class="mode-lock-row">' +
          '<div style="min-width:180px;flex:1">' +
          '<div style="font-weight:800;font-size:14px;color:var(--brand)">' + esc(getModeLockScopeLabel(fallbackScope)) + '</div>' +
          '<div style="font-size:12px;color:var(--muted)">' + (fallbackLocked ? 'LOCKED — Front mode buttons cannot be switched.' : 'UNLOCKED — Front mode buttons can switch freely.') + '</div>' +
          '</div>' +
          '<button type="button" class="mode-lock-btn ' + (fallbackLocked ? 'is-locked' : 'is-unlocked') + '" data-action="toggle-mode-button-lock" data-dept-id="' + esc(fallbackScope) + '" aria-pressed="' + (fallbackLocked ? 'true' : 'false') + '">' +
          (fallbackLocked ? '🔒 LOCK: ON' : '🔓 LOCK: OFF') +
          '</button>' +
          '</div>';
      }
      modeLockHtml = '<div class="card mode-lock-card">' +
        '<h3 style="margin:0 0 6px;color:var(--brand)">🔒 Front Mode Button Lock (ON / OFF)</h3>' +
        '<div style="font-size:12px;color:var(--muted);margin-bottom:12px">Turn ON to lock both the <strong>STAFF MODE</strong> and <strong>PATIENT MODE</strong> buttons in the app front for a department. Current mode: <strong>' + (isStaffMonitorMode() ? 'STAFF MODE (OPEN)' : 'PATIENT MODE (HIDDEN)') + '</strong>.</div>' +
        rowsHtml +
        '</div>' +
        '<div class="card mode-lock-card">' +
        '<div class="mode-lock-row">' +
        '  <div style="min-width:180px;flex:1">' +
        '    <div style="font-weight:800;font-size:14px;color:var(--brand)">🔊 Live Chat Invite Voiceover (Staff Mode Only)</div>' +
        '    <div style="font-size:12px;color:var(--muted)">Speaks <em>&ldquo;Accept live chat invitation from (department name)&rdquo;</em> whenever any department sends a live chat invitation. Only active while in <strong>STAFF MODE</strong>.</div>' +
        '  </div>' +
        '  <button type="button" class="mode-lock-btn ' + (state.chatInviteVoiceoverEnabled !== false ? 'is-unlocked' : 'is-locked') + '" data-action="toggle-chat-invite-voiceover" aria-pressed="' + (state.chatInviteVoiceoverEnabled !== false ? 'true' : 'false') + '">' +
        (state.chatInviteVoiceoverEnabled !== false ? '🔊 VOICE: ON' : '🔇 VOICE: OFF') +
        '  </button>' +
        '</div></div>';
    }
    return '<div class="card"><h2 style="margin:0 0 6px;color:var(--brand)">' + esc(user ? user.fullName : "Staff Account") + '</h2>' +
      '<div style="font-size:13px;color:var(--muted);margin-bottom:8px">' + esc(user ? user.email : "") + ' • Role: <strong>' + esc(user ? user.role : "") + '</strong>' + (dept ? " • " + esc(dept.name) : "") + '</div>' +
      '<div style="font-family:monospace;font-size:12px;color:var(--muted);margin-bottom:14px">App Version: v' + esc(state.runningVersion) + ' (Build ' + esc(state.runningVersionCode) + ' • ' + esc(state.runningBuild) + ')</div>' +
      '<div class="row-wrap">' +
      '<button type="button" class="btn btn-primary" data-action="sync-now">Sync Cloud Now</button>' +
      '<button type="button" class="btn btn-outline" data-action="toggle-clock">Clock: ' + (state.use24Hour ? "24H" : "12H") + '</button>' +
      '<button type="button" class="btn btn-soft" data-action="toggle-fs">Full-Screen</button>' +
      '<button type="button" class="btn btn-outline" data-action="check-updates">Check Updates</button>' +
      '<button type="button" class="btn btn-outline" data-action="open-app-qr-share">📱 App Link &amp; QR</button>' +
      (user && user.role !== "ADMIN" ? '<button type="button" class="btn btn-soft" data-action="switch-to-admin-login">Switch to Admin Sign-In</button>' : '') +
      '<button type="button" class="btn btn-coral" data-action="sign-out">Sign Out</button>' +
      '<button type="button" class="btn btn-coral" data-action="exit-app">⏻ Exit App</button>' +
      '</div></div>' + modeLockHtml;
  }

  function renderFullScreenStage() {
    var sv = state.stageView;
    if (!sv) return "";
    var dept = getDepartmentById(sv.deptId);
    if (!dept) return "";
    var today = todayDisplay();
    var metrics = computeDeptMetrics(dept.id, today);
    var pageState = metrics.pageState;
    var allRows = metrics.todayRows;
    var pageRows = metrics.pageRows;
    var awaitingRows = metrics.awaitingRows;
    var prevDaysDeptCount = metrics.prevDaysAwaitingCount || 0;
    var prevDaysAllCount = metrics.allPrevDaysAwaitingCount || 0;
    var prevScope = sv.prevScope === "ALL" ? "ALL" : dept.id;
    var prevListRows = getPreviousDaysAwaitingRecords(prevScope, today);
    var timedOutRows = metrics.timedOutRows;
    var title = sv.stage === "TIME_IN"
      ? "TIME-IN"
      : (sv.stage === "AWAITING"
        ? "AWAITING-TIME-OUT"
        : (sv.stage === "UNPICKED_MEDICATION"
          ? "PREVIOUS DAYS AWAITING (UNPICKED)"
          : "TIME-OUT"));
    var nextSn = nextSerialForDept(dept.id, today, pageState.pageId);

    var body = '<div class="row-between" style="margin-bottom:12px"><div><h2 style="margin:0;color:var(--brand)">' + esc(dept.name) + ' — ' + title + '</h2>' +
      '<div style="font-size:12px;color:var(--muted)">Sheet Page ' + pageState.activePage + ' of ' + pageState.totalPages + ' • ' + metrics.pageRowCount + ' / ' + ROW_CAPACITY + ' on Page ' + pageState.activePage + ' • ' + metrics.signedInCount + ' Signed In • ' + metrics.awaitingCount + ' Awaiting • ' + metrics.timedOutCount + ' Timed Out</div></div>' +
      '<div class="row-wrap">' +
      (sv.stage === "TIME_IN" ? '<button type="button" class="btn btn-amber" data-open-stage="AWAITING" data-dept-id="' + esc(dept.id) + '">Open AWAITING-TIME-OUT (' + metrics.awaitingCount + ')</button>' : '') +
      '<button type="button" class="btn btn-emerald" data-open-signin="' + esc(dept.id) + '">+ PATIENT NAME &amp; ID (S/N #' + nextSn + ')</button>' +
      '</div></div>' +
      '<div id="stageLiveActivityHost">' + renderLiveActivityBannerHtml() + '</div>';

    if (sv.stage === "TIME_IN") {
      var bySerial = {};
      pageRows.forEach(function (r) {
        bySerial[Number(r.serialNumber || 0)] = r;
      });
      var rangeStart = Math.max(1, Math.min(401, Number(state.timeInRangeStart || 1)));
      var rangeEnd = Math.min(ROW_CAPACITY, rangeStart + 99);
      var activeRow = Number(state.activeIntakeRow || 0);
      if (activeRow < 1 || activeRow > ROW_CAPACITY || bySerial[activeRow]) {
        activeRow = findFirstFreeSerial(dept.id, today, pageState.pageId);
        state.activeIntakeRow = activeRow;
      } else {
        var curActiveLock = getRemoteSlotTypingLock(dept.id, pageState.pageId, activeRow);
        var curActiveLive = isStaffMonitorMode() ? getActiveLiveEntryForSerial(dept.id, pageState.pageId, activeRow) : null;
        if ((curActiveLock || curActiveLive) &&
            !isSlotManuallyOverridden(dept.id, activeRow) &&
            !isLocalInlineInputFocused() &&
            !hasNonEmptyInlineDraft(dept.id, pageState.activePage, activeRow)) {
          activeRow = findFirstFreeSerial(dept.id, today, pageState.pageId);
          state.activeIntakeRow = activeRow;
        }
      }
      var draftMatches = state.inlineDraft &&
        state.inlineDraft.deptId === dept.id &&
        Number(state.inlineDraft.pageNumber || 1) === pageState.activePage &&
        Number(state.inlineDraft.serial || 0) === activeRow;
      var dName = draftMatches ? (state.inlineDraft.patientName || "") : "";
      var dHid = draftMatches ? (state.inlineDraft.hospitalIdNumber || "") : "";
      var dPhone = draftMatches ? (state.inlineDraft.phoneNumber || "") : "";

      body += renderModeBannerHtml("TIME_IN");

      // Range selector strip + Jump #N
      body += '<div class="card" style="margin-bottom:10px;padding:12px">' +
        '<div class="row-between" style="gap:8px;margin-bottom:8px">' +
        '  <div class="range-strip" style="padding:0;flex:1">';
      [1, 101, 201, 301, 401].forEach(function (rs) {
        var re = Math.min(ROW_CAPACITY, rs + 99);
        body += '<button type="button" class="range-chip ' + (rangeStart === rs ? "active" : "") + '" data-range-start="' + rs + '">' + rs + '–' + re + '</button>';
      });
      body += '  </div>' +
        '  <div class="row-wrap" style="gap:6px">' +
        '    <input type="number" id="jumpSerialInput" min="1" max="' + ROW_CAPACITY + '" placeholder="Row #" style="width:86px;min-height:48px;padding:6px 10px;border:1px solid var(--border);border-radius:10px" />' +
        '    <button type="button" class="btn btn-soft" data-action="jump-serial">Jump #N</button>' +
        '    <button type="button" class="btn btn-outline" data-action="clear-trapped-slots">Fix Queue</button>' +
        '  </div>' +
        '</div>' +
        '<div style="font-size:12px;color:var(--muted)">Showing rows <strong>' + rangeStart + '–' + rangeEnd + '</strong> of ' + ROW_CAPACITY + ' • Active Entry Row: <strong>S/N #' + activeRow + '</strong></div>' +
        '</div>' +
        '<div id="inlineAutoPopup">' + renderAutofillPopupHtml(findReturningPatients(dName, 5, dHid, dPhone), "INLINE") + '</div>' +
        '<div id="inlineUnpickedMatch">' + renderUnpickedMatchBannerHtml(dept.id, dName, dHid, dPhone) + '</div>';

      body += renderMidnightBannerHtml();
      var staffTimeInMode = isStaffMonitorMode();
      var timeInSummaryRows = Object.keys(bySerial).map(function (k) { return bySerial[k]; });
      body += '<div class="excel-sheet-banner"><span>📊 Sheet: TIME_IN_' + esc(dept.code || dept.name).replace(/\s+/g, "_") + '</span><span>Rows ' + rangeStart + '–' + rangeEnd + ' • 7 Columns</span></div>' +
        renderTableSummaryStripHtml(timeInSummaryRows, "Sign-In") +
        '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>S/N</th><th>Date</th><th>Patient Name</th><th>ID Number</th><th>Phone Number</th><th>Time-In</th><th>Action / Save</th></tr></thead><tbody>';
      for (var sn = rangeStart; sn <= rangeEnd; sn++) {
        var existing = bySerial[sn];
        var remoteLock = getRemoteSlotTypingLock(dept.id, pageState.pageId, sn);
        var remoteLive = staffTimeInMode ? getActiveLiveEntryForSerial(dept.id, pageState.pageId, sn) : null;
        var hasRemoteSignal = Boolean(remoteLock || remoteLive);
        if (existing) {
          var isOut = normalizeRecordStatus(existing.status, existing.signedOutEpochMs) === "SIGNED_OUT";
          var destStage = isOut ? "TIME_OUT" : "AWAITING";
          var destLabel = isOut ? "MOVED TO TIME-OUT" : "MOVED TO AWAITING";
          body += '<tr data-timein-saved-serial="' + existing.serialNumber + '"><td><span class="sn-badge">#' + existing.serialNumber + '</span></td>' +
            '<td style="white-space:nowrap">' + esc(existing.dateDisplay) + '</td>' +
            '<td>' + (staffTimeInMode
              ? ('<strong>' + esc(existing.patientName) + '</strong>' + renderSentFromBadgeHtml(existing))
              : '<span class="hidden-mask">🔒 ' + destLabel + '</span>') + '</td>' +
            '<td>' + (staffTimeInMode
              ? '<span class="bold-id-cell">' + esc(existing.hospitalIdNumber) + '</span>'
              : '<span class="hidden-mask">••••••</span>') + '</td>' +
            '<td>' + (staffTimeInMode
              ? '<span style="font-family:monospace;font-weight:700">' + esc(existing.phoneNumber || "—") + '</span>'
              : '<span class="hidden-mask">••••••••••</span>') + '</td>' +
            '<td style="white-space:nowrap;color:var(--muted)">' + (staffTimeInMode ? esc(fmtExactTime(effectiveKpiStartEpochMs(existing) || existing.signedInEpochMs)) : 'Saved privately') + '</td>' +
            '<td><div class="row-wrap" style="gap:6px">' +
              (staffTimeInMode ? (isOut ? '<span class="chip chip-emerald">Completed</span>' : '<span class="awaiting-status-pill">Awaiting Timeout</span>') : '') +
              '<div class="row-edit-cancel-group">' +
              '  <button type="button" class="btn-row-edit" data-edit-saved-row="' + esc(existing.id) + '" aria-label="Edit/Update row S/N ' + existing.serialNumber + '">✎ Edit/Update</button>' +
              '  <button type="button" class="btn-row-cancel" data-cancel-saved-row="' + esc(existing.id) + '" aria-label="Delete row S/N ' + existing.serialNumber + '">🗑 Delete</button>' +
              '</div>' +
              '<button type="button" class="btn ' + (isOut ? "btn-emerald" : "btn-amber") + '" style="min-height:40px;padding:4px 10px;font-size:11px;white-space:nowrap" data-open-stage="' + destStage + '" data-dept-id="' + esc(dept.id) + '">' + (isOut ? "Open TIME-OUT →" : "Open AWAITING →") + '</button>' +
            '</div></td></tr>';
        } else if (sn === activeRow) {
          body += '<tr id="slotRow_' + sn + '" class="active-intake-row">' +
            '<td><span class="sn-badge">#' + sn + '</span></td>' +
            '<td style="white-space:nowrap;font-weight:700">' + esc(today) + '</td>' +
            '<td><input type="text" class="inline-grid-input" id="inlineName" value="' + esc(dName) + '" placeholder="Patient Full Name" autocomplete="off" /></td>' +
            '<td><input type="text" class="inline-grid-input" id="inlineHid" value="' + esc(dHid) + '" placeholder="Hospital ID *" autocomplete="off" /></td>' +
            '<td><input type="tel" class="inline-grid-input" id="inlinePhone" value="' + esc(dPhone) + '" placeholder="PHONE NUMBER" autocomplete="off" /></td>' +
            '<td style="white-space:nowrap;font-size:12px;color:var(--muted)">Auto</td>' +
            '<td><button type="button" class="btn btn-emerald" style="min-height:44px;padding:6px 12px;white-space:nowrap" data-save-inline="' + sn + '" data-dept-id="' + esc(dept.id) + '">Save #' + sn + '</button></td>' +
            '</tr>';
        } else {
          var activeCol = (remoteLive && remoteLive.active_field)
            ? normalizeTypingField(remoteLive.active_field)
            : (remoteLock ? normalizeTypingField(remoteLock.field) : "");
          body += '<tr id="slotRow_' + sn + '" class="' + (hasRemoteSignal ? "remote-locked-row" : "") + (remoteLive ? " live-entry-row" : "") + '"><td><span class="sn-badge" style="opacity:0.85">#' + sn + '</span></td>' +
            '<td style="color:var(--muted)">' + esc(today) + '</td>' +
            '<td id="slotCell_' + sn + '_NAME" class="' + (hasRemoteSignal && activeCol === "NAME" ? "live-cell-active" : "") + '" data-pick-serial="' + sn + '" data-pick-col="NAME" style="cursor:pointer">' + renderTimeInLiveCellHtml(remoteLive, remoteLock, "NAME", '<span style="color:var(--muted)">—</span>') + '</td>' +
            '<td id="slotCell_' + sn + '_ID" class="' + (hasRemoteSignal && activeCol === "ID" ? "live-cell-active" : "") + '" data-pick-serial="' + sn + '" data-pick-col="ID" style="cursor:pointer">' + renderTimeInLiveCellHtml(remoteLive, remoteLock, "ID", '<span style="color:var(--muted)">—</span>') + '</td>' +
            '<td id="slotCell_' + sn + '_PHONE" class="' + (hasRemoteSignal && activeCol === "PHONE" ? "live-cell-active" : "") + '" data-pick-serial="' + sn + '" data-pick-col="PHONE" style="cursor:pointer">' + renderTimeInLiveCellHtml(remoteLive, remoteLock, "PHONE", '<span style="color:var(--muted)">—</span>') + '</td>' +
            '<td style="color:var(--muted)">—</td>' +
            '<td id="slotCell_' + sn + '_ACT">' + (remoteLive
              ? '<span class="live-entry-badge"><span class="live-entry-dot"></span>Live Entry…</span>'
              : (remoteLock
                ? '<button type="button" class="inline-lock-pill" style="cursor:pointer" data-pick-serial="' + sn + '">🔒 BUSY #' + sn + '</button>'
                : '<button type="button" class="btn btn-outline" style="min-height:40px;padding:4px 10px;font-size:11px" data-pick-serial="' + sn + '">Fill #' + sn + '</button>')) + '</td></tr>';
        }
      }
      body += '</tbody></table></div>';
    } else if (sv.stage === "AWAITING") {
      var staffMode = isStaffMonitorMode();
      var orderedAwaiting = awaitingRows.slice().sort(function (a, b) {
        var snDiff = Number(a.serialNumber || 0) - Number(b.serialNumber || 0);
        if (snDiff !== 0) return snDiff;
        return Number(a.signedInEpochMs || 0) - Number(b.signedInEpochMs || 0);
      });
      var liveEntries = staffMode ? getActiveLiveEntriesForDept(dept.id) : [];
      var nowAwMs = Date.now();

      if (orderedAwaiting.length > 0) {
        var nextCall = orderedAwaiting[0];
        body += '<div class="call-next-banner">📣 CALL NEXT: S/N #' + nextCall.serialNumber + ' • ID: ' + esc(nextCall.hospitalIdNumber) + (staffMode ? (' • ' + esc(nextCall.patientName)) : '') + ' • Sign-In: ' + esc(fmtExactTime(nextCall.signedInEpochMs)) + ' • Spent: <span data-live-wait-since="' + esc(nextCall.signedInEpochMs) + '">' + esc(fmtWaitDifference(nextCall.signedInEpochMs, null, nowAwMs)) + '</span></div>';
      }

      body += renderModeBannerHtml("AWAITING");

      if (orderedAwaiting.length > 0) {
        var cleanCurAwId = String(sv.verifyHid || "").trim().toUpperCase();
        body += '<div class="card" style="margin-bottom:12px">' +
          '<div style="font-size:12px;font-weight:800;color:var(--brand);margin-bottom:8px">Verify Bold ID Number to Reveal &amp; Sign-Out:</div>' +
          '<div class="row-wrap" style="margin-bottom:8px">';
        orderedAwaiting.forEach(function (r) {
          var isChipMatch = Boolean(cleanCurAwId) && String(r.hospitalIdNumber || "").trim().toUpperCase() === cleanCurAwId;
          body += '<button type="button" class="bold-hid-badge ' + (isChipMatch ? "matched" : "") + '" data-hid-chip="' + esc(r.hospitalIdNumber) + '">#' + r.serialNumber + ' • ' + esc(r.hospitalIdNumber) + '</button>';
        });
        body += '</div>' +
          '<div class="field" style="margin-bottom:8px"><input type="text" id="awaitVerifyId" value="' + esc(sv.verifyHid || "") + '" placeholder="Type exact ID Number to verify &amp; Sign-Out…" autocomplete="off" /></div>' +
          '<div id="awaitRevealArea">' + renderAwaitRevealHtml(orderedAwaiting, sv.verifyHid || "", sv.selectedFeedback || "", sv.selectedStars || null, sv.feedbackComment || "") + '</div>' +
          '</div>';
      }

      var awTodayStr = todayDisplay();
      var awCompletedValid = timedOutRows.filter(function (x) { return x.turnaroundMinutes != null; });
      var awAvgMins = awCompletedValid.length
        ? awCompletedValid.reduce(function (acc, x) { return acc + Number(x.turnaroundMinutes || 0); }, 0) / awCompletedValid.length
        : 0;
      body += '<div class="excel-sheet-banner"><span>📊 Sheet: AWAITING_TIME_OUT_' + esc(dept.code || dept.name).replace(/\s+/g, "_") + '</span><span>' + orderedAwaiting.length + ' Row(s) • 9 Columns</span></div>' +
        renderTableSummaryStripHtml(orderedAwaiting, "Awaiting") +
        '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr>' +
        '<th>S/N</th><th>Full Name</th><th>ID Number</th><th>Phone Number</th><th>Day-1 / Today (DD/MM/YY)</th><th>Exact Sign-In Time</th><th>Time Spent Already</th><th>KPI Analysis</th><th>Status / Action</th>' +
        '</tr></thead><tbody id="awaitingTableBody">';

      if (orderedAwaiting.length === 0 && liveEntries.length === 0) {
        body += '<tr data-awaiting-empty="1"><td colspan="9" style="text-align:center;color:var(--muted);padding:24px">No patients awaiting sign-out right now.</td></tr>';
      } else {
        orderedAwaiting.forEach(function (r) {
          var kpiInMs = effectiveKpiStartEpochMs(r) || r.signedInEpochMs;
          var day1Ms = Number(r.originalSignedInEpochMs || r.signedInEpochMs || kpiInMs);
          var hasTwoClocks = Boolean(r.recheckedInEpochMs && r.originalSignedInEpochMs && Number(r.recheckedInEpochMs) !== day1Ms);
          var day1Label = r.originalDateDisplay || normalizeDateDisplay(r.dateDisplay, day1Ms);
          var elapsedMins = Math.max(0, (nowAwMs - kpiInMs) / 60000);
          var kpiOnTrack = elapsedMins <= 15;
          var kpiDelta = awCompletedValid.length ? ((elapsedMins - awAvgMins >= 0 ? "+" : "") + (elapsedMins - awAvgMins).toFixed(0) + "m vs avg") : "Target ≤15m";
          var kpiChip = '<span class="chip ' + (kpiOnTrack ? "chip-emerald" : "chip-coral") + '" style="font-size:10px">' + (kpiOnTrack ? "ON TRACK (≤15m)" : "AT RISK (>15m)") + '</span>' +
            '<div style="font-size:10px;color:var(--muted);margin-top:2px;font-family:monospace">' + esc(kpiDelta) + '</div>';
          body += '<tr data-awaiting-row-id="' + esc(r.id) + '" data-awaiting-serial="' + r.serialNumber + '">' +
            '<td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
            '<td>' + (staffMode
              ? ('<strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r))
              : '<span class="hidden-mask">🔒 HIDDEN (VERIFY ID)</span>') + '</td>' +
            '<td><span class="bold-hid-badge" data-open-signout="' + esc(r.id) + '">' + esc(r.hospitalIdNumber) + '</span></td>' +
            '<td>' + (staffMode
              ? '<span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span>'
              : '<span class="hidden-mask">••••••••••</span>') + '</td>' +
            '<td style="font-family:monospace;font-weight:800;white-space:nowrap"><div style="color:var(--brand)">D1: ' + esc(day1Label) + '</div><div style="font-size:10.5px;color:#0F766E">Pick: ' + esc(awTodayStr) + '</div></td>' +
            '<td style="font-family:monospace;font-weight:800;white-space:nowrap">' + esc(fmtExactTime(kpiInMs)) +
              (hasTwoClocks ? ('<div style="font-size:10px;color:#6B21A8">Day 1: ' + esc(day1Label + ' ' + fmtExactTime(day1Ms)) + '</div>') : '') + '</td>' +
            '<td style="font-family:monospace;font-weight:800;color:var(--amber-text);white-space:nowrap">' +
              '<span data-live-wait-since="' + esc(kpiInMs) + '">' + esc(fmtWaitDifference(kpiInMs, null, nowAwMs)) + '</span>' +
              (hasTwoClocks ? ('<div style="font-size:10px;color:#6B21A8">Day-1 Wait: <span data-live-wait-since="' + esc(day1Ms) + '">' + esc(fmtWaitDifference(day1Ms, null, nowAwMs)) + '</span></div>') : '') +
            '</td>' +
            '<td style="white-space:nowrap">' + kpiChip + '</td>' +
            '<td><div class="row-wrap" style="gap:6px">' +
              (staffMode ? '<span class="awaiting-status-pill">Awaiting Timeout</span>' : '') +
              '<button type="button" class="btn btn-primary" style="min-height:48px;padding:6px 12px" data-open-signout="' + esc(r.id) + '">Verify ID &amp; Sign-Out</button>' +
            '</div></td></tr>';
        });
        if (staffMode && liveEntries.length > 0) {
          var savedSnMap = {};
          orderedAwaiting.forEach(function (r) { savedSnMap[Number(r.serialNumber || 0)] = true; });
          liveEntries.forEach(function (entry) {
            var eSn = Number(entry.serial_number || 0) > 0 ? Number(entry.serial_number) : nextSn;
            if (!savedSnMap[eSn]) {
              body += renderLiveEntryRowHtml(entry, nextSn);
            }
          });
        }
      }
      body += '</tbody></table></div>';
    } else if (sv.stage === "UNPICKED_MEDICATION") {
      var staffUnpickedMode = isStaffMonitorMode();
      var nowUpMs = Date.now();
      var upTodayStr = todayDisplay();
      var allCancelledPrev = Array.isArray(state.cancelledPrevDayRecords) ? state.cancelledPrevDayRecords : [];
      var scopedCancelledPrev = prevScope === "ALL"
        ? allCancelledPrev
        : allCancelledPrev.filter(function (c) { return c.departmentId === dept.id; });
      body += renderModeBannerHtml("UNPICKED_MEDICATION");

      body += '<div class="card" style="margin-bottom:12px;padding:10px 12px">' +
        '<div class="row-between" style="gap:8px;flex-wrap:wrap">' +
        '  <span style="font-size:12px;font-weight:800;color:var(--brand)">List Scope:</span>' +
        '  <div class="row-wrap" style="gap:6px">' +
        '    <button type="button" class="range-chip ' + (prevScope !== "ALL" ? "active" : "") + '" data-prev-scope="' + esc(dept.id) + '">' + esc(dept.name) + ' (' + prevDaysDeptCount + ')</button>' +
        '    <button type="button" class="range-chip ' + (prevScope === "ALL" ? "active" : "") + '" data-prev-scope="ALL">All Departments (' + prevDaysAllCount + ')</button>' +
        (staffUnpickedMode ? ('    <button type="button" class="range-chip ' + (moodDashState.showCancelledPrevTable ? "active" : "") + '" data-toggle-cancelled-table="1">Cancelled Table (' + scopedCancelledPrev.length + ')</button>') : '') +
        '  </div>' +
        '</div></div>';

      if (prevListRows.length > 0 && !moodDashState.showCancelledPrevTable) {
        var cleanCurUpId = String(sv.verifyHid || "").trim().toUpperCase();
        body += '<div class="card" style="margin-bottom:12px">' +
          '<div style="font-size:12px;font-weight:800;color:var(--brand);margin-bottom:8px">Verify Bold ID Number to Reveal &amp; Sign-Out:</div>' +
          '<div class="row-wrap" style="margin-bottom:8px">';
        prevListRows.forEach(function (r) {
          var isUpMatch = Boolean(cleanCurUpId) && String(r.hospitalIdNumber || "").trim().toUpperCase() === cleanCurUpId;
          var rOrigDate = r.originalDateDisplay || normalizeDateDisplay(r.dateDisplay, r.signedInEpochMs);
          body += '<button type="button" class="bold-hid-badge ' + (isUpMatch ? "matched" : "") + '" data-hid-chip="' + esc(r.hospitalIdNumber) + '">' + esc(fmtDayName(rOrigDate, r.originalSignedInEpochMs || r.signedInEpochMs)) + ' ' + esc(rOrigDate) + ' #' + r.serialNumber + ' • ' + esc(r.hospitalIdNumber) + '</button>';
        });
        body += '</div>' +
          '<div class="field" style="margin-bottom:8px"><input type="text" id="awaitVerifyId" value="' + esc(sv.verifyHid || "") + '" placeholder="Type exact ID Number to verify, reveal &amp; sign out…" autocomplete="off" /></div>' +
          '<div id="awaitRevealArea">' + renderAwaitRevealHtml(prevListRows, sv.verifyHid || "", sv.selectedFeedback || "", null, sv.feedbackComment || "") + '</div>' +
          '</div>';
      }

      if (staffUnpickedMode && moodDashState.showCancelledPrevTable) {
        body += '<div class="excel-sheet-banner" style="background:#7F1D1D"><span>🗂 Sheet: CANCELLED_PREV_DAY_PATIENTS</span><span>' + scopedCancelledPrev.length + ' Record(s) • Local-Only (Zero PII in Cloud)</span></div>';
        if (scopedCancelledPrev.length === 0) {
          body += '<div class="card" style="text-align:center;color:var(--muted);padding:24px">No previous-day patients cancelled yet. Use <strong>Cancel + Note</strong> on any row in the active table.</div>';
        } else {
          body += '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr>' +
            '<th>S/N</th><th>Day-1 Date</th><th>Cancelled Date</th><th>Time</th><th>Department</th><th>Patient Name</th><th>ID Number</th><th>Phone Number</th><th>Reason / Comment</th><th>Cancelled By</th>' +
            '</tr></thead><tbody>';
          scopedCancelledPrev.forEach(function (c) {
            body += '<tr>' +
              '<td><span class="sn-badge">#' + esc(c.serialNumber || "—") + '</span></td>' +
              '<td style="font-family:monospace;font-weight:800;white-space:nowrap">' + esc(c.day1DateDisplay || "—") + '</td>' +
              '<td style="font-family:monospace;font-weight:800;color:#991B1B;white-space:nowrap">' + esc(c.cancelledDateDisplay || "—") + '</td>' +
              '<td style="font-family:monospace;white-space:nowrap">' + esc(c.cancelledTimeDisplay || "—") + '</td>' +
              '<td><strong>' + esc(c.departmentName || c.departmentId || "—") + '</strong></td>' +
              '<td><strong>' + esc(c.patientName || "—") + '</strong></td>' +
              '<td><span style="font-family:monospace;font-weight:800;color:var(--brand)">' + esc(c.hospitalIdNumber || "—") + '</span></td>' +
              '<td style="font-family:monospace">' + esc(c.phoneNumber || "—") + '</td>' +
              '<td style="min-width:200px;font-size:12.5px">' + esc(c.reasonComment || "—") + '</td>' +
              '<td style="white-space:nowrap;font-size:11.5px">' + esc(c.cancelledBy || "Staff") + '</td>' +
              '</tr>';
          });
          body += '</tbody></table></div>';
        }
      } else if (prevListRows.length === 0) {
        body += '<div class="card" style="text-align:center;color:var(--muted);padding:28px">No unresolved previous-day Awaiting Time-Out patients in this view.</div>';
      } else {
        body += '<div class="excel-sheet-banner"><span>📊 Sheet: PREV_DAYS_AWAITING</span><span>' + prevListRows.length + ' Row(s) • 11 Columns</span></div>' +
          renderTableSummaryStripHtml(prevListRows, "Prev Days") +
          '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr>' +
          '<th>S/N</th><th>Department</th><th>Patient Name</th><th>ID Number</th><th>Phone Number</th><th>Day</th><th>Day-1 / Today (DD/MM/YY)</th><th>Day-1 Sign-In</th><th>Continuous Day-1 Wait</th><th>KPI Analysis</th><th>Actions</th>' +
          '</tr></thead><tbody>';
        prevListRows.forEach(function (r) {
          var rDept = getDepartmentById(r.departmentId);
          var day1Ms = Number(r.originalSignedInEpochMs || r.signedInEpochMs || 0);
          var day1Date = r.originalDateDisplay || normalizeDateDisplay(r.dateDisplay, day1Ms);
          body += '<tr>' +
            '<td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
            '<td><strong>' + esc(rDept ? rDept.name : r.departmentId) + '</strong></td>' +
            '<td>' + (staffUnpickedMode
              ? ('<strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r))
              : '<span class="hidden-mask">🔒 HIDDEN (VERIFY ID)</span>') + '</td>' +
            '<td><span class="bold-hid-badge" data-open-signout="' + esc(r.id) + '">' + esc(r.hospitalIdNumber) + '</span></td>' +
            '<td>' + (staffUnpickedMode
              ? '<span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span>'
              : '<span class="hidden-mask">••••••••••</span>') + '</td>' +
            '<td style="font-weight:800;white-space:nowrap">' + esc(fmtDayName(day1Date, day1Ms)) + '</td>' +
            '<td style="font-family:monospace;font-weight:800;white-space:nowrap"><div style="color:var(--brand)">D1: ' + esc(day1Date) + '</div><div style="font-size:10.5px;color:#0F766E">Today: ' + esc(upTodayStr) + '</div></td>' +
            '<td style="font-family:monospace;font-weight:800;white-space:nowrap">' + esc(fmtExactTime(day1Ms)) + '</td>' +
            '<td style="font-family:monospace;font-weight:800;color:var(--amber-text);white-space:nowrap" data-live-wait-since="' + esc(day1Ms) + '">' + esc(fmtWaitDifference(day1Ms, null, nowUpMs)) + '</td>' +
            '<td style="white-space:nowrap"><span class="chip chip-coral" style="font-size:10px">DAY-1+ CARRYOVER</span><div style="font-size:10px;color:var(--muted);margin-top:2px">SLA Breach (&gt;15m)</div></td>' +
            '<td><div class="row-wrap" style="gap:6px">' +
              '<button type="button" class="btn btn-primary" style="min-height:48px;padding:6px 12px" data-open-signout="' + esc(r.id) + '">Verify ID &amp; Sign-Out</button>' +
              (staffUnpickedMode ? ('<button type="button" class="btn btn-coral" style="min-height:48px;padding:6px 12px" data-prev-cancel="' + esc(r.id) + '">Cancel + Note</button>') : '') +
            '</div></td>' +
            '</tr>';
        });
        body += '</tbody></table></div>';
      }
    } else {
      var staffTimeOutMode = isStaffMonitorMode();
      body += renderModeBannerHtml("TIME_OUT");
      if (!staffTimeOutMode) {
        body += '<div class="card" style="text-align:center;color:var(--muted);padding:32px;border-color:var(--brand)">' +
          '<h3 style="margin:0 0 6px;color:var(--brand)">🔒 TIME-OUT PAGE CONCEALED</h3>' +
          '<div>Completed visits on the Time Out page are hidden in Patient Mode for privacy. Switch to Staff Mode to review completed records.</div>' +
          '</div>';
      } else {
        var toValid = timedOutRows.filter(function (r) { return r.turnaroundMinutes != null; });
        var toAvg = toValid.length
          ? toValid.reduce(function (acc, r) { return acc + Number(r.turnaroundMinutes || 0); }, 0) / toValid.length
          : 0;
        var toWithin = toValid.filter(function (r) { return r.within15Mins != null ? Boolean(r.within15Mins) : Number(r.turnaroundMinutes || 0) <= 15; }).length;
        var toPct = toValid.length ? Math.round((toWithin / toValid.length) * 100) : 0;
        body += '<div class="card" style="margin-bottom:10px;padding:10px 12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between">' +
          '  <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
          '    <span class="chip chip-emerald">Completed Today: ' + timedOutRows.length + '</span>' +
          '    <span class="chip chip-sky">Avg Wait: ' + toAvg.toFixed(1) + ' min</span>' +
          '    <span class="chip ' + (toPct >= 80 ? "chip-emerald" : "chip-amber") + '">≤15 Min KPI: ' + toWithin + '/' + toValid.length + ' (' + toPct + '%)</span>' +
          '  </div>' +
          '  <button type="button" class="mood-chip-btn ' + (moodDashState.timeOutKpiOpen ? "active" : "") + '" data-timeout-kpi-toggle="1">' + (moodDashState.timeOutKpiOpen ? "Show Time-Out Table" : "KPI & Mood Analysis") + '</button>' +
          '</div>';
        if (moodDashState.timeOutKpiOpen) {
          body += renderWaitTimeHistogramHtml(timedOutRows, dept.name + " — Time-Out Wait-Time Histogram", "Completed visit wait-time distribution vs 15-min SLA target");
          body += renderMoodFeedbackDashboardHtml(state.records.filter(function (r) { return r.departmentId === dept.id; }), {
            role: "department",
            currentDepartment: dept.name,
            title: dept.name + " — Time-Out Mood Feedback & KPI Analysis"
          });
        } else if (timedOutRows.length === 0) {
          body += '<div class="card" style="text-align:center;color:var(--muted);padding:28px">No completed sign-outs yet today. Tap <strong>KPI &amp; Mood Analysis</strong> above to inspect the full diverging mood dashboard &amp; historical trends.</div>';
        } else {
        body += '<div class="excel-sheet-banner"><span>📊 Sheet: TIME_OUT_' + esc(dept.code || dept.name).replace(/\s+/g, "_") + '</span><span>' + timedOutRows.length + ' Row(s) • 10 Columns</span></div>' +
          renderTableSummaryStripHtml(timedOutRows, "Time-Out") +
          '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>S/N</th><th>Date</th><th>Patient Name</th><th>Hospital ID</th><th>Phone</th><th>Exact Time In</th><th>Exact Time Out</th><th>Wait Duration</th><th>Feedback</th><th>Status</th></tr></thead><tbody>';
        timedOutRows.forEach(function (r) {
          var kpiInMs = effectiveKpiStartEpochMs(r) || r.signedInEpochMs;
          var inDay = kpiInMs ? normalizeDateDisplay(todayDisplay(kpiInMs), kpiInMs) : r.dateDisplay;
          var inLabel = (inDay && inDay !== r.dateDisplay) ? (inDay + " " + fmtExactTime(kpiInMs)) : fmtExactTime(kpiInMs);
          body += '<tr><td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
            '<td style="font-family:monospace;font-weight:800;white-space:nowrap">' + esc(r.dateDisplay) + '</td>' +
            '<td>' + (staffTimeOutMode
              ? ('<strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r))
              : '<span class="hidden-mask">🔒 HIDDEN (HISTORY ONLY)</span>') + '</td>' +
            '<td>' + (staffTimeOutMode
              ? ('<span class="bold-id-cell">' + esc(r.hospitalIdNumber) + '</span>')
              : '<span class="hidden-mask">••••••</span>') + '</td>' +
            '<td>' + (staffTimeOutMode
              ? ('<span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span>')
              : '<span class="hidden-mask">••••••••••</span>') + '</td>' +
            '<td style="font-family:monospace;white-space:nowrap">' + esc(inLabel) + '</td>' +
            '<td style="font-family:monospace;font-weight:800;color:var(--emerald-text);white-space:nowrap">' + esc(fmtExactTime(r.signedOutEpochMs)) + '</td>' +
            '<td style="font-family:monospace;font-weight:700;white-space:nowrap">' + esc(fmtWaitDifference(kpiInMs, r.signedOutEpochMs)) + '</td>' +
            '<td>' + renderFeedbackDisplayHtml(r) + '</td>' +
            '<td><span class="chip chip-emerald">Completed</span>' + renderMedicationCollectionBadgesHtml(r) + '</td></tr>';
        });
        body += '</tbody></table></div>';
        }
      }
    }

    var stageVoiceOn = isVoiceoverActiveForDept(dept.id);
    var stageStaffOn = isStaffMonitorMode();
    var stageInstallLabel = state.updateInfo.available ? "Update App" : "Install App";
    return '<div class="fullscreen-stage">' +
      '<div class="stage-header">' +
      '  <div class="stage-header-left">' +
      '    <button type="button" class="pill-btn" data-action="close-stage">← Back</button>' +
      '    <div style="font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(dept.name) + ' • ' + title + ' • Pg ' + pageState.activePage + '</div>' +
      '  </div>' +
      '  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
      '    <span class="stage-datetime-pill" id="stageLiveDateTime">' + esc(fmtLiveDate()) + ' • ' + esc(fmtLiveClock()) + '</span>' +
      '    ' + renderModePillButtonHtml(true) +
      '    <button type="button" class="pill-btn" data-open-share-page="STAGE" data-share-title="' + esc(dept.name + " " + title) + '">📤 Share</button>' +
      '    <button type="button" class="pill-btn" data-dept-voiceover="' + esc(dept.id) + '" aria-pressed="' + (stageVoiceOn ? "true" : "false") + '" style="min-height:48px;background:' + (stageVoiceOn ? "#059669" : "#475569") + ';color:#fff;border-color:rgba(255,255,255,0.45)">' + (stageVoiceOn ? "🔊 ON" : "🔇 OFF") + '</button>' +
      '    <button type="button" class="btn-minimize-page" data-action="minimize-page" aria-label="Minimize page" title="Minimize">🗕 Minimize</button>' +
      '    ' + renderTopDropdownMenu(true, stageInstallLabel) +
      '  </div>' +
      '</div>' +
      '<div class="stage-switcher">' +
      '  <button type="button" class="stage-switch-btn ' + (sv.stage === "TIME_IN" ? "active" : "") + '" data-open-stage="TIME_IN" data-dept-id="' + esc(dept.id) + '">TIME-IN (' + allRows.length + ')</button>' +
      '  <button type="button" class="stage-switch-btn ' + (sv.stage === "AWAITING" ? "active" : "") + '" data-open-stage="AWAITING" data-dept-id="' + esc(dept.id) + '">AWAITING-TIME-OUT (' + awaitingRows.length + ')</button>' +
      '  <button type="button" class="stage-switch-btn ' + (sv.stage === "UNPICKED_MEDICATION" ? "active" : "") + '" data-open-stage="UNPICKED_MEDICATION" data-dept-id="' + esc(dept.id) + '">PREV DAYS AWAITING (' + prevDaysDeptCount + ')</button>' +
      (stageStaffOn
        ? ('  <button type="button" class="stage-switch-btn ' + (sv.stage === "TIME_OUT" ? "active" : "") + '" data-open-stage="TIME_OUT" data-dept-id="' + esc(dept.id) + '">TIME-OUT (' + timedOutRows.length + ')</button>')
        : '') +
      '</div>' +
      '<div class="stage-body stage-body-full">' + body + '</div></div>';
  }

  function renderFullScreenModal() {
    var m = state.modal;
    if (!m) return "";
    var title = "";
    var content = "";

    if (m.type === "SIGN_IN") {
      var dept = getDepartmentById(m.deptId);
      var today = todayDisplay();
      var pageState = dept ? getSheetPageState(dept.id) : { activePage: 1, pageId: "" };
      var nextSn = dept ? nextSerialForDept(dept.id, today, pageState.pageId) : 1;
      var sameDraft = state.signInDraft && state.signInDraft.deptId === m.deptId;
      var siName = sameDraft ? (state.signInDraft.patientName || "") : "";
      var siHid = sameDraft ? (state.signInDraft.hospitalIdNumber || "") : "";
      var siPhone = sameDraft ? (state.signInDraft.phoneNumber || "") : "";
      title = "Time-In Patient — " + (dept ? dept.name : "") + " (S/N #" + nextSn + ")";
      content = '<form id="signInPatientForm" data-dept-id="' + esc(m.deptId) + '">' +
        '<div class="row-wrap" style="margin-bottom:12px">' +
        '  <span class="sn-badge" style="font-size:13px;padding:6px 12px">S/N #' + nextSn + '</span>' +
        '  <span class="chip chip-sky">' + esc(today) + ' • ' + esc(fmtTime(Date.now())) + '</span>' +
        '  <span class="chip chip-emerald">Sheet Page ' + pageState.activePage + '</span>' +
        '</div>' +
        '<div class="field"><label>Patient Full Name *</label><input type="text" id="siName" value="' + esc(siName) + '" required placeholder="e.g. Amina Bello" autocomplete="off" />' +
        '<div id="siAutoPopup">' + renderAutofillPopupHtml(findReturningPatients(siName, 5, siHid, siPhone), "MODAL") + '</div></div>' +
        '<div class="field"><label>Hospital ID Number *</label><input type="text" id="siHid" value="' + esc(siHid) + '" required placeholder="e.g. HOSP-1042" autocomplete="off" /></div>' +
        '<div class="field"><label>Phone Number *</label><input type="tel" id="siPhone" value="' + esc(siPhone) + '" required placeholder="PHONE NUMBER *" autocomplete="off" /></div>' +
        '<div id="siUnpickedMatch">' + renderUnpickedMatchBannerHtml(m.deptId, siName, siHid, siPhone) + '</div>' +
        '<button type="submit" class="btn btn-emerald btn-full">Confirm Patient Sign-In (S/N #' + nextSn + ')</button></form>';
    } else if (m.type === "CANCEL_PREV_DAY") {
      var cRec = state.records.find(function (r) { return r && r.id === m.recordId; });
      if (!cRec) return "";
      var cDept = getDepartmentById(cRec.departmentId);
      var cDay1Date = cRec.originalDateDisplay || normalizeDateDisplay(cRec.dateDisplay, cRec.originalSignedInEpochMs || cRec.signedInEpochMs);
      title = "Cancel Previous-Day Patient — S/N #" + cRec.serialNumber;
      content = '<form id="cancelPrevDayForm" data-rec-id="' + esc(cRec.id) + '">' +
        '<div class="card" style="margin-bottom:12px;background:#FEF2F2;border-color:#FCA5A5">' +
        '  <div style="font-weight:800;color:#991B1B">' + esc(cRec.patientName || "Patient") + ' • ' + esc(cRec.hospitalIdNumber || "") + '</div>' +
        '  <div style="font-size:12px;color:#7F1D1D;margin-top:3px">' + esc(cDept ? cDept.name : cRec.departmentId) + ' • Day-1: ' + esc(cDay1Date) + ' • Today: ' + esc(todayDisplay()) + '</div>' +
        '</div>' +
        '<div class="field"><label for="cancelPrevReason">Reason for Cancellation (Required) *</label>' +
        '<textarea id="cancelPrevReason" rows="3" required placeholder="State why this patient is being removed from the Previous Days list..." style="width:100%;padding:10px;border:1px solid var(--border);border-radius:10px;font:inherit"></textarea></div>' +
        '<div class="row-wrap" style="gap:8px">' +
        '  <button type="submit" class="btn btn-coral" style="flex:1;min-height:48px">Confirm Cancel &amp; Save to Table</button>' +
        '  <button type="button" class="btn btn-outline" style="min-height:48px" data-action="close-modal">Close</button>' +
        '</div></form>';
    } else if (m.type === "EDIT_RECORD") {
      var editRec = state.records.find(function (r) { return r && r.id === m.recordId; });
      if (!editRec) return "";
      title = "Edit Saved Row — S/N #" + editRec.serialNumber;
      content = '<form id="editSavedRecordForm" data-rec-id="' + esc(editRec.id) + '">' +
        '<div class="row-wrap" style="margin-bottom:12px">' +
        '  <span class="sn-badge" style="font-size:13px;padding:6px 12px">S/N #' + editRec.serialNumber + '</span>' +
        '  <span class="chip chip-sky">' + esc(editRec.dateDisplay || todayDisplay()) + '</span>' +
        '</div>' +
        '<div class="field"><label>Patient Full Name *</label><input type="text" id="erName" value="' + esc(editRec.patientName || "") + '" required autocomplete="off" /></div>' +
        '<div class="field"><label>Hospital ID Number *</label><input type="text" id="erHid" value="' + esc(editRec.hospitalIdNumber || "") + '" required autocomplete="off" /></div>' +
        '<div class="field"><label>Phone Number *</label><input type="tel" id="erPhone" value="' + esc(editRec.phoneNumber || "") + '" required autocomplete="off" /></div>' +
        '<div class="row-wrap" style="gap:8px">' +
        '  <button type="submit" class="btn btn-emerald" style="flex:1;min-height:48px">Re-Save</button>' +
        '  <button type="button" class="btn btn-coral" style="min-height:48px" data-cancel-saved-row="' + esc(editRec.id) + '">Delete</button>' +
        '</div></form>';
    } else if (m.type === "SIGN_OUT") {
      var rec = state.records.find(function (r) { return r.id === m.recordId; });
      if (!rec) return "";
      var soMatchedInit = String(m.verifyId || "").trim().toUpperCase() !== "" &&
        String(m.verifyId || "").trim().toUpperCase() === String(rec.hospitalIdNumber || "").trim().toUpperCase();
      var showFb = Boolean(soMatchedInit && m.showFeedbackPad);
      title = "Verify ID & Sign-Out — S/N #" + rec.serialNumber;
      content = '<form id="signOutPatientForm" data-rec-id="' + esc(rec.id) + '">' +
        '<div class="card" style="margin-bottom:12px;background:var(--sky-bg);border-color:var(--sky-border)">' +
        '<div style="font-weight:800;color:var(--sky-text)">🔒 Enter Your Bold ID Number to Confirm Identity</div>' +
        '<div style="font-size:12px;color:var(--sky-text);margin-top:4px">S/N #' + rec.serialNumber + ' • Signed in at ' + esc(fmtTime(rec.signedInEpochMs)) + '</div></div>' +
        '<div class="field"><label>Enter Patient ID Number *</label><input type="text" id="soVerifyId" value="' + esc(m.verifyId || "") + '" required placeholder="Enter exact boldly written ID Number" autocomplete="off" /></div>' +
        '<div id="soRevealArea">' + renderSignOutRevealHtml(rec, m.verifyId || "") + '</div>' +
        '<div class="signout-feedback-row">' +
        '  <button type="button" id="soFeedbackToggleBtn" class="feedback-icon-toggle ' + (showFb ? "open" : "") + '" data-action="toggle-so-feedback" aria-expanded="' + (showFb ? "true" : "false") + '"' + (soMatchedInit ? "" : " disabled") + '>💬 ' + (showFb ? "Hide HAPPY OR NOT" : ((m.feedbackComment || m.selectedFeedback) ? "Edit HAPPY OR NOT" : "HAPPY OR NOT")) + '</button>' +
        '  <span id="soFeedbackHint" style="font-size:12px;color:var(--muted)">' + (soMatchedInit ? "Optional: tap feedback icon to write a comment." : "Verify your ID first to enable feedback &amp; Sign-Out.") + '</span>' +
        '</div>' +
        '<div id="soFeedbackDrawer" style="display:' + (showFb ? "block" : "none") + ';margin-bottom:14px">' +
        '  <div id="soFeedbackArea">' + renderFeedbackBadges(m.selectedFeedback || "", m.selectedStars || null, m.feedbackComment || "", "so") + '</div>' +
        '</div>' +
        '<button type="submit" id="soFinalSignOutBtn" class="btn btn-emerald btn-full"' + (soMatchedInit ? "" : " disabled") + '>Sign-Out</button></form>';
    } else if (m.type === "PHARM_CHECKIN") {
      var pipe = getPharmacyPipeline();
      title = "Pharmacy Check-In (Name & ID)";
      content = '<form id="pharmCheckInForm">' +
        '<div class="field"><label>Quick Pick from Records Awaiting Consultation (' + pipe.awaitingConsult.length + ')</label>' +
        '<select id="pcPreset"><option value="">— Enter manually or pick waiting patient —</option>' +
        pipe.awaitingConsult.map(function (r) {
          return '<option value="' + esc(r.id) + '">' + esc(r.patientName) + ' (' + esc(r.hospitalIdNumber) + ')</option>';
        }).join("") + '</select></div>' +
        '<div class="field"><label>Patient Full Name</label><input type="text" id="pcName" required placeholder="Patient Full Name" /></div>' +
        '<div class="field"><label>Hospital ID Number</label><input type="text" id="pcHid" required placeholder="e.g. HOSP-1042" /></div>' +
        '<div class="field"><label>Phone Number</label><input type="tel" id="pcPhone" placeholder="PHONE NUMBER" /></div>' +
        '<div class="field"><label>Prescription Note (Optional)</label><input type="text" id="pcRx" /></div>' +
        '<button type="submit" class="btn btn-emerald btn-full">Check In to Pharmacy (Awaiting Sign-Out)</button></form>';
    } else if (m.type === "EDIT_CRED") {
      var prof = state.profiles.find(function (p) { return p.id === m.profileId; });
      if (!prof) return "";
      title = "Edit Login — " + prof.fullName;
      content = '<form id="editCredForm" data-profile-id="' + esc(prof.id) + '">' +
        '<div class="field"><label>Display Name</label><input type="text" id="ecName" required value="' + esc(prof.fullName) + '" /></div>' +
        '<div class="field"><label>Department / Admin Email</label><input type="email" id="ecEmail" required value="' + esc(prof.email) + '" /></div>' +
        '<div class="field"><label>New Password (leave blank to keep current)</label><input type="password" id="ecPass" placeholder="Enter new password" /></div>' +
        '<button type="submit" class="btn btn-emerald btn-full">Save &amp; Activate Real Login</button></form>';
    } else if (m.type === "ADD_DEPT") {
      title = "Add Hospital Department";
      content = '<form id="addDeptForm">' +
        '<div class="field"><label>Department Name</label><input type="text" id="adName" required placeholder="e.g. DENTAL CLINIC" /></div>' +
        '<div class="field"><label>Department Code</label><input type="text" id="adCode" required placeholder="e.g. DENTAL" /></div>' +
        '<button type="submit" class="btn btn-emerald btn-full">Create Department</button></form>';
    } else if (m.type === "INSTALL_GUIDE") {
      var ua = navigator.userAgent || "";
      var isIosDev = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      var isAndroidDev = /android/i.test(ua);
      var isInApp = /FBAN|FBAV|Instagram|WhatsApp|Line\/|wv\)|; wv/i.test(ua);
      var curUrl = window.location.href;
      title = "Install MEDBUTRACK as Full-Screen App";
      content = (isInApp
        ? '<div class="card" style="margin-bottom:12px;background:var(--amber-bg);border-color:var(--amber-border);color:var(--amber-text)">' +
          '<strong>In-App Browser Detected:</strong> Apps like WhatsApp, Gmail, or chat previews hide the Install button. Tap the <strong>⋮ / Open in Chrome / Safari</strong> menu and open this link directly in Chrome, Edge, or Safari:</div>'
        : '') +
        '<div class="card" style="margin-bottom:12px">' +
        '  <div style="font-size:12px;font-weight:800;color:var(--muted);margin-bottom:6px">DIRECT APP LINK</div>' +
        '  <div style="font-family:monospace;font-size:12px;word-break:break-all;margin-bottom:10px">' + esc(curUrl) + '</div>' +
        '  <button type="button" class="btn btn-soft btn-full" data-action="copy-app-url">Copy App Link</button>' +
        '</div>' +
        '<div class="grid-2">' +
        '  <div class="card" style="' + (isAndroidDev ? 'border-color:var(--emerald)' : '') + '"><h3 style="margin:0 0 8px;color:var(--brand)">Android Phone / Tablet (Chrome / Edge)</h3>' +
        '    <ol style="margin:0;padding-left:18px;font-size:13px;color:var(--muted)">' +
        '      <li>Make sure this page is open in <strong>Google Chrome</strong> or <strong>Microsoft Edge</strong> (not an in-app preview).</li>' +
        '      <li>Tap the browser menu <strong>⋮</strong> (top-right).</li>' +
        '      <li>Tap <strong>Add to Home screen</strong> → <strong>Install</strong> (or <strong>Install app</strong>).</li>' +
        '    </ol></div>' +
        '  <div class="card" style="' + (isIosDev ? 'border-color:var(--emerald)' : '') + '"><h3 style="margin:0 0 8px;color:var(--brand)">iPhone / iPad (Safari)</h3>' +
        '    <ol style="margin:0;padding-left:18px;font-size:13px;color:var(--muted)">' +
        '      <li>Open this link in <strong>Safari</strong>.</li>' +
        '      <li>Tap the <strong>Share</strong> icon (square with upward arrow).</li>' +
        '      <li>Tap <strong>Add to Home Screen</strong> → <strong>Add</strong>.</li>' +
        '    </ol></div>' +
        '  <div class="card"><h3 style="margin:0 0 8px;color:var(--brand)">Windows PC / Laptop (Edge / Chrome)</h3>' +
        '    <ol style="margin:0;padding-left:18px;font-size:13px;color:var(--muted)">' +
        '      <li>Click the <strong>Install App</strong> icon on the right side of the address bar, OR open <strong>… / ⋮ → Apps → Install this site as an app</strong>.</li>' +
        '      <li>Or click below to download the 1-click Windows full-screen shortcut:</li>' +
        '    </ol>' +
        '    <button type="button" class="btn btn-outline btn-full" style="margin-top:10px" data-action="download-cmd">Download Windows Shortcut (.cmd)</button></div>' +
        '</div>';
    } else if (m.type === "LOGO_MANAGER") {
      var curLogo = getAppLogoSrc();
      var isLocked = Boolean(state.logoLocked);
      var hasCustomLogo = isSafeLogoUrl(state.hospital && state.hospital.logoDataUrl);
      title = "Pick, Paste & Lock App Logo";
      content = '<div class="card" style="margin-bottom:12px">' +
        '  <div class="row-between" style="gap:12px;align-items:center">' +
        '    <div class="row-wrap" style="gap:12px;align-items:center;flex:1">' +
        '      <img src="' + esc(curLogo) + '" alt="Current App Logo" class="logo-picker-preview" />' +
        '      <div>' +
        '        <div style="font-size:14px;font-weight:800;color:var(--brand)">' + esc(state.hospital.name) + '</div>' +
        '        <div style="font-size:12px;color:var(--muted);margin-top:2px">' + (isLocked ? "🔒 Logo is locked against changes." : "Unlocked — pick a photo or paste an image/link below.") + '</div>' +
        '      </div>' +
        '    </div>' +
        '    <button type="button" class="btn ' + (isLocked ? "btn-amber" : "btn-emerald") + '" data-action="toggle-logo-lock">' + (isLocked ? "🔓 Unlock Logo" : "🔒 Lock Logo") + '</button>' +
        '  </div>' +
        '</div>' +
        '<div class="card" style="margin-bottom:12px">' +
        '  <div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:8px">Pick or Paste New Logo</div>' +
        '  <input type="file" id="logoFileInput" accept="image/*" style="display:none" ' + (isLocked ? "disabled" : "") + ' />' +
        '  <div class="row-wrap" style="margin-bottom:10px">' +
        '    <button type="button" class="btn btn-primary" style="flex:1" data-action="pick-logo-file" ' + (isLocked ? "disabled" : "") + '>📁 Pick Logo Image</button>' +
        '    <button type="button" class="btn btn-soft" style="flex:1" data-action="paste-logo-clipboard" ' + (isLocked ? "disabled" : "") + '>📋 Paste from Clipboard</button>' +
        '  </div>' +
        '  <div class="field" style="margin-bottom:8px"><label>Or Paste Image URL (https:// or data:image/...)</label>' +
        '    <input type="text" id="logoPasteUrlInput" placeholder="https://example.com/logo.png (or press Ctrl+V anywhere here)" autocomplete="off" ' + (isLocked ? "disabled" : "") + ' />' +
        '  </div>' +
        '  <div class="row-wrap">' +
        '    <button type="button" class="btn btn-emerald" style="flex:1" data-action="apply-logo-url" ' + (isLocked ? "disabled" : "") + '>Paste &amp; Apply Logo</button>' +
        (hasCustomLogo ? '<button type="button" class="btn btn-outline" data-action="reset-logo-default" ' + (isLocked ? "disabled" : "") + '>Reset Default</button>' : '') +
        '  </div>' +
        '</div>';
    } else if (m.type === "CLOUD_LOGIN") {
      title = "Connect Live Supabase Cloud Sync";
      content = '<form id="cloudLoginForm">' +
        '<div class="card" style="margin-bottom:12px;background:var(--sky-bg);border-color:var(--sky-border);color:var(--sky-text);font-size:13px">' +
        'Sign in with your Supabase Auth email &amp; password (for example, your Zoho email listed in Supabase Authentication → Users) to activate permanent two-way cloud sync.</div>' +
        (m.error ? '<div class="error-card">' + esc(m.error) + '</div>' : '') +
        '<div class="field"><label>Supabase Auth Email *</label><input type="email" id="clEmail" value="' + esc(m.email || "") + '" required placeholder="you@domain.com" autocomplete="username" /></div>' +
        '<div class="field"><label>Supabase Auth Password *</label><input type="password" id="clPassword" required placeholder="Enter your Supabase password" autocomplete="current-password" /></div>' +
        '<button type="submit" class="btn btn-emerald btn-full">Connect &amp; Sync Now</button>' +
        '</form>';
    } else if (m.type === "APP_QR_SHARE") {
      title = "Share App Link & QR Codes";
      content = '<div class="card" style="margin-bottom:12px;background:var(--sky-bg);border-color:var(--sky-border);color:var(--sky-text);font-size:13px">' +
        'Share MEDBUTRACK v' + esc(state.runningVersion) + ' (Build ' + esc(state.runningVersionCode) + ') across phones, tablets, laptops &amp; PCs. Edit either link anytime to regenerate its QR code instantly.</div>' +
        renderDualAppQrHubHtml("modal");
    } else if (m.type === "SHARE_EXPORT") {
      var shRows = buildShareRowsForScope(m.scopeKey || "ALL", m.deptId || "");
      var selDepts = m.selectedDepts || {};
      var selCount = Object.keys(selDepts).filter(function (k) { return selDepts[k]; }).length;
      title = "Share & Export Page (" + shRows.length + " rows)";
      content = '<div class="card" style="margin-bottom:12px;background:var(--sky-bg);border-color:var(--sky-border)">' +
        '<div class="row-between" style="gap:8px;flex-wrap:wrap">' +
        '  <div><div style="font-size:13px;font-weight:800;color:var(--brand)">Share App Link &amp; QR Code</div>' +
        '  <div style="font-size:12px;color:var(--muted)">Invite staff or patients with scannable QR codes</div></div>' +
        '  <button type="button" class="btn btn-primary" data-action="open-app-qr-share">📱 Open QR &amp; Links</button>' +
        '</div></div>' +
        '<div class="card" style="margin-bottom:12px">' +
        '<div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:6px">Share Live Within Hospital</div>' +
        '<div style="font-size:12px;color:var(--muted);margin-bottom:10px">Share directly to all units or click the Department Select icon to pick specific units.</div>' +
        '<div class="row-wrap">' +
        '  <button type="button" class="btn btn-emerald" style="flex:1" data-send-dept-share="ALL">🏥 All Depts</button>' +
        '  <button type="button" class="btn btn-outline" style="flex:1" data-toggle-dept-picker="1">🗂️ Select Depts (' + selCount + ')</button>' +
        '</div>' +
        (m.showDeptPicker ? ('<div class="dept-checklist">' + state.departments.map(function (d) {
          var checked = Boolean(selDepts[d.id]);
          return '<label class="dept-check-item"><input type="checkbox" data-toggle-share-dept="' + esc(d.id) + '" ' + (checked ? "checked" : "") + ' /><span>' + esc(d.name) + '</span></label>';
        }).join("") + '</div><button type="button" class="btn btn-primary btn-full" style="margin-top:8px" data-send-dept-share="SELECTED">Send to ' + (selCount || "Selected") + ' Dept(s)</button>') : '') +
        '</div>' +
        '<div class="card" style="margin-bottom:12px">' +
        '<div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:8px">Save &amp; Share PDF / Word (.doc) / CSV</div>' +
        '<div class="grid-2">' +
        '  <button type="button" class="btn btn-outline" data-share-fmt-save="PDF">💾 Save PDF (.pdf)</button>' +
        '  <button type="button" class="btn btn-primary" data-share-fmt-send="PDF">📄 Share PDF</button>' +
        '  <button type="button" class="btn btn-outline" data-share-fmt-save="WORD">💾 Save Word (.doc)</button>' +
        '  <button type="button" class="btn btn-teal" data-share-fmt-send="WORD">📝 Share Word</button>' +
        '</div>' +
        '<button type="button" class="btn btn-soft btn-full" style="margin-top:8px" data-share-fmt-save="CSV">📊 Save CSV Spreadsheet (.csv)</button>' +
        '</div>' +
        '<div class="card">' +
        '<div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:8px">Share Externally via Apps</div>' +
        '<div class="grid-2">' +
        '  <button type="button" class="btn btn-emerald" data-share-ext="WHATSAPP">💬 WhatsApp</button>' +
        '  <button type="button" class="btn btn-primary" data-share-ext="GMAIL">📧 Gmail</button>' +
        '  <button type="button" class="btn btn-soft" data-share-ext="ZOHO">✉️ Zoho Mail</button>' +
        '  <button type="button" class="btn btn-outline" data-share-ext="SYSTEM">📤 More Apps</button>' +
        '</div></div>';
    } else if (m.type === "PATIENT_CHAT_PICKER") {
      var pRec = state.records.find(function (r) { return r.id === m.recId; });
      if (pRec) {
        var pDept = getDepartmentById(pRec.departmentId);
        var pPharm = findPharmacyDeptPwa();
        var pCu = currentUser();
        var pMyDept = pCu && pCu.departmentId ? getDepartmentById(pCu.departmentId) : null;
        var pIn = fmtExactTime(pRec.signedInEpochMs);
        var pOut = pRec.signedOutEpochMs ? fmtExactTime(pRec.signedOutEpochMs) : "Awaiting Sign-Out";
        var pWait = fmtWaitDifference(pRec.signedInEpochMs, pRec.signedOutEpochMs, Date.now());
        var selectedTarget = m.targetDeptId || (pPharm && (isAccidentEmergencyDept(pMyDept) || isAccidentEmergencyDept(pDept)) ? pPharm.id : pRec.departmentId);
        var isPharmTarget = Boolean(pPharm && selectedTarget === pPharm.id);
        var isAeFlow = isPharmTarget && (isAccidentEmergencyDept(pMyDept) || isAccidentEmergencyDept(pDept) || m.forcePharmacy);
        title = isAeFlow ? ("A&E → Pharmacy Medication Dispatch — " + pRec.patientName) : ("Commence Live Chat — " + pRec.patientName);
        content = '<form id="patientChatForm" data-rec-id="' + esc(pRec.id) + '">' +
          '<div class="card" style="background:var(--sky-bg);border-color:var(--sky-border);margin-bottom:12px">' +
          '  <div style="font-size:15px;font-weight:900;color:var(--brand)">' + esc(pRec.patientName) + '</div>' +
          '  <div style="font-family:monospace;font-size:12px;margin-top:4px">ID: <strong>' + esc(pRec.hospitalIdNumber) + '</strong> • Phone: <strong>' + esc(pRec.phoneNumber || "—") + '</strong></div>' +
          '  <div style="font-family:monospace;font-size:11.5px;margin-top:4px;color:var(--muted)">Dept: ' + esc(pDept ? pDept.name : pRec.departmentId) + ' • In: ' + esc(pIn) + ' • Out: ' + esc(pOut) + ' • Diff: <strong>' + esc(pWait) + '</strong></div>' +
          '</div>' +
          '<div class="card" style="margin-bottom:12px">' +
          '  <div style="font-size:13px;font-weight:800;color:var(--brand);margin-bottom:8px">Choose Any Department to Chat With</div>' +
          '  <div class="monitor-dept-grid">' +
          '    <button type="button" class="monitor-dept-btn ' + (selectedTarget === "all-departments" ? "active" : "") + '" data-pick-patient-chat-dept="all-departments"><strong>All Departments (Broadcast)</strong><span>Notify every unit</span></button>' +
          state.departments.map(function (d) {
            return '<button type="button" class="monitor-dept-btn ' + (selectedTarget === d.id ? "active" : "") + '" data-pick-patient-chat-dept="' + esc(d.id) + '"><strong>' + esc(d.name) + '</strong><span>Start 2-way chat</span></button>';
          }).join("") +
          '  </div>' +
          '</div>' +
          (isPharmTarget
            ? ('<div class="card" style="margin-bottom:12px;background:#ECFDF5;border-color:#10B981">' +
               '  <div style="font-size:13px;font-weight:900;color:#065F46;margin-bottom:8px">💊 Medication Pickup Quantities (Sent to Pharmacy)</div>' +
               '  <div class="field"><label>Prescribed Medications to Pick Up</label><textarea id="patientChatRxPrescribed" rows="2" placeholder="e.g. Paracetamol 1g, Amoxicillin 500mg">' + esc(m.rxPrescribed != null ? m.rxPrescribed : (pRec.prescriptionNotes || "")) + '</textarea></div>' +
               '  <div class="field"><label>Quantity Already Given in A&amp;E</label><textarea id="patientChatQtyGiven" rows="2" placeholder="e.g. Paracetamol 1g IV x1 given">' + esc(m.rxGiven || "") + '</textarea></div>' +
               '  <div class="field"><label style="color:#9F1239;font-weight:900">Quantity NOT Given (Pharmacy to Dispense)</label><textarea id="patientChatQtyNotGiven" rows="2" placeholder="e.g. Amoxicillin 500mg x14 not given">' + esc(m.rxNotGiven || "") + '</textarea></div>' +
               '</div>')
            : '') +
          '<div class="field"><label>Follow-Up Note to Selected Department</label><textarea id="patientChatNoteInput" rows="3" placeholder="Enter instruction or follow-up message...">' + esc(m.note || (isAeFlow ? "Patient sent directly from A&E to Pharmacy to pick up remaining prescribed medications." : ("Please update/follow up on " + pRec.patientName + "."))) + '</textarea></div>' +
          '<button type="submit" class="btn btn-emerald btn-full">' + (isPharmTarget ? "💊 Send Medication Dispatch to Pharmacy Chat" : "💬 Commence Live Chat With Selected Department") + '</button>' +
          '</form>';
      }
    } else if (m.type === "AE_PHARMACY_PICKER") {
      var aeUnit = findAeDeptPwa();
      var aePharm = findPharmacyDeptPwa();
      var aeCu = currentUser();
      var aeMyDept = aeCu && aeCu.departmentId ? getDepartmentById(aeCu.departmentId) : null;
      var aeFilterId = (aeUnit && aeUnit.id) || (aeMyDept && aeMyDept.id) || "";
      var aeList = state.records.filter(function (r) { return !aeFilterId || r.departmentId === aeFilterId; });
      if (!aeList.length) aeList = state.records.slice();
      aeList.sort(function (a, b) { return Number(b.signedInEpochMs || 0) - Number(a.signedInEpochMs || 0); });
      var aeMode = m.mode || (aeList.length ? "EXISTING" : "MANUAL");
      title = "A&E → Pharmacy Live Chat & Rx Dispatch";
      content = '<div class="row-wrap" style="margin-bottom:12px">' +
        '<button type="button" class="btn ' + (aeMode === "EXISTING" ? "btn-primary" : "btn-outline") + '" data-ae-rx-tab="EXISTING">Pick A&amp;E Patient (' + aeList.length + ')</button>' +
        '<button type="button" class="btn ' + (aeMode === "MANUAL" ? "btn-primary" : "btn-outline") + '" data-ae-rx-tab="MANUAL">Enter Manually</button>' +
        '</div>';
      if (!aePharm) {
        content += '<div class="card">No Pharmacy department found. Add a Pharmacy department first.</div>';
      } else if (aeMode === "EXISTING") {
        content += '<div style="display:flex;flex-direction:column;gap:8px;max-height:52vh;overflow-y:auto">' +
          aeList.slice(0, 40).map(function (r) {
            var rd = getDepartmentById(r.departmentId);
            return '<button type="button" class="btn btn-outline btn-full" style="justify-content:flex-start;text-align:left;padding:10px 12px" data-ae-rx-pick="' + esc(r.id) + '">' +
              '<span><strong>' + esc(r.patientName) + '</strong><br/><span style="font-size:11px;font-family:monospace;color:var(--muted)">ID: ' + esc(r.hospitalIdNumber) + ' • ' + esc(rd ? rd.name : "A&E") + ' • ' + esc(fmtExactTime(r.signedInEpochMs)) + '</span></span>' +
              '</button>';
          }).join("") +
          '</div>';
      } else {
        content += '<form id="aeManualPharmacyForm">' +
          '<div class="field"><label>Patient Full Name *</label><input type="text" id="aeManName" required placeholder="Patient name" autocomplete="off" /></div>' +
          '<div class="field"><label>Hospital ID Number *</label><input type="text" id="aeManId" required placeholder="e.g. A&E-2041" autocomplete="off" /></div>' +
          '<div class="field"><label>Phone Number (Optional)</label><input type="text" id="aeManPhone" placeholder="Phone number" autocomplete="off" /></div>' +
          '<div class="card" style="margin-bottom:12px;background:#ECFDF5;border-color:#10B981">' +
          '  <div class="field"><label>Prescribed Medications to Pick Up</label><textarea id="aeManPrescribed" rows="2" placeholder="e.g. Paracetamol 1g, Amoxicillin 500mg"></textarea></div>' +
          '  <div class="field"><label>Quantity Already Given in A&amp;E</label><textarea id="aeManGiven" rows="2" placeholder="e.g. Paracetamol 1g IV x1 given"></textarea></div>' +
          '  <div class="field"><label style="color:#9F1239;font-weight:900">Quantity NOT Given (Pharmacy to Dispense)</label><textarea id="aeManNotGiven" rows="2" placeholder="e.g. Amoxicillin 500mg x14 not given"></textarea></div>' +
          '</div>' +
          '<div class="field"><label>Additional Note</label><textarea id="aeManNote" rows="2">Patient sent directly from A&amp;E to Pharmacy to pick up prescribed medications.</textarea></div>' +
          '<button type="submit" class="btn btn-emerald btn-full">💊 Send to Pharmacy Live Chat</button>' +
          '</form>';
      }
    } else if (m.type === "SECRET_ARCHIVE") {
      var aScope = m.scopeKey || "ALL";
      var cuArch = currentUser();
      var isAdmArch = Boolean(cuArch && cuArch.role === "ADMIN");
      if (!isAdmArch && aScope === "ALL") aScope = (cuArch && cuArch.departmentId) || "";
      var aLabel = aScope === "ALL" ? "Master Admin — All Departments" : ((getDepartmentById(aScope) || {}).name || "Department Archive");
      var hasLock = Boolean(state.archiveLocks && state.archiveLocks[aScope]);
      var isUnlocked = Boolean(archiveUnlockedScopes[aScope]);
      title = "SECRET ARCHIVE — " + aLabel;
      if (!isUnlocked) {
        content = '<div class="card" style="border-color:var(--brand)">' +
          '<h3 style="margin:0 0 6px;color:var(--brand)">' + (hasLock ? "🔒 SECRET ARCHIVE LOCKED" : "⚙ CONFIGURE ARCHIVE LOCK") + '</h3>' +
          '<p style="font-size:12.5px;color:var(--muted);margin:0 0 12px">' +
          (hasLock
            ? "Enter BOTH the Archive Password and Secret Key to unlock permanent archived Patient Records and Daily, Weekly, Monthly, Quarterly, Biannually &amp; Yearly snapshots."
            : (isAdmArch || aScope !== "ALL"
                ? "First-time setup: create an Archive Password (min 6 chars) and Secret Key (min 4 chars). Only salted SHA-256 hashes are stored."
                : "Ask Hospital Admin to configure this department's Archive Password and Secret Key.")) +
          '</p>' +
          (m.error ? '<div style="padding:10px;border-radius:10px;background:#FFE4E6;color:#9F1239;font-weight:700;font-size:12px;margin-bottom:10px">' + esc(m.error) + '</div>' : '') +
          (hasLock
            ? '<form id="archiveUnlockForm" data-scope="' + esc(aScope) + '">' +
              '<div class="field"><label>Archive Password</label><input type="password" id="archUnlockPw" required autocomplete="off" /></div>' +
              '<div class="field"><label>Archive Secret Key</label><input type="password" id="archUnlockKey" required autocomplete="off" /></div>' +
              '<button type="submit" class="btn btn-primary btn-full">🔓 Unlock Secret ARCHIVE</button></form>'
            : '<form id="archiveSetupForm" data-scope="' + esc(aScope) + '">' +
              '<div class="field"><label>New Archive Password (min 6 chars)</label><input type="password" id="archSetPw" minlength="6" required autocomplete="off" /></div>' +
              '<div class="field"><label>New Secret Key (min 4 chars)</label><input type="password" id="archSetKey" minlength="4" required autocomplete="off" /></div>' +
              '<button type="submit" class="btn btn-emerald btn-full">Save Password &amp; Key Lock</button></form>') +
          '</div>';
      } else {
        var curArchTab = archiveTab === "SNAPSHOTS" ? "SNAPSHOTS" : "RECORDS";
        var allSnaps = Array.isArray(state.archiveSnapshots) ? state.archiveSnapshots : [];
        var allArchRecs = Array.isArray(state.archivedRecords) ? state.archivedRecords : [];
        var filtSnaps = allSnaps.filter(function (s) {
          var mScope = (aScope === "ALL" && isAdmArch) ? (archiveDeptFilter === "ALL" || s.scopeKey === archiveDeptFilter) : (s.scopeKey === aScope);
          var mPer = archiveSelectedPeriod === "ALL" || s.periodKey === archiveSelectedPeriod;
          return mScope && mPer;
        });
        var archQ = String(archiveRecordSearch || "").trim().toLowerCase();
        var filtArchRecs = allArchRecs.filter(function (r) {
          var mScope = (aScope === "ALL" && isAdmArch)
            ? (archiveDeptFilter === "ALL" || recordMatchesDept(r, archiveDeptFilter))
            : recordMatchesDept(r, aScope);
          var mPer = archiveSelectedPeriod === "ALL" || isRecordInKpiPeriod(r, archiveSelectedPeriod, Date.now());
          var mQuery = !archQ ||
            String(r.patientName || "").toLowerCase().indexOf(archQ) !== -1 ||
            String(r.hospitalIdNumber || "").toLowerCase().indexOf(archQ) !== -1 ||
            String(r.phoneNumber || "").toLowerCase().indexOf(archQ) !== -1 ||
            String(r.dateDisplay || "").toLowerCase().indexOf(archQ) !== -1 ||
            String(r.referringDepartmentName || "").toLowerCase().indexOf(archQ) !== -1;
          return mScope && mPer && mQuery;
        });
        var perButtons = '<button type="button" class="range-chip ' + (archiveSelectedPeriod === "ALL" ? "active" : "") + '" data-archive-period="ALL">All Periods</button>' +
          KPI_PERIODS.map(function (p) {
            return '<button type="button" class="range-chip ' + (archiveSelectedPeriod === p.key ? "active" : "") + '" data-archive-period="' + p.key + '">' + esc(p.label) + '</button>';
          }).join("");
        var deptButtons = (aScope === "ALL" && isAdmArch)
          ? ('<div class="range-strip" style="padding:4px 0"><button type="button" class="range-chip ' + (archiveDeptFilter === "ALL" ? "active" : "") + '" data-archive-dept="ALL">All Units</button>' +
              (state.departments || []).map(function (d) {
                return '<button type="button" class="range-chip ' + (archiveDeptFilter === d.id ? "active" : "") + '" data-archive-dept="' + esc(d.id) + '">' + esc(d.name) + '</button>';
              }).join("") + '</div>')
          : "";
        content = '<div class="card"><div class="row-between" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">' +
          '<div><strong>' + filtArchRecs.length + ' Archived Patient Record(s) • ' + filtSnaps.length + ' KPI Snapshot(s)</strong><div style="font-size:11px;color:var(--muted)">Transferred permanently at 12:00 AM midnight • Locked separately from active History</div></div>' +
          '<div class="row-wrap">' +
          '<button type="button" class="btn btn-primary" data-open-share-page="ARCHIVE_RECORDS" data-share-title="Permanent Secret Archive Records">📤 Export Archive (PDF / Word)</button>' +
          (isAdmArch ? '<button type="button" class="btn btn-emerald" data-action="archive-all-now">💾 Archive Now</button>' : '') +
          '<button type="button" class="btn btn-outline" data-lock-archive="' + esc(aScope) + '">🔒 Lock</button></div></div>' +
          '<div class="range-strip" style="padding:4px 0">' +
          '  <button type="button" class="range-chip ' + (curArchTab === "RECORDS" ? "active" : "") + '" data-archive-tab="RECORDS">Permanent Patient Records (' + filtArchRecs.length + ')</button>' +
          '  <button type="button" class="range-chip ' + (curArchTab === "SNAPSHOTS" ? "active" : "") + '" data-archive-tab="SNAPSHOTS">KPI Period Snapshots (' + filtSnaps.length + ')</button>' +
          '</div>' +
          '<div class="range-strip" style="padding:4px 0">' + perButtons + '</div>' + deptButtons + '</div>';

        if (curArchTab === "RECORDS") {
          content += '<div class="field" style="margin-bottom:10px"><input type="text" id="archiveSearchInput" value="' + esc(archiveRecordSearch) + '" placeholder="Search archived Name, ID, Phone, Referring Dept or Date..." /></div>';
          if (filtArchRecs.length > 0) {
            content += renderWaitTimeHistogramHtml(filtArchRecs, "Archived Wait-Time Distribution Histogram", "6 wait-time bins across " + filtArchRecs.length + " archived records");
          }
          if (filtArchRecs.length === 0) {
            content += '<div class="card" style="text-align:center;color:var(--muted)">No permanent archived patient records match this filter yet. Completed History records transfer automatically at 12:00 AM midnight.</div>';
          } else {
            content += '<div class="excel-sheet-banner"><span>📊 Sheet: ARCHIVE_RECORDS</span><span>' + Math.min(250, filtArchRecs.length) + ' of ' + filtArchRecs.length + ' Row(s) • 9 Columns</span></div>' +
              renderTableSummaryStripHtml(filtArchRecs, "Archived") +
              '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>S/N</th><th>Date</th><th>Department</th><th>Patient Name</th><th>ID Number</th><th>Phone</th><th>Time In / Out</th><th>Wait &amp; SLA</th><th>Feedback</th></tr></thead><tbody>';
            filtArchRecs.slice(0, 250).forEach(function (r) {
              var aDept = getDepartmentById(r.departmentId);
              var kpiIn = effectiveKpiStartEpochMs(r) || r.signedInEpochMs;
              var wMin = r.turnaroundMinutes != null ? Number(r.turnaroundMinutes) : null;
              var slaChip = wMin == null
                ? '<span class="chip chip-sky">—</span>'
                : (wMin < 15 ? '<span class="chip chip-emerald">' + wMin.toFixed(1) + 'm &lt;15m ✓</span>' : '<span class="chip chip-coral">' + wMin.toFixed(1) + 'm ≥15m</span>');
              content += '<tr>' +
                '<td><span class="sn-badge">#' + r.serialNumber + '</span></td>' +
                '<td style="white-space:nowrap;font-family:monospace">' + esc(r.dateDisplay) + '</td>' +
                '<td><strong>' + esc(aDept ? aDept.name : r.departmentId) + '</strong></td>' +
                '<td><strong>' + esc(r.patientName) + '</strong>' + renderSentFromBadgeHtml(r) + '</td>' +
                '<td><span class="bold-id-cell">' + esc(r.hospitalIdNumber) + '</span></td>' +
                '<td><span style="font-family:monospace;font-weight:700">' + esc(r.phoneNumber || "—") + '</span></td>' +
                '<td style="white-space:nowrap;font-family:monospace">' + esc(fmtExactTime(kpiIn)) + ' / ' + esc(fmtExactTime(r.signedOutEpochMs)) + '</td>' +
                '<td style="white-space:nowrap">' + slaChip + renderMedicationCollectionBadgesHtml(r) + '</td>' +
                '<td>' + renderFeedbackDisplayHtml(r) + '</td>' +
                '</tr>';
            });
            content += '</tbody></table></div>';
          }
        } else if (filtSnaps.length === 0) {
          content += '<div class="card" style="text-align:center;color:var(--muted)">No snapshots match this filter yet. Automatic storage runs every 12:00 AM and 12:00 PM.</div>';
        } else {
          var snapSumIn = filtSnaps.reduce(function (a, s) { return a + Number(s.totalSignedIn || 0); }, 0);
          var snapSumOut = filtSnaps.reduce(function (a, s) { return a + Number(s.totalSignedOut || 0); }, 0);
          var snapSumNo = filtSnaps.reduce(function (a, s) { return a + Number(s.didNotSignOut || 0); }, 0);
          var snapAvg = filtSnaps.length ? (filtSnaps.reduce(function (a, s) { return a + Number(s.avgWait || 0); }, 0) / filtSnaps.length).toFixed(1) : "0.0";
          content += '<div class="excel-sheet-banner"><span>📊 Sheet: ARCHIVE_KPI_SNAPSHOTS</span><span>' + Math.min(200, filtSnaps.length) + ' of ' + filtSnaps.length + ' Row(s) • 13 Columns</span></div>' +
            '<div class="table-summary-strip">' +
            '<span class="table-summary-pill">Snapshots: ' + filtSnaps.length + '</span>' +
            '<span class="table-summary-pill">Total Signed-In: ' + snapSumIn + '</span>' +
            '<span class="table-summary-pill">Total Signed-Out: ' + snapSumOut + '</span>' +
            '<span class="table-summary-pill">No-Out: ' + snapSumNo + '</span>' +
            '<span class="table-summary-pill">Mean Wait: ' + snapAvg + 'm</span>' +
            '</div>' +
            '<div class="table-scroll excel-scroll"><table class="excel-sheet-table"><thead><tr><th>Date / Cycle</th><th>Department</th><th>Period</th><th>In</th><th>Out</th><th>No-Out</th><th>Exact Sign-In</th><th>Exact Signed-Out</th><th>&lt;15m</th><th>&gt;15m</th><th>≥15m</th><th>Mean</th><th>100% SLA</th></tr></thead><tbody>';
          filtSnaps.slice(0, 200).forEach(function (s) {
            content += '<tr><td style="white-space:nowrap;font-family:monospace"><strong>' + esc(s.dateDisplay || s.dateKey) + '</strong><div style="font-size:10px;color:var(--muted)">' + esc(s.cycleSlot === "MANUAL" ? "MANUAL" : ("AUTO " + s.cycleSlot)) + '</div></td>' +
              '<td><strong>' + esc(s.departmentName) + '</strong></td>' +
              '<td>' + esc(s.periodLabel || s.periodKey) + '</td>' +
              '<td>' + s.totalSignedIn + '</td><td>' + s.totalSignedOut + '</td><td>' + s.didNotSignOut + '</td>' +
              '<td style="white-space:nowrap;font-family:monospace;color:var(--brand)">' + esc(s.firstSignInMs ? fmtExactTime(s.firstSignInMs) : "—") + '</td>' +
              '<td style="white-space:nowrap;font-family:monospace;color:var(--emerald-text)">' + esc(s.lastSignOutMs ? fmtExactTime(s.lastSignOutMs) : "—") + '</td>' +
              '<td style="color:var(--emerald-text);font-weight:700">' + s.less15 + ' (' + s.less15Pct + '%)</td>' +
              '<td style="color:#BE123C">' + s.greater15 + ' (' + s.greater15Pct + '%)</td>' +
              '<td>' + s.ge15 + ' (' + s.ge15Pct + '%)</td>' +
              '<td><strong>' + Number(s.avgWait || 0).toFixed(1) + 'm</strong></td>' +
              '<td>' + (s.totalSignedIn === 0 ? "—" : (s.achieved100 ? '<span class="chip chip-emerald">MET ✓</span>' : '<span class="chip chip-amber">IN PROG</span>')) + '</td></tr>';
          });
          content += '</tbody></table></div>';
        }
      }
    }

    return '<div class="fullscreen-stage">' +
      '<div class="stage-header"><button type="button" class="pill-btn" data-action="close-modal">← Back</button>' +
      '<div style="font-weight:800">' + esc(title) + '</div></div>' +
      '<div class="stage-body">' +
      '<div id="modalLiveActivityHost" style="margin-bottom:10px">' + renderLiveActivityBannerHtml() + '</div>' +
      content + '</div></div>';
  }

  function renderCollisionAlertModal() {
    var ca = state.collisionAlert;
    if (!ca) return "";
    return '<div class="collision-backdrop" role="alertdialog" aria-modal="true">' +
      '<div class="collision-card">' +
      '  <div style="font-size:12px;font-weight:900;color:#B91C1C;letter-spacing:0.6px;margin-bottom:6px">⚠️ COLUMN LOCKED BY ANOTHER PATIENT</div>' +
      '  <h3 style="margin:0 0 8px;color:#0F172A;font-size:17px">ACTIVE COLUMN CHOOSE THE NEXT AVAILABLE COLUMN</h3>' +
      '  <p style="margin:0 0 14px;font-size:13px;color:#475569">Another patient is currently typing in Serial Column <strong>#' + Number(ca.blockedSerial || 1) + '</strong>. Select the next open column below to continue without conflict.</p>' +
      '  <button type="button" class="btn btn-emerald btn-full" style="margin-bottom:8px" data-action="choose-next-available-col">Choose Next Available Column (#' + Number(ca.nextAvailableSerial || 1) + ')</button>' +
      '  <button type="button" class="btn btn-amber btn-full" style="margin-bottom:8px" data-action="open-row-manually">Open Row #' + Number(ca.blockedSerial || 1) + ' Manually</button>' +
      '  <button type="button" class="btn btn-outline btn-full" data-action="dismiss-collision">Close</button>' +
      '</div></div>';
  }

  function renderDeleteConfirmModal() {
    var dc = state.deleteConfirm;
    if (!dc) return "";
    return '<div class="collision-backdrop" role="alertdialog" aria-modal="true" aria-labelledby="deleteConfirmTitle">' +
      '<div class="collision-card">' +
      '  <div style="font-size:12px;font-weight:900;color:#B91C1C;letter-spacing:0.6px;margin-bottom:6px">🗑 CONFIRM DELETE</div>' +
      '  <h3 id="deleteConfirmTitle" style="margin:0 0 8px;color:#0F172A;font-size:17px">Confirm Delete Entry</h3>' +
      '  <p style="margin:0 0 14px;font-size:13px;color:#475569">Are you sure you want to delete this entry? This cannot be undone.</p>' +
      '  <div style="font-family:monospace;font-size:12px;font-weight:800;color:var(--brand);margin-bottom:14px">S/N #' + Number(dc.serialNumber || 0) + ' • ' + esc(dc.label || "") + '</div>' +
      '  <div class="row-wrap" style="gap:8px">' +
      '    <button type="button" class="btn btn-coral" style="flex:1;min-height:48px" data-action="confirm-delete-row">Confirm Delete</button>' +
      '    <button type="button" class="btn btn-outline" style="flex:1;min-height:48px" data-action="dismiss-delete-row">Cancel</button>' +
      '  </div>' +
      '</div></div>';
  }

  function renderUpdateBanner() {
    if (!state.updateInfo.available) return "";
    return '<div class="update-banner">' +
      '<span>🚀 Update v' + esc(state.updateInfo.latestVersion) + ' is ready — apply now for identical features across all devices.</span>' +
      '<button type="button" class="btn btn-emerald" style="min-height:40px;padding:6px 14px" data-action="apply-update">Apply Update Now</button>' +
      '</div>';
  }

  function finalizeRenderScroll(root, viewKey, savedScrolls) {
    lastRenderedViewKey = viewKey;
    try { window.scrollTo(0, 0); } catch (e) {}
    var nextMain = root.querySelector(".main-scroll");
    if (nextMain) {
      nextMain.scrollTop = savedScrolls.mainTop || 0;
      nextMain.scrollLeft = savedScrolls.mainLeft || 0;
    }
    var nextStage = root.querySelector(".stage-body");
    if (nextStage) {
      nextStage.scrollTop = savedScrolls.stageTop || 0;
      nextStage.scrollLeft = savedScrolls.stageLeft || 0;
    }
    var nextTopStrip = root.querySelector(".top-rect-scroll");
    if (nextTopStrip && savedScrolls.topStripLeft) nextTopStrip.scrollLeft = savedScrolls.topStripLeft;
    var nextBottomNav = root.querySelector(".bottom-nav");
    if (nextBottomNav && savedScrolls.bottomNavLeft) nextBottomNav.scrollLeft = savedScrolls.bottomNavLeft;
    var nextStageSwitch = root.querySelector(".stage-switcher");
    if (nextStageSwitch && savedScrolls.stageSwitchLeft) nextStageSwitch.scrollLeft = savedScrolls.stageSwitchLeft;
    var nextChatThread = document.getElementById("chatThread");
    if (nextChatThread && savedScrolls.chatTop) nextChatThread.scrollTop = savedScrolls.chatTop;
    if (savedScrolls.tables && savedScrolls.tables.length) {
      var nextTables = root.querySelectorAll(".table-scroll");
      for (var ti = 0; ti < savedScrolls.tables.length && ti < nextTables.length; ti++) {
        nextTables[ti].scrollTop = savedScrolls.tables[ti].top || 0;
        nextTables[ti].scrollLeft = savedScrolls.tables[ti].left || 0;
      }
    }
  }

  function render() {
    var root = document.getElementById("app");
    if (!root) return;
    if (state && state.isMinimized) {
      root.innerHTML = '<div class="minimized-floating-bar" role="region" aria-label="MEDBUTRACK minimized">' +
        '<span class="minimized-floating-title">🗕 MEDBUTRACK Minimized</span>' +
        '<button type="button" class="minimized-restore-btn" data-action="restore-page">Restore</button>' +
        '</div>';
      renderToastHost();
      return;
    }
    var user = currentUser();
    var pgForKey = (state.stageView && state.stageView.deptId) ? getSheetPageState(state.stageView.deptId).activePage : "";
    var viewKey = user
      ? (user.id + "::" + state.activeTab + "::" + (state.activeDeptId || "") + "::" +
          (state.stageView ? (state.stageView.deptId + "::" + state.stageView.stage + "::" + pgForKey + "::" + (state.timeInRangeStart || 1)) : "") +
          "::" + (state.modal ? state.modal.type : ""))
      : ("AUTH::" + state.authMode + "::" + (state.modal ? state.modal.type : ""));

    var sameView = (lastRenderedViewKey === viewKey);
    var sameUser = Boolean(user) && lastRenderedViewKey.indexOf(user.id + "::") === 0;
    var prevMainEl = root.querySelector(".main-scroll");
    var prevStageEl = root.querySelector(".stage-body");
    var prevTopStrip = root.querySelector(".top-rect-scroll");
    var prevBottomNav = root.querySelector(".bottom-nav");
    var prevStageSwitcher = root.querySelector(".stage-switcher");
    var prevChatThread = document.getElementById("chatThread");
    var prevTables = Array.prototype.slice.call(root.querySelectorAll(".table-scroll"));
    var savedScrolls = {
      mainTop: (sameView && prevMainEl) ? prevMainEl.scrollTop : 0,
      mainLeft: (sameView && prevMainEl) ? prevMainEl.scrollLeft : 0,
      stageTop: (sameView && prevStageEl) ? prevStageEl.scrollTop : 0,
      stageLeft: (sameView && prevStageEl) ? prevStageEl.scrollLeft : 0,
      topStripLeft: ((sameView || sameUser) && prevTopStrip) ? prevTopStrip.scrollLeft : 0,
      bottomNavLeft: (sameUser && prevBottomNav) ? prevBottomNav.scrollLeft : 0,
      stageSwitchLeft: (sameView && prevStageSwitcher) ? prevStageSwitcher.scrollLeft : 0,
      chatTop: (sameView && prevChatThread) ? prevChatThread.scrollTop : 0,
      tables: sameView ? prevTables.map(function (t) { return { top: t.scrollTop, left: t.scrollLeft }; }) : []
    };

    var clockBtn = '<button type="button" class="pill-btn clock-chip" data-action="toggle-clock" title="Toggle 24H / 12H Clock">' +
      '<span id="liveDateText">' + esc(fmtLiveDate()) + '</span> • <span id="liveClockText">' + esc(fmtLiveClock()) + '</span> (' + (state.use24Hour ? "24H" : "12H") + ')</button>';
    var installLabel = state.updateInfo.available ? "Update App" : "Install App";

    if (!user) {
      root.innerHTML = '<div class="app-shell"><main class="main-area">' +
        '<header class="top-bar">' +
        '<div class="top-brand-row">' +
        '<div class="top-brand">' + renderLogoButtonHtml() +
        '<div><div class="top-brand-name">MEDBUTRACK</div><div class="top-brand-sub">' + esc(state.hospital.name) + ' • v' + esc(state.runningVersion) + '</div></div></div>' +
        renderTopDropdownMenu(false, installLabel) +
        '</div></header>' +
        '<div class="main-scroll">' +
        '<div class="sub-header-strip">' +
        '<div class="top-rect-scroll" role="toolbar" aria-label="Quick actions">' +
        '  <button type="button" class="rect-action-btn" data-action="open-app-qr-share" title="Share App Link and QR Code">📱 QR Link</button>' +
        '  ' + clockBtn +
        '  <button type="button" class="rect-action-btn" data-action="minimize-page" aria-label="Minimize page" title="Minimize">🗕 Minimize</button>' +
        '  <button type="button" class="rect-action-btn exit-btn" data-action="exit-app" aria-label="Exit App" title="Exit App">⏻ Exit</button>' +
        '</div></div>' +
        '<div id="updateBannerHost">' + renderUpdateBanner() + '</div>' +
        renderAuthScreen() +
        '</div>' +
        '<div class="sys-nav-guard" aria-hidden="true"></div>' +
        '</main></div>' +
        renderFullScreenModal();
      finalizeRenderScroll(root, viewKey, savedScrolls);
      renderToastHost();
      return;
    }

    var navCfg = getNavConfigForRole(user.role);
    var pipe = getPharmacyPipeline();
    var navItems = navCfg.navBarTabs.map(function (id) {
      return {
        id: id,
        label: navCfg.labels[id] || id,
        icon: tabIcon(id),
        badge: (id === "DEPARTMENT_PAGE" || id === "ACTIONS") && pipe.badgeCount > 0 ? pipe.badgeCount : 0
      };
    });

    // Ensure activeTab is valid for current role
    if (navCfg.navBarTabs.indexOf(state.activeTab) === -1 && navCfg.availableTabs.indexOf(state.activeTab) === -1) {
      state.activeTab = navCfg.availableTabs[0] || "ACTIONS";
    }

    var stepTabs = navCfg.availableTabs;
    var stepIdx = stepTabs.indexOf(state.activeTab);
    if (stepIdx === -1) stepIdx = 0;
    var stepLabel = navCfg.labels[stepTabs[stepIdx]] || stepTabs[stepIdx];

    var railHtml = '<aside class="side-rail"><div class="rail-brand"><img src="' + esc(getAppLogoSrc()) + '" alt="MEDBUTRACK" style="object-fit:cover" />' +
      '<div><div class="rail-title">MEDBUTRACK</div><div class="rail-sub">Phone-Synced PWA</div></div></div>' +
      '<div style="padding:0 4px 8px">' + renderModePillButtonHtml(true) + '</div>';
    navItems.forEach(function (n) {
      var act = n.id === "ADMIN_LOGIN" ? 'data-action="switch-to-admin-login"' : 'data-tab="' + n.id + '"';
      railHtml += '<button type="button" class="nav-btn ' + (state.activeTab === n.id ? "active" : "") + '" ' + act + '>' +
        '<span>' + n.icon + '</span><span>' + esc(n.label) + '</span>' +
        (n.badge ? '<span class="nav-badge">' + n.badge + '</span>' : '') + '</button>';
    });
    railHtml += '<div class="rail-version">v' + esc(state.runningVersion) + ' • Build ' + esc(state.runningVersionCode) +
      '<br/>Auto-Update: ' + (state.autoUpdateEnabled ? 'ON' : 'OFF') + '</div></aside>';

    var bodyHtml = state.activeTab === "DEPARTMENT_PAGE" ? renderDepartmentsTab()
      : state.activeTab === "ACTIONS" ? renderActionsTab()
      : state.activeTab === "ADMIN_DASHBOARD" ? renderAdminTab()
      : state.activeTab === "STAFF_ACCOUNTS" ? renderStaffAccountsTab()
      : state.activeTab === "CHAT" ? renderChatTab()
      : state.activeTab === "PATIENT_HISTORY" ? renderPatientHistoryTab()
      : state.activeTab === "APP_INSTALL_SHARE" ? renderInstallTab()
      : renderAccountTab();

    var bottomHtml = '<nav class="bottom-nav" role="navigation" aria-label="Primary app shortcuts">';
    navItems.forEach(function (n) {
      var act = n.id === "ADMIN_LOGIN" ? 'data-action="switch-to-admin-login"' : 'data-tab="' + n.id + '"';
      bottomHtml += '<button type="button" class="bottom-item ' + (state.activeTab === n.id ? "active" : "") + '" ' + act + '>' +
        (n.badge ? '<span class="b-pill">' + n.badge + '</span>' : '') +
        '<span class="b-ico-wrap"><span class="b-ico">' + n.icon + '</span></span><span>' + esc(n.label) + '</span></button>';
    });
    bottomHtml += '</nav>';

    root.innerHTML = '<div class="app-shell">' + railHtml +
      '<main class="main-area">' +
      '<header class="top-bar">' +
      '<div class="top-brand-row">' +
      '<div class="top-brand">' + renderLogoButtonHtml() +
      '<div><div class="top-brand-name">' + esc(state.hospital.name) + '</div>' +
      '<div class="top-brand-sub" id="topSyncSub">' + esc(user.fullName) + ' • ' + esc(state.syncStatus) + '</div></div></div>' +
      renderTopDropdownMenu(true, installLabel) +
      '</div></header>' +
      '<div class="main-scroll">' +
      '<div class="sub-header-strip">' +
      '<div class="top-rect-scroll" role="toolbar" aria-label="Mode, Share, QR, Sign Out and Exit">' +
      '  ' + renderModePillButtonHtml(true) +
      '  <button type="button" class="rect-action-btn" data-open-share-page="ALL" data-share-title="Current Page" title="Share Page">📤 Share</button>' +
      '  <button type="button" class="rect-action-btn" data-action="open-app-qr-share" title="Share App Link and QR Code">📱 QR Link</button>' +
      '  <button type="button" class="rect-action-btn" data-action="minimize-page" aria-label="Minimize page" title="Minimize">🗕 Minimize</button>' +
      '  <button type="button" class="rect-action-btn danger" data-action="sign-out" title="Sign Out">🚪 Sign Out</button>' +
      '  <button type="button" class="rect-action-btn exit-btn" data-action="exit-app" aria-label="Exit App" title="Exit App">⏻ Exit</button>' +
      '</div>' +
      '<div class="top-status-row">' +
      '  <div class="row-wrap" style="gap:6px">' +
      '    <button type="button" class="net-pill" data-action="sync-now"><span id="netStatusDot" class="net-dot ' + (state.isOnline ? "" : "offline") + '"></span><span id="netStatusLabel">' + (state.isOnline ? "Online" : "Offline") + '</span></button>' +
      '    ' + clockBtn +
      '  </div>' +
      '  <div class="stepper-pill">' +
      '    <button type="button" class="stepper-arrow" data-stepper-prev="1" aria-label="Previous tab">‹</button>' +
      '    <span class="stepper-label">' + (stepIdx + 1) + '/' + stepTabs.length + ' ' + esc(stepLabel) + '</span>' +
      '    <button type="button" class="stepper-arrow" data-stepper-next="1" aria-label="Next tab">›</button>' +
      '  </div>' +
      '</div></div>' +
      '<div id="updateBannerHost">' + renderUpdateBanner() + '</div>' +
      '<div id="liveActivityHost" style="padding:0 16px">' + renderLiveActivityBannerHtml() + '</div>' +
      '<div class="content-wrap">' + bodyHtml + '</div>' +
      '</div>' +
      bottomHtml +
      '<div class="sys-nav-guard" aria-hidden="true"></div>' +
      '</main></div>' +
      renderFullScreenStage() +
      renderFullScreenModal() +
      renderCollisionAlertModal() +
      renderDeleteConfirmModal();
    finalizeRenderScroll(root, viewKey, savedScrolls);
    renderToastHost();
  }

  // Global event delegation
  document.addEventListener("input", function (e) {
    if (!e.target) return;
    if (e.target.id === "moodDashSearchInput") {
      moodDashState.search = e.target.value || "";
      var pos = e.target.selectionStart;
      render();
      var nextInput = document.getElementById("moodDashSearchInput");
      if (nextInput) {
        nextInput.focus();
        try { nextInput.setSelectionRange(pos, pos); } catch (err) {}
      }
      return;
    }
    if (e.target.id === "soVerifyId" && state.modal && state.modal.type === "SIGN_OUT") {
      state.modal.verifyId = e.target.value;
      var rec = state.records.find(function (r) { return r.id === state.modal.recordId; });
      var revealEl = document.getElementById("soRevealArea");
      if (revealEl && rec) {
        revealEl.innerHTML = renderSignOutRevealHtml(rec, state.modal.verifyId);
        var soTyped = String(state.modal.verifyId || "").trim().toLowerCase();
        var soMatch = Boolean(soTyped) && soTyped === String(rec.hospitalIdNumber || "").trim().toLowerCase();
        var soKey = "so:" + rec.id + ":" + soTyped;
        if (soMatch && lastMatchedIdKey !== soKey) {
          lastMatchedIdKey = soKey;
        } else if (!soMatch && lastMatchedIdKey.indexOf("so:" + rec.id + ":") === 0) {
          lastMatchedIdKey = "";
        }
        var fbBtn = document.getElementById("soFeedbackToggleBtn");
        var fbHint = document.getElementById("soFeedbackHint");
        var fbDrawer = document.getElementById("soFeedbackDrawer");
        var soBtn = document.getElementById("soFinalSignOutBtn");
        if (fbBtn) fbBtn.disabled = !soMatch;
        if (soBtn) soBtn.disabled = !soMatch;
        if (fbHint) {
          fbHint.textContent = soMatch
            ? "Optional: tap feedback icon to write a comment."
            : "Verify your ID first to enable feedback & Sign-Out.";
        }
        if (!soMatch && fbDrawer) {
          state.modal.showFeedbackPad = false;
          fbDrawer.style.display = "none";
          if (fbBtn) {
            fbBtn.classList.remove("open");
            fbBtn.setAttribute("aria-expanded", "false");
            fbBtn.textContent = "💬 HAPPY OR NOT";
          }
        }
      }
    } else if (e.target.id === "awaitVerifyId" && state.stageView && (state.stageView.stage === "AWAITING" || state.stageView.stage === "UNPICKED_MEDICATION")) {
      state.stageView.verifyHid = e.target.value;
      var today = todayDisplay();
      var awaitingRows = state.stageView.stage === "UNPICKED_MEDICATION"
        ? getPreviousDaysAwaitingRecords(state.stageView.prevScope === "ALL" ? "ALL" : state.stageView.deptId, today)
        : getDeptAwaitingRecords(state.stageView.deptId, today);
      var cleanTyped = String(state.stageView.verifyHid || "").trim().toUpperCase();
      var matchedAwait = null;
      document.querySelectorAll("[data-hid-chip]").forEach(function (chip) {
        var chipId = String(chip.getAttribute("data-hid-chip") || "").trim().toUpperCase();
        chip.classList.toggle("matched", Boolean(cleanTyped) && chipId === cleanTyped);
      });
      if (cleanTyped) {
        matchedAwait = awaitingRows.find(function (r) {
          return String(r.hospitalIdNumber || "").trim().toUpperCase() === cleanTyped;
        }) || null;
      }
      if (matchedAwait) {
        var awKey = "aw:" + matchedAwait.id + ":" + cleanTyped;
        if (lastMatchedIdKey !== awKey) {
          lastMatchedIdKey = awKey;
        }
      } else {
        lastMatchedIdKey = "";
      }
      var awaitRevealEl = document.getElementById("awaitRevealArea");
      if (awaitRevealEl) {
        awaitRevealEl.innerHTML = renderAwaitRevealHtml(
          awaitingRows,
          state.stageView.verifyHid,
          state.stageView.selectedFeedback || "",
          state.stageView.selectedStars || null,
          state.stageView.feedbackComment || ""
        );
      }
      var awPg = getSheetPageState(state.stageView.deptId);
      emitLiveTyping(state.stageView.deptId, awPg.pageId, matchedAwait ? matchedAwait.serialNumber : 0, "ID_LOOKUP", "QUEUE", awPg.activePage);
    } else if (e.target.dataset && e.target.dataset.feedbackCommentPad) {
      if (state.modal && state.modal.type === "SIGN_OUT") {
        state.modal.feedbackComment = e.target.value;
        var fbRec = state.records.find(function (r) { return r.id === state.modal.recordId; });
        if (fbRec) {
          emitLiveTyping(fbRec.departmentId, fbRec.pageId || ("page-" + fbRec.departmentId + "-1"), fbRec.serialNumber, "FEEDBACK", "QUEUE");
        }
      } else if (state.stageView && (state.stageView.stage === "AWAITING" || state.stageView.stage === "UNPICKED_MEDICATION")) {
        state.stageView.feedbackComment = e.target.value;
        var awFbPg = getSheetPageState(state.stageView.deptId);
        emitLiveTyping(state.stageView.deptId, awFbPg.pageId, 0, "FEEDBACK", "QUEUE", awFbPg.activePage);
      }
    } else if ((e.target.id === "erName" || e.target.id === "erHid" || e.target.id === "erPhone") && state.modal && state.modal.type === "EDIT_RECORD") {
      var editTarget = state.records.find(function (r) { return r && r.id === state.modal.recordId; });
      if (editTarget) {
        var erField = e.target.id === "erName" ? "EDIT_NAME" : (e.target.id === "erHid" ? "EDIT_ID" : "EDIT_PHONE");
        emitLiveTyping(editTarget.departmentId, editTarget.pageId || ("page-" + editTarget.departmentId + "-1"), editTarget.serialNumber, erField, "QUEUE");
      }
    } else if ((e.target.id === "siName" || e.target.id === "siHid" || e.target.id === "siPhone") && state.modal && state.modal.type === "SIGN_IN") {
      if (!state.signInDraft || state.signInDraft.deptId !== state.modal.deptId) {
        state.signInDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: state.modal.deptId };
      }
      if (e.target.id === "siName") state.signInDraft.patientName = e.target.value;
      if (e.target.id === "siHid") state.signInDraft.hospitalIdNumber = e.target.value;
      if (e.target.id === "siPhone") state.signInDraft.phoneNumber = e.target.value;
      tryAutoFillUnpickedDraft(state.modal.deptId, "MODAL", state.signInDraft, e.target);
      var siPopup = document.getElementById("siAutoPopup");
      if (siPopup) {
        siPopup.innerHTML = renderAutofillPopupHtml(
          findReturningPatients(
            state.signInDraft.patientName || "",
            5,
            state.signInDraft.hospitalIdNumber || "",
            state.signInDraft.phoneNumber || ""
          ),
          "MODAL"
        );
      }
      var siUnpickedHost = document.getElementById("siUnpickedMatch");
      if (siUnpickedHost) {
        siUnpickedHost.innerHTML = renderUnpickedMatchBannerHtml(
          state.modal.deptId,
          state.signInDraft.patientName || "",
          state.signInDraft.hospitalIdNumber || "",
          state.signInDraft.phoneNumber || ""
        );
      }
      var siPg = getSheetPageState(state.modal.deptId);
      var siSn = nextSerialForDept(state.modal.deptId, todayDisplay(), siPg.pageId);
      var siHasAny = Boolean(
        String(state.signInDraft.patientName || "").trim() ||
        String(state.signInDraft.hospitalIdNumber || "").trim() ||
        String(state.signInDraft.phoneNumber || "").trim()
      );
      var siFieldNow = e.target.id === "siName" ? "NAME" : (e.target.id === "siHid" ? "ID" : "PHONE");
      emitLiveEntry(
        state.modal.deptId,
        siPg.pageId,
        siSn,
        state.signInDraft.patientName || "",
        state.signInDraft.hospitalIdNumber || "",
        state.signInDraft.phoneNumber || "",
        siHasAny,
        siFieldNow
      );
      if (String(e.target.value || "").trim().length > 0) {
        emitLiveTyping(state.modal.deptId, siPg.pageId, siSn, siFieldNow);
      }
    } else if ((e.target.id === "inlineName" || e.target.id === "inlineHid" || e.target.id === "inlinePhone") && state.stageView && state.stageView.stage === "TIME_IN") {
      var ip = getSheetPageState(state.stageView.deptId);
      var activeSn = Number(state.activeIntakeRow || 1);
      if (!isSlotManuallyOverridden(state.stageView.deptId, activeSn) &&
          getRemoteSlotTypingLock(state.stageView.deptId, ip.pageId, activeSn)) {
        showColumnCollisionPopup(state.stageView.deptId, ip.pageId, activeSn);
        return;
      }
      if (!state.inlineDraft || state.inlineDraft.deptId !== state.stageView.deptId || Number(state.inlineDraft.pageNumber || 1) !== ip.activePage || Number(state.inlineDraft.serial || 0) !== activeSn) {
        state.inlineDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: state.stageView.deptId, pageNumber: ip.activePage, serial: activeSn };
      }
      if (e.target.id === "inlineName") state.inlineDraft.patientName = e.target.value;
      if (e.target.id === "inlineHid") state.inlineDraft.hospitalIdNumber = e.target.value;
      if (e.target.id === "inlinePhone") state.inlineDraft.phoneNumber = e.target.value;
      tryAutoFillUnpickedDraft(state.stageView.deptId, "INLINE", state.inlineDraft, e.target);
      var inPopup = document.getElementById("inlineAutoPopup");
      if (inPopup) {
        inPopup.innerHTML = renderAutofillPopupHtml(
          findReturningPatients(
            state.inlineDraft.patientName || "",
            5,
            state.inlineDraft.hospitalIdNumber || "",
            state.inlineDraft.phoneNumber || ""
          ),
          "INLINE"
        );
      }
      var inUnpickedHost = document.getElementById("inlineUnpickedMatch");
      if (inUnpickedHost) {
        inUnpickedHost.innerHTML = renderUnpickedMatchBannerHtml(
          state.stageView.deptId,
          state.inlineDraft.patientName || "",
          state.inlineDraft.hospitalIdNumber || "",
          state.inlineDraft.phoneNumber || ""
        );
      }
      // Do NOT call saveState() here: this row uses an explicit manual Save #N button.
      var inHasAny = Boolean(
        String(state.inlineDraft.patientName || "").trim() ||
        String(state.inlineDraft.hospitalIdNumber || "").trim() ||
        String(state.inlineDraft.phoneNumber || "").trim()
      );
      var inFieldNow = e.target.id === "inlineName" ? "NAME" : (e.target.id === "inlineHid" ? "ID" : "PHONE");
      emitLiveEntry(
        state.stageView.deptId,
        ip.pageId,
        activeSn,
        state.inlineDraft.patientName || "",
        state.inlineDraft.hospitalIdNumber || "",
        state.inlineDraft.phoneNumber || "",
        inHasAny,
        inFieldNow
      );
      if (String(e.target.value || "").trim().length > 0) {
        emitLiveTyping(state.stageView.deptId, ip.pageId, activeSn, inFieldNow, "QUEUE");
      } else if (!inHasAny) {
        emitActiveInlineIdle(state.stageView.deptId, ip.pageId, activeSn);
      }
    } else if (e.target.id === "archiveSearchInput") {
      archiveRecordSearch = e.target.value || "";
      render();
      var archInputEl = document.getElementById("archiveSearchInput");
      if (archInputEl) {
        safeFocusNoScroll(archInputEl);
        try { archInputEl.setSelectionRange(archiveRecordSearch.length, archiveRecordSearch.length); } catch (err) {}
      }
    } else if (e.target.id === "adminHistSearch") {
      adminHistQuery = e.target.value || "";
      render();
      var hs = document.getElementById("adminHistSearch");
      if (hs) {
        safeFocusNoScroll(hs);
        try { hs.setSelectionRange(adminHistQuery.length, adminHistQuery.length); } catch (err) {}
      }
    } else if (e.target.id === "monitorSearchInput") {
      monitorSearchQuery = e.target.value || "";
      render();
      var ms = document.getElementById("monitorSearchInput");
      if (ms) {
        safeFocusNoScroll(ms);
        try { ms.setSelectionRange(monitorSearchQuery.length, monitorSearchQuery.length); } catch (err) {}
      }
    } else if (e.target.id === "chatMessageInput" && String(e.target.value || "").trim().length > 0) {
      emitLiveTyping(state.activeDeptId || "", "", 0, "MESSAGE", "CHAT");
    } else if ((e.target.id === "pcName" || e.target.id === "pcHid" || e.target.id === "pcPhone" || e.target.id === "pcRx") && String(e.target.value || "").trim().length > 0) {
      var pcField = e.target.id === "pcName" ? "NAME" : (e.target.id === "pcHid" ? "ID" : (e.target.id === "pcPhone" ? "PHONE" : "RX"));
      emitLiveTyping(state.activeDeptId || "", "", 0, pcField, "PHARMACY");
    } else if ((e.target.id === "ecName" || e.target.id === "ecEmail") && String(e.target.value || "").trim().length > 0) {
      emitLiveTyping("", "", 0, "STAFF", "STAFF");
    } else if ((e.target.id === "adName" || e.target.id === "adCode") && String(e.target.value || "").trim().length > 0) {
      emitLiveTyping("", "", 0, "DEPARTMENT", "ADMIN");
    } else if ((e.target.id === "admHospName" || e.target.id === "admHistPw") && String(e.target.value || "").trim().length > 0) {
      emitLiveTyping("", "", 0, e.target.id === "admHospName" ? "BRANDING" : "SECURITY", "ADMIN");
    }
  });

  document.addEventListener("focusin", function (e) {
    if (!e || !e.target) return;
    if ((e.target.id === "inlineName" || e.target.id === "inlineHid" || e.target.id === "inlinePhone") && state.stageView && state.stageView.stage === "TIME_IN") {
      var ip = getSheetPageState(state.stageView.deptId);
      var activeSn = Number(state.activeIntakeRow || 1);
      if (!isSlotManuallyOverridden(state.stageView.deptId, activeSn) &&
          getRemoteSlotTypingLock(state.stageView.deptId, ip.pageId, activeSn)) {
        try { e.target.blur(); } catch (err) {}
        showColumnCollisionPopup(state.stageView.deptId, ip.pageId, activeSn);
        return;
      }
      var inField = e.target.id === "inlineName" ? "NAME" : (e.target.id === "inlineHid" ? "ID" : "PHONE");
      emitLiveTyping(state.stageView.deptId, ip.pageId, activeSn, inField, "QUEUE");
      if (hasNonEmptyInlineDraft(state.stageView.deptId, ip.activePage, activeSn)) {
        var inNmEl = document.getElementById("inlineName");
        var inHidEl = document.getElementById("inlineHid");
        var inPhEl = document.getElementById("inlinePhone");
        emitLiveEntry(
          state.stageView.deptId,
          ip.pageId,
          activeSn,
          inNmEl ? inNmEl.value : "",
          inHidEl ? inHidEl.value : "",
          inPhEl ? inPhEl.value : "",
          true,
          inField
        );
      }
    }
  });

  document.addEventListener("focusout", function (e) {
    if (!e || !e.target) return;
    if ((e.target.id === "inlineName" || e.target.id === "inlineHid" || e.target.id === "inlinePhone") && state.stageView && state.stageView.stage === "TIME_IN") {
      var blurDeptId = state.stageView.deptId;
      var blurPg = getSheetPageState(blurDeptId);
      var blurSn = Number(state.activeIntakeRow || 1);
      setTimeout(function () {
        if (isLocalInlineInputFocused()) return;
        if (!hasNonEmptyInlineDraft(blurDeptId, blurPg.activePage, blurSn)) {
          emitActiveInlineIdle(blurDeptId, blurPg.pageId, blurSn);
        }
      }, 180);
    }
  });

  document.addEventListener("pointerdown", function () {
    isPointerDown = true;
  }, { passive: true });

  function finishPointerInteraction() {
    isPointerDown = false;
    if (deferredBackgroundRender) {
      setTimeout(function () {
        if (!isPointerDown && deferredBackgroundRender) {
          deferredBackgroundRender = false;
          safeBackgroundRender();
        }
      }, 120);
    }
  }
  document.addEventListener("pointerup", finishPointerInteraction, { passive: true });
  document.addEventListener("pointercancel", finishPointerInteraction, { passive: true });

  document.addEventListener("click", function (e) {
    var targetEl = (e && e.target && e.target.nodeType === 1)
      ? e.target
      : (e && e.target && e.target.parentElement ? e.target.parentElement : null);
    if (!targetEl || typeof targetEl.closest !== "function") return;
    if (topMenuOpen && !targetEl.closest(".top-menu-wrap")) {
      topMenuOpen = false;
      document.querySelectorAll(".top-dropdown-menu, .top-menu-backdrop").forEach(function (menuEl) { menuEl.remove(); });
      document.querySelectorAll(".top-menu-trigger").forEach(function (trigEl) { trigEl.setAttribute("aria-expanded", "false"); });
    }
    var el = targetEl.closest("[data-tab],[data-action],[data-auth-mode],[data-quick-login],[data-open-stage],[data-open-signin],[data-open-signout],[data-edit-saved-row],[data-cancel-saved-row],[data-claim-unpicked],[data-dismiss-unpicked],[data-prev-scope],[data-prev-cancel],[data-toggle-cancelled-table],[data-archive-tab],[data-await-signout],[data-pharm-tab],[data-pharm-arrive],[data-feedback-pick],[data-fb-mood],[data-fb-reason],[data-fb-step],[data-fb-submit],[data-fb-skip],[data-autofill-target],[data-kpi-period],[data-open-archive],[data-lock-archive],[data-archive-period],[data-archive-dept],[data-edit-cred],[data-hid-chip],[data-stepper-prev],[data-stepper-next],[data-dept-prev],[data-dept-next],[data-dept-switch],[data-dept-voiceover],[data-page-prev],[data-page-next],[data-page-new],[data-range-start],[data-pick-serial],[data-save-inline],[data-open-share-page],[data-share-fmt-save],[data-share-fmt-send],[data-share-ext],[data-toggle-dept-picker],[data-toggle-share-dept],[data-send-dept-share],[data-accept-invite],[data-dismiss-invite],[data-quick-invite],[data-select-chat-channel],[data-monitor-dept],[data-start-patient-chat],[data-pick-patient-chat-dept],[data-ae-pharmacy-chat],[data-ae-rx-tab],[data-ae-rx-pick],[data-qr-kind],[data-md-role],[data-md-tf],[data-md-seg],[data-md-legend],[data-md-clear],[data-md-show-all],[data-timeout-kpi-toggle]");
    if (!el) return;
    if (topMenuOpen && el.dataset.action !== "toggle-top-menu") {
      topMenuOpen = false;
    }

    if (el.dataset.timeoutKpiToggle) {
      moodDashState.timeOutKpiOpen = !moodDashState.timeOutKpiOpen;
      render();
      return;
    }
    if (el.dataset.mdRole) {
      moodDashState.role = el.dataset.mdRole;
      moodDashState.selectedUnitFromBar = null;
      moodDashState.tooltipText = "";
      render();
      return;
    }
    if (el.dataset.mdTf) {
      moodDashState.timeframe = el.dataset.mdTf;
      moodDashState.tooltipText = "";
      render();
      return;
    }
    if (el.dataset.mdSeg) {
      moodDashState.selectedMood = el.dataset.mdSeg;
      moodDashState.selectedUnitFromBar = el.dataset.mdUnit || null;
      moodDashState.tooltipText = el.dataset.mdTip || "";
      render();
      return;
    }
    if (el.dataset.mdLegend) {
      var lk = el.dataset.mdLegend;
      if (moodDashState.selectedMood === lk) {
        moodDashState.selectedMood = null;
        moodDashState.tooltipText = "";
      } else {
        moodDashState.selectedMood = lk;
        var lm = MOOD_META.find(function (x) { return x.key === lk; });
        moodDashState.tooltipText = "Filtered by " + (lm ? (lm.emoji + " " + lm.label) : lk);
      }
      render();
      return;
    }
    if (el.dataset.mdClear) {
      moodDashState.selectedMood = null;
      moodDashState.selectedUnitFromBar = null;
      moodDashState.tooltipText = "";
      moodDashState.search = "";
      render();
      return;
    }
    if (el.dataset.mdShowAll) {
      moodDashState.showAll = !moodDashState.showAll;
      render();
      return;
    }

    if (el.dataset.kpiPeriod) {
      state.historyKpiPeriod = el.dataset.kpiPeriod;
      saveState();
      render();
      return;
    }

    if (el.dataset.autofillTarget) {
      var aName = el.dataset.autofillName || "";
      var aHid = el.dataset.autofillHid || "";
      var aPhone = el.dataset.autofillPhone || "";
      if (el.dataset.autofillTarget === "INLINE") {
        var inName = document.getElementById("inlineName");
        var inHid = document.getElementById("inlineHid");
        var inPhone = document.getElementById("inlinePhone");
        if (inName) inName.value = aName;
        if (inHid) inHid.value = aHid;
        if (inPhone) inPhone.value = aPhone;
        if (state.stageView) {
          var afPg = getSheetPageState(state.stageView.deptId);
          state.inlineDraft = {
            patientName: aName,
            hospitalIdNumber: aHid,
            phoneNumber: aPhone,
            deptId: state.stageView.deptId,
            pageNumber: afPg.activePage,
            serial: Number(state.activeIntakeRow || 1)
          };
        }
        var inAutoHost = document.getElementById("inlineAutoPopup");
        if (inAutoHost) inAutoHost.innerHTML = "";
        var inUnpickedEl = document.getElementById("inlineUnpickedMatch");
        if (inUnpickedEl && state.stageView) {
          inUnpickedEl.innerHTML = renderUnpickedMatchBannerHtml(state.stageView.deptId, aName, aHid, aPhone);
        }
        if (inHid) safeFocusNoScroll(inHid);
      } else {
        var mName = document.getElementById("siName");
        var mHid = document.getElementById("siHid");
        var mPhone = document.getElementById("siPhone");
        if (mName) mName.value = aName;
        if (mHid) mHid.value = aHid;
        if (mPhone) mPhone.value = aPhone;
        if (state.modal && state.modal.deptId) {
          state.signInDraft = {
            patientName: aName,
            hospitalIdNumber: aHid,
            phoneNumber: aPhone,
            deptId: state.modal.deptId
          };
        }
        var siAutoHost = document.getElementById("siAutoPopup");
        if (siAutoHost) siAutoHost.innerHTML = "";
        var siUnpickedEl = document.getElementById("siUnpickedMatch");
        if (siUnpickedEl && state.modal && state.modal.deptId) {
          siUnpickedEl.innerHTML = renderUnpickedMatchBannerHtml(state.modal.deptId, aName, aHid, aPhone);
        }
        if (mHid) safeFocusNoScroll(mHid);
      }
      showToast("Auto-filled patient details.");
      return;
    }

    if (el.dataset.deptVoiceover) {
      var vDeptId = el.dataset.deptVoiceover;
      var vDept = getDepartmentById(vDeptId);
      var vDeptName = vDept ? vDept.name : "Department";
      if (!state.voiceoverDisabledDepts || typeof state.voiceoverDisabledDepts !== "object") {
        state.voiceoverDisabledDepts = {};
      }
      var currentlyOn = isVoiceoverActiveForDept(vDeptId);
      var nextOn = !currentlyOn;
      if (nextOn) {
        delete state.voiceoverDisabledDepts[vDeptId];
        state.voiceoverEnabled = true;
      } else {
        state.voiceoverDisabledDepts[vDeptId] = true;
        var activeStageDept = (state.stageView && state.stageView.deptId) || state.activeDeptId || "";
        if (activeStageDept === vDeptId && "speechSynthesis" in window) {
          try { window.speechSynthesis.cancel(); } catch (err) {}
        }
      }
      saveState();
      emitLiveActivity("ADMIN", "UPDATED", "VOICEOVER", vDeptId, "", 0, vDeptName + " voiceover turned " + (nextOn ? "ON." : "OFF."));
      render();
      showToast(vDeptName + (nextOn ? " voiceover ON." : " voiceover OFF."));
      return;
    }

    if (el.dataset.stepperPrev || el.dataset.stepperNext) {
      var u = currentUser();
      if (!u) return;
      var cfgNav = getNavConfigForRole(u.role);
      var tabs = cfgNav.availableTabs;
      if (!tabs.length) return;
      var idx = tabs.indexOf(state.activeTab);
      if (idx === -1) idx = 0;
      var nextIdx = el.dataset.stepperNext ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
      state.activeTab = tabs[nextIdx];
      state.stageView = null;
      saveState();
      render();
      return;
    }
    if (el.dataset.deptPrev || el.dataset.deptNext) {
      var ds = visibleDepartments();
      if (ds.length < 2) return;
      var curD = getActiveDept();
      var di = Math.max(0, ds.findIndex(function (d) { return curD && d.id === curD.id; }));
      var ni = el.dataset.deptNext ? (di + 1) % ds.length : (di - 1 + ds.length) % ds.length;
      state.activeDeptId = ds[ni].id;
      var np = getSheetPageState(state.activeDeptId);
      var nf = findFirstUnsavedSerial(state.activeDeptId, todayDisplay(), np.pageId);
      state.activeIntakeRow = nf;
      state.timeInRangeStart = Math.floor((nf - 1) / 100) * 100 + 1;
      saveState();
      render();
      return;
    }
    if (el.dataset.deptSwitch) {
      state.activeDeptId = el.dataset.deptSwitch;
      var sp = getSheetPageState(state.activeDeptId);
      var sf = findFirstUnsavedSerial(state.activeDeptId, todayDisplay(), sp.pageId);
      state.activeIntakeRow = sf;
      state.timeInRangeStart = Math.floor((sf - 1) / 100) * 100 + 1;
      saveState();
      render();
      return;
    }
    if (el.dataset.pagePrev) {
      var ppDept = el.dataset.pagePrev;
      var pp = getSheetPageState(ppDept);
      if (state.stageView && state.stageView.stage === "TIME_IN" && state.activeIntakeRow) {
        emitActiveInlineIdle(ppDept, pp.pageId, state.activeIntakeRow);
      }
      if (pp.activePage > 1) {
        setSheetPage(ppDept, pp.activePage - 1, pp.totalPages);
        render();
      }
      return;
    }
    if (el.dataset.pageNext) {
      var pnDept = el.dataset.pageNext;
      var pn = getSheetPageState(pnDept);
      if (state.stageView && state.stageView.stage === "TIME_IN" && state.activeIntakeRow) {
        emitActiveInlineIdle(pnDept, pn.pageId, state.activeIntakeRow);
      }
      if (pn.activePage < pn.totalPages) {
        setSheetPage(pnDept, pn.activePage + 1, pn.totalPages);
        render();
      }
      return;
    }
    if (el.dataset.pageNew) {
      var newPageDeptId = el.dataset.pageNew;
      var pwState = getSheetPageState(newPageDeptId);
      if (state.stageView && state.stageView.stage === "TIME_IN" && state.activeIntakeRow) {
        emitActiveInlineIdle(newPageDeptId, pwState.pageId, state.activeIntakeRow);
      }
      var newTotal = pwState.totalPages + 1;
      var newPageId = "page-" + newPageDeptId + "-" + newTotal;
      setSheetPage(newPageDeptId, newTotal, newTotal);
      state.activeIntakeRow = 1;
      state.timeInRangeStart = 1;
      state.inlineDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: newPageDeptId, pageNumber: newTotal, serial: 1 };
      enqueueOfflineMutation("pages", "UPSERT", cloudPageIdFor(newPageDeptId, newTotal), {
        deptId: newPageDeptId,
        pageNumber: newTotal,
        dateDisplay: todayDisplay()
      });
      saveState();
      render();
      pushPageToCloud(newPageDeptId, newTotal, todayDisplay()).then(function (ok) {
        if (ok) clearOfflineQueueForEntityIds("pages", [cloudPageIdFor(newPageDeptId, newTotal)]);
        emitRecordSavedBroadcast("pages", newPageDeptId, newPageId, 0, newPageId, "SAVED", null);
      });
      emitRecordSavedBroadcast("pages", newPageDeptId, newPageId, 0, newPageId, "SAVED", null);
      emitLiveActivity("QUEUE", "SAVED", "PAGE", newPageDeptId, newPageId, 0, "Sheet Page " + newTotal + " opened live.", "pages", newPageId);
      showToast("Created Sheet Page " + newTotal + " (500 fresh serial rows).");
      return;
    }
    if (el.dataset.rangeStart) {
      state.timeInRangeStart = Math.max(1, Math.min(401, Number(el.dataset.rangeStart) || 1));
      render();
      return;
    }
    if (el.dataset.openSharePage) {
      state.modal = {
        type: "SHARE_EXPORT",
        scopeKey: el.dataset.openSharePage || "ALL",
        scopeTitle: el.dataset.shareTitle || "MEDBUTRACK Report",
        deptId: state.activeDeptId || "",
        showDeptPicker: false,
        selectedDepts: {}
      };
      render();
      return;
    }
    if (el.dataset.openArchive) {
      var cuOa = currentUser();
      if (!cuOa || cuOa.role === "PATIENT") return;
      var targetArchScope = el.dataset.openArchive;
      if (cuOa.role !== "ADMIN" && targetArchScope === "ALL") {
        targetArchScope = cuOa.departmentId || state.activeDeptId || "";
      }
      state.modal = { type: "SECRET_ARCHIVE", scopeKey: targetArchScope, error: "" };
      render();
      return;
    }
    if (el.dataset.lockArchive) {
      var lkScope = el.dataset.lockArchive;
      delete archiveUnlockedScopes[lkScope];
      state.modal = { type: "SECRET_ARCHIVE", scopeKey: lkScope, error: "" };
      render();
      showToast("Secret ARCHIVE locked.");
      return;
    }
    if (el.dataset.archivePeriod) {
      archiveSelectedPeriod = el.dataset.archivePeriod;
      render();
      return;
    }
    if (el.dataset.archiveDept) {
      archiveDeptFilter = el.dataset.archiveDept;
      render();
      return;
    }
    if (el.dataset.archiveTab) {
      archiveTab = el.dataset.archiveTab === "SNAPSHOTS" ? "SNAPSHOTS" : "RECORDS";
      render();
      return;
    }
    if (el.dataset.prevScope && state.stageView) {
      state.stageView.prevScope = el.dataset.prevScope;
      state.stageView.verifyHid = "";
      render();
      return;
    }
    if (el.dataset.toggleCancelledTable) {
      moodDashState.showCancelledPrevTable = !moodDashState.showCancelledPrevTable;
      render();
      return;
    }
    if (el.dataset.prevCancel) {
      if (!isStaffMonitorMode()) {
        showToast("Switch to Staff Mode to cancel previous-day patients.");
        return;
      }
      state.modal = { type: "CANCEL_PREV_DAY", recordId: el.dataset.prevCancel };
      render();
      return;
    }
    if (el.dataset.dismissUnpicked) {
      dismissedUnpickedId = el.dataset.dismissUnpicked;
      autoFilledUnpickedId = "";
      var hostEl = document.getElementById("siUnpickedMatch") || document.getElementById("inlineUnpickedMatch");
      if (hostEl) hostEl.innerHTML = "";
      showToast("Carry-over cancelled — saving will create a new visit.");
      return;
    }
    if (el.dataset.claimUnpicked) {
      var cuTargetDept = el.dataset.deptId || (state.stageView && state.stageView.deptId) || (state.modal && state.modal.deptId) || state.activeDeptId;
      var cNameEl = document.getElementById("siName") || document.getElementById("inlineName");
      var cHidEl = document.getElementById("siHid") || document.getElementById("inlineHid");
      var cPhoneEl = document.getElementById("siPhone") || document.getElementById("inlinePhone");
      var reqInlineSn = (!document.getElementById("siName") && state.stageView && state.stageView.stage === "TIME_IN")
        ? Number(state.activeIntakeRow || 0)
        : 0;
      claimUnpickedToTodayAwaiting(
        el.dataset.claimUnpicked,
        cNameEl ? cNameEl.value : "",
        cHidEl ? cHidEl.value : "",
        cPhoneEl ? cPhoneEl.value : "",
        cuTargetDept,
        reqInlineSn
      );
      return;
    }
    if (el.dataset.toggleDeptPicker && state.modal && state.modal.type === "SHARE_EXPORT") {
      state.modal.showDeptPicker = !state.modal.showDeptPicker;
      render();
      return;
    }
    if (el.dataset.toggleShareDept && state.modal && state.modal.type === "SHARE_EXPORT") {
      var sdId = el.dataset.toggleShareDept;
      state.modal.selectedDepts = state.modal.selectedDepts || {};
      state.modal.selectedDepts[sdId] = Boolean(el.checked);
      render();
      return;
    }
    if (el.dataset.sendDeptShare && state.modal && state.modal.type === "SHARE_EXPORT") {
      var mSh = state.modal;
      var shRows = buildShareRowsForScope(mSh.scopeKey || "ALL", mSh.deptId || "");
      var selIds = Object.keys(mSh.selectedDepts || {}).filter(function (k) { return mSh.selectedDepts[k]; });
      var allFlag = el.dataset.sendDeptShare === "ALL";
      if (!allFlag && selIds.length === 0) {
        showToast("Select at least one department first.");
        return;
      }
      shareReportToDepartmentsPwa(mSh.scopeTitle || "Hospital Report", shRows, selIds, allFlag);
      return;
    }
    if (el.dataset.shareFmtSave && state.modal && state.modal.type === "SHARE_EXPORT") {
      var shSaveRows = buildShareRowsForScope(state.modal.scopeKey || "ALL", state.modal.deptId || "");
      handleSaveFormatFile(state.modal.scopeTitle || "Report", shSaveRows, el.dataset.shareFmtSave);
      return;
    }
    if (el.dataset.shareFmtSend && state.modal && state.modal.type === "SHARE_EXPORT") {
      var shSendRows = buildShareRowsForScope(state.modal.scopeKey || "ALL", state.modal.deptId || "");
      handleShareFormatOrChannel(state.modal.scopeTitle || "Report", shSendRows, el.dataset.shareFmtSend, "SYSTEM");
      return;
    }
    if (el.dataset.shareExt && state.modal && state.modal.type === "SHARE_EXPORT") {
      var shExtRows = buildShareRowsForScope(state.modal.scopeKey || "ALL", state.modal.deptId || "");
      handleShareFormatOrChannel(state.modal.scopeTitle || "Report", shExtRows, "PDF", el.dataset.shareExt);
      return;
    }
    if (el.dataset.acceptInvite) {
      var accInv = (state.chatInvitations || []).find(function (iv) { return iv.id === el.dataset.acceptInvite; });
      if (accInv) {
        updateInvitationStatusPwa(accInv.id, "ACCEPTED");
        state.selectedChatChannelId = accInv.channelId || "all-departments";
        state.activeTab = "CHAT";
        state.stageView = null;
        saveState();
        render();
        showToast("Connected to live chat with " + (accInv.fromDepartmentName || "Unit") + ".");
      }
      return;
    }
    if (el.dataset.dismissInvite) {
      updateInvitationStatusPwa(el.dataset.dismissInvite, "DISMISSED");
      render();
      return;
    }
    if (el.dataset.quickInvite) {
      sendChatInvitationPwa(el.dataset.quickInvite, "");
      return;
    }
    if (el.dataset.selectChatChannel) {
      state.selectedChatChannelId = el.dataset.selectChatChannel;
      saveState();
      render();
      return;
    }
    if (el.dataset.monitorDept) {
      monitorDeptFilter = el.dataset.monitorDept;
      render();
      return;
    }
    if (el.dataset.aePharmacyChat) {
      var aePharmDept = findPharmacyDeptPwa();
      var aeCuClick = currentUser();
      if (aeCuClick && aeCuClick.role !== "PATIENT" && aePharmDept) {
        state.selectedChatChannelId = (aeCuClick.role === "ADMIN" || !aeCuClick.departmentId)
          ? aePharmDept.id
          : directChannelIdPwa(aeCuClick.departmentId, aePharmDept.id);
        state.activeTab = "CHAT";
        state.modal = { type: "AE_PHARMACY_PICKER", mode: "EXISTING" };
        render();
      }
      return;
    }
    if (el.dataset.aeRxTab && state.modal && state.modal.type === "AE_PHARMACY_PICKER") {
      state.modal.mode = el.dataset.aeRxTab;
      render();
      return;
    }
    if (el.dataset.aeRxPick) {
      var aePickedRec = state.records.find(function (r) { return r.id === el.dataset.aeRxPick; });
      var aePharmTarget = findPharmacyDeptPwa();
      if (aePickedRec && aePharmTarget) {
        state.modal = {
          type: "PATIENT_CHAT_PICKER",
          recId: aePickedRec.id,
          targetDeptId: aePharmTarget.id,
          forcePharmacy: true,
          rxPrescribed: aePickedRec.prescriptionNotes || "",
          rxGiven: "",
          rxNotGiven: "",
          note: "Patient sent directly from A&E to Pharmacy to pick up remaining prescribed medications."
        };
        render();
      }
      return;
    }
    if (el.dataset.startPatientChat) {
      var targetRec = state.records.find(function (r) { return r.id === el.dataset.startPatientChat; });
      if (targetRec) {
        var spPharm = findPharmacyDeptPwa();
        var spCu = currentUser();
        var spMyDept = spCu && spCu.departmentId ? getDepartmentById(spCu.departmentId) : null;
        var spSrcDept = getDepartmentById(targetRec.departmentId);
        var autoPharm = spPharm && (isAccidentEmergencyDept(spMyDept) || isAccidentEmergencyDept(spSrcDept));
        state.modal = {
          type: "PATIENT_CHAT_PICKER",
          recId: targetRec.id,
          targetDeptId: autoPharm ? spPharm.id : targetRec.departmentId,
          forcePharmacy: Boolean(autoPharm),
          rxPrescribed: targetRec.prescriptionNotes || "",
          rxGiven: "",
          rxNotGiven: "",
          note: autoPharm
            ? "Patient sent directly from A&E to Pharmacy to pick up remaining prescribed medications."
            : ("Please review and update status for " + targetRec.patientName + ".")
        };
        render();
      }
      return;
    }
    if (el.dataset.pickPatientChatDept && state.modal && state.modal.type === "PATIENT_CHAT_PICKER") {
      var noteBox = document.getElementById("patientChatNoteInput");
      if (noteBox) state.modal.note = noteBox.value;
      var rxPresBox = document.getElementById("patientChatRxPrescribed");
      if (rxPresBox) state.modal.rxPrescribed = rxPresBox.value;
      var rxGivBox = document.getElementById("patientChatQtyGiven");
      if (rxGivBox) state.modal.rxGiven = rxGivBox.value;
      var rxNotBox = document.getElementById("patientChatQtyNotGiven");
      if (rxNotBox) state.modal.rxNotGiven = rxNotBox.value;
      state.modal.targetDeptId = el.dataset.pickPatientChatDept;
      render();
      return;
    }
    if (el.dataset.pickSerial) {
      var chosen = Math.max(1, Math.min(ROW_CAPACITY, Number(el.dataset.pickSerial) || 1));
      var pickCol = el.dataset.pickCol || "";
      var prevRow = Number(state.activeIntakeRow || 0);
      if (state.stageView) {
        var pkPg = getSheetPageState(state.stageView.deptId);
        if (!isSlotManuallyOverridden(state.stageView.deptId, chosen) &&
            getRemoteSlotTypingLock(state.stageView.deptId, pkPg.pageId, chosen)) {
          showColumnCollisionPopup(state.stageView.deptId, pkPg.pageId, chosen);
          return;
        }
        if (prevRow > 0 && prevRow !== chosen) {
          emitActiveInlineIdle(state.stageView.deptId, pkPg.pageId, prevRow);
        }
      }
      state.activeIntakeRow = chosen;
      var curRangeStart = Math.max(1, Math.min(401, Number(state.timeInRangeStart || 1)));
      if (chosen < curRangeStart || chosen > curRangeStart + 99) {
        state.timeInRangeStart = Math.floor((chosen - 1) / 100) * 100 + 1;
      }
      render();
      if (pickCol === "ID") {
        var hidFocus = document.getElementById("inlineHid");
        if (hidFocus) safeFocusNoScroll(hidFocus);
      } else if (pickCol === "PHONE") {
        var phFocus = document.getElementById("inlinePhone");
        if (phFocus) safeFocusNoScroll(phFocus);
      } else {
        var nmFocus = document.getElementById("inlineName");
        if (nmFocus) safeFocusNoScroll(nmFocus);
      }
      return;
    }
    if (el.dataset.saveInline) {
      var snNum = Number(el.dataset.saveInline || 0);
      var dId = el.dataset.deptId;
      var iNameEl = document.getElementById("inlineName");
      var iHidEl = document.getElementById("inlineHid");
      var iPhoneEl = document.getElementById("inlinePhone");
      signInPatient(dId, {
        serialNumber: snNum,
        patientName: iNameEl ? iNameEl.value : "",
        hospitalIdNumber: iHidEl ? iHidEl.value : "",
        phoneNumber: iPhoneEl ? iPhoneEl.value : "",
        triagePriority: "ROUTINE",
        shiftType: "MORNING",
        notes: ""
      });
      return;
    }
    if (el.dataset.editSavedRow) {
      state.modal = { type: "EDIT_RECORD", recordId: el.dataset.editSavedRow };
      render();
      return;
    }
    if (el.dataset.cancelSavedRow) {
      cancelAndDeleteAttendanceRecord(el.dataset.cancelSavedRow);
      return;
    }
    if (el.dataset.hidChip && state.stageView && (state.stageView.stage === "AWAITING" || state.stageView.stage === "UNPICKED_MEDICATION")) {
      var pickedId = el.dataset.hidChip;
      state.stageView.verifyHid = pickedId;
      var verifyInput = document.getElementById("awaitVerifyId");
      if (verifyInput) {
        verifyInput.value = pickedId;
        verifyInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return;
    }
    if (el.dataset.tab) {
      state.activeTab = el.dataset.tab;
      state.stageView = null;
      state.modal = null;
      topMenuOpen = false;
      pendingAdminLanding = false;
      saveState();
      render();
      syncWithSupabase(false, true);
      return;
    }
    if (el.dataset.authMode) {
      state.authMode = el.dataset.authMode;
      render();
      return;
    }
    if (el.dataset.quickLogin) {
      var p = state.profiles.find(function (x) { return x.id === el.dataset.quickLogin; });
      if (p) {
        if (p.isDefault && p.password) {
          handleLogin(p.email, p.password);
        } else {
          var emailInput = document.getElementById("loginEmail");
          var pwInput = document.getElementById("loginPassword");
          if (emailInput) emailInput.value = p.email;
          if (pwInput) { pwInput.value = ""; safeFocusNoScroll(pwInput); }
          showToast("Email filled. Enter password to sign in.");
        }
      }
      return;
    }
    if (el.dataset.openStage) {
      var prevStageOpen = Boolean(state.stageView);
      var prevStageName = state.stageView ? state.stageView.stage : "";
      var prevStageDept = state.stageView ? resolveLocalDeptId(state.stageView.deptId) : "";
      var stDeptId = el.dataset.deptId;
      var reqStage = el.dataset.openStage;
      if (reqStage === "OWED_MEDICATIONS") {
        reqStage = "UNPICKED_MEDICATION";
      }
      state.activeDeptId = stDeptId;
      lastMatchedIdKey = "";
      if (reqStage === "TIME_IN") {
        var stPage = getSheetPageState(stDeptId);
        var stToday = todayDisplay();
        var curActiveSn = Number(state.activeIntakeRow || 0);
        var curOccupied = curActiveSn < 1 || curActiveSn > ROW_CAPACITY || state.records.some(function (r) {
          return isSameDayRecord(r, stToday) && recordMatchesPage(r, stDeptId, stPage.pageId) && Number(r.serialNumber || 0) === curActiveSn;
        });
        if (!prevStageOpen || prevStageDept !== resolveLocalDeptId(stDeptId) || curOccupied) {
          var freeSn = findFirstUnsavedSerial(stDeptId, stToday, stPage.pageId);
          state.activeIntakeRow = freeSn;
          if (!prevStageOpen || prevStageDept !== resolveLocalDeptId(stDeptId)) {
            state.timeInRangeStart = Math.floor((freeSn - 1) / 100) * 100 + 1;
          }
        }
        if (!prevStageOpen || prevStageName !== "TIME_IN") {
          speakTimeInWelcome(stDeptId);
        }
      }
      state.stageView = { deptId: stDeptId, stage: reqStage, prevScope: stDeptId, verifyHid: "", selectedFeedback: "", selectedStars: null, feedbackComment: "" };
      if (!prevStageOpen) {
        enterStageFullscreen();
      }
      render();
      if (reqStage !== "TIME_IN") {
        syncWithSupabase(false, true);
      }
      return;
    }
    if (el.dataset.openSignin) {
      var siDeptId = el.dataset.openSignin;
      state.activeDeptId = siDeptId;
      if (!state.signInDraft || state.signInDraft.deptId !== siDeptId) {
        state.signInDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: siDeptId };
      }
      state.modal = { type: "SIGN_IN", deptId: siDeptId };
      speakTimeInWelcome(siDeptId);
      render();
      return;
    }
    if (el.dataset.openSignout) {
      lastMatchedIdKey = "";
      var soRec = state.records.find(function (r) { return r.id === el.dataset.openSignout; });
      state.modal = { type: "SIGN_OUT", recordId: el.dataset.openSignout, verifyId: "", selectedFeedback: "", selectedStars: null, feedbackComment: "", showFeedbackPad: false };
      speakTimeOutPrompt(soRec ? soRec.departmentId : state.activeDeptId);
      render();
      return;
    }
    if (el.dataset.awaitSignout && state.stageView) {
      signOutPatient(
        el.dataset.awaitSignout,
        state.stageView.verifyHid || "",
        state.stageView.selectedFeedback || "",
        "",
        state.stageView.feedbackComment || "",
        state.stageView.selectedStars || null
      );
      return;
    }
    if (el.dataset.pharmTab) {
      state.pharmacySubTab = el.dataset.pharmTab;
      render();
      return;
    }
    if (el.dataset.pharmArrive) {
      var src = state.records.find(function (r) { return r.id === el.dataset.pharmArrive; });
      if (src) checkInAtPharmacy(src.patientName, src.hospitalIdNumber, src.phoneNumber, "");
      return;
    }
    if (el.dataset.fbMood || el.dataset.fbReason || el.dataset.fbStep != null || el.dataset.fbSubmit || el.dataset.fbSkip) {
      var fbPrefix = el.dataset.fbPrefix || "await";
      var fbTarget = getFeedbackFlowTarget(fbPrefix);
      if (fbTarget) {
        var noteEl = document.getElementById(fbPrefix + "FeedbackComment");
        if (noteEl) fbTarget.feedbackDraftNote = noteEl.value;
        if (el.dataset.fbMood) {
          fbTarget.selectedFeedback = el.dataset.fbMood;
          fbTarget.feedbackReason = "";
          fbTarget.feedbackSavedBanner = "";
          fbTarget.feedbackStep = 1;
        } else if (el.dataset.fbReason) {
          fbTarget.feedbackReason = el.dataset.fbReason;
          fbTarget.feedbackDraftNote = "";
          fbTarget.feedbackStep = 2;
        } else if (el.dataset.fbStep != null) {
          fbTarget.feedbackStep = Number(el.dataset.fbStep || 0);
        } else if (el.dataset.fbSubmit || el.dataset.fbSkip) {
          var isSkipFb = Boolean(el.dataset.fbSkip);
          var noteTxt = isSkipFb ? "" : String(fbTarget.feedbackDraftNote || "").trim();
          var combinedFb = [fbTarget.feedbackReason || "", noteTxt].filter(Boolean).join(" — ");
          fbTarget.feedbackComment = combinedFb;
          var moodObj = PHARMACY_MOODS.find(function (m) { return m.key === fbTarget.selectedFeedback; });
          fbTarget.feedbackSavedBanner = "✓ Saved: " + (moodObj ? moodObj.title : "Feedback") + (fbTarget.feedbackReason ? (" (" + fbTarget.feedbackReason + ")") : "");
          fbTarget.feedbackStep = 0;
          showToast(isSkipFb ? "Feedback mood saved (note skipped)." : "Feedback submitted.");
        }
        var fbHost = document.getElementById(fbPrefix === "so" ? "soFeedbackArea" : "awaitFeedbackArea");
        if (fbHost) {
          fbHost.innerHTML = renderFeedbackBadges(fbTarget.selectedFeedback || "", fbTarget.selectedStars || null, fbTarget.feedbackComment || "", fbPrefix);
        }
      }
      return;
    }
    if (el.dataset.feedbackPick) {
      var picked = el.dataset.feedbackPick;
      if (state.modal && state.modal.type === "SIGN_OUT") {
        var soPadF = document.getElementById("soFeedbackComment");
        if (soPadF) state.modal.feedbackComment = soPadF.value;
        state.modal.selectedFeedback = (state.modal.selectedFeedback === picked) ? "" : picked;
        var soFbArea = document.getElementById("soFeedbackArea");
        if (soFbArea) {
          soFbArea.innerHTML = renderFeedbackBadges(state.modal.selectedFeedback, state.modal.selectedStars || null, state.modal.feedbackComment || "", "so");
        }
      } else if (state.stageView && (state.stageView.stage === "AWAITING" || state.stageView.stage === "UNPICKED_MEDICATION")) {
        var awPadF = document.getElementById("awaitFeedbackComment");
        if (awPadF) state.stageView.feedbackComment = awPadF.value;
        state.stageView.selectedFeedback = (state.stageView.selectedFeedback === picked) ? "" : picked;
        var awaitFbArea = document.getElementById("awaitFeedbackArea");
        if (awaitFbArea) {
          awaitFbArea.innerHTML = renderFeedbackBadges(state.stageView.selectedFeedback, state.stageView.selectedStars || null, state.stageView.feedbackComment || "", "await");
        }
      }
      return;
    }
    if (el.dataset.editCred) {
      state.modal = { type: "EDIT_CRED", profileId: el.dataset.editCred };
      render();
      return;
    }

    switch (el.dataset.action) {
      case "choose-next-available-col":
        if (state.collisionAlert) {
          var ca = state.collisionAlert;
          var nextCol = findFirstFreeSerial(ca.deptId, todayDisplay(), ca.pageId);
          state.activeIntakeRow = nextCol;
          state.timeInRangeStart = Math.floor((nextCol - 1) / 100) * 100 + 1;
          state.collisionAlert = null;
          render();
          var nfEl = document.getElementById("inlineName");
          if (nfEl) safeFocusNoScroll(nfEl);
          showToast("Switched to next available column S/N #" + nextCol + ".");
        }
        break;
      case "open-row-manually":
        if (state.collisionAlert) {
          var caMan = state.collisionAlert;
          var manualSn = Math.max(1, Math.min(ROW_CAPACITY, Number(caMan.blockedSerial) || 1));
          manualOverrideSlots[manualOverrideKey(caMan.deptId, manualSn)] = true;
          clearSlotTypingLock(caMan.deptId, caMan.pageId, manualSn, "");
          state.activeIntakeRow = manualSn;
          state.timeInRangeStart = Math.floor((manualSn - 1) / 100) * 100 + 1;
          state.collisionAlert = null;
          render();
          var manFocusEl = document.getElementById("inlineName");
          if (manFocusEl) safeFocusNoScroll(manFocusEl);
          showToast("Opened Row #" + manualSn + " manually for entry & saving.");
        }
        break;
      case "dismiss-collision":
        state.collisionAlert = null;
        render();
        break;
      case "confirm-delete-row":
        if (state.deleteConfirm && state.deleteConfirm.recordId) {
          var delTargetId = state.deleteConfirm.recordId;
          var closeEditAfter = state.modal && state.modal.type === "EDIT_RECORD" && state.modal.recordId === delTargetId;
          executeConfirmedDeleteAttendanceRecord(delTargetId);
          if (closeEditAfter) {
            state.modal = null;
            render();
          }
        } else {
          state.deleteConfirm = null;
          render();
        }
        break;
      case "dismiss-delete-row":
        state.deleteConfirm = null;
        render();
        break;
      case "load-more-history":
        historyDisplayLimit += 500;
        render();
        break;
      case "load-more-admin-history":
        adminHistLimit += 250;
        render();
        break;
      case "load-more-monitor":
        monitorDisplayLimit += 300;
        render();
        break;
      case "refresh-chat":
        syncWithSupabase(true, false);
        break;
      case "jump-serial":
        var jEl = document.getElementById("jumpSerialInput");
        var jNum = Number(jEl && jEl.value);
        if (!jNum || jNum < 1 || jNum > ROW_CAPACITY) {
          showToast("Enter a serial number between 1 and " + ROW_CAPACITY + ".");
          break;
        }
        if (state.stageView && state.stageView.stage === "TIME_IN") {
          var jPage = getSheetPageState(state.stageView.deptId);
          if (!isSlotManuallyOverridden(state.stageView.deptId, jNum) &&
              getRemoteSlotTypingLock(state.stageView.deptId, jPage.pageId, jNum)) {
            showColumnCollisionPopup(state.stageView.deptId, jPage.pageId, jNum);
            break;
          }
          state.timeInRangeStart = Math.floor((jNum - 1) / 100) * 100 + 1;
          var jOccupied = state.records.some(function (r) {
            return isSameDayRecord(r, todayDisplay()) && recordMatchesPage(r, state.stageView.deptId, jPage.pageId) && Number(r.serialNumber || 0) === jNum;
          });
          if (!jOccupied) state.activeIntakeRow = jNum;
        } else {
          state.timeInRangeStart = Math.floor((jNum - 1) / 100) * 100 + 1;
        }
        render();
        showToast("Jumped to S/N #" + jNum + ".");
        break;
      case "clear-trapped-slots":
        state.records = harmonizeRecordsList(state.records, state.departments);
        if (state.stageView) {
          var ctDept = state.stageView.deptId;
          var ctPage = getSheetPageState(ctDept);
          var ctToday = todayDisplay();
          var stuckUnsynced = state.records.filter(function (r) {
            return recordMatchesDept(r, ctDept) && isSameDayRecord(r, ctToday) &&
              r.syncedToCloud === false &&
              Number(r.serialNumber || 0) <= 10;
          });
          if (stuckUnsynced.length > 0 && window.confirm("Found " + stuckUnsynced.length + " unsynced local row(s) on rows #1–#10. Click OK to CLEAR those stuck unsynced rows, or Cancel to keep and recover them into AWAITING-TIME-OUT.")) {
            var dropIds = {};
            var dropUuids = [];
            stuckUnsynced.forEach(function (u) {
              dropIds[u.id] = true;
              dropUuids.push(toStableUuid(u.id));
            });
            state.records = state.records.filter(function (r) { return !dropIds[r.id]; });
            clearOfflineQueueForEntityIds("attendance_records", dropUuids);
            showToast("Cleared " + stuckUnsynced.length + " stuck unsynced slot(s).");
          } else {
            showToast("Recovered & harmonized queue rows to AWAITING-TIME-OUT / TIME-OUT.");
          }
          state.activeIntakeRow = findFirstUnsavedSerial(ctDept, ctToday, ctPage.pageId);
          state.inlineDraft = { patientName: "", hospitalIdNumber: "", phoneNumber: "", deptId: ctDept, pageNumber: ctPage.activePage, serial: state.activeIntakeRow };
        }
        saveState();
        render();
        syncWithSupabase(true, true);
        break;
      case "install-pwa":
        if (deferredInstallPrompt) {
          deferredInstallPrompt.prompt();
          deferredInstallPrompt.userChoice.finally(function () {
            deferredInstallPrompt = null;
            render();
          });
        } else {
          state.modal = { type: "INSTALL_GUIDE" };
          render();
        }
        break;
      case "copy-app-url":
        copyPlainUrl(getEffectiveWebAppUrl(), "App link", "WEB");
        break;
      case "open-app-qr-share":
        state.modal = { type: "APP_QR_SHARE" };
        render();
        break;
      case "copy-qr-url":
        copyPlainUrl(getQrUrlByKind(el.dataset.qrKind), getQrLabelByKind(el.dataset.qrKind), el.dataset.qrKind);
        break;
      case "share-qr-link":
        shareAppLink(getQrUrlByKind(el.dataset.qrKind), getQrLabelByKind(el.dataset.qrKind), el.dataset.qrKind);
        break;
      case "share-qr-image":
        shareAppQr(getQrUrlByKind(el.dataset.qrKind), getQrLabelByKind(el.dataset.qrKind), el.dataset.qrKind);
        break;
      case "download-qr-png":
        downloadAppQrPng(getQrUrlByKind(el.dataset.qrKind), getQrLabelByKind(el.dataset.qrKind), el.dataset.qrKind);
        break;
      case "open-qr-url":
        openExternalAppUrl(getQrUrlByKind(el.dataset.qrKind));
        break;
      case "save-qr-url":
        var qKind = el.dataset.qrKind || "WEB";
        var qInput = el.dataset.qrInput ? document.getElementById(el.dataset.qrInput) : null;
        var nextUrl = qInput ? qInput.value.trim() : "";
        if (!isValidShareUrl(nextUrl)) {
          showToast("Please enter a valid https:// link.");
          break;
        }
        if (qKind === "APK") {
          state.appShareApkUrl = nextUrl;
        } else {
          state.appShareWebUrl = nextUrl;
        }
        saveState();
        render();
        showToast(getQrLabelByKind(qKind) + " link & QR code updated!");
        break;
      case "reset-qr-url":
        if ((el.dataset.qrKind || "WEB") === "APK") {
          state.appShareApkUrl = APK_DOWNLOAD_URL;
        } else {
          state.appShareWebUrl = WEB_APP_URL;
        }
        saveState();
        render();
        showToast("Restored default official MEDBUTRACK link & QR.");
        break;
      case "exit-app":
        handleExitApp();
        break;
      case "toggle-voiceover":
        state.voiceoverEnabled = !state.voiceoverEnabled;
        saveState();
        render();
        if (state.voiceoverEnabled) {
          showToast("Voiceover enabled.");
        } else {
          if ("speechSynthesis" in window) {
            try { window.speechSynthesis.cancel(); } catch (e) {}
          }
          showToast("Voiceover muted.");
        }
        break;
      case "toggle-fs":
        toggleFullscreen();
        break;
      case "toggle-clock":
        state.use24Hour = !state.use24Hour;
        saveState();
        pushUiPreferencesToCloud();
        emitLiveActivity("ADMIN", "UPDATED", "SETTINGS", "", "", 0, "Clock format updated live to " + (state.use24Hour ? "24-hour." : "12-hour."));
        render();
        break;
      case "toggle-auto-update":
        state.autoUpdateEnabled = !state.autoUpdateEnabled;
        saveState();
        pushUiPreferencesToCloud();
        emitLiveActivity("ADMIN", "UPDATED", "SETTINGS", "", "", 0, "Auto-update setting turned " + (state.autoUpdateEnabled ? "ON." : "OFF."));
        render();
        showToast(state.autoUpdateEnabled ? "Automatic updates ON across your account." : "Automatic updates paused.");
        if (state.autoUpdateEnabled) checkForPwaUpdate(true);
        break;
      case "check-updates":
        checkForPwaUpdate(false);
        break;
      case "apply-update":
        applyPwaUpdateNow(state.updateInfo.latestBuild || "");
        break;
      case "download-cmd":
        downloadWindowsCmd();
        break;
      case "sync-now":
        syncWithSupabase(true);
        break;
      case "export-csv":
        exportCsv();
        break;
      case "export-local-registry-json":
        exportLocalRegistryBackup();
        break;
      case "import-local-registry-json":
        triggerImportLocalRegistryBackup();
        break;
      case "sync-local-registry-peers":
        if (window.MedbutrackLocalRegistry) {
          window.MedbutrackLocalRegistry.requestFullSyncFromPeers();
          showToast("Requested patient registry sync over local hospital Wi-Fi.");
        }
        break;
      case "close-stage":
        if (state.stageView && state.stageView.stage === "TIME_IN" && state.stageView.deptId && state.activeIntakeRow) {
          var csPg = getSheetPageState(state.stageView.deptId);
          emitActiveInlineIdle(state.stageView.deptId, csPg.pageId, state.activeIntakeRow);
        }
        state.stageView = null;
        exitStageFullscreenIfAuto();
        render();
        if (state.updateInfo.available && state.autoUpdateEnabled) {
          applyPwaUpdateNow(state.updateInfo.latestBuild);
        }
        break;
      case "close-modal":
        if (state.modal && state.modal.type === "SIGN_IN" && state.modal.deptId) {
          var cmPg = getSheetPageState(state.modal.deptId);
          emitLiveEntry(state.modal.deptId, cmPg.pageId, 0, "", "", "", false);
        }
        state.modal = null;
        render();
        if (state.updateInfo.available && state.autoUpdateEnabled) {
          applyPwaUpdateNow(state.updateInfo.latestBuild);
        }
        break;
      case "open-pharm-checkin":
        state.modal = { type: "PHARM_CHECKIN" };
        render();
        break;
      case "open-add-dept":
        state.modal = { type: "ADD_DEPT" };
        render();
        break;
      case "switch-to-admin-login":
        state.currentUserId = null;
        state.cloudSession = null;
        state.historyUnlocked = false;
        state.stageView = null;
        state.modal = null;
        topMenuOpen = false;
        pendingAdminLanding = true;
        state.authMode = "ADMIN";
        state.activeTab = "ADMIN_DASHBOARD";
        saveState();
        render();
        showToast("Admin Sign-In ready — tap Sign In to open the Admin Page.");
        break;
      case "sign-out":
        state.currentUserId = null;
        state.cloudSession = null;
        state.historyUnlocked = false;
        state.stageView = null;
        state.modal = null;
        topMenuOpen = false;
        pendingAdminLanding = false;
        saveState();
        render();
        break;
      case "unlock-history":
        var pw = document.getElementById("historyUnlockInput");
        if (pw && pw.value === state.historyPassword) {
          state.historyUnlocked = true;
          render();
          showToast("History unlocked.");
        } else {
          showToast("Incorrect History password.");
        }
        break;
      case "lock-history":
        state.historyUnlocked = false;
        render();
        break;
      case "dismiss-midnight-banner":
        state.lastMidnightBanner = null;
        saveState();
        render();
        break;
      case "save-history-before-midnight":
        saveHistoryBeforeMidnight();
        break;
      case "save-daily-summary-now":
        var snap = buildDailySummary(todayDisplay());
        upsertDailySummary(snap);
        saveState();
        render();
        showToast("Daily summary snapshot saved for " + snap.date + " (" + snap.totalPatients + " patients).");
        break;
      case "archive-all-now":
        var archSaved = captureArchiveSnapshots(true);
        render();
        showToast("Permanently archived " + archSaved + " multi-period snapshots across all departments.");
        break;
      case "save-cloud-cfg":
        var uEl = document.getElementById("cfgSupabaseUrl");
        var kEl = document.getElementById("cfgSupabaseKey");
        state.supabaseUrl = uEl ? uEl.value.trim() : "";
        state.supabaseAnonKey = kEl ? kEl.value.trim() : "";
        saveState();
        syncWithSupabase(true);
        break;
      case "toggle-top-menu":
        e.stopPropagation();
        topMenuOpen = !topMenuOpen;
        render();
        break;
      case "close-top-menu":
        e.stopPropagation();
        topMenuOpen = false;
        render();
        break;
      case "open-logo-picker":
        state.modal = { type: "LOGO_MANAGER" };
        render();
        break;
      case "toggle-logo-lock":
        state.logoLocked = !state.logoLocked;
        saveState();
        render();
        showToast(state.logoLocked ? "App logo locked." : "App logo unlocked — you can pick or paste a new logo.");
        break;
      case "toggle-mode-button-lock":
        var lockUser = currentUser();
        if (!lockUser || lockUser.role === "PATIENT") {
          showToast("Only staff or admin accounts can lock or unlock mode buttons.");
          break;
        }
        var targetLockScope = (el && el.dataset && el.dataset.deptId) ? resolveLocalDeptId(el.dataset.deptId) : getActiveModeLockScope();
        if (lockUser.role !== "ADMIN" && lockUser.departmentId && targetLockScope !== resolveLocalDeptId(lockUser.departmentId)) {
          showToast("You can only lock or unlock your own department's mode button.");
          break;
        }
        if (!state.modeButtonLockedByDept || typeof state.modeButtonLockedByDept !== "object") {
          state.modeButtonLockedByDept = {};
        }
        var nextLockState = !Boolean(state.modeButtonLockedByDept[targetLockScope]);
        state.modeButtonLockedByDept[targetLockScope] = nextLockState;
        saveState();
        render();
        showToast(nextLockState
          ? ("Mode buttons LOCKED (ON) for " + getModeLockScopeLabel(targetLockScope) + ". Unlock inside My Account.")
          : ("Mode buttons UNLOCKED (OFF) for " + getModeLockScopeLabel(targetLockScope) + "."));
        break;
      case "toggle-chat-invite-voiceover":
        state.chatInviteVoiceoverEnabled = !(state.chatInviteVoiceoverEnabled !== false);
        saveState();
        render();
        showToast(state.chatInviteVoiceoverEnabled
          ? "Live Chat Invite Voiceover ON (Staff Mode only)."
          : "Live Chat Invite Voiceover OFF.");
        break;
      case "minimize-page":
        if (window.MedbutrackNativeBridge && typeof window.MedbutrackNativeBridge.minimizeApp === "function") {
          try {
            window.MedbutrackNativeBridge.minimizeApp();
            break;
          } catch (minErr) {}
        }
        state.isMinimized = true;
        render();
        break;
      case "restore-page":
        state.isMinimized = false;
        render();
        break;
      case "toggle-device-mode":
        var currentLockScope = getActiveModeLockScope();
        if (isModeButtonLocked(currentLockScope)) {
          showToast("Mode button is LOCKED for " + getModeLockScopeLabel(currentLockScope) + ". Turn Lock OFF inside My Account.");
          break;
        }
        state.deviceMode = isStaffMonitorMode() ? "PATIENT_KIOSK" : "STAFF_MONITOR";
        saveState();
        render();
        showToast(isStaffMonitorMode()
          ? "STAFF MODE — All patient data is now open."
          : "PATIENT MODE — Patient data is now hidden from patient view.");
        break;
      case "toggle-so-feedback":
        if (state.modal && state.modal.type === "SIGN_OUT") {
          var fbRec = state.records.find(function (r) { return r.id === state.modal.recordId; });
          var fbMatched = fbRec && String(state.modal.verifyId || "").trim().toUpperCase() === String(fbRec.hospitalIdNumber || "").trim().toUpperCase();
          if (!fbMatched) {
            showToast("Enter your exact bold ID Number first.");
            break;
          }
          var existingPad = document.getElementById("soFeedbackComment");
          if (existingPad) state.modal.feedbackComment = existingPad.value;
          state.modal.showFeedbackPad = !state.modal.showFeedbackPad;
          var drw = document.getElementById("soFeedbackDrawer");
          var tgBtn = document.getElementById("soFeedbackToggleBtn");
          if (drw) drw.style.display = state.modal.showFeedbackPad ? "block" : "none";
          if (tgBtn) {
            tgBtn.classList.toggle("open", Boolean(state.modal.showFeedbackPad));
            tgBtn.setAttribute("aria-expanded", state.modal.showFeedbackPad ? "true" : "false");
            tgBtn.textContent = "💬 " + (state.modal.showFeedbackPad ? "Hide HAPPY OR NOT" : ((state.modal.feedbackComment || state.modal.selectedFeedback) ? "Edit HAPPY OR NOT" : "HAPPY OR NOT"));
          }
          if (state.modal.showFeedbackPad) {
            var focusPad = document.getElementById("soFeedbackComment");
            if (focusPad) safeFocusNoScroll(focusPad);
          }
        }
        break;
      case "pick-logo-file":
        if (state.logoLocked) {
          showToast("Logo is locked. Unlock first to pick a new logo.");
          break;
        }
        var lfInput = document.getElementById("logoFileInput");
        if (lfInput) lfInput.click();
        break;
      case "paste-logo-clipboard":
        if (state.logoLocked) {
          showToast("Logo is locked. Unlock first to paste a new logo.");
          break;
        }
        if (navigator.clipboard && navigator.clipboard.read) {
          navigator.clipboard.read().then(function (items) {
            for (var i = 0; i < items.length; i++) {
              var imgType = items[i].types.find(function (t) { return t.indexOf("image/") === 0; });
              if (imgType) {
                items[i].getType(imgType).then(function (blob) {
                  var reader = new FileReader();
                  reader.onload = function () { applyNewAppLogo(reader.result); };
                  reader.readAsDataURL(blob);
                });
                return;
              }
            }
            if (navigator.clipboard.readText) {
              navigator.clipboard.readText().then(function (txt) {
                var cleanTxt = String(txt || "").trim();
                var urlBox = document.getElementById("logoPasteUrlInput");
                if (urlBox && cleanTxt) urlBox.value = cleanTxt;
                if (isSafeLogoUrl(cleanTxt)) {
                  applyNewAppLogo(cleanTxt);
                } else {
                  showToast("Clipboard has no image. Copy an image or paste an https:// logo URL below.");
                }
              }).catch(function () {
                showToast("Press Ctrl+V / long-press Paste in the URL box or Pick Logo Image.");
              });
            }
          }).catch(function () {
            if (navigator.clipboard.readText) {
              navigator.clipboard.readText().then(function (txt) {
                var cleanTxt = String(txt || "").trim();
                var urlBox = document.getElementById("logoPasteUrlInput");
                if (urlBox && cleanTxt) urlBox.value = cleanTxt;
                if (isSafeLogoUrl(cleanTxt)) applyNewAppLogo(cleanTxt);
                else showToast("Paste an image link below or tap Pick Logo Image.");
              }).catch(function () {
                showToast("Paste an image link below or tap Pick Logo Image.");
              });
            }
          });
        } else if (navigator.clipboard && navigator.clipboard.readText) {
          navigator.clipboard.readText().then(function (txt) {
            var cleanTxt = String(txt || "").trim();
            var urlBox = document.getElementById("logoPasteUrlInput");
            if (urlBox && cleanTxt) urlBox.value = cleanTxt;
            if (isSafeLogoUrl(cleanTxt)) applyNewAppLogo(cleanTxt);
            else showToast("Paste an image link below or tap Pick Logo Image.");
          }).catch(function () {
            showToast("Paste an image link below or tap Pick Logo Image.");
          });
        } else {
          showToast("Use Pick Logo Image or paste an image URL below.");
        }
        break;
      case "apply-logo-url":
        var pastedEl = document.getElementById("logoPasteUrlInput");
        applyNewAppLogo(pastedEl ? pastedEl.value : "");
        break;
      case "reset-logo-default":
        if (state.logoLocked) {
          showToast("Logo is locked. Unlock first to reset.");
          break;
        }
        delete state.hospital.logoDataUrl;
        saveState();
        render();
        showToast("Restored default MEDBUTRACK logo.");
        break;
    }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (state.modal) {
        state.modal = null;
        render();
      } else if (state.stageView) {
        state.stageView = null;
        exitStageFullscreenIfAuto();
        render();
      }
    }
  });

  document.addEventListener("change", function (e) {
    if (e.target && e.target.id === "moodDashUnitSelect") {
      moodDashState.unitFilter = e.target.value || "__OVERALL__";
      moodDashState.selectedUnitFromBar = null;
      moodDashState.tooltipText = "";
      render();
      return;
    } else if (e.target && e.target.id === "moodDashDeptSelect") {
      moodDashState.deptPreview = e.target.value || "Pharmacy";
      moodDashState.selectedUnitFromBar = null;
      moodDashState.tooltipText = "";
      render();
      return;
    }
    if (e.target && e.target.id === "pcPreset") {
      var rec = state.records.find(function (r) { return r.id === e.target.value; });
      if (rec) {
        var n = document.getElementById("pcName");
        var h = document.getElementById("pcHid");
        var ph = document.getElementById("pcPhone");
        if (n) n.value = rec.patientName;
        if (h) h.value = rec.hospitalIdNumber;
        if (ph) ph.value = rec.phoneNumber || "";
      }
    } else if (e.target && e.target.id === "deptHubSelect") {
      state.activeDeptId = e.target.value;
      var dp = getSheetPageState(state.activeDeptId);
      var df = findFirstUnsavedSerial(state.activeDeptId, todayDisplay(), dp.pageId);
      state.activeIntakeRow = df;
      state.timeInRangeStart = Math.floor((df - 1) / 100) * 100 + 1;
      saveState();
      render();
    } else if (e.target && e.target.id === "admArchScope") {
      adminArchiveEditScope = e.target.value || "ALL";
      render();
    } else if (e.target && e.target.id === "logoFileInput") {
      if (state.logoLocked) {
        showToast("Logo is locked. Unlock first.");
        return;
      }
      var pickedFile = e.target.files && e.target.files[0];
      if (!pickedFile) return;
      if (String(pickedFile.type || "").indexOf("image/") !== 0) {
        showToast("Please pick an image file (PNG, JPG, WebP).");
        return;
      }
      var reader = new FileReader();
      reader.onload = function () { applyNewAppLogo(reader.result); };
      reader.readAsDataURL(pickedFile);
    }
  });

  document.addEventListener("paste", function (e) {
    if (!state.modal || state.modal.type !== "LOGO_MANAGER") return;
    if (state.logoLocked) return;
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.indexOf("image/") === 0) {
        e.preventDefault();
        var blob = items[i].getAsFile();
        if (blob) {
          var rd = new FileReader();
          rd.onload = function () { applyNewAppLogo(rd.result); };
          rd.readAsDataURL(blob);
        }
        return;
      }
    }
  });

  document.addEventListener("submit", function (e) {
    e.preventDefault();
    var f = e.target;
    if (f.id === "loginForm") {
      handleLogin(document.getElementById("loginEmail").value, document.getElementById("loginPassword").value);
    } else if (f.id === "cloudLoginForm") {
      var clEmailVal = (document.getElementById("clEmail") && document.getElementById("clEmail").value || "").trim().toLowerCase();
      var clPwVal = (document.getElementById("clPassword") && document.getElementById("clPassword").value) || "";
      if (!clEmailVal || !clPwVal) {
        showToast("Enter your Supabase email and password.");
        return;
      }
      supabaseAuthSignIn(clEmailVal, clPwVal).then(function (cloudRes) {
        if (!cloudRes || !cloudRes.ok) {
          var errMsg = (cloudRes && cloudRes.error) || "Supabase login rejected — verify your email & password in Supabase Auth.";
          if (state.modal && state.modal.type === "CLOUD_LOGIN") {
            state.modal.email = clEmailVal;
            state.modal.error = errMsg;
            render();
          }
          showToast(errMsg);
          return;
        }
        state.cloudSession = cloudRes.session;
        if (cloudRes.remoteProfile && cloudRes.remoteProfile.hospital_id) {
          state.cloudHospitalId = cloudRes.remoteProfile.hospital_id;
        }
        state.modal = null;
        saveState();
        render();
        showToast("Connected to Supabase Cloud (" + clEmailVal + ") — syncing…");
        if (liveWsJoined && state.cloudSession && state.cloudSession.accessToken) {
          sendLiveWsEnvelope("realtime:medbutrack_live", "access_token", { access_token: state.cloudSession.accessToken });
          if (liveWs && liveWs.readyState === 1 && liveWsLiveEntryJoined) {
            try {
              liveWs.send(JSON.stringify({
                topic: "realtime:live-entry",
                event: "access_token",
                payload: { access_token: state.cloudSession.accessToken },
                ref: String(liveWsRef++)
              }));
            } catch (err) {}
          }
        } else {
          connectLiveRealtime();
        }
        syncWithSupabase(true, true);
      });
    } else if (f.id === "signInPatientForm") {
      signInPatient(f.dataset.deptId, {
        patientName: document.getElementById("siName").value,
        hospitalIdNumber: document.getElementById("siHid").value,
        phoneNumber: document.getElementById("siPhone").value,
        triagePriority: "ROUTINE",
        shiftType: "MORNING",
        notes: ""
      });
    } else if (f.id === "cancelPrevDayForm") {
      var cRecId = f.dataset.recId;
      var cReasonEl = document.getElementById("cancelPrevReason");
      var cReason = String(cReasonEl ? cReasonEl.value : "").trim();
      if (!cReason) {
        showToast("Please enter a reason for cancellation.");
        return;
      }
      var targetRec = state.records.find(function (r) { return r && r.id === cRecId; });
      if (targetRec) {
        var tDept = getDepartmentById(targetRec.departmentId);
        var u = currentUser();
        var nowC = new Date();
        var entry = {
          id: uid("cncl"),
          originalRecordId: targetRec.id,
          departmentId: targetRec.departmentId,
          departmentName: tDept ? tDept.name : (targetRec.departmentId || ""),
          serialNumber: targetRec.serialNumber,
          patientName: targetRec.patientName || "",
          hospitalIdNumber: targetRec.hospitalIdNumber || "",
          phoneNumber: targetRec.phoneNumber || "",
          day1DateDisplay: targetRec.originalDateDisplay || normalizeDateDisplay(targetRec.dateDisplay, targetRec.originalSignedInEpochMs || targetRec.signedInEpochMs),
          cancelledDateDisplay: todayDisplay(),
          cancelledTimeDisplay: fmtExactTime(nowC.getTime()),
          cancelledEpochMs: nowC.getTime(),
          reasonComment: cReason,
          cancelledBy: u ? (u.fullName || u.email || "Staff") : "Staff"
        };
        if (!Array.isArray(state.cancelledPrevDayRecords)) state.cancelledPrevDayRecords = [];
        state.cancelledPrevDayRecords.unshift(entry);
        state.modal = null;
        moodDashState.showCancelledPrevTable = true;
        executeConfirmedDeleteAttendanceRecord(targetRec.id);
        showToast("Cancelled with reason & saved to Cancelled Table.");
      }
    } else if (f.id === "editSavedRecordForm") {
      updateSavedAttendanceRecord(
        f.dataset.recId,
        document.getElementById("erName").value,
        document.getElementById("erHid").value,
        document.getElementById("erPhone").value
      );
    } else if (f.id === "signOutPatientForm") {
      var soModalPad = document.getElementById("soFeedbackComment");
      var soCommentVal = soModalPad ? soModalPad.value : ((state.modal && state.modal.feedbackComment) || "");
      signOutPatient(
        f.dataset.recId,
        document.getElementById("soVerifyId").value,
        (state.modal && state.modal.selectedFeedback) || "",
        "",
        soCommentVal,
        (state.modal && state.modal.selectedStars) || null
      );
    } else if (f.id === "pharmCheckInForm") {
      checkInAtPharmacy(
        document.getElementById("pcName").value,
        document.getElementById("pcHid").value,
        document.getElementById("pcPhone").value,
        document.getElementById("pcRx").value
      );
    } else if (f.id === "patientChatForm") {
      var pcRec = state.records.find(function (r) { return r.id === f.dataset.recId; });
      if (pcRec && state.modal && state.modal.type === "PATIENT_CHAT_PICKER") {
        var noteEl = document.getElementById("patientChatNoteInput");
        var rxPresEl = document.getElementById("patientChatRxPrescribed");
        var rxGivEl = document.getElementById("patientChatQtyGiven");
        var rxNotEl = document.getElementById("patientChatQtyNotGiven");
        startPatientLiveChatPwa(
          pcRec,
          state.modal.targetDeptId || pcRec.departmentId,
          noteEl ? noteEl.value : "",
          {
            prescribed: rxPresEl ? rxPresEl.value : "",
            givenQty: rxGivEl ? rxGivEl.value : "",
            notGivenQty: rxNotEl ? rxNotEl.value : ""
          }
        );
      }
    } else if (f.id === "aeManualPharmacyForm") {
      var aeTargetPharm = findPharmacyDeptPwa();
      var aeUnitObj = findAeDeptPwa();
      var mName = (document.getElementById("aeManName") || {}).value || "";
      var mId = (document.getElementById("aeManId") || {}).value || "";
      if (aeTargetPharm && mName.trim() && mId.trim()) {
        var syntheticRec = {
          id: "manual-" + Date.now(),
          departmentId: aeUnitObj ? aeUnitObj.id : "dept-ae",
          sourceDeptName: aeUnitObj ? aeUnitObj.name : "ACCIDENT & EMERGENCY",
          patientName: mName.trim(),
          hospitalIdNumber: mId.trim(),
          phoneNumber: ((document.getElementById("aeManPhone") || {}).value || "").trim(),
          signedInEpochMs: Date.now(),
          signedOutEpochMs: null,
          exactInOverride: fmtExactTime(Date.now()),
          exactOutOverride: "Sent to Pharmacy",
          waitDiffOverride: "0m"
        };
        startPatientLiveChatPwa(
          syntheticRec,
          aeTargetPharm.id,
          ((document.getElementById("aeManNote") || {}).value || "").trim(),
          {
            prescribed: ((document.getElementById("aeManPrescribed") || {}).value || "").trim(),
            givenQty: ((document.getElementById("aeManGiven") || {}).value || "").trim(),
            notGivenQty: ((document.getElementById("aeManNotGiven") || {}).value || "").trim()
          }
        );
      }
    } else if (f.id === "chatForm") {
      var msgEl = document.getElementById("chatMessageInput");
      var text = msgEl ? msgEl.value.trim() : "";
      if (!text) return;
      var cu = currentUser();
      var cd = cu && cu.departmentId ? getDepartmentById(cu.departmentId) : getActiveDept();
      var chId = state.selectedChatChannelId || "all-departments";
      var newChatMsg = {
        id: uid("msg"),
        channelId: chId,
        senderId: cu ? cu.id : "",
        senderName: cu ? cu.fullName : "Staff",
        senderRole: cu ? cu.role : "DEPARTMENT",
        deptName: cu && cu.role === "ADMIN" ? "ADMIN" : (cd ? cd.name : "Hospital"),
        text: text,
        sentAt: Date.now()
      };
      state.chatMessages.push(newChatMsg);
      if (state.chatMessages.length > 250) {
        state.chatMessages = state.chatMessages.slice(-250);
      }
      var chatRowPayload = {
        id: newChatMsg.id,
        hospital_id: getCloudHospitalUuid(),
        channel_id: newChatMsg.channelId,
        sender_user_id: newChatMsg.senderId || "staff",
        sender_name: newChatMsg.senderName,
        sender_role: newChatMsg.senderRole,
        sender_department_name: newChatMsg.deptName,
        message_text: newChatMsg.text,
        sent_at_epoch_ms: newChatMsg.sentAt
      };
      enqueueOfflineMutation("chat_messages", "UPSERT", newChatMsg.id, chatRowPayload);
      saveState();
      render();
      emitLiveActivity("CHAT", "SENT", "MESSAGE", cd ? cd.id : "", "", 0, "New live chat message from " + newChatMsg.deptName + ".", "chat_messages", newChatMsg.id);
      if (hasSupabaseConfig() && state.cloudSession && state.cloudSession.accessToken && state.isOnline) {
        var chatCleanUrl = state.supabaseUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "");
        fetch(chatCleanUrl + "/rest/v1/chat_messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "apikey": state.supabaseAnonKey.trim(),
            "Authorization": "Bearer " + state.cloudSession.accessToken
          },
          body: JSON.stringify(chatRowPayload)
        }).then(function (chRes) {
          if (chRes && chRes.ok) clearOfflineQueueForEntityIds("chat_messages", [newChatMsg.id]);
        }).catch(function () {});
      }
      var threadEl = document.getElementById("chatThread");
      if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
      var nextInput = document.getElementById("chatMessageInput");
      if (nextInput) safeFocusNoScroll(nextInput);
    } else if (f.id === "editCredForm") {
      var p = state.profiles.find(function (x) { return x.id === f.dataset.profileId; });
      if (p) {
        p.fullName = document.getElementById("ecName").value.trim() || p.fullName;
        p.email = document.getElementById("ecEmail").value.trim().toLowerCase() || p.email;
        var newPw = document.getElementById("ecPass").value;
        if (newPw) p.password = newPw;
        p.isDefault = false;
        state.modal = null;
        saveState();
        render();
        emitLiveActivity("STAFF", "UPDATED", "STAFF", p.departmentId || "", "", 0, "Staff login updated live for " + p.fullName + ".");
        showToast("Updated login for " + p.fullName + " (Active).");
      }
    } else if (f.id === "addDeptForm") {
      var name = document.getElementById("adName").value.trim().toUpperCase();
      var code = document.getElementById("adCode").value.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
      if (name && code) {
        var dup = state.departments.some(function (d) {
          return String(d.code || "").toUpperCase() === code;
        });
        if (dup) {
          showToast("Department code " + code + " already exists.");
          return;
        }
        var newDept = {
          id: uid("dept"),
          hospitalId: state.hospital.id,
          name: name,
          code: code,
          isRecordsDept: code.indexOf("RECORDS") !== -1,
          isPharmacyDept: code.indexOf("PHARM") !== -1
        };
        state.departments.push(newDept);
        state.activeDeptId = newDept.id;
        state.modal = null;
        enqueueOfflineMutation("departments", "UPSERT", getCloudDeptUuid(newDept.id), {
          id: getCloudDeptUuid(newDept.id),
          hospital_id: getCloudHospitalUuid(),
          name: newDept.name,
          code: newDept.code,
          is_records_dept: Boolean(newDept.isRecordsDept),
          is_pharmacy_dept: Boolean(newDept.isPharmacyDept)
        });
        saveState();
        pushDepartmentToCloud(newDept);
        emitLiveActivity("ADMIN", "SAVED", "DEPARTMENT", newDept.id, "", 0, "Department " + name + " created live.", "departments", newDept.id);
        render();
        showToast("Added department: " + name);
      }
    } else if (f.id === "adminHospitalSettingsForm") {
      var hName = document.getElementById("admHospName").value.trim();
      var histPw = document.getElementById("admHistPw").value.trim();
      if (hName) state.hospital.name = hName;
      if (histPw.length >= 4) state.historyPassword = histPw;
      enqueueOfflineMutation("hospitals", "UPSERT", getCloudHospitalUuid(), {
        id: getCloudHospitalUuid(),
        name: state.hospital.name,
        address: state.hospital.address || "Out-Patient Services Directorate"
      });
      saveState();
      pushHospitalSettingsToCloud();
      emitLiveActivity("ADMIN", "UPDATED", "BRANDING", "", "", 0, "Hospital branding & lock settings updated live.", "hospitals", state.hospital.id);
      render();
      showToast("Saved Hospital Branding & History Lock settings.");
    } else if (f.id === "adminArchiveLockForm") {
      var lockScope = (document.getElementById("admArchScope") || {}).value || "ALL";
      var lockPw = ((document.getElementById("admArchPw") || {}).value || "").trim();
      var lockKey = ((document.getElementById("admArchKey") || {}).value || "").trim();
      if (lockPw.length < 6 || lockKey.length < 4) {
        showToast("Password must be 6+ chars and Secret Key 4+ chars.");
        return;
      }
      var pwSalt = archiveRandomSaltHex();
      var keySalt = archiveRandomSaltHex();
      Promise.all([archiveHashWithSalt(pwSalt, lockPw), archiveHashWithSalt(keySalt, lockKey)]).then(function (hashes) {
        if (!state.archiveLocks || typeof state.archiveLocks !== "object") state.archiveLocks = {};
        state.archiveLocks[lockScope] = { passwordSalt: pwSalt, passwordHash: hashes[0], keySalt: keySalt, keyHash: hashes[1], updatedAtMs: Date.now() };
        delete archiveFailState[lockScope];
        saveState();
        render();
        showToast("Saved salted Password & Key lock for " + (lockScope === "ALL" ? "Master Admin" : lockScope) + ".");
      });
    } else if (f.id === "archiveSetupForm") {
      var sScope = f.dataset.scope || "ALL";
      var sPw = ((document.getElementById("archSetPw") || {}).value || "").trim();
      var sKey = ((document.getElementById("archSetKey") || {}).value || "").trim();
      if (sPw.length < 6 || sKey.length < 4) {
        state.modal = { type: "SECRET_ARCHIVE", scopeKey: sScope, error: "Password must be 6+ chars and Secret Key 4+ chars." };
        render();
        return;
      }
      var spwSalt = archiveRandomSaltHex();
      var skeySalt = archiveRandomSaltHex();
      Promise.all([archiveHashWithSalt(spwSalt, sPw), archiveHashWithSalt(skeySalt, sKey)]).then(function (hashes) {
        if (!state.archiveLocks || typeof state.archiveLocks !== "object") state.archiveLocks = {};
        state.archiveLocks[sScope] = { passwordSalt: spwSalt, passwordHash: hashes[0], keySalt: skeySalt, keyHash: hashes[1], updatedAtMs: Date.now() };
        saveState();
        state.modal = { type: "SECRET_ARCHIVE", scopeKey: sScope, error: "" };
        render();
        showToast("Archive lock configured. Enter your Password & Key to unlock.");
      });
    } else if (f.id === "archiveUnlockForm") {
      var uScope = f.dataset.scope || "ALL";
      var uPw = ((document.getElementById("archUnlockPw") || {}).value || "").trim();
      var uKey = ((document.getElementById("archUnlockKey") || {}).value || "").trim();
      var fail = archiveFailState[uScope] || { count: 0, lockedUntil: 0 };
      if (fail.lockedUntil > Date.now()) {
        var secsLeft = Math.ceil((fail.lockedUntil - Date.now()) / 1000);
        state.modal = { type: "SECRET_ARCHIVE", scopeKey: uScope, error: "Too many failed attempts. Wait " + secsLeft + "s." };
        render();
        return;
      }
      var cred = state.archiveLocks && state.archiveLocks[uScope];
      if (!cred) {
        state.modal = { type: "SECRET_ARCHIVE", scopeKey: uScope, error: "Archive lock not configured yet." };
        render();
        return;
      }
      Promise.all([archiveHashWithSalt(cred.passwordSalt, uPw), archiveHashWithSalt(cred.keySalt, uKey)]).then(function (hashes) {
        if (archiveConstTimeEqual(hashes[0], cred.passwordHash) && archiveConstTimeEqual(hashes[1], cred.keyHash)) {
          delete archiveFailState[uScope];
          archiveUnlockedScopes[uScope] = true;
          state.modal = { type: "SECRET_ARCHIVE", scopeKey: uScope, error: "" };
          render();
          showToast("Secret ARCHIVE unlocked.");
        } else {
          fail.count = (fail.count || 0) + 1;
          if (fail.count >= 5) fail.lockedUntil = Date.now() + 30000;
          archiveFailState[uScope] = fail;
          state.modal = { type: "SECRET_ARCHIVE", scopeKey: uScope, error: fail.count >= 5 ? "Invalid credentials. Locked for 30s." : "Invalid Archive Password or Secret Key." };
          render();
        }
      });
    }
  });

  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (!currentUser() || state.activeTab === "APP_INSTALL_SHARE") {
      safeBackgroundRender();
    } else {
      updateNonDestructiveChrome();
    }
  });

  window.addEventListener("appinstalled", function () {
    deferredInstallPrompt = null;
    showToast("MEDBUTRACK installed as a Full-Screen PWA.");
  });

  window.addEventListener("online", function () {
    state.isOnline = true;
    connectLiveRealtime();
    updateNonDestructiveChrome();
    hydrateFromIndexedDb().then(function () {
      syncWithSupabase(false, true);
    });
    if (state.autoUpdateEnabled) checkForPwaUpdate(true);
  });

  window.addEventListener("offline", function () {
    state.isOnline = false;
    state.syncStatus = "Offline Mode (IndexedDB Queue)";
    updateNonDestructiveChrome();
  });

  window.addEventListener("focus", function () {
    state.isOnline = navigator.onLine !== false;
    checkMidnightRollover(false);
    if (state.isOnline) {
      connectLiveRealtime();
      updateNonDestructiveChrome();
      if (currentUser() && state.cloudSession) {
        syncWithSupabase(false, true);
      }
      if (state.autoUpdateEnabled) checkForPwaUpdate(true);
    }
  });

  window.addEventListener("pageshow", function () {
    state.isOnline = navigator.onLine !== false;
    checkMidnightRollover(false);
    if (state.isOnline) {
      connectLiveRealtime();
      updateNonDestructiveChrome();
      if (currentUser() && state.cloudSession) {
        syncWithSupabase(false, true);
      }
      if (state.autoUpdateEnabled) checkForPwaUpdate(true);
    }
  });

  var activeSwCacheVersion = "";
  if (navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === "function" && window.location.protocol !== "file:") {
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (isApplyingReload) return;
      if (state.autoUpdateEnabled && !state.modal && !state.stageView && !isUserActivelyTyping()) {
        var ctrlBuild = String(state.updateInfo.latestBuild || activeSwCacheVersion || "auto");
        if (!shouldAllowAutoReloadForBuild(ctrlBuild)) return;
        isApplyingReload = true;
        saveState();
        window.location.reload();
      }
    });

    navigator.serviceWorker.addEventListener("message", function (event) {
      if (event.data && event.data.type === "MEDBUTRACK_SW_ACTIVATED") {
        var nextCache = String(event.data.cacheVersion || "");
        if (nextCache) activeSwCacheVersion = nextCache;
        var expectedCache = "medbutrack-pwa-" + String(state.runningBuild || "");
        if (state.autoUpdateEnabled && nextCache && nextCache !== expectedCache && !state.modal && !state.stageView && !isUserActivelyTyping()) {
          applyPwaUpdateNow(nextCache.replace(/^medbutrack-pwa-/, ""));
          return;
        }
        checkForPwaUpdate(true);
      }
    });

    window.addEventListener("load", function () {
      navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" })
        .then(function (reg) {
          swRegistration = reg;
          reg.addEventListener("updatefound", function () {
            var newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener("statechange", function () {
              if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
                if (state.autoUpdateEnabled) {
                  newWorker.postMessage({ type: "SKIP_WAITING" });
                } else {
                  state.updateInfo.available = true;
                  render();
                }
              }
            });
          });
          setTimeout(function () {
            if (state.autoUpdateEnabled) checkForPwaUpdate(true);
          }, 1200);
        })
        .catch(function () {});
    });
  }

  // Live 1-second clock + date DOM update + Live Time Flow monitoring ticks AND automatic 12:00 midnight rollover check
  setInterval(function () {
    var nowMsTick = Date.now();
    var dateText = fmtLiveDate();
    var timeText = fmtLiveClock();
    var dateEl = document.getElementById("liveDateText");
    if (dateEl) dateEl.textContent = dateText;
    var clockEl = document.getElementById("liveClockText");
    if (clockEl) clockEl.textContent = timeText;
    var stageDtEl = document.getElementById("stageLiveDateTime");
    if (stageDtEl) stageDtEl.textContent = dateText + " • " + timeText;
    var monitorDtEl = document.getElementById("monitorLiveDateTime");
    if (monitorDtEl) monitorDtEl.textContent = dateText + " • " + timeText;
    var liveWaitCells = document.querySelectorAll("[data-live-wait-since]");
    for (var wi = 0; wi < liveWaitCells.length; wi++) {
      var cellEl = liveWaitCells[wi];
      var sinceMs = Number(cellEl.getAttribute("data-live-wait-since") || 0);
      if (sinceMs > 0) {
        cellEl.textContent = fmtWaitDifference(sinceMs, null, nowMsTick);
      }
    }
    checkMidnightRollover(false);
    checkTwelveHourArchive(false);
  }, 1000);

  // Keep live typing heartbeat alive (every 2.5s) while user is actively focused or editing an inline TIME_IN / modal field
  setInterval(function () {
    if (state.stageView && state.stageView.stage === "TIME_IN" && state.stageView.deptId && !state.modal) {
      var ae = document.activeElement;
      if (ae && (ae.id === "inlineName" || ae.id === "inlineHid" || ae.id === "inlinePhone")) {
        var hbPg = getSheetPageState(state.stageView.deptId);
        var hbSn = Number(state.activeIntakeRow || 1);
        var hbField = ae.id === "inlineName" ? "NAME" : (ae.id === "inlineHid" ? "ID" : "PHONE");
        emitLiveTyping(state.stageView.deptId, hbPg.pageId, hbSn, hbField, "QUEUE");
        var hbNm = document.getElementById("inlineName");
        var hbHid = document.getElementById("inlineHid");
        var hbPh = document.getElementById("inlinePhone");
        var hbHas = Boolean((hbNm && hbNm.value.trim()) || (hbHid && hbHid.value.trim()) || (hbPh && hbPh.value.trim()));
        if (hbHas) {
          emitLiveEntry(
            state.stageView.deptId,
            hbPg.pageId,
            hbSn,
            hbNm ? hbNm.value : "",
            hbHid ? hbHid.value : "",
            hbPh ? hbPh.value : "",
            true,
            hbField
          );
        }
      }
    }
  }, 2500);

  // Adaptive live sync: 4s fast fallback when WebSocket isn't live, 15s safety net when live
  var lastLivePollMs = 0;
  setInterval(function () {
    if (!currentUser() || !state.cloudSession || !state.isOnline) return;
    var now = Date.now();
    var targetInterval = liveWsConnected ? 15000 : 4000;
    if (now - lastLivePollMs >= targetInterval) {
      lastLivePollMs = now;
      syncWithSupabase(false, true);
    }
  }, 2000);

  // Periodic 30s automatic update check across all open phones, tablets, laptops & desktops
  setInterval(function () {
    if (state.isOnline && state.autoUpdateEnabled) {
      checkForPwaUpdate(true);
    }
  }, 30000);

  // Continuous auto-save on tab hide/close/reload so zero typed data is lost across updates
  window.addEventListener("beforeunload", function () { saveState(); });
  window.addEventListener("pagehide", function () { saveState(); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      lastVisibilityHidden = true;
      saveState();
    } else {
      var resumedFromHidden = lastVisibilityHidden;
      lastVisibilityHidden = false;
      state.isOnline = navigator.onLine !== false;
      checkMidnightRollover(false);
      if (state.isOnline) {
        connectLiveRealtime();
        updateNonDestructiveChrome();
        var nowVis = Date.now();
        if (resumedFromHidden || (nowVis - lastVisibilitySyncMs > 1200)) {
          lastVisibilitySyncMs = nowVis;
          hydrateFromIndexedDb().then(function () {
            if (currentUser() && state.cloudSession) {
              syncWithSupabase(false, true);
            }
          });
          if (state.autoUpdateEnabled) checkForPwaUpdate(true);
        }
      }
    }
  });

  window.medbutrackForceSync = function () {
    state.isOnline = navigator.onLine !== false;
    checkMidnightRollover(false);
    if (state.isOnline) {
      connectLiveRealtime();
      hydrateFromIndexedDb().then(function () {
        if (currentUser() && state.cloudSession) {
          syncWithSupabase(false, true);
        }
      });
      if (state.autoUpdateEnabled) checkForPwaUpdate(true);
    }
  };

  window.MedbutrackSyncEngine = {
    computeDeptMetrics: computeDeptMetrics,
    applyPostgresChangeEvent: applyPostgresChangeEvent,
    hydrateFromIndexedDb: hydrateFromIndexedDb,
    enqueueOfflineMutation: enqueueOfflineMutation,
    getQueuedOfflineMutations: getQueuedOfflineMutations,
    removeOfflineQueueKeys: removeOfflineQueueKeys
  };

  function showBootRecoveryCard(err) {
    try {
      var host = document.getElementById("app");
      if (!host) return;
      var msg = err && err.message ? String(err.message) : "Unexpected startup error.";
      host.innerHTML = '<div style="padding:24px;max-width:480px;margin:40px auto;font-family:sans-serif;background:#fff;border:2px solid #0B4F6C;border-radius:16px;text-align:center">' +
        '<h2 style="margin:0 0 8px;color:#0B4F6C">MEDBUTRACK Recovery</h2>' +
        '<p style="font-size:13px;color:#475569;margin:0 0 14px">An older cached version hit a startup snag. Your saved patient records are safe.</p>' +
        '<div style="font-size:11px;color:#991B1B;background:#FEF2F2;padding:8px;border-radius:8px;margin-bottom:14px;word-break:break-word">' + esc(msg) + '</div>' +
        '<button type="button" id="mbRecoveryReloadBtn" style="min-height:48px;width:100%;padding:10px 16px;border:0;border-radius:12px;background:#059669;color:#fff;font-weight:800;font-size:14px;cursor:pointer;margin-bottom:8px">Clear Stale Cache &amp; Open App</button>' +
        '<a href="' + esc(RELEASES_PAGE_URL) + '" target="_blank" rel="noopener noreferrer" style="display:block;min-height:44px;line-height:44px;border-radius:12px;border:1.5px solid #0B4F6C;color:#0B4F6C;font-weight:800;font-size:13px;text-decoration:none;margin-bottom:8px">Open Latest Release Download</a>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '  <a href="' + esc(APK_DOWNLOAD_URL) + '" target="_blank" rel="noopener noreferrer" style="flex:1;min-width:140px;min-height:42px;line-height:42px;border-radius:10px;border:1px solid #0B4F6C;color:#0B4F6C;font-weight:700;font-size:12px;text-decoration:none">Direct Android APK</a>' +
        '  <a href="https://github.com/deprosman-1/MEDBUTRACK-Releases/releases/latest/download/Install_MEDBUTRACK_Windows.cmd" target="_blank" rel="noopener noreferrer" style="flex:1;min-width:140px;min-height:42px;line-height:42px;border-radius:10px;border:1px solid #0B4F6C;color:#0B4F6C;font-weight:700;font-size:12px;text-decoration:none">Windows Shortcut (.cmd)</a>' +
        '</div>' +
        '</div>';
      var rBtn = document.getElementById("mbRecoveryReloadBtn");
      if (rBtn) {
        rBtn.addEventListener("click", function () {
          var finish = function () {
            try {
              var nextUrl = new URL(window.location.href);
              nextUrl.searchParams.set("refresh", String(Date.now()));
              window.location.replace(nextUrl.toString());
            } catch (eUrl) {
              window.location.reload();
            }
          };
          var tasks = [];
          // Clear ONLY Cache Storage & unregister stale Service Workers — NEVER delete IndexedDB!
          if ("caches" in window) {
            tasks.push(
              caches.keys().then(function (ks) {
                return Promise.all(ks.map(function (k) { return caches.delete(k); }));
              }).catch(function () {})
            );
          }
          if (navigator.serviceWorker && typeof navigator.serviceWorker.getRegistrations === "function") {
            tasks.push(
              navigator.serviceWorker.getRegistrations().then(function (regs) {
                return Promise.all(regs.map(function (reg) { return reg.unregister(); }));
              }).catch(function () {})
            );
          }
          if (tasks.length) {
            Promise.all(tasks).then(finish, finish);
          } else {
            finish();
          }
        });
      }
    } catch (e2) {}
  }

  function renderDualChannelPrivacyCardHtml() {
    var reg = window.MedbutrackLocalRegistry;
    var st = reg && typeof reg.getStatus === "function"
      ? reg.getStatus()
      : { dbName: "hospital_patient_registry_v1", persisted: null, recordCount: 0, connectedLanPeers: 0, activeTypingCount: 0 };
    var liveTyping = reg && typeof reg.getLiveKioskActivities === "function" ? reg.getLiveKioskActivities() : [];
    var persistLabel = st.persisted === true ? "Protected (Persistent)" : (st.persisted === false ? "Best Effort" : "Checking…");
    var html = '<div class="card" id="dualChannelPrivacyCard">' +
      '<div class="row-between" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">' +
      '  <div><h3 style="margin:0;color:var(--brand)">🛡 Protected On-Device Registry &amp; Live Kiosk Activity</h3>' +
      '  <div style="font-size:12px;color:var(--muted)">Isolated DB: <code>' + esc(st.dbName) + '</code> • Patient names stay on hospital Wi-Fi (never sent to Supabase Cloud)</div></div>' +
      '  <div class="row-wrap" style="gap:6px">' +
      '    <span class="chip ' + (st.persisted ? "chip-emerald" : "chip-sky") + '">' + esc(persistLabel) + '</span>' +
      '    <span class="chip chip-sky">Local Records: ' + Number(st.recordCount || 0) + '</span>' +
      '    <span class="chip chip-emerald">LAN Peers: ' + Number(st.connectedLanPeers || 0) + '</span>' +
      '  </div>' +
      '</div>' +
      '<div id="liveKioskActivityPanel" style="padding:10px;border:1px solid var(--border);border-radius:12px;background:var(--surface-alt);margin-bottom:10px">' +
      '  <div style="font-size:11.5px;font-weight:800;color:var(--brand);margin-bottom:6px">📡 Live Kiosk Activity (Internal Wi-Fi Only • Auto-Clears in 30s)</div>' +
      (liveTyping.length === 0
        ? '<div style="font-size:12px;color:var(--muted)">No lobby tablets are currently typing.</div>'
        : liveTyping.map(function (t) {
            return '<div style="padding:6px 8px;border-radius:8px;background:#fff;border:1px solid var(--border);margin-bottom:4px;font-size:12px">' +
              '<strong>' + esc(t.fullName || "Typing name…") + '</strong> • ID: <code>' + esc(t.hospitalIdNumber || "—") + '</code>' +
              (t.phoneNumber ? (' • ' + esc(t.phoneNumber)) : '') +
              ' <span class="chip chip-sky" style="font-size:10px">' + esc(t.department || "LOBBY") + ' • ' + esc(t.activeField || "NAME") + '</span>' +
              '</div>';
          }).join("")) +
      '</div>' +
      '<div class="row-wrap" style="gap:8px">' +
      '  <button type="button" class="btn btn-primary" data-action="export-local-registry-json">⬇ Export JSON Backup</button>' +
      '  <button type="button" class="btn btn-outline" data-action="import-local-registry-json">⬆ Import JSON Backup</button>' +
      '  <button type="button" class="btn btn-soft" data-action="sync-local-registry-peers">🔄 Sync Hospital Wi-Fi Peers</button>' +
      '</div>' +
      '</div>';
    return html;
  }

  function exportLocalRegistryBackup() {
    if (!window.MedbutrackLocalRegistry || typeof window.MedbutrackLocalRegistry.exportBackupJson !== "function") {
      showToast("Local registry backup module is still loading.");
      return;
    }
    window.MedbutrackLocalRegistry.exportBackupJson().then(function (jsonText) {
      var blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = "medbutrack_patient_registry_" + todayDisplay().replace(/\//g, "-") + ".json";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showToast("Exported protected local patient registry JSON backup.");
    }).catch(function () {
      showToast("Failed to export JSON backup.");
    });
  }

  function triggerImportLocalRegistryBackup() {
    var input = document.getElementById("mbLocalRegistryImportInput");
    if (!input) {
      input = document.createElement("input");
      input.type = "file";
      input.id = "mbLocalRegistryImportInput";
      input.accept = "application/json,.json";
      input.style.display = "none";
      input.addEventListener("change", function () {
        var file = input.files && input.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          if (window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.importBackupJson === "function") {
            window.MedbutrackLocalRegistry.importBackupJson(String(reader.result || "")).then(function (res) {
              if (res.error) {
                showToast("Import failed: " + res.error);
              } else {
                showToast("Imported " + res.imported + " record(s) (non-destructive merge, " + res.total + " total).");
                render();
              }
            });
          }
        };
        reader.readAsText(file);
        input.value = "";
      });
      document.body.appendChild(input);
    }
    input.click();
  }

  function updateLiveKioskPanelDom() {
    var panel = document.getElementById("liveKioskActivityPanel");
    if (!panel || !window.MedbutrackLocalRegistry) return;
    var liveTyping = window.MedbutrackLocalRegistry.getLiveKioskActivities();
    var html = '<div style="font-size:11.5px;font-weight:800;color:var(--brand);margin-bottom:6px">📡 Live Kiosk Activity (Internal Wi-Fi Only • Auto-Clears in 30s)</div>';
    if (!liveTyping.length) {
      html += '<div style="font-size:12px;color:var(--muted)">No lobby tablets are currently typing.</div>';
    } else {
      html += liveTyping.map(function (t) {
        return '<div style="padding:6px 8px;border-radius:8px;background:#fff;border:1px solid var(--border);margin-bottom:4px;font-size:12px">' +
          '<strong>' + esc(t.fullName || "Typing name…") + '</strong> • ID: <code>' + esc(t.hospitalIdNumber || "—") + '</code>' +
          (t.phoneNumber ? (' • ' + esc(t.phoneNumber)) : '') +
          ' <span class="chip chip-sky" style="font-size:10px">' + esc(t.department || "LOBBY") + ' • ' + esc(t.activeField || "NAME") + '</span>' +
          '</div>';
      }).join("");
    }
    panel.innerHTML = html;
  }

  try {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      navigator.storage.persist().catch(function () {});
    }
    if (window.MedbutrackLocalRegistry && typeof window.MedbutrackLocalRegistry.init === "function") {
      window.MedbutrackLocalRegistry.init().then(function () {
        // Non-destructively mirror existing local records into hospital_patient_registry_v1
        var seed = (state.records || []).concat(state.archivedRecords || []).filter(function (r) {
          return r && r.hospitalIdNumber && (r.patientName || r.phoneNumber);
        }).map(function (r) {
          return {
            hospital_id_number: r.hospitalIdNumber,
            full_name: r.patientName || "",
            phone_number: r.phoneNumber || "",
            updated_at: Number(r.updatedAt || r.signedOutEpochMs || r.signedInEpochMs || Date.now())
          };
        });
        if (seed.length) {
          window.MedbutrackLocalRegistry.mergeRecords(seed, { silentBroadcast: true });
        }
      });
      window.MedbutrackLocalRegistry.on("typingChanged", updateLiveKioskPanelDom);
    }
    checkMidnightRollover(true);
    checkTwelveHourArchive(true);
    render();
  } catch (bootErr) {
    showBootRecoveryCard(bootErr);
  }
  hydrateFromIndexedDb().then(function () {
    state.isOnline = navigator.onLine !== false;
    connectLiveRealtime();
    if (currentUser() && state.cloudSession && state.isOnline) {
      syncWithSupabase(false, true);
    }
  }).catch(function () {});
})();
