import * as supabaseModule from "./supabase-client.js";
import {
  isSupabaseConfigured,
  observeAuthState,
  signUpWithEmail,
  resendVerificationEmail,
  sendPasswordResetEmail,
  updateUserPassword,
  loginWithEmail,
  logoutCurrentUser,
  fetchUserProfile,
  listTasks,
  fetchTaskReferenceProofs,
  fetchMyPostedTasks,
  createTaskWithEscrow,
  submitTaskProof,
  resubmitTaskProof,
  leaveOrCancelSubmission,
  fetchMySubmissions,
  fetchTransactions,
  fetchWithdrawals,
  fetchTopups,
  deleteMyTopups,
  deleteMyTransactions,
  deleteMyWithdrawals,
  createWithdrawalRequest,
  createTopupRequest,
  fetchNotifications,
  markAllNotificationsRead,
  fetchUsersByIds
} from "./supabase-client.js";
import {
  fetchSubmissionsForTasks,
  approveTaskSubmission,
  rejectTaskSubmission,
  disputeTaskSubmission,
  cancelTaskAndRefund,
  getOrCreateScopedIdempotencyKey,
  clearScopedIdempotencyKey
} from "./api.js";

const AUTH_CACHE_KEY = "taskjobs_cached_auth_v3";
const DATA_CACHE_KEY = "taskjobs_cached_data_v3";
const CLEARED_IDS_KEY = "taskjobs_cleared_history_v1";
const SYNC_CHANNEL_NAME = "taskjobs_realtime_sync_v1";

const CACHE_TTL = {
  tasks: 3 * 60 * 1000,
  wallet: 3 * 60 * 1000,
  myTasks: 3 * 60 * 1000,
  notifications: 2 * 60 * 1000,
  users: 30 * 60 * 1000,
  manualRefreshCooldown: 2000,
  realtimePollInterval: 3 * 60 * 1000
};

const inflightReads = new Map();
const activeMutations = new Set();
const recentMutationFingerprints = new Map();
const compressedImageCache = new Map();
const userNameCacheMeta = new Map();

let refreshInflightPromise = null;
let pendingForcedRefresh = false;
let lastManualRefreshAt = 0;

const cacheTimestamps = {
  tasksAt: 0,
  walletAt: 0,
  myTasksAt: 0,
  notificationsAt: 0
};

function getCurrentView() {
  return document.body.dataset.view || document.body.dataset.page || "home";
}

function isWalletView() {
  return getCurrentView() === "wallet";
}

// =========================================================
// 1. PERSISTENT CROSS-TAB CACHING (localStorage + RAM)
// =========================================================

function loadCachedAuth() {
  try {
    const raw = localStorage.getItem(AUTH_CACHE_KEY) || sessionStorage.getItem(AUTH_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveCachedAuth(user, profile) {
  try {
    if (!user) {
      localStorage.removeItem(AUTH_CACHE_KEY);
      sessionStorage.removeItem(AUTH_CACHE_KEY);
      return;
    }
    localStorage.setItem(
      AUTH_CACHE_KEY,
      JSON.stringify({
        user: {
          id: user.id,
          email: user.email || "",
          user_metadata: user.user_metadata || {}
        },
        profile: profile || null,
        savedAt: Date.now()
      })
    );
  } catch {
    // Ignore storage errors
  }
}

function stripHeavyProofs(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    if (!item || typeof item !== "object") return item;
    const copy = { ...item };
    [
      "proof_1",
      "proof1",
      "proof_2",
      "proof2",
      "proof_image",
      "ref_proof_1",
      "refProof1",
      "ref_proof_2",
      "refProof2"
    ].forEach((k) => {
      if (typeof copy[k] === "string" && copy[k].startsWith("data:") && copy[k].length > 35000) {
        copy[k] = "";
      }
    });
    return copy;
  });
}

function loadCachedData(expectedUserId = "") {
  try {
    const raw = localStorage.getItem(DATA_CACHE_KEY) || sessionStorage.getItem(DATA_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;

    const sameUser = Boolean(expectedUserId && String(parsed.userId || "") === String(expectedUserId));
    return {
      ...parsed,
      sameUser
    };
  } catch {
    return null;
  }
}

function saveCachedData(payload) {
  const uid = state.user?.id ? String(state.user.id) : "";
  const fullPayload = {
    tasks: payload.tasks || [],
    posterNames: payload.posterNames || {},
    postedTasks: payload.postedTasks || [],
    incomingSubmissions: payload.incomingSubmissions || [],
    mySubmissions: payload.mySubmissions || [],
    transactions: payload.transactions || [],
    withdrawals: payload.withdrawals || [],
    topups: payload.topups || [],
    notifications: payload.notifications || [],
    userId: uid,
    timestamps: { ...cacheTimestamps },
    savedAt: Date.now()
  };

  try {
    localStorage.setItem(DATA_CACHE_KEY, JSON.stringify(fullPayload));
  } catch {
    try {
      const slimPayload = {
        ...fullPayload,
        tasks: stripHeavyProofs(fullPayload.tasks),
        postedTasks: stripHeavyProofs(fullPayload.postedTasks),
        incomingSubmissions: stripHeavyProofs(fullPayload.incomingSubmissions),
        mySubmissions: stripHeavyProofs(fullPayload.mySubmissions),
        topups: stripHeavyProofs(fullPayload.topups)
      };
      localStorage.setItem(DATA_CACHE_KEY, JSON.stringify(slimPayload));
    } catch {
      // Ignore storage errors
    }
  }
}

function clearPrivateCachedData() {
  cacheTimestamps.walletAt = 0;
  cacheTimestamps.myTasksAt = 0;
  cacheTimestamps.notificationsAt = 0;
  saveCachedData({
    tasks: state.tasks,
    posterNames: state.posterNames,
    postedTasks: [],
    incomingSubmissions: [],
    mySubmissions: [],
    transactions: [],
    withdrawals: [],
    topups: [],
    notifications: []
  });
}

function isCacheFresh(timestamp, ttlMs) {
  return Boolean(timestamp && Date.now() - timestamp < ttlMs);
}

function syncWalletCache({ broadcast = false } = {}) {
  const payload = {
    tasks: state.tasks,
    posterNames: state.posterNames,
    postedTasks: state.postedTasks,
    incomingSubmissions: state.incomingSubmissions,
    mySubmissions: state.mySubmissions,
    transactions: state.transactions,
    withdrawals: state.withdrawals,
    topups: state.topups,
    notifications: state.notifications
  };
  saveCachedData(payload);

  if (broadcast) {
    broadcastSyncEvent("STATE_SYNC", {
      userId: state.user?.id || "",
      profile: state.profile,
      timestamps: { ...cacheTimestamps },
      payload
    });
  }
}

function getClearedMap() {
  try {
    const raw = localStorage.getItem(CLEARED_IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      tx: Array.isArray(parsed.tx) ? parsed.tx.map(String) : [],
      wd: Array.isArray(parsed.wd) ? parsed.wd.map(String) : [],
      tp: Array.isArray(parsed.tp) ? parsed.tp.map(String) : [],
      sub: Array.isArray(parsed.sub) ? parsed.sub.map(String) : [],
      inactiveTasks: Array.isArray(parsed.inactiveTasks) ? parsed.inactiveTasks.map(String) : []
    };
  } catch {
    return { tx: [], wd: [], tp: [], sub: [], inactiveTasks: [] };
  }
}

function addClearedIds(bucket, ids = []) {
  const current = getClearedMap();
  const merged = Array.from(new Set([...(current[bucket] || []), ...ids.map(String)]));
  current[bucket] = merged;
  try {
    localStorage.setItem(CLEARED_IDS_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage errors
  }
}

// =========================================================
// 2. DEDUPLICATION & DOUBLE-REQUEST / DOUBLE-SUBMIT GUARD
// =========================================================

function dedupeRead(key, asyncFn) {
  if (inflightReads.has(key)) {
    return inflightReads.get(key);
  }
  const promise = Promise.resolve()
    .then(asyncFn)
    .finally(() => {
      inflightReads.delete(key);
    });
  inflightReads.set(key, promise);
  return promise;
}

function buildPayloadFingerprint(parts) {
  try {
    return JSON.stringify(parts);
  } catch {
    return String(parts);
  }
}

async function runGuardedMutation(
  { key, button = null, fingerprint = "", cooldownMs = 8000, silentDuplicate = false },
  asyncFn
) {
  if (activeMutations.has(key)) {
    if (!silentDuplicate) {
      showToast("Request already in progress, please wait...", "info");
    }
    return { skipped: true, reason: "in-flight" };
  }

  const fpKey = fingerprint ? `${key}::${fingerprint}` : "";
  if (fpKey) {
    const prevAt = recentMutationFingerprints.get(fpKey);
    if (prevAt && Date.now() - prevAt < cooldownMs) {
      if (!silentDuplicate) {
        showToast("Duplicate submission blocked. Please wait a moment.", "info");
      }
      return { skipped: true, reason: "duplicate" };
    }
  }

  activeMutations.add(key);
  const prevDisabled = button ? Boolean(button.disabled) : false;
  if (button) button.disabled = true;

  try {
    const result = await asyncFn();
    if (fpKey) {
      recentMutationFingerprints.set(fpKey, Date.now());
      setTimeout(() => recentMutationFingerprints.delete(fpKey), cooldownMs);
    }
    return { skipped: false, result };
  } finally {
    activeMutations.delete(key);
    if (button && !prevDisabled) {
      button.disabled = false;
    }
  }
}

async function fetchUsersByIdsCached(ids = []) {
  const now = Date.now();
  const uniqueIds = Array.from(new Set((ids || []).map((id) => String(id || "").trim()).filter(Boolean)));
  const missingIds = uniqueIds.filter((id) => {
    const cachedAt = userNameCacheMeta.get(id) || 0;
    const hasName = Boolean(state.posterNames?.[id]);
    return !hasName || now - cachedAt >= CACHE_TTL.users;
  });

  if (!missingIds.length) {
    return {};
  }

  const readKey = `users:${missingIds.slice().sort().join(",")}`;
  return dedupeRead(readKey, async () => {
    const fetched = await fetchUsersByIds(missingIds).catch(() => ({}));
    const fetchedAt = Date.now();
    missingIds.forEach((id) => {
      if (fetched && fetched[id]) {
        userNameCacheMeta.set(id, fetchedAt);
      }
    });
    if (fetched && Object.keys(fetched).length) {
      state.posterNames = { ...(state.posterNames || {}), ...fetched };
    }
    return fetched || {};
  });
}

// =========================================================
// 3. IMAGE COMPRESSION FUNCTION (MAXIMUM SERVER SAVING)
// =========================================================

let cachedWebpSupport = null;
function supportsWebpCanvas() {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  try {
    const c = document.createElement("canvas");
    cachedWebpSupport = c.toDataURL("image/webp").startsWith("data:image/webp");
  } catch {
    cachedWebpSupport = false;
  }
  return cachedWebpSupport;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.readAsDataURL(file);
  });
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Could not decode image file."));
    };
    img.src = objectUrl;
  });
}

function getFileCacheKey(file) {
  return `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
}

async function compressImageToDataUrl(
  file,
  { maxDimension = 1080, initialQuality = 0.72, minQuality = 0.44, maxTargetBytes = 120 * 1024 } = {}
) {
  validateImageFile(file, "Screenshot");

  const cacheKey = getFileCacheKey(file);
  if (compressedImageCache.has(cacheKey)) {
    return compressedImageCache.get(cacheKey);
  }

  const rawDataUrlPromise = fileToDataUrl(file);
  try {
    const img = await loadImageFromFile(file);
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;

    if (!origW || !origH) {
      const fallback = await rawDataUrlPromise;
      compressedImageCache.set(cacheKey, fallback);
      return fallback;
    }

    const scale = Math.min(1, maxDimension / Math.max(origW, origH));
    const targetW = Math.max(1, Math.round(origW * scale));
    const targetH = Math.max(1, Math.round(origH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      const fallback = await rawDataUrlPromise;
      compressedImageCache.set(cacheKey, fallback);
      return fallback;
    }

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const mime = supportsWebpCanvas() ? "image/webp" : "image/jpeg";
    let quality = initialQuality;
    let output = canvas.toDataURL(mime, quality);

    while (output.length * 0.75 > maxTargetBytes && quality > minQuality) {
      quality = Math.max(minQuality, Number((quality - 0.1).toFixed(2)));
      output = canvas.toDataURL(mime, quality);
    }

    const rawUrl = await rawDataUrlPromise;
    const finalDataUrl = output && output.length < rawUrl.length ? output : rawUrl;

    if (compressedImageCache.size > 15) {
      const firstKey = compressedImageCache.keys().next().value;
      compressedImageCache.delete(firstKey);
    }
    compressedImageCache.set(cacheKey, finalDataUrl);
    return finalDataUrl;
  } catch {
    const fallback = await rawDataUrlPromise;
    compressedImageCache.set(cacheKey, fallback);
    return fallback;
  }
}

function validateImageFile(file, label) {
  if (!file || !(file instanceof File) || file.size === 0) {
    throw new Error(`${label} is required.`);
  }
  const allowed = ["image/png", "image/jpeg", "image/webp"];
  if (!allowed.includes(file.type)) {
    throw new Error(`${label} must be PNG, JPEG, or WEBP.`);
  }
  if (file.size > 8 * 1024 * 1024) {
    throw new Error(`${label} must be 8 MB or smaller.`);
  }
}

function bindImagePreview(inputId, previewId) {
  const input = $(inputId);
  const preview = $(previewId);
  if (!input || !preview) return;

  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) {
      preview.src = "";
      setHidden(preview, true);
      return;
    }
    try {
      validateImageFile(file, "Screenshot");
      preview.src = await compressImageToDataUrl(file);
      setHidden(preview, false);
    } catch (err) {
      preview.src = "";
      setHidden(preview, true);
      showToast(err?.message || "Invalid image selected.", "error");
    }
  });
}

// =========================================================
// 4. UNIFIED REAL-TIME SYNC MANAGER (SPA Single Connection)
// =========================================================

let syncChannel = null;
let realtimePollTimer = null;
let realtimeDebounceTimer = null;
let activeSupabaseChannel = null;
let realtimeActiveUserId = "";

function broadcastSyncEvent(type, data) {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    if (!syncChannel) {
      syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    }
    syncChannel.postMessage({ type, data, sentAt: Date.now() });
  } catch {
    // Ignore channel errors
  }
}

function scheduleDebouncedRealtimeRefresh(delayMs = 1800) {
  if (document.visibilityState !== "visible" || !navigator.onLine) return;
  if (realtimeDebounceTimer) clearTimeout(realtimeDebounceTimer);
  realtimeDebounceTimer = setTimeout(() => {
    realtimeDebounceTimer = null;
    if (document.visibilityState === "visible" && navigator.onLine) {
      refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "realtime" });
    }
  }, delayMs);
}

function teardownSupabaseRealtime() {
  const sb = supabaseModule?.supabase;
  if (activeSupabaseChannel && sb) {
    try {
      if (typeof sb.removeChannel === "function") {
        sb.removeChannel(activeSupabaseChannel);
      } else if (typeof activeSupabaseChannel.unsubscribe === "function") {
        activeSupabaseChannel.unsubscribe();
      }
    } catch {
      // Ignore cleanup errors
    }
  }
  activeSupabaseChannel = null;
  realtimeActiveUserId = "";
}

function setupSupabaseRealtimeIfAvailable() {
  const sb = supabaseModule?.supabase;
  const uid = state.user?.id ? String(state.user.id) : "";

  if (!sb || typeof sb.channel !== "function") return false;
  if (activeSupabaseChannel && realtimeActiveUserId === uid) return true;

  teardownSupabaseRealtime();

  try {
    const channelName = uid ? `taskjobs-spa-rt-${uid}` : "taskjobs-spa-rt-public";
    const channel = sb.channel(channelName);

    channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "tasks" },
      () => {
        cacheTimestamps.tasksAt = 0;
        scheduleDebouncedRealtimeRefresh(2000);
      }
    );

    if (uid) {
      channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${uid}` },
        () => {
          cacheTimestamps.notificationsAt = 0;
          scheduleDebouncedRealtimeRefresh(1500);
        }
      );

      channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "task_submissions" },
        () => {
          cacheTimestamps.myTasksAt = 0;
          scheduleDebouncedRealtimeRefresh(2000);
        }
      );

      channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "topups", filter: `user_id=eq.${uid}` },
        () => {
          cacheTimestamps.walletAt = 0;
          cacheTimestamps.notificationsAt = 0;
          scheduleDebouncedRealtimeRefresh(1500);
        }
      );

      channel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "withdrawals", filter: `user_id=eq.${uid}` },
        () => {
          cacheTimestamps.walletAt = 0;
          cacheTimestamps.notificationsAt = 0;
          scheduleDebouncedRealtimeRefresh(1500);
        }
      );
    }

    channel.subscribe();
    activeSupabaseChannel = channel;
    realtimeActiveUserId = uid;
    return true;
  } catch {
    return false;
  }
}

function initRealtimeSync() {
  if (typeof BroadcastChannel !== "undefined" && !syncChannel) {
    try {
      syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      syncChannel.addEventListener("message", (event) => {
        const msg = event?.data;
        if (!msg || msg.type !== "STATE_SYNC") return;
        const { userId, profile, timestamps, payload } = msg.data || {};
        const currentUid = state.user?.id ? String(state.user.id) : "";
        if (String(userId || "") !== currentUid) return;

        if (payload) {
          state.tasks = Array.isArray(payload.tasks) ? payload.tasks : state.tasks;
          applySearchFilter();
          state.posterNames = { ...(state.posterNames || {}), ...(payload.posterNames || {}) };
          if (currentUid) {
            state.profile = profile || state.profile;
            state.postedTasks = Array.isArray(payload.postedTasks) ? payload.postedTasks : state.postedTasks;
            state.incomingSubmissions = Array.isArray(payload.incomingSubmissions)
              ? payload.incomingSubmissions
              : state.incomingSubmissions;
            state.mySubmissions = Array.isArray(payload.mySubmissions) ? payload.mySubmissions : state.mySubmissions;
            state.transactions = Array.isArray(payload.transactions) ? payload.transactions : state.transactions;
            state.withdrawals = Array.isArray(payload.withdrawals) ? payload.withdrawals : state.withdrawals;
            state.topups = Array.isArray(payload.topups) ? payload.topups : state.topups;
            state.notifications = Array.isArray(payload.notifications) ? payload.notifications : state.notifications;
          }
          if (timestamps) {
            Object.assign(cacheTimestamps, timestamps);
          }
          renderTasks();
          renderUI();
          renderWalletTables();
          renderNotifications();
        }
      });
    } catch {
      // Ignore BroadcastChannel errors
    }
  }

  const hasNativeRealtime = setupSupabaseRealtimeIfAvailable();

  if (!realtimePollTimer) {
    realtimePollTimer = setInterval(() => {
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      const effectiveTtl = hasNativeRealtime ? 4 * 60 * 1000 : CACHE_TTL.realtimePollInterval;
      if (!isCacheFresh(cacheTimestamps.tasksAt, effectiveTtl)) {
        refreshAll({ force: false, silent: true, reason: "realtime-poll" });
      }
    }, 45 * 1000);
  }

  if (!initRealtimeSync._listenersBound) {
    initRealtimeSync._listenersBound = true;

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && navigator.onLine) {
        refreshAll({ force: false, silent: true, reason: "visibility" });
      }
    });

    window.addEventListener("online", () => {
      if (document.visibilityState === "visible") {
        refreshAll({ force: false, silent: true, reason: "online" });
      }
    });

    window.addEventListener("taskjobs:viewchange", () => {
      renderUI();
      if (isWalletView()) {
        renderWalletTables();
        if (state.user && !isCacheFresh(cacheTimestamps.walletAt, CACHE_TTL.wallet)) {
          refreshAll({ force: false, silent: Boolean(cacheTimestamps.walletAt), reason: "view-switch" });
        }
      } else if (getCurrentView() === "my-tasks") {
        renderMyTasksSection();
        if (state.user && !isCacheFresh(cacheTimestamps.myTasksAt, CACHE_TTL.myTasks)) {
          refreshAll({ force: false, silent: Boolean(cacheTimestamps.myTasksAt), reason: "view-switch" });
        }
      }
    });

    window.addEventListener("beforeunload", () => {
      teardownSupabaseRealtime();
      if (realtimePollTimer) clearInterval(realtimePollTimer);
      if (realtimeDebounceTimer) clearTimeout(realtimeDebounceTimer);
    });
  }
}

// =========================================================
// 5. APPLICATION STATE & UI HELPERS
// =========================================================

const state = {
  user: null,
  profile: null,
  tasks: [],
  filteredTasks: [],
  posterNames: {},
  selectedTask: null,
  selectedRejectedSubmission: null,
  postedTasks: [],
  incomingSubmissions: [],
  mySubmissions: [],
  transactions: [],
  withdrawals: [],
  topups: [],
  notifications: [],
  activeMyTab: "posted",
  isConnecting: false,
  hasConnectedOnce: false
};

const $ = (id) => document.getElementById(id);

function setHidden(el, hidden) {
  if (!el) return;
  el.classList.toggle("is-hidden", Boolean(hidden));
}

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(message, type = "info") {
  const box = $("toastContainer");
  if (!box) return;
  const el = document.createElement("div");
  el.className = `toast anim-slide-up ${
    type === "success" ? "toast--success" : type === "error" ? "toast--error" : ""
  }`;
  el.textContent = String(message || "");
  box.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function setServerStatusBanner(active, text = "Syncing with TaskJobs...") {
  const id = "serverConnectionBanner";
  let banner = $(id);
  if (!active) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement("div");
    banner.id = id;
    banner.style.cssText =
      "position:fixed;top:0;left:0;right:0;z-index:9999;background:#0f172a;color:#f8fafc;padding:7px 14px;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:8px;box-shadow:0 2px 8px rgba(0,0,0,0.2);";
    document.body.prepend(banner);
  }
  banner.innerHTML = `<span style="display:inline-block;width:9px;height:9px;border-radius:999px;background:#38bdf8;"></span><span>${escapeHtml(text)}</span>`;
}

function openModal(id) {
  setHidden($(id), false);
}

function closeModal(id) {
  setHidden($(id), true);
}

function openImageZoom(src, title = "Screenshot Preview") {
  if (!src) return;
  const zoomModal = $("imagePreviewModal");
  if ($("fullSizePreviewImg")) $("fullSizePreviewImg").src = src;
  if ($("imagePreviewTitle")) $("imagePreviewTitle").textContent = title;
  if (zoomModal) {
    zoomModal.style.position = "fixed";
    zoomModal.style.zIndex = "10005";
  }
  openModal("imagePreviewModal");
}

function setFormError(id, msg) {
  const el = $(id);
  if (!el) return;
  el.textContent = msg || "";
  setHidden(el, !msg);
}

function applySearchFilter() {
  const q = String($("taskSearchInput")?.value || "").trim().toLowerCase();
  state.filteredTasks = !q
    ? [...state.tasks]
    : state.tasks.filter(
        (t) =>
          String(t.title || "").toLowerCase().includes(q) ||
          String(t.description || "").toLowerCase().includes(q)
      );
}

function ensureActionButton({ anchorId, buttonId, label, onClick, placement = "afterend" }) {
  if ($(buttonId)) return;
  const anchor = $(anchorId);
  if (!anchor || !anchor.parentElement) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = buttonId;
  btn.className = "btn btn--danger btn--xs anim-pop";
  btn.textContent = label;
  btn.style.margin = "8px 0 8px 8px";
  btn.addEventListener("click", async () => {
    await runGuardedMutation({ key: `action-btn:${buttonId}`, button: btn, cooldownMs: 4000 }, async () => {
      try {
        await onClick();
      } catch (err) {
        showToast(err?.message || "Action failed.", "error");
      }
    });
  });

  anchor.insertAdjacentElement(placement, btn);
}

function ensurePasswordRecoveryModal() {
  if ($("resetPasswordModal")) return;

  const modal = document.createElement("div");
  modal.id = "resetPasswordModal";
  modal.className = "is-hidden";
  modal.style.cssText =
    "position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;padding:16px;";

  modal.innerHTML = `
    <div style="width:100%;max-width:400px;background:#ffffff;border-radius:14px;padding:20px;box-shadow:0 20px 40px rgba(0,0,0,0.25);display:grid;gap:12px;">
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <h3 style="margin:0;font-size:18px;color:#0f172a;">Set New Password</h3>
        <button type="button" id="closeResetPasswordModalBtn" style="background:#f1f5f9;border:none;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:700;">✕</button>
      </div>
      <p style="margin:0;font-size:13px;color:#475569;">
        Enter your new password (at least 6 characters) to complete account recovery.
      </p>
      <form id="newPasswordForm" style="display:grid;gap:10px;">
        <input
          type="password"
          id="newPasswordInput"
          placeholder="New password (min 6 characters)"
          required
          style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;"
        />
        <input
          type="password"
          id="confirmNewPasswordInput"
          placeholder="Confirm new password"
          required
          style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;"
        />
        <div id="resetPasswordError" class="is-hidden" style="color:#dc2626;font-size:12px;font-weight:600;"></div>
        <button type="submit" id="saveNewPasswordBtn" class="btn btn--primary anim-pop">
          Update Password
        </button>
      </form>
    </div>
  `;

  document.body.appendChild(modal);

  $("closeResetPasswordModalBtn")?.addEventListener("click", () => {
    setHidden($("resetPasswordModal"), true);
  });

  $("newPasswordForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pass1 = String($("newPasswordInput")?.value || "");
    const pass2 = String($("confirmNewPasswordInput")?.value || "");
    const errEl = $("resetPasswordError");
    const btn = $("saveNewPasswordBtn");

    if (errEl) {
      errEl.textContent = "";
      setHidden(errEl, true);
    }

    if (pass1.length < 6) {
      if (errEl) {
        errEl.textContent = "Password must be at least 6 characters.";
        setHidden(errEl, false);
      }
      return;
    }

    if (pass1 !== pass2) {
      if (errEl) {
        errEl.textContent = "Passwords do not match.";
        setHidden(errEl, false);
      }
      return;
    }

    await runGuardedMutation({ key: "update-password", button: btn }, async () => {
      try {
        await updateUserPassword(pass1);
        setHidden($("resetPasswordModal"), true);
        $("newPasswordForm")?.reset();
        if (window.location.hash.includes("type=recovery") || window.location.hash.includes("access_token")) {
          history.replaceState(null, "", window.location.pathname + window.location.search);
        }
        showToast("Password updated successfully!", "success");
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || "Could not update password.";
          setHidden(errEl, false);
        }
      }
    });
  });
}

function ensureRejectedSubmissionModal() {
  if ($("rejectedSubmissionModal")) return;

  const modal = document.createElement("div");
  modal.id = "rejectedSubmissionModal";
  modal.className = "is-hidden";
  modal.style.cssText =
    "position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;";

  modal.innerHTML = `
    <div style="width:100%;max-width:480px;background:#ffffff;border-radius:14px;padding:20px;box-shadow:0 20px 40px rgba(0,0,0,0.25);display:grid;gap:12px;max-height:90vh;overflow-y:auto;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <h3 style="margin:0;font-size:18px;color:#0f172a;">Rejected Submission Details</h3>
        <button type="button" id="closeRejectedSubModalBtn" style="background:#f1f5f9;border:none;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:700;">✕</button>
      </div>

      <div id="rejectedSubSummary" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px;font-size:13px;display:grid;gap:6px;color:#0f172a;"></div>

      <form id="resubmitRejectedProofForm" style="display:grid;gap:10px;border-top:1px solid #e2e8f0;padding-top:10px;">
        <div style="font-size:13px;font-weight:700;color:#0f172a;">Option 1: Resubmit New Proof</div>
        <label style="font-size:12px;color:#334155;">
          New Screenshot 1 (PNG/JPG/WEBP, auto-compressed)
          <input type="file" id="resubmitProof1Input" accept="image/png,image/jpeg,image/webp" style="display:block;margin-top:4px;width:100%;" />
          <img id="resubmitProof1Preview" alt="New Proof 1" class="is-hidden" style="margin-top:6px;width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;" />
        </label>
        <label style="font-size:12px;color:#334155;">
          New Screenshot 2 (PNG/JPG/WEBP, auto-compressed)
          <input type="file" id="resubmitProof2Input" accept="image/png,image/jpeg,image/webp" style="display:block;margin-top:4px;width:100%;" />
          <img id="resubmitProof2Preview" alt="New Proof 2" class="is-hidden" style="margin-top:6px;width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;" />
        </label>
        <label style="font-size:12px;color:#334155;">
          Updated Worker Note
          <textarea id="resubmitNoteInput" rows="2" placeholder="Explain updated proof..." style="display:block;margin-top:4px;width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;"></textarea>
        </label>
        <div id="rejectedSubModalError" class="is-hidden" style="color:#dc2626;font-size:12px;font-weight:600;"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;margin-top:4px;">
          <button type="submit" id="resubmitProofBtn" class="btn btn--primary btn--sm anim-pop">
            Resubmit Proof
          </button>
          <button type="button" id="confirmOpenDisputeBtn" class="btn btn--danger btn--sm anim-pop">
            Option 2: Open Dispute to Admin
          </button>
          <button type="button" id="leaveRejectedTaskBtn" class="btn btn--secondary btn--sm anim-pop">
            Option 3: Leave / Cancel Task
          </button>
        </div>
      </form>
    </div>
  `;

  document.body.appendChild(modal);

  bindImagePreview("resubmitProof1Input", "resubmitProof1Preview");
  bindImagePreview("resubmitProof2Input", "resubmitProof2Preview");

  $("closeRejectedSubModalBtn")?.addEventListener("click", () => {
    state.selectedRejectedSubmission = null;
    setHidden($("rejectedSubmissionModal"), true);
  });

  $("resubmitRejectedProofForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const sub = state.selectedRejectedSubmission;
    if (!sub || !state.user) return;

    setFormError("rejectedSubModalError", "");
    const btn = $("resubmitProofBtn");

    await runGuardedMutation({ key: `sub-worker-action:${sub.id}`, button: btn }, async () => {
      try {
        const f1 = $("resubmitProof1Input")?.files?.[0];
        const f2 = $("resubmitProof2Input")?.files?.[0];
        validateImageFile(f1, "New Screenshot 1");
        validateImageFile(f2, "New Screenshot 2");

        const [proof1, proof2] = await Promise.all([
          compressImageToDataUrl(f1),
          compressImageToDataUrl(f2)
        ]);
        const noteVal = String($("resubmitNoteInput")?.value || "").trim();

        await resubmitTaskProof({
          submissionId: sub.id,
          workerId: state.user.id,
          proof1,
          proof2,
          workerNote: noteVal
        });

        state.selectedRejectedSubmission = null;
        setHidden($("rejectedSubmissionModal"), true);
        showToast("Updated proof resubmitted for poster review.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        setFormError("rejectedSubModalError", err?.message || "Could not resubmit proof.");
      }
    });
  });

  $("confirmOpenDisputeBtn")?.addEventListener("click", async () => {
    const sub = state.selectedRejectedSubmission;
    if (!sub || !state.user) return;

    setFormError("rejectedSubModalError", "");
    const btn = $("confirmOpenDisputeBtn");

    await runGuardedMutation({ key: `sub-worker-action:${sub.id}`, button: btn }, async () => {
      try {
        await disputeTaskSubmission({
          submissionId: sub.id,
          workerId: state.user.id
        });

        state.selectedRejectedSubmission = null;
        setHidden($("rejectedSubmissionModal"), true);
        showToast("Dispute opened and sent to admin.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        const msg = err?.message || "Could not open dispute.";
        if (msg.includes("task_submissions_status_check")) {
          setFormError(
            "rejectedSubModalError",
            "Run the SQL fix in Supabase SQL Editor to allow 'disputed' status on task_submissions."
          );
        } else {
          setFormError("rejectedSubModalError", msg);
        }
      }
    });
  });

  $("leaveRejectedTaskBtn")?.addEventListener("click", async () => {
    const sub = state.selectedRejectedSubmission;
    if (!sub || !state.user) return;

    setFormError("rejectedSubModalError", "");
    const btn = $("leaveRejectedTaskBtn");

    await runGuardedMutation({ key: `sub-worker-action:${sub.id}`, button: btn }, async () => {
      try {
        await leaveOrCancelSubmission({
          submissionId: sub.id,
          workerId: state.user.id
        });

        state.mySubmissions = state.mySubmissions.filter(
          (item) => String(item.id) !== String(sub.id)
        );
        state.selectedRejectedSubmission = null;
        setHidden($("rejectedSubmissionModal"), true);
        showToast("You left / cancelled this task submission.", "info");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        setFormError("rejectedSubModalError", err?.message || "Could not leave task.");
      }
    });
  });
}

function openRejectedSubmissionModal(sub) {
  ensureRejectedSubmissionModal();
  state.selectedRejectedSubmission = sub;
  setFormError("rejectedSubModalError", "");
  $("resubmitRejectedProofForm")?.reset();
  setHidden($("resubmitProof1Preview"), true);
  setHidden($("resubmitProof2Preview"), true);
  if ($("resubmitNoteInput")) {
    $("resubmitNoteInput").value = sub.worker_note || sub.workerNote || "";
  }

  const prev1 = sub.proof_1 || sub.proof1 || "";
  const prev2 = sub.proof_2 || sub.proof2 || "";

  if ($("rejectedSubSummary")) {
    $("rejectedSubSummary").innerHTML = `
      <div><strong>Task ID:</strong> <code>${escapeHtml(String(sub.task_id || sub.taskId || "—"))}</code></div>
      <div><strong>Status:</strong> <span class="pill">${escapeHtml(sub.status || "rejected")}</span></div>
      <div><strong>Rejection Reason:</strong> ${escapeHtml(sub.rejection_reason || "Proof did not meet task instructions")}</div>
      <div><strong>Previous Note:</strong> ${escapeHtml(sub.worker_note || sub.workerNote || "—")}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
        ${
          prev1
            ? `<img src="${escapeHtml(prev1)}" alt="Previous Proof 1" loading="lazy" class="js-old-proof-zoom" data-zoom-title="Previous Screenshot 1" style="width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;cursor:zoom-in;" />`
            : ""
        }
        ${
          prev2
            ? `<img src="${escapeHtml(prev2)}" alt="Previous Proof 2" loading="lazy" class="js-old-proof-zoom" data-zoom-title="Previous Screenshot 2" style="width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;cursor:zoom-in;" />`
            : ""
        }
      </div>
    `;

    $("rejectedSubSummary").querySelectorAll(".js-old-proof-zoom").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!img.src) return;
        openImageZoom(img.src, img.getAttribute("data-zoom-title") || "Previous Proof Screenshot");
      });
    });
  }

  setHidden($("rejectedSubmissionModal"), false);
}

function ensureAuthExtraControls() {
  const loginForm = $("loginForm");
  if (loginForm && !$("forgotPasswordRow")) {
    const row = document.createElement("div");
    row.id = "forgotPasswordRow";
    row.style.cssText = "margin-top:10px;display:flex;flex-direction:column;gap:8px;";
    row.innerHTML = `
      <div style="display:flex;justify-content:flex-end;">
        <button
          type="button"
          id="forgotPasswordBtn"
          style="background:none;border:none;color:#0284c7;font-size:13px;font-weight:600;cursor:pointer;padding:0;text-decoration:underline;"
        >
          Forgot Password?
        </button>
      </div>
      <div
        id="forgotPasswordPanel"
        class="is-hidden"
        style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:10px;display:grid;gap:8px;"
      >
        <div style="font-size:12px;color:#334155;">
          Enter your email to receive a password reset link.
        </div>
        <input
          type="email"
          id="resetEmailInput"
          placeholder="Enter email for password reset"
          style="width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;"
        />
        <button
          type="button"
          id="sendResetLinkBtn"
          class="btn btn--secondary btn--sm anim-pop"
        >
          Send Reset Link
        </button>
      </div>
    `;
    loginForm.appendChild(row);

    $("forgotPasswordBtn")?.addEventListener("click", () => {
      const panel = $("forgotPasswordPanel");
      const resetInput = $("resetEmailInput");
      const loginEmail = $("loginEmail")?.value || "";
      if (resetInput && loginEmail && !resetInput.value) {
        resetInput.value = loginEmail;
      }
      setHidden(panel, !panel?.classList.contains("is-hidden"));
    });

    $("sendResetLinkBtn")?.addEventListener("click", async () => {
      const btn = $("sendResetLinkBtn");
      const targetEmail =
        $("resetEmailInput")?.value?.trim() || $("loginEmail")?.value?.trim() || "";
      if (!targetEmail) {
        setFormError("loginError", "Please enter your email to reset password.");
        return;
      }
      await runGuardedMutation(
        { key: "send-reset-link", button: btn, fingerprint: targetEmail.toLowerCase(), cooldownMs: 15000 },
        async () => {
          setFormError("loginError", "");
          try {
            await sendPasswordResetEmail(targetEmail);
            showToast(`Password reset link sent to ${targetEmail}.`, "success");
            setHidden($("forgotPasswordPanel"), true);
          } catch (err) {
            setFormError("loginError", err?.message || "Could not send reset email.");
          }
        }
      );
    });
  }

  const signupForm = $("signupForm");
  if (signupForm && !$("verifyEmailRow")) {
    const verifyRow = document.createElement("div");
    verifyRow.id = "verifyEmailRow";
    verifyRow.style.cssText =
      "margin-top:10px;background:#f0fdf4;border:1px solid #86efac;border-radius:10px;padding:10px;display:grid;gap:8px;";
    verifyRow.innerHTML = `
      <div id="signupVerifyStatus" style="font-size:12px;color:#166534;font-weight:500;">
        After signing up, verify your email via the confirmation link sent to your inbox.
      </div>
      <button
        type="button"
        id="resendVerifyEmailBtn"
        class="btn btn--secondary btn--sm anim-pop"
      >
        Verify / Resend Verification Email
      </button>
    `;
    signupForm.appendChild(verifyRow);

    $("resendVerifyEmailBtn")?.addEventListener("click", async () => {
      const btn = $("resendVerifyEmailBtn");
      const targetEmail = $("signupEmail")?.value?.trim() || "";
      if (!targetEmail) {
        setFormError("signupError", "Please enter your email address first.");
        return;
      }
      await runGuardedMutation(
        { key: "resend-verify", button: btn, fingerprint: targetEmail.toLowerCase(), cooldownMs: 15000 },
        async () => {
          setFormError("signupError", "");
          try {
            await resendVerificationEmail(targetEmail);
            if ($("signupVerifyStatus")) {
              $("signupVerifyStatus").textContent = `Verification email sent to ${targetEmail}. Please check your inbox & spam folder.`;
            }
            showToast(`Verification email sent to ${targetEmail}.`, "success");
          } catch (err) {
            setFormError("signupError", err?.message || "Could not send verification email.");
          }
        }
      );
    });
  }
}

function attachPasswordToggle(inputEl) {
  if (!inputEl || !inputEl.parentElement) return;
  if (inputEl.dataset.pwToggleAttached === "true") return;
  inputEl.dataset.pwToggleAttached = "true";

  const wrapper = document.createElement("div");
  wrapper.style.cssText = "position:relative;display:flex;align-items:center;width:100%;";

  inputEl.parentNode.insertBefore(wrapper, inputEl);
  wrapper.appendChild(inputEl);

  inputEl.style.paddingRight = "48px";
  inputEl.style.width = "100%";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.setAttribute("aria-label", "Show or hide password");
  toggleBtn.textContent = "Show";
  toggleBtn.style.cssText =
    "position:absolute;right:10px;top:50%;transform:translateY(-50%);background:none;border:none;color:#0284c7;font-size:12px;font-weight:700;cursor:pointer;padding:2px 4px;line-height:1;";

  toggleBtn.addEventListener("click", () => {
    const isHidden = inputEl.type === "password";
    inputEl.type = isHidden ? "text" : "password";
    toggleBtn.textContent = isHidden ? "Hide" : "Show";
  });

  wrapper.appendChild(toggleBtn);
}

function ensurePasswordVisibilityToggles() {
  const passwordInputIds = [
    "loginPassword",
    "signupPassword",
    "newPasswordInput",
    "confirmNewPasswordInput"
  ];

  passwordInputIds.forEach((id) => {
    const el = $(id);
    if (el) attachPasswordToggle(el);
  });

  document.querySelectorAll('input[type="password"]').forEach((el) => {
    attachPasswordToggle(el);
  });
}

function getResolvedDisplayName(p) {
  return p?.name || state.user?.user_metadata?.name || state.user?.email || "User";
}

function applyVerifiedAndBottomNavStyles(signedIn, p) {
  const verifiedBadgeHtml = signedIn
    ? ` <span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;background:#dcfce7;color:#15803d;border:1px solid #86efac;vertical-align:middle;">✓ Verified</span>`
    : "";

  if ($("profileName")) {
    const baseName = p?.name || state.user?.user_metadata?.name || "—";
    $("profileName").innerHTML = `${escapeHtml(baseName)}${verifiedBadgeHtml}`;
  }

  const headerName = $("headerUserName");
  if (headerName && signedIn) {
    const shortName = getResolvedDisplayName(p);
    headerName.innerHTML = `${escapeHtml(shortName)} <span style="display:inline-block;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;background:#22c55e;color:#ffffff;margin-left:4px;">✓ Verified</span>`;
  }
}

function renderTaskReferenceScreenshots(task) {
  const ref1 =
    task?.ref_proof_1 ||
    task?.refProof1 ||
    task?.reference_1 ||
    task?.ref_1 ||
    task?.proof_1 ||
    (Array.isArray(task?.reference_screenshots) ? task.reference_screenshots[0] : "") ||
    "";

  const ref2 =
    task?.ref_proof_2 ||
    task?.refProof2 ||
    task?.reference_2 ||
    task?.ref_2 ||
    task?.proof_2 ||
    (Array.isArray(task?.reference_screenshots) ? task.reference_screenshots[1] : "") ||
    "";

  const refWrap = $("detailRefImagesWrap");
  const img1 = $("detailRefImage1");
  const img2 = $("detailRefImage2");

  if (refWrap && img1 && img2) {
    if (ref1 || ref2) {
      setHidden(refWrap, false);
      img1.src = ref1 || "";
      img2.src = ref2 || "";
      img1.style.display = ref1 ? "inline-block" : "none";
      img2.style.display = ref2 ? "inline-block" : "none";
      setHidden(img1, !ref1);
      setHidden(img2, !ref2);
    } else {
      setHidden(refWrap, true);
      img1.src = "";
      img2.src = "";
    }
  }
}

function renderMyTasksSection() {
  const signedIn = Boolean(state.user);
  const guestEl = $("myTasksGuestState");
  const postedPanel = $("postedTasksPanel");
  const subPanel = $("mySubmissionsPanel");

  if (!guestEl || !postedPanel || !subPanel) return;

  if (!signedIn) {
    setHidden(guestEl, false);
    setHidden(postedPanel, true);
    setHidden(subPanel, true);
    return;
  }

  setHidden(guestEl, true);
  setHidden(postedPanel, state.activeMyTab !== "posted");
  setHidden(subPanel, state.activeMyTab !== "submitted");

  const cleared = getClearedMap();
  const visiblePostedTasks = state.postedTasks.filter(
    (t) => !cleared.inactiveTasks.includes(String(t.id))
  );

  const postedGrid = $("postedTasksGrid");
  if (postedGrid) {
    ensureActionButton({
      anchorId: "postedTasksGrid",
      buttonId: "clearInactiveTasksBtn",
      label: "Clear Inactive Tasks",
      placement: "beforebegin",
      onClick: async () => {
        const inactiveIds = state.postedTasks
          .filter((t) =>
            ["cancelled", "completed", "closed", "deleted"].includes(
              String(t.status || "").toLowerCase().trim()
            )
          )
          .map((t) => t.id)
          .filter(Boolean);

        if (!inactiveIds.length) {
          showToast("No inactive tasks to clear.", "info");
          return;
        }
        addClearedIds("inactiveTasks", inactiveIds);
        renderMyTasksSection();
        showToast("Inactive tasks cleared.", "success");
      }
    });

    setHidden($("postedTasksEmpty"), visiblePostedTasks.length > 0);
    postedGrid.innerHTML = visiblePostedTasks
      .map((t) => {
        const taskSubs = state.incomingSubmissions.filter(
          (s) => String(s.task_id || s.taskId || "") === String(t.id)
        );
        const status = String(t.status || "open");
        const canCancel = status === "open" || status === "active";

        const subsHtml = taskSubs.length
          ? `<div style="margin-top:10px;border-top:1px solid #e2e8f0;padding-top:8px;display:grid;gap:8px;">
              ${taskSubs
                .map((s) => {
                  const wid = String(s.worker_id || s.workerId || "");
                  const workerLabel =
                    s.workerName ||
                    s.worker_name ||
                    state.posterNames?.[wid] ||
                    "Worker";
                  const workerMeta = [s.workerPhone || s.worker_phone, s.workerEmail || s.worker_email]
                    .filter(Boolean)
                    .join(" • ");
                  const submittedDate = s.created_at || s.createdAt
                    ? new Date(s.created_at || s.createdAt).toLocaleString()
                    : "";
                  const p1 = s.proof_1 || s.proof1 || "";
                  const p2 = s.proof_2 || s.proof2 || "";

                  return `
                <div style="background:#f8fafc;padding:10px;border-radius:8px;border:1px solid #e2e8f0;font-size:13px;">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
                    <div>
                      <strong>Worker:</strong> ${escapeHtml(workerLabel)}
                      <div class="text-muted" style="font-size:12px;">
                        ID: <code>${escapeHtml(wid || "—")}</code>
                        ${workerMeta ? `<br/>Contact: ${escapeHtml(workerMeta)}` : ""}
                        ${submittedDate ? `<br/>Submitted: ${escapeHtml(submittedDate)}` : ""}
                      </div>
                    </div>
                    <span class="pill">${escapeHtml(s.status || "pending")}</span>
                  </div>
                  <div style="margin:6px 0;"><strong>Note:</strong> ${escapeHtml(s.worker_note || s.workerNote || "—")}</div>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;margin:6px 0;">
                    ${
                      p1
                        ? `<img src="${escapeHtml(p1)}" alt="Proof 1" loading="lazy" class="js-sub-proof-zoom" data-zoom-title="Screenshot 1 — ${escapeHtml(workerLabel)}" style="width:96px;height:96px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;cursor:zoom-in;" />`
                        : ""
                    }
                    ${
                      p2
                        ? `<img src="${escapeHtml(p2)}" alt="Proof 2" loading="lazy" class="js-sub-proof-zoom" data-zoom-title="Screenshot 2 — ${escapeHtml(workerLabel)}" style="width:96px;height:96px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;cursor:zoom-in;" />`
                        : ""
                    }
                  </div>
                  ${
                    s.status === "pending"
                      ? `<div style="display:flex;gap:8px;margin-top:6px;">
                          <button type="button" class="btn btn--success btn--xs anim-pop js-approve-sub" data-sub-id="${escapeHtml(s.id)}" data-task-id="${escapeHtml(t.id)}">Approve</button>
                          <button type="button" class="btn btn--danger btn--xs anim-pop js-reject-sub" data-sub-id="${escapeHtml(s.id)}" data-task-id="${escapeHtml(t.id)}">Reject</button>
                        </div>`
                      : ""
                  }
                </div>
              `;
                })
                .join("")}
            </div>`
          : "";

        return `
          <article class="task-card anim-slide-up">
            <div>
              <div class="task-card__top">
                <h3 class="task-card__title">${escapeHtml(t.title)}</h3>
                <span class="pill pill--accent">${Number(t.reward_diamonds ?? t.reward ?? 0)} ♦</span>
              </div>
              <p class="task-card__desc">${escapeHtml(t.description || "")}</p>
            </div>
            <div class="task-card__footer">
              <span class="pill">${escapeHtml(status)}</span>
              <span class="pill">${Number(t.filled_slots ?? 0)}/${Number(t.max_slots ?? 0)} slots</span>
              ${
                canCancel
                  ? `<button type="button" class="btn btn--danger btn--xs anim-pop js-cancel-task" data-task-id="${escapeHtml(t.id)}">Cancel &amp; Refund</button>`
                  : ""
              }
            </div>
            ${subsHtml}
          </article>
        `;
      })
      .join("");

    postedGrid.querySelectorAll(".js-sub-proof-zoom").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!img.src) return;
        openImageZoom(img.src, img.getAttribute("data-zoom-title") || "Proof Screenshot");
      });
    });

    postedGrid.querySelectorAll(".js-cancel-task").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-task-id");
        const task = state.postedTasks.find((item) => String(item.id) === String(taskId));
        if (!task) return;

        await runGuardedMutation({ key: `cancel-task:${taskId}`, button: btn, cooldownMs: 10000 }, async () => {
          try {
            await cancelTaskAndRefund({ task });
            if (!isWalletView()) cacheTimestamps.walletAt = 0;
            showToast("Task cancelled and remaining diamonds refunded (10% fee applied).", "success");
            await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
          } catch (err) {
            showToast(err?.message || "Could not cancel task.", "error");
          }
        });
      });
    });

    postedGrid.querySelectorAll(".js-approve-sub").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const subId = btn.getAttribute("data-sub-id");
        const taskId = btn.getAttribute("data-task-id");
        const submission = state.incomingSubmissions.find((item) => String(item.id) === String(subId));
        const task = state.postedTasks.find((item) => String(item.id) === String(taskId));
        if (!submission || submission.status !== "pending") return;

        await runGuardedMutation({ key: `sub-poster-action:${subId}`, button: btn, cooldownMs: 10000 }, async () => {
          try {
            await approveTaskSubmission({ submissionId: subId, task, submission });
            if (!isWalletView()) cacheTimestamps.walletAt = 0;
            showToast("Submission approved and reward credited to worker.", "success");
            await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
          } catch (err) {
            showToast(err?.message || "Could not approve submission.", "error");
          }
        });
      });
    });

    postedGrid.querySelectorAll(".js-reject-sub").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const subId = btn.getAttribute("data-sub-id");
        const submission = state.incomingSubmissions.find((item) => String(item.id) === String(subId));
        if (!subId || !submission || submission.status !== "pending") return;

        await runGuardedMutation({ key: `sub-poster-action:${subId}`, button: btn, cooldownMs: 10000 }, async () => {
          const reasonText = "Proof did not meet task instructions";
          try {
            await rejectTaskSubmission({
              submissionId: subId,
              submission,
              reason: reasonText
            });

            state.incomingSubmissions = state.incomingSubmissions.map((item) =>
              String(item.id) === String(subId)
                ? { ...item, status: "rejected", rejection_reason: reasonText }
                : item
            );
            state.mySubmissions = state.mySubmissions.map((item) =>
              String(item.id) === String(subId)
                ? { ...item, status: "rejected", rejection_reason: reasonText }
                : item
            );

            renderMyTasksSection();
            showToast("Submission rejected. Worker can review, resubmit, or open a dispute.", "info");
            await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
          } catch (err) {
            showToast(err?.message || "Could not reject submission.", "error");
          }
        });
      });
    });
  }

  const subGrid = $("mySubmissionsGrid");
  if (subGrid) {
    const visibleSubs = state.mySubmissions.filter((s) => !cleared.sub.includes(String(s.id)));

    ensureActionButton({
      anchorId: "mySubmissionsGrid",
      buttonId: "clearMySubmissionsHistoryBtn",
      label: "Clear History",
      placement: "beforebegin",
      onClick: async () => {
        const ids = visibleSubs.map((s) => s.id).filter(Boolean);
        addClearedIds("sub", ids);
        renderMyTasksSection();
        showToast("Submission history cleared.", "success");
      }
    });

    setHidden($("mySubmissionsEmpty"), visibleSubs.length > 0);
    subGrid.innerHTML = visibleSubs
      .map((s) => {
        const status = String(s.status || "pending");
        return `
          <article class="list-item-card anim-slide-up">
            <div class="task-card__top">
              <strong>Task: <code>${escapeHtml(String(s.task_id || s.taskId || "").slice(0, 8))}…</code></strong>
              <span class="pill">${escapeHtml(status)}</span>
            </div>
            <p class="text-muted" style="margin:6px 0 0;">${escapeHtml(s.worker_note || s.workerNote || "—")}</p>
            ${s.rejection_reason ? `<p class="text-muted" style="margin:4px 0 0;">Reason: ${escapeHtml(s.rejection_reason)}</p>` : ""}
            ${
              status === "rejected"
                ? `<div style="margin-top:8px;">
                    <button type="button" class="btn btn--secondary btn--xs anim-pop js-dispute-sub" data-sub-id="${escapeHtml(s.id)}">
                      Review / Resubmit / Dispute
                    </button>
                  </div>`
                : ""
            }
          </article>
        `;
      })
      .join("");

    subGrid.querySelectorAll(".js-dispute-sub").forEach((btn) => {
      btn.addEventListener("click", () => {
        const subId = btn.getAttribute("data-sub-id");
        const sub = state.mySubmissions.find((item) => String(item.id) === String(subId));
        if (!sub || !state.user) return;
        openRejectedSubmissionModal(sub);
      });
    });
  }
}

function renderUI() {
  const signedIn = Boolean(state.user);
  const p = state.profile || {};
  const available = Number(p.diamonds ?? 0);
  const held = Number(p.held_diamonds ?? 0);
  const isBlocked = Boolean(p.is_blocked);
  const isAdmin = p.role === "admin";
  const unreadCount = state.notifications.filter((n) => !n.is_read).length;

  setHidden($("openAuthModalBtn"), signedIn);
  setHidden($("userChip"), !signedIn);
  if ($("headerUserName")) {
    $("headerUserName").textContent = getResolvedDisplayName(p);
  }

  setHidden($("navAdminLink"), !isAdmin);
  setHidden($("bottomAdminLink"), !isAdmin);

  setHidden($("blockedAccountCard"), !isBlocked);
  if (isBlocked && $("blockedUidDisplay")) {
    $("blockedUidDisplay").textContent = state.user?.id || "—";
  }

  if ($("headerDiamondCount")) $("headerDiamondCount").textContent = `${available} 💎`;
  if ($("statAvailableDiamonds")) $("statAvailableDiamonds").textContent = String(available);
  if ($("statHeldDiamonds")) $("statHeldDiamonds").textContent = String(held);
  if ($("statActiveTasks")) $("statActiveTasks").textContent = String(state.tasks.length);
  if ($("statUnreadNotifs")) $("statUnreadNotifs").textContent = String(unreadCount);
  if ($("calcAvailableDiamonds")) $("calcAvailableDiamonds").textContent = `${available} ♦`;

  const pendingWdTotal = state.withdrawals
    .filter((w) => (w.status || "pending") === "pending")
    .reduce((sum, w) => sum + Number(w.amount || 0), 0);
  const paidWdTotal = state.withdrawals
    .filter((w) => w.status === "approved")
    .reduce((sum, w) => sum + Number(w.net_amount ?? w.amount ?? 0), 0);

  if ($("walletAvailable")) $("walletAvailable").textContent = String(available);
  if ($("walletHeld")) $("walletHeld").textContent = String(held);
  if ($("walletPendingWithdrawal")) $("walletPendingWithdrawal").textContent = String(pendingWdTotal);
  if ($("walletPaidWithdrawal")) $("walletPaidWithdrawal").textContent = String(paidWdTotal);
  setHidden($("notifDot"), unreadCount === 0);

  const guestNote = $("profileGuestNote");
  const detailsList = $("profileDetailsList");
  if (guestNote && detailsList) {
    setHidden(guestNote, signedIn);
    setHidden(detailsList, !signedIn);
    if (signedIn) {
      if ($("profileName")) $("profileName").textContent = p.name || state.user?.user_metadata?.name || "—";
      if ($("profileEmail")) $("profileEmail").textContent = p.email || state.user?.email || "—";
      if ($("profilePhone")) $("profilePhone").textContent = p.phone || state.user?.user_metadata?.phone || "—";
      if ($("profileRole")) $("profileRole").textContent = p.role || "user";
      if ($("profileUid")) $("profileUid").textContent = state.user?.id || "—";
    }
  }

  applyVerifiedAndBottomNavStyles(signedIn, p);
  renderMyTasksSection();
}

function renderTasks() {
  const loadingEl = $("tasksLoadingState");
  const emptyEl = $("tasksEmptyState");
  const gridEl = $("tasksGrid");
  if (!gridEl) return;

  setHidden(loadingEl, true);
  const list = state.filteredTasks;
  if (!list.length) {
    gridEl.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  gridEl.innerHTML = list
    .map((t) => {
      const total = Number(t.max_slots ?? t.totalWorkers ?? 0);
      const filled = Number(t.filled_slots ?? t.filledWorkers ?? 0);
      const reward = Number(t.reward_diamonds ?? t.reward ?? 0);
      return `
        <article class="task-card anim-slide-up">
          <div>
            <div class="task-card__top">
              <h3 class="task-card__title">${escapeHtml(t.title)}</h3>
              <span class="pill pill--accent">${reward} ♦</span>
            </div>
            <p class="task-card__desc">${escapeHtml(t.description || "")}</p>
          </div>
          <div class="task-card__footer">
            <span class="pill">${filled}/${total} slots</span>
            <button type="button" class="btn btn--primary btn--sm anim-pop open-task-btn" data-id="${escapeHtml(t.id)}">
              View &amp; Submit
            </button>
          </div>
        </article>
      `;
    })
    .join("");

  gridEl.querySelectorAll(".open-task-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const task = state.tasks.find((item) => String(item.id) === String(id));
      if (!task) return;
      state.selectedTask = task;

      const creatorId = task.creator_id || task.posterId || "";
      const posterName =
        state.posterNames?.[String(creatorId)] ||
        task.poster_name ||
        task.creator_name ||
        "Poster";

      if ($("detailTaskTitle")) $("detailTaskTitle").textContent = task.title || "Task";
      if ($("detailTaskReward")) {
        $("detailTaskReward").textContent = `${Number(task.reward_diamonds ?? task.reward ?? 0)} ♦ / worker`;
      }
      if ($("detailTaskSlots")) {
        $("detailTaskSlots").textContent = `${Number(task.filled_slots ?? 0)} / ${Number(task.max_slots ?? 0)} workers`;
      }
      if ($("detailTaskStatus")) $("detailTaskStatus").textContent = task.status || "open";
      if ($("detailTaskDesc")) $("detailTaskDesc").textContent = task.description || "";
      if ($("detailPosterName")) $("detailPosterName").textContent = posterName;

      renderTaskReferenceScreenshots(task);

      setFormError("submissionError", "");
      $("submissionForm")?.reset();
      setHidden($("proof1Preview"), true);
      setHidden($("proof2Preview"), true);
      openModal("taskDetailModal");

      if (!task._refsLoaded && !task.ref_proof_1 && !task.ref_proof_2) {
        task._refsLoaded = true;
        const refs = await dedupeRead(`taskRefs:${task.id}`, () => fetchTaskReferenceProofs(task.id));
        task.ref_proof_1 = refs.ref_proof_1 || "";
        task.ref_proof_2 = refs.ref_proof_2 || "";
        if (state.selectedTask?.id === task.id) {
          renderTaskReferenceScreenshots(task);
        }
      }
    });
  });
}

function bindProofZoomEvents() {
  document.querySelectorAll(".js-proof-zoom").forEach((img) => {
    if (img.dataset.zoomBound === "true") return;
    img.dataset.zoomBound = "true";
    img.addEventListener("click", () => {
      if (!img.src) return;
      openImageZoom(img.src, img.alt || "Screenshot Preview");
    });
  });
}

function renderWalletTables() {
  const visibleTps = state.topups || [];
  const visibleWds = state.withdrawals || [];
  const baseTxs = state.transactions || [];

  const tpBody = $("topupsTableBody");
  if (tpBody) {
    ensureActionButton({
      anchorId: "topupsTable",
      buttonId: "clearTopupsHistoryBtn",
      label: "Clear Topup History",
      placement: "afterend",
      onClick: async () => {
        if (!state.user?.id) {
          showToast("Please sign in first.", "error");
          return;
        }
        await deleteMyTopups(state.user.id);
        state.topups = [];
        syncWalletCache({ broadcast: true });
        renderWalletTables();
        showToast("Topup history permanently deleted.", "success");
      }
    });

    setHidden($("topupsEmpty"), visibleTps.length > 0);
    tpBody.innerHTML = visibleTps
      .map(
        (tp) => `
        <tr>
          <td>${escapeHtml(tp.channel || "—")}</td>
          <td>${escapeHtml(tp.account_holder || "—")}</td>
          <td><code>${escapeHtml(tp.reference || "—")}</code></td>
          <td><strong>${Number(tp.amount || 0)} ♦</strong></td>
          <td>${Number(tp.fee || 0)} ♦</td>
          <td><strong>${Number(tp.net_amount ?? tp.amount ?? 0)} ♦</strong></td>
          <td>
            ${
              tp.proof_image
                ? `<img src="${escapeHtml(tp.proof_image)}" alt="Topup proof" loading="lazy" class="js-proof-zoom" style="width:46px;height:46px;object-fit:cover;border-radius:6px;cursor:pointer;" />`
                : "—"
            }
          </td>
          <td><span class="pill">${escapeHtml(tp.status || "pending")}</span></td>
          <td>${tp.created_at ? escapeHtml(new Date(tp.created_at).toLocaleString()) : "—"}</td>
        </tr>
      `
      )
      .join("");
  }

  const txBody = $("transactionsTableBody");
  if (txBody) {
    ensureActionButton({
      anchorId: "txTypeFilter",
      buttonId: "clearTxHistoryBtn",
      label: "Clear History",
      placement: "afterend",
      onClick: async () => {
        if (!state.user?.id) {
          showToast("Please sign in first.", "error");
          return;
        }
        await deleteMyTransactions(state.user.id);
        state.transactions = [];
        syncWalletCache({ broadcast: true });
        renderWalletTables();
        showToast("Transaction history permanently deleted.", "success");
      }
    });

    const typeFilter = $("txTypeFilter")?.value || "all";
    const visibleTxs =
      typeFilter === "all"
        ? baseTxs
        : baseTxs.filter((tx) => String(tx.type || "").includes(typeFilter));

    setHidden($("txEmptyState"), visibleTxs.length > 0);
    txBody.innerHTML = visibleTxs
      .map(
        (tx) => `
        <tr>
          <td><span class="pill">${escapeHtml(tx.type || "")}</span></td>
          <td><strong>${Number(tx.amount || 0)} ♦</strong></td>
          <td>${tx.task_id ? `<code>${escapeHtml(String(tx.task_id).slice(0, 8))}…</code>` : "—"}</td>
          <td>${escapeHtml(tx.description || "")}</td>
          <td>${tx.created_at ? escapeHtml(new Date(tx.created_at).toLocaleString()) : "—"}</td>
        </tr>
      `
      )
      .join("");
  }

  const wdBody = $("withdrawalsTableBody");
  if (wdBody) {
    ensureActionButton({
      anchorId: "withdrawalsTable",
      buttonId: "clearWithdrawalsHistoryBtn",
      label: "Clear History",
      placement: "afterend",
      onClick: async () => {
        if (!state.user?.id) {
          showToast("Please sign in first.", "error");
          return;
        }
        await deleteMyWithdrawals(state.user.id);
        state.withdrawals = [];
        syncWalletCache({ broadcast: true });
        renderWalletTables();
        showToast("Withdrawal history permanently deleted.", "success");
      }
    });

    setHidden($("withdrawalsEmpty"), visibleWds.length > 0);
    wdBody.innerHTML = visibleWds
      .map(
        (w) => `
        <tr>
          <td>${escapeHtml(w.method || "—")}</td>
          <td>${escapeHtml(w.account_holder || "—")}</td>
          <td><code>${escapeHtml(w.account_number || "—")}</code></td>
          <td><strong>${Number(w.amount || 0)} ♦</strong></td>
          <td>${Number(w.fee || 0)} ♦</td>
          <td><strong>${Number(w.net_amount ?? w.amount ?? 0)} ♦</strong></td>
          <td>
            ${
              w.proof_image
                ? `<img src="${escapeHtml(w.proof_image)}" alt="Withdrawal proof" loading="lazy" class="js-proof-zoom" style="width:46px;height:46px;object-fit:cover;border-radius:6px;cursor:pointer;" />`
                : "—"
            }
          </td>
          <td><span class="pill">${escapeHtml(w.status || "pending")}</span></td>
          <td>${w.created_at ? escapeHtml(new Date(w.created_at).toLocaleString()) : "—"}</td>
        </tr>
      `
      )
      .join("");
  }

  bindProofZoomEvents();
}

function renderNotifications() {
  const listEl = $("notificationsList");
  if (!listEl) return;
  setHidden($("notifsEmptyState"), state.notifications.length > 0);
  listEl.innerHTML = state.notifications
    .map(
      (n) => `
      <div class="list-item-card">
        <strong>${escapeHtml(n.title || "Notification")}</strong>
        <p class="text-muted" style="margin:6px 0 0;">${escapeHtml(n.message || "")}</p>
      </div>
    `
    )
    .join("");
}

// =========================================================
// 6. DEDUPLICATED & CACHE-AWARE SPA SERVER SYNC
// =========================================================

async function refreshAll({ force = false, bypassCooldown = false, silent = false, reason = "auto" } = {}) {
  if (refreshInflightPromise) {
    if (force && bypassCooldown) {
      pendingForcedRefresh = true;
    }
    return refreshInflightPromise;
  }

  if (reason === "manual" && !bypassCooldown) {
    const elapsed = Date.now() - lastManualRefreshAt;
    if (elapsed < CACHE_TTL.manualRefreshCooldown) {
      showToast("Data is already up to date.", "info");
      return;
    }
    lastManualRefreshAt = Date.now();
  }

  const walletActive = isWalletView();
  const needTasks = force || !isCacheFresh(cacheTimestamps.tasksAt, CACHE_TTL.tasks);
  const needProfileOrNotifs =
    Boolean(state.user) &&
    (force || !isCacheFresh(cacheTimestamps.notificationsAt, CACHE_TTL.notifications));
  const needWallet =
    Boolean(state.user) &&
    walletActive &&
    (force || !isCacheFresh(cacheTimestamps.walletAt, CACHE_TTL.wallet));
  const needMyTasks =
    Boolean(state.user) &&
    !walletActive &&
    (force || !isCacheFresh(cacheTimestamps.myTasksAt, CACHE_TTL.myTasks));

  if (!needTasks && !needProfileOrNotifs && !needWallet && !needMyTasks) {
    renderTasks();
    renderUI();
    renderWalletTables();
    renderNotifications();
    return;
  }

  const hasCachedView = walletActive
    ? Boolean(cacheTimestamps.walletAt || state.transactions.length || state.withdrawals.length || state.topups.length)
    : Boolean(cacheTimestamps.tasksAt || state.tasks.length || state.postedTasks.length);
  const shouldShowBanner = !silent && (!hasCachedView || reason === "manual");

  refreshInflightPromise = (async () => {
    state.isConnecting = true;
    if (shouldShowBanner) {
      setServerStatusBanner(true, reason === "manual" ? "Refreshing data..." : "Connecting to server...");
    }

    try {
      if (needTasks) {
        const allTasks = await dedupeRead("listTasks", () => listTasks());
        state.tasks = (allTasks || []).filter((t) => {
          const status = String(t.status || "open").toLowerCase().trim();
          return !Boolean(t.moderated_deleted) && !["cancelled", "completed", "closed", "deleted"].includes(status);
        });
        applySearchFilter();
        cacheTimestamps.tasksAt = Date.now();
        renderTasks();
      }

      const userIdsToFetch = [
        ...state.tasks.map((t) => t.creator_id || t.posterId),
        ...state.incomingSubmissions.map((s) => s.worker_id || s.workerId)
      ].filter(Boolean);

      fetchUsersByIdsCached(userIdsToFetch)
        .then((fetched) => {
          if (fetched && Object.keys(fetched).length) {
            renderMyTasksSection();
          }
        })
        .catch(() => {});

      if (state.user) {
        const userId = state.user.id;
        const tasksToRun = [
          needProfileOrNotifs
            ? dedupeRead(`profile:${userId}`, () => fetchUserProfile(userId)).catch(() => state.profile)
            : Promise.resolve(state.profile),
          needProfileOrNotifs
            ? dedupeRead(`notifs:${userId}`, () => fetchNotifications(userId)).catch(() => state.notifications)
            : Promise.resolve(state.notifications),
          needWallet
            ? dedupeRead(`tx:${userId}`, () => fetchTransactions(userId)).catch(() => state.transactions)
            : Promise.resolve(state.transactions),
          needWallet
            ? dedupeRead(`wd:${userId}`, () => fetchWithdrawals(userId)).catch(() => state.withdrawals)
            : Promise.resolve(state.withdrawals),
          needWallet
            ? dedupeRead(`tp:${userId}`, () => fetchTopups(userId).catch(() => []))
            : Promise.resolve(state.topups),
          needMyTasks
            ? dedupeRead(`posted:${userId}`, () => fetchMyPostedTasks(userId)).catch(() => state.postedTasks)
            : Promise.resolve(state.postedTasks),
          needMyTasks
            ? dedupeRead(`mysubs:${userId}`, () => fetchMySubmissions(userId)).catch(() => state.mySubmissions)
            : Promise.resolve(state.mySubmissions)
        ];

        const results = await Promise.all(tasksToRun);
        state.profile = results[0] || state.profile;
        state.notifications = results[1] || state.notifications;
        state.transactions = results[2] || [];
        state.withdrawals = results[3] || [];
        state.topups = results[4] || [];
        state.postedTasks = results[5] || [];
        state.mySubmissions = results[6] || [];

        if (needProfileOrNotifs) cacheTimestamps.notificationsAt = Date.now();
        if (needWallet) cacheTimestamps.walletAt = Date.now();
        saveCachedAuth(state.user, state.profile);

        if (needMyTasks) {
          const postedIds = state.postedTasks.map((t) => t.id).filter(Boolean);
          const subsKey = `subsForTasks:${postedIds.slice().sort().join(",")}`;
          const rawSubs = postedIds.length
            ? await dedupeRead(subsKey, () => fetchSubmissionsForTasks(postedIds)).catch(() => [])
            : [];
          const workerIds = Array.from(new Set(rawSubs.map((s) => s.worker_id || s.workerId).filter(Boolean)));
          await fetchUsersByIdsCached(workerIds);
          state.incomingSubmissions = rawSubs.map((s) => {
            const wid = String(s.worker_id || s.workerId || "");
            return {
              ...s,
              workerName: s.workerName || s.worker_name || state.posterNames?.[wid] || "Worker"
            };
          });
          cacheTimestamps.myTasksAt = Date.now();
        }

        renderWalletTables();
        renderNotifications();
      } else {
        state.profile = null;
        state.postedTasks = [];
        state.incomingSubmissions = [];
        state.mySubmissions = [];
        state.transactions = [];
        state.withdrawals = [];
        state.topups = [];
        state.notifications = [];
      }

      syncWalletCache({ broadcast: true });
      state.hasConnectedOnce = true;
      renderUI();
    } catch (err) {
      if (!hasCachedView || reason === "manual") {
        showToast(err?.message || "Failed to connect to server.", "error");
      }
      setHidden($("tasksLoadingState"), true);
      if (!state.tasks.length) setHidden($("tasksEmptyState"), false);
    } finally {
      state.isConnecting = false;
      setServerStatusBanner(false);
      refreshInflightPromise = null;

      if (pendingForcedRefresh) {
        pendingForcedRefresh = false;
        refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "queued" });
      }
    }
  })();

  return refreshInflightPromise;
}

// =========================================================
// 7. EVENT BINDING (WITH DB IDEMPOTENCY + DOUBLE-SUBMIT GUARD)
// =========================================================

function bindEvents() {
  ensureAuthExtraControls();
  ensurePasswordRecoveryModal();
  ensureRejectedSubmissionModal();
  ensurePasswordVisibilityToggles();

  bindImagePreview("taskRefProof1Input", "taskRefProof1Preview");
  bindImagePreview("taskRefProof2Input", "taskRefProof2Preview");
  bindImagePreview("proof1Input", "proof1Preview");
  bindImagePreview("proof2Input", "proof2Preview");
  bindImagePreview("topupProofInput", "topupProofPreview");

  document.querySelectorAll(".detail-ref-zoom").forEach((img) => {
    img.addEventListener("click", () => {
      if (!img.src) return;
      openImageZoom(img.src, img.alt || "Task Reference Screenshot");
    });
  });

  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = el.getAttribute("data-close-modal");
      if (target) closeModal(target);
    });
  });

  $("openAuthModalBtn")?.addEventListener("click", () => {
    setFormError("loginError", "");
    setFormError("signupError", "");
    openModal("authModal");
  });

  $("guestMyTasksAuthBtn")?.addEventListener("click", () => {
    setFormError("loginError", "");
    setFormError("signupError", "");
    openModal("authModal");
  });

  document.querySelectorAll("[data-mytab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-mytab");
      if (!tab) return;
      state.activeMyTab = tab;
      document.querySelectorAll("[data-mytab]").forEach((b) => {
        b.classList.toggle("is-active", b.getAttribute("data-mytab") === tab);
      });
      renderMyTasksSection();
    });
  });

  $("tabLoginBtn")?.addEventListener("click", () => {
    $("tabLoginBtn")?.classList.add("is-active");
    $("tabSignupBtn")?.classList.remove("is-active");
    setHidden($("loginForm"), false);
    setHidden($("signupForm"), true);
  });

  $("tabSignupBtn")?.addEventListener("click", () => {
    $("tabSignupBtn")?.classList.add("is-active");
    $("tabLoginBtn")?.classList.remove("is-active");
    setHidden($("loginForm"), true);
    setHidden($("signupForm"), false);
  });

  $("loginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("loginError", "");
    const btn = e.target?.querySelector('button[type="submit"]');
    const email = String($("loginEmail")?.value || "").trim();
    const password = String($("loginPassword")?.value || "");

    await runGuardedMutation({ key: "auth-login", button: btn, cooldownMs: 3000 }, async () => {
      try {
        await loginWithEmail({ email, password });
        closeModal("authModal");
        showToast("Signed in with TaskJobs.", "success");
      } catch (err) {
        setFormError("loginError", err?.message || "Sign in failed.");
      }
    });
  });

  $("signupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("signupError", "");
    const btn = e.target?.querySelector('button[type="submit"]');
    const emailVal = $("signupEmail")?.value?.trim() || "";

    await runGuardedMutation(
      { key: "auth-signup", button: btn, fingerprint: emailVal.toLowerCase(), cooldownMs: 8000 },
      async () => {
        try {
          await signUpWithEmail({
            name: $("signupName")?.value || "",
            phone: $("signupPhone")?.value || "",
            email: emailVal,
            password: $("signupPassword")?.value || ""
          });
          if ($("signupVerifyStatus") && emailVal) {
            $("signupVerifyStatus").textContent = `Account created! Verification email sent to ${emailVal}. Please verify your inbox.`;
          }
          closeModal("authModal");
          showToast("Account created! Please verify your email.", "success");
        } catch (err) {
          setFormError("signupError", err?.message || "Sign up failed.");
        }
      }
    );
  });

  $("logoutBtn")?.addEventListener("click", async () => {
    await runGuardedMutation({ key: "auth-logout", button: $("logoutBtn"), cooldownMs: 3000 }, async () => {
      saveCachedAuth(null, null);
      clearPrivateCachedData();
      teardownSupabaseRealtime();
      state.hasConnectedOnce = false;
      await logoutCurrentUser();
      showToast("Signed out.", "info");
    });
  });

  $("openCreateTaskBtn")?.addEventListener("click", () => {
    if (!state.user) {
      openModal("authModal");
      return;
    }
    setFormError("createTaskError", "");
    $("createTaskForm")?.reset();
    setHidden($("taskRefProof1Preview"), true);
    setHidden($("taskRefProof2Preview"), true);
    if ($("calcRequiredDiamonds")) $("calcRequiredDiamonds").textContent = "0 ♦";
    openModal("createTaskModal");
  });

  const recalcTask = () => {
    const r = Number($("taskRewardInput")?.value || 0);
    const w = Number($("taskWorkersInput")?.value || 0);
    const total = r > 0 && w > 0 ? r * w : 0;
    if ($("calcRequiredDiamonds")) $("calcRequiredDiamonds").textContent = `${total} ♦`;
  };
  $("taskRewardInput")?.addEventListener("input", recalcTask);
  $("taskWorkersInput")?.addEventListener("input", recalcTask);

  $("createTaskForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("createTaskError", "");

    if (!state.user) {
      setFormError("createTaskError", "Sign in first.");
      return;
    }

    const title = String($("taskTitleInput")?.value || "").trim();
    const description = String($("taskDescInput")?.value || "").trim();
    const rewardDiamonds = Number($("taskRewardInput")?.value || 0);
    const maxSlots = Number($("taskWorkersInput")?.value || 0);
    const submitBtn = $("createTaskSubmitBtn");
    const fp = buildPayloadFingerprint([state.user.id, title, description, rewardDiamonds, maxSlots]);
    const idemScope = `task_${state.user.id}_${title.slice(0, 24)}_${rewardDiamonds}_${maxSlots}`;

    await runGuardedMutation({ key: "create-task", button: submitBtn, fingerprint: fp, cooldownMs: 12000 }, async () => {
      try {
        const f1 = $("taskRefProof1Input")?.files?.[0];
        const f2 = $("taskRefProof2Input")?.files?.[0];
        validateImageFile(f1, "Task Reference Screenshot 1");
        validateImageFile(f2, "Task Reference Screenshot 2");

        const [refProof1, refProof2] = await Promise.all([
          compressImageToDataUrl(f1),
          compressImageToDataUrl(f2)
        ]);

        const idempotencyKey = getOrCreateScopedIdempotencyKey(idemScope, "task");
        await createTaskWithEscrow({
          creatorId: state.user.id,
          title,
          description,
          rewardDiamonds,
          maxSlots,
          refProof1,
          refProof2,
          idempotencyKey
        });
        clearScopedIdempotencyKey(idemScope);

        if (!isWalletView()) cacheTimestamps.walletAt = 0;

        closeModal("createTaskModal");
        $("createTaskForm")?.reset();
        setHidden($("taskRefProof1Preview"), true);
        setHidden($("taskRefProof2Preview"), true);
        if ($("calcRequiredDiamonds")) $("calcRequiredDiamonds").textContent = "0 ♦";
        showToast("Task created and diamonds locked in escrow.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        setFormError("createTaskError", err?.message || "Could not create task.");
        throw err;
      }
    }).catch(() => {});
  });

  $("submissionForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("submissionError", "");
    if (!state.user || !state.selectedTask) {
      setFormError("submissionError", "Sign in and select a task first.");
      return;
    }

    const taskId = state.selectedTask.id;
    const workerNote = String($("workerNoteInput")?.value || "").trim();
    const submitBtn = e.target?.querySelector('button[type="submit"]');
    const fp = buildPayloadFingerprint([state.user.id, taskId, workerNote]);
    const idemScope = `sub_${state.user.id}_${taskId}`;

    await runGuardedMutation(
      { key: `submit-proof:${taskId}`, button: submitBtn, fingerprint: fp, cooldownMs: 15000 },
      async () => {
        try {
          const f1 = $("proof1Input")?.files?.[0];
          const f2 = $("proof2Input")?.files?.[0];
          validateImageFile(f1, "Screenshot 1");
          validateImageFile(f2, "Screenshot 2");

          const [proof1, proof2] = await Promise.all([
            compressImageToDataUrl(f1),
            compressImageToDataUrl(f2)
          ]);

          const idempotencyKey = getOrCreateScopedIdempotencyKey(idemScope, "sub");
          await submitTaskProof({
            taskId,
            workerId: state.user.id,
            proof1,
            proof2,
            workerNote,
            idempotencyKey
          });
          clearScopedIdempotencyKey(idemScope);

          closeModal("taskDetailModal");
          showToast("Proof submitted to TaskJobs.", "success");
          await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
        } catch (err) {
          setFormError("submissionError", err?.message || "Failed to submit proof.");
          throw err;
        }
      }
    ).catch(() => {});
  });

  const recalcWithdrawal = () => {
    const gross = Math.max(0, Math.floor(Number($("withdrawAmountInput")?.value || 0)));
    const fee = gross > 0 ? Math.floor((gross * 20 + 50) / 100) : 0;
    const net = Math.max(0, gross - fee);

    if ($("withdrawGrossPreview")) $("withdrawGrossPreview").textContent = `${gross} ♦`;
    if ($("withdrawFeePreview")) $("withdrawFeePreview").textContent = `${fee} ♦`;
    if ($("withdrawNetPreview")) $("withdrawNetPreview").textContent = `${net} ♦`;
  };
  $("withdrawAmountInput")?.addEventListener("input", recalcWithdrawal);

  $("withdrawalForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("withdrawalError", "");

    if (!state.user) {
      setFormError("withdrawalError", "Please sign in first.");
      openModal("authModal");
      return;
    }

    const rawAmount = Number($("withdrawAmountInput")?.value || 0);
    const amount = Math.floor(rawAmount);
    const method = String($("withdrawMethodInput")?.value || "JazzCash").trim();
    const accountHolder = String($("withdrawHolderInput")?.value || "").trim();
    const accountNumber = String($("withdrawNumberInput")?.value || "").trim();

    if (!Number.isFinite(amount) || amount < 10) {
      setFormError("withdrawalError", "Minimum withdrawal amount is 10 diamonds.");
      return;
    }
    if (!accountHolder) {
      setFormError("withdrawalError", "Account holder name is required.");
      return;
    }
    if (!accountNumber) {
      setFormError("withdrawalError", "Account or mobile number is required.");
      return;
    }

    const submitBtn = $("withdrawalSubmitBtn");
    const fp = buildPayloadFingerprint([state.user.id, amount, method, accountNumber, accountHolder]);
    const idemScope = `wd_${state.user.id}_${amount}_${accountNumber}`;

    await runGuardedMutation({ key: "create-withdrawal", button: submitBtn, fingerprint: fp, cooldownMs: 15000 }, async () => {
      try {
        const idempotencyKey = getOrCreateScopedIdempotencyKey(idemScope, "wd");
        await createWithdrawalRequest({
          userId: state.user.id,
          amount,
          method,
          accountNumber,
          accountHolder,
          idempotencyKey
        });
        clearScopedIdempotencyKey(idemScope);

        $("withdrawalForm")?.reset();
        recalcWithdrawal();
        showToast("Withdrawal request submitted.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        setFormError("withdrawalError", err?.message || "Failed to submit withdrawal request.");
        throw err;
      }
    }).catch(() => {});
  });

  const recalcTopup = () => {
    const gross = Math.max(0, Math.floor(Number($("topupAmountInput")?.value || 0)));
    const fee = gross > 0 ? Math.floor((gross * 2 + 50) / 100) : 0;
    const net = Math.max(0, gross - fee);

    if ($("topupGrossPreview")) $("topupGrossPreview").textContent = `${gross} ♦`;
    if ($("topupFeePreview")) $("topupFeePreview").textContent = `${fee} ♦`;
    if ($("topupNetPreview")) $("topupNetPreview").textContent = `${net} ♦`;
  };
  $("topupAmountInput")?.addEventListener("input", recalcTopup);

  $("topupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("topupError", "");

    if (!state.user) {
      setFormError("topupError", "Please sign in first.");
      openModal("authModal");
      return;
    }

    if (state.profile?.is_blocked) {
      setFormError("topupError", "Your account is blocked.");
      return;
    }

    const amount = Number($("topupAmountInput")?.value || 0);
    const channel = String($("topupChannelInput")?.value || "JazzCash").trim();
    const accountHolder = String($("topupHolderInput")?.value || "").trim();
    const reference = String($("topupReferenceInput")?.value || "").trim();
    const submitBtn = e.target?.querySelector('button[type="submit"]');
    const fp = buildPayloadFingerprint([state.user.id, amount, channel, reference]);
    const idemScope = `tp_${state.user.id}_${amount}_${reference}`;

    await runGuardedMutation({ key: "create-topup", button: submitBtn, fingerprint: fp, cooldownMs: 15000 }, async () => {
      try {
        const proofFile = $("topupProofInput")?.files?.[0];
        validateImageFile(proofFile, "Payment Screenshot Proof");
        const proofImage = await compressImageToDataUrl(proofFile);

        const idempotencyKey = getOrCreateScopedIdempotencyKey(idemScope, "tp");
        await createTopupRequest({
          userId: state.user.id,
          amount,
          channel,
          accountHolder,
          reference,
          proofImage,
          idempotencyKey
        });
        clearScopedIdempotencyKey(idemScope);

        $("topupForm")?.reset();
        setHidden($("topupProofPreview"), true);
        recalcTopup();
        showToast("Topup request submitted and saved to topup history.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        setFormError("topupError", err?.message || "Failed to submit topup request.");
        throw err;
      }
    }).catch(() => {});
  });

  $("markAllNotifsReadBtn")?.addEventListener("click", async () => {
    if (!state.user) return;
    const hasUnread = state.notifications.some((n) => !n.is_read);
    if (!hasUnread) {
      showToast("All notifications are already read.", "info");
      return;
    }

    await runGuardedMutation({ key: "mark-notifs-read", button: $("markAllNotifsReadBtn"), cooldownMs: 5000 }, async () => {
      try {
        await markAllNotificationsRead(state.user.id);
        state.notifications = state.notifications.map((n) => ({ ...n, is_read: true }));
        cacheTimestamps.notificationsAt = Date.now();
        syncWalletCache({ broadcast: true });
        renderUI();
        showToast("All notifications marked as read.", "success");
      } catch (err) {
        showToast(err?.message || "Could not update notifications.", "error");
      }
    });
  });

  $("txTypeFilter")?.addEventListener("change", () => {
    renderWalletTables();
  });

  $("taskSearchInput")?.addEventListener("input", () => {
    applySearchFilter();
    renderTasks();
  });

  $("refreshTasksBtn")?.addEventListener("click", () => refreshAll({ force: true, reason: "manual" }));
  $("refreshWalletBtn")?.addEventListener("click", () => refreshAll({ force: true, reason: "manual" }));
  $("notifBellBtn")?.addEventListener("click", () => openModal("notificationsModal"));
}

async function init() {
  bindEvents();

  const hashStr = String(window.location.hash || "");
  const searchStr = String(window.location.search || "");
  const isRecoveryUrl = hashStr.includes("type=recovery") || searchStr.includes("type=recovery");

  if (hashStr.includes("error_description=")) {
    const params = new URLSearchParams(hashStr.replace(/^#/, ""));
    const desc = params.get("error_description") || "Reset link expired or invalid.";
    showToast(decodeURIComponent(desc), "error");
  } else if (isRecoveryUrl) {
    setHidden($("resetPasswordModal"), false);
  }

  const cachedAuth = loadCachedAuth();
  if (cachedAuth?.user) {
    state.user = cachedAuth.user;
    state.profile = cachedAuth.profile || null;
  }

  const cachedData = loadCachedData(state.user?.id || "");
  if (cachedData) {
    state.tasks = Array.isArray(cachedData.tasks) ? cachedData.tasks : [];
    applySearchFilter();
    state.posterNames = cachedData.posterNames || {};
    if (cachedData.timestamps) {
      cacheTimestamps.tasksAt = Number(cachedData.timestamps.tasksAt || 0);
      if (cachedData.sameUser) {
        cacheTimestamps.walletAt = Number(cachedData.timestamps.walletAt || 0);
        cacheTimestamps.myTasksAt = Number(cachedData.timestamps.myTasksAt || 0);
        cacheTimestamps.notificationsAt = Number(cachedData.timestamps.notificationsAt || 0);
      }
    }
    if (cachedData.sameUser) {
      state.postedTasks = Array.isArray(cachedData.postedTasks) ? cachedData.postedTasks : [];
      state.incomingSubmissions = Array.isArray(cachedData.incomingSubmissions) ? cachedData.incomingSubmissions : [];
      state.mySubmissions = Array.isArray(cachedData.mySubmissions) ? cachedData.mySubmissions : [];
      state.transactions = Array.isArray(cachedData.transactions) ? cachedData.transactions : [];
      state.withdrawals = Array.isArray(cachedData.withdrawals) ? cachedData.withdrawals : [];
      state.topups = Array.isArray(cachedData.topups) ? cachedData.topups : [];
      state.notifications = Array.isArray(cachedData.notifications) ? cachedData.notifications : [];
    }
  }

  renderTasks();
  renderUI();
  renderWalletTables();
  renderNotifications();

  if (!isSupabaseConfigured) {
    showToast("Paste SUPABASE_URL and SUPABASE_ANON_KEY in js/supabase-client.js first.", "info");
  }

  initRealtimeSync();

  let authHandledOnce = false;
  observeAuthState(async (user, event) => {
    if (event === "PASSWORD_RECOVERY") {
      setHidden($("resetPasswordModal"), false);
    }

    const prevId = state.user?.id ? String(state.user.id) : "";
    const nextId = user?.id ? String(user.id) : "";

    if (!user) {
      if (event === "SIGNED_OUT" || (!cachedAuth?.user && prevId)) {
        state.user = null;
        state.profile = null;
        saveCachedAuth(null, null);
        clearPrivateCachedData();
        teardownSupabaseRealtime();
        state.hasConnectedOnce = false;
        renderUI();
        renderWalletTables();
      } else if (!authHandledOnce) {
        await refreshAll({ force: false, silent: Boolean(cachedData), reason: "init-guest" });
      }
      authHandledOnce = true;
      return;
    }

    state.user = user;
    const isDifferentUser = Boolean(prevId && prevId !== nextId);
    const isNewSignIn = event === "SIGNED_IN" && isDifferentUser;

    if (isDifferentUser) {
      clearPrivateCachedData();
    }

    setupSupabaseRealtimeIfAvailable();

    if (!authHandledOnce || isDifferentUser || !state.hasConnectedOnce) {
      authHandledOnce = true;
      await refreshAll({
        force: isDifferentUser || isNewSignIn,
        bypassCooldown: true,
        silent: Boolean(cachedData?.sameUser) && !isDifferentUser,
        reason: "auth"
      });
    }
  });
}

init();