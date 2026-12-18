import * as supabaseModule from "./supabase-client.js";
import {
  isSupabaseConfigured, observeAuthState, signUpWithEmail, resendVerificationEmail,
  sendPasswordResetEmail, updateUserPassword, loginWithEmail, logoutCurrentUser,
  fetchUserProfile, listTasks, fetchTaskReferenceProofs, fetchMyPostedTasks,
  createTaskWithEscrow, submitTaskProof, resubmitTaskProof, leaveOrCancelSubmission,
  fetchMySubmissions, fetchTransactions, fetchWithdrawals, fetchTopups,
  deleteMyTopups, deleteMyTransactions, deleteMyWithdrawals,
  createWithdrawalRequest, createTopupRequest, fetchNotifications,
  markAllNotificationsRead, fetchUsersByIds
} from "./supabase-client.js";
import {
  fetchSubmissionsForTasks, approveTaskSubmission, rejectTaskSubmission,
  disputeTaskSubmission, cancelTaskAndRefund,
  getOrCreateScopedIdempotencyKey, clearScopedIdempotencyKey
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

const cacheTimestamps = { tasksAt: 0, walletAt: 0, myTasksAt: 0, notificationsAt: 0 };

const getCurrentView = () => document.body.dataset.view || document.body.dataset.page || "home";
const isWalletView = () => getCurrentView() === "wallet";

// 1. PERSISTENT CROSS-TAB CACHING
function loadCachedAuth() {
  try {
    const raw = localStorage.getItem(AUTH_CACHE_KEY) || sessionStorage.getItem(AUTH_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function saveCachedAuth(user, profile) {
  try {
    if (!user) {
      localStorage.removeItem(AUTH_CACHE_KEY);
      sessionStorage.removeItem(AUTH_CACHE_KEY);
      return;
    }
    localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify({
      user: { id: user.id, email: user.email || "", user_metadata: user.user_metadata || {} },
      profile: profile || null,
      savedAt: Date.now()
    }));
  } catch {}
}

function stripHeavyProofs(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    if (!item || typeof item !== "object") return item;
    const copy = { ...item };
    ["proof_1", "proof1", "proof_2", "proof2", "proof_image", "ref_proof_1", "refProof1", "ref_proof_2", "refProof2"].forEach((k) => {
      if (typeof copy[k] === "string" && copy[k].startsWith("data:") && copy[k].length > 35000) copy[k] = "";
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
    return { ...parsed, sameUser };
  } catch { return null; }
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
      localStorage.setItem(DATA_CACHE_KEY, JSON.stringify({
        ...fullPayload,
        tasks: stripHeavyProofs(fullPayload.tasks),
        postedTasks: stripHeavyProofs(fullPayload.postedTasks),
        incomingSubmissions: stripHeavyProofs(fullPayload.incomingSubmissions),
        mySubmissions: stripHeavyProofs(fullPayload.mySubmissions),
        topups: stripHeavyProofs(fullPayload.topups)
      }));
    } catch {}
  }
}

function clearPrivateCachedData() {
  cacheTimestamps.walletAt = 0;
  cacheTimestamps.myTasksAt = 0;
  cacheTimestamps.notificationsAt = 0;
  saveCachedData({
    tasks: state.tasks, posterNames: state.posterNames, postedTasks: [],
    incomingSubmissions: [], mySubmissions: [], transactions: [], withdrawals: [], topups: [], notifications: []
  });
}

const isCacheFresh = (ts, ttl) => Boolean(ts && Date.now() - ts < ttl);

function syncWalletCache({ broadcast = false } = {}) {
  const payload = {
    tasks: state.tasks, posterNames: state.posterNames, postedTasks: state.postedTasks,
    incomingSubmissions: state.incomingSubmissions, mySubmissions: state.mySubmissions,
    transactions: state.transactions, withdrawals: state.withdrawals, topups: state.topups, notifications: state.notifications
  };
  saveCachedData(payload);
  if (broadcast) {
    broadcastSyncEvent("STATE_SYNC", { userId: state.user?.id || "", profile: state.profile, timestamps: { ...cacheTimestamps }, payload });
  }
}

function getClearedMap() {
  try {
    const raw = localStorage.getItem(CLEARED_IDS_KEY);
    const p = raw ? JSON.parse(raw) : {};
    return {
      tx: Array.isArray(p.tx) ? p.tx.map(String) : [],
      wd: Array.isArray(p.wd) ? p.wd.map(String) : [],
      tp: Array.isArray(p.tp) ? p.tp.map(String) : [],
      sub: Array.isArray(p.sub) ? p.sub.map(String) : [],
      inactiveTasks: Array.isArray(p.inactiveTasks) ? p.inactiveTasks.map(String) : []
    };
  } catch { return { tx: [], wd: [], tp: [], sub: [], inactiveTasks: [] }; }
}

function addClearedIds(bucket, ids = []) {
  const current = getClearedMap();
  current[bucket] = Array.from(new Set([...(current[bucket] || []), ...ids.map(String)]));
  try { localStorage.setItem(CLEARED_IDS_KEY, JSON.stringify(current)); } catch {}
}

// 2. DEDUPLICATION & DOUBLE-REQUEST / DOUBLE-SUBMIT GUARD
function dedupeRead(key, asyncFn) {
  if (inflightReads.has(key)) return inflightReads.get(key);
  const promise = Promise.resolve().then(asyncFn).finally(() => inflightReads.delete(key));
  inflightReads.set(key, promise);
  return promise;
}

function buildPayloadFingerprint(parts) {
  try { return JSON.stringify(parts); } catch { return String(parts); }
}

async function runGuardedMutation({ key, button = null, fingerprint = "", cooldownMs = 8000, silentDuplicate = false }, asyncFn) {
  if (activeMutations.has(key)) {
    if (!silentDuplicate) showToast("Request already in progress, please wait...", "info");
    return { skipped: true, reason: "in-flight" };
  }
  const fpKey = fingerprint ? `${key}::${fingerprint}` : "";
  if (fpKey) {
    const prevAt = recentMutationFingerprints.get(fpKey);
    if (prevAt && Date.now() - prevAt < cooldownMs) {
      if (!silentDuplicate) showToast("Duplicate submission blocked. Please wait a moment.", "info");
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
    if (button && !prevDisabled) button.disabled = false;
  }
}

async function fetchUsersByIdsCached(ids = []) {
  const now = Date.now();
  const uniqueIds = Array.from(new Set((ids || []).map((id) => String(id || "").trim()).filter(Boolean)));
  const missingIds = uniqueIds.filter((id) => !state.posterNames?.[id] || now - (userNameCacheMeta.get(id) || 0) >= CACHE_TTL.users);
  if (!missingIds.length) return {};

  return dedupeRead(`users:${missingIds.slice().sort().join(",")}`, async () => {
    const fetched = await fetchUsersByIds(missingIds).catch(() => ({}));
    const fetchedAt = Date.now();
    missingIds.forEach((id) => { if (fetched?.[id]) userNameCacheMeta.set(id, fetchedAt); });
    if (fetched && Object.keys(fetched).length) state.posterNames = { ...(state.posterNames || {}), ...fetched };
    return fetched || {};
  });
}

// 3. IMAGE COMPRESSION FUNCTION
let cachedWebpSupport = null;
function supportsWebpCanvas() {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  try { cachedWebpSupport = document.createElement("canvas").toDataURL("image/webp").startsWith("data:image/webp"); }
  catch { cachedWebpSupport = false; }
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
    img.onload = () => { URL.revokeObjectURL(objectUrl); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(objectUrl); reject(new Error("Could not decode image file.")); };
    img.src = objectUrl;
  });
}

const getFileCacheKey = (file) => `${file.name}:${file.size}:${file.lastModified}:${file.type}`;

async function compressImageToDataUrl(file, { maxDimension = 1080, initialQuality = 0.72, minQuality = 0.44, maxTargetBytes = 120 * 1024 } = {}) {
  validateImageFile(file, "Screenshot");
  const cacheKey = getFileCacheKey(file);
  if (compressedImageCache.has(cacheKey)) return compressedImageCache.get(cacheKey);

  const rawDataUrlPromise = fileToDataUrl(file);
  try {
    const img = await loadImageFromFile(file);
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;
    if (!origW || !origH) {
      const fb = await rawDataUrlPromise;
      compressedImageCache.set(cacheKey, fb);
      return fb;
    }
    const scale = Math.min(1, maxDimension / Math.max(origW, origH));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(origW * scale));
    canvas.height = Math.max(1, Math.round(origH * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      const fb = await rawDataUrlPromise;
      compressedImageCache.set(cacheKey, fb);
      return fb;
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const mime = supportsWebpCanvas() ? "image/webp" : "image/jpeg";
    let quality = initialQuality;
    let output = canvas.toDataURL(mime, quality);
    while (output.length * 0.75 > maxTargetBytes && quality > minQuality) {
      quality = Math.max(minQuality, Number((quality - 0.1).toFixed(2)));
      output = canvas.toDataURL(mime, quality);
    }
    const rawUrl = await rawDataUrlPromise;
    const finalUrl = output && output.length < rawUrl.length ? output : rawUrl;
    if (compressedImageCache.size > 15) compressedImageCache.delete(compressedImageCache.keys().next().value);
    compressedImageCache.set(cacheKey, finalUrl);
    return finalUrl;
  } catch {
    const fb = await rawDataUrlPromise;
    compressedImageCache.set(cacheKey, fb);
    return fb;
  }
}

function validateImageFile(file, label) {
  if (!file || !(file instanceof File) || file.size === 0) throw new Error(`${label} is required.`);
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error(`${label} must be PNG, JPEG, or WEBP.`);
  if (file.size > 8 * 1024 * 1024) throw new Error(`${label} must be 8 MB or smaller.`);
}

function bindImagePreview(inputId, previewId) {
  const input = $(inputId);
  const preview = $(previewId);
  if (!input || !preview) return;
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) { preview.src = ""; setHidden(preview, true); return; }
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

// 4. UNIFIED REAL-TIME SYNC MANAGER
let syncChannel = null;
let realtimePollTimer = null;
let realtimeDebounceTimer = null;
let activeSupabaseChannel = null;
let realtimeActiveUserId = "";

function broadcastSyncEvent(type, data) {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    if (!syncChannel) syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    syncChannel.postMessage({ type, data, sentAt: Date.now() });
  } catch {}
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
      if (typeof sb.removeChannel === "function") sb.removeChannel(activeSupabaseChannel);
      else if (typeof activeSupabaseChannel.unsubscribe === "function") activeSupabaseChannel.unsubscribe();
    } catch {}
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
    const channel = sb.channel(uid ? `taskjobs-spa-rt-${uid}` : "taskjobs-spa-rt-public");
    channel.on("postgres_changes", { event: "*", schema: "public", table: "tasks" }, () => {
      cacheTimestamps.tasksAt = 0;
      scheduleDebouncedRealtimeRefresh(2000);
    });
    if (uid) {
      channel.on("postgres_changes", { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${uid}` }, () => {
        cacheTimestamps.notificationsAt = 0;
        scheduleDebouncedRealtimeRefresh(1500);
      });
      channel.on("postgres_changes", { event: "*", schema: "public", table: "task_submissions" }, () => {
        cacheTimestamps.myTasksAt = 0;
        scheduleDebouncedRealtimeRefresh(2000);
      });
      channel.on("postgres_changes", { event: "*", schema: "public", table: "topups", filter: `user_id=eq.${uid}` }, () => {
        cacheTimestamps.walletAt = 0; cacheTimestamps.notificationsAt = 0;
        scheduleDebouncedRealtimeRefresh(1500);
      });
      channel.on("postgres_changes", { event: "*", schema: "public", table: "withdrawals", filter: `user_id=eq.${uid}` }, () => {
        cacheTimestamps.walletAt = 0; cacheTimestamps.notificationsAt = 0;
        scheduleDebouncedRealtimeRefresh(1500);
      });
    }
    channel.subscribe();
    activeSupabaseChannel = channel;
    realtimeActiveUserId = uid;
    return true;
  } catch { return false; }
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
        if (String(userId || "") !== currentUid || !payload) return;

        state.tasks = Array.isArray(payload.tasks) ? payload.tasks : state.tasks;
        applySearchFilter();
        state.posterNames = { ...(state.posterNames || {}), ...(payload.posterNames || {}) };
        if (currentUid) {
          state.profile = profile || state.profile;
          state.postedTasks = Array.isArray(payload.postedTasks) ? payload.postedTasks : state.postedTasks;
          state.incomingSubmissions = Array.isArray(payload.incomingSubmissions) ? payload.incomingSubmissions : state.incomingSubmissions;
          state.mySubmissions = Array.isArray(payload.mySubmissions) ? payload.mySubmissions : state.mySubmissions;
          state.transactions = Array.isArray(payload.transactions) ? payload.transactions : state.transactions;
          state.withdrawals = Array.isArray(payload.withdrawals) ? payload.withdrawals : state.withdrawals;
          state.topups = Array.isArray(payload.topups) ? payload.topups : state.topups;
          state.notifications = Array.isArray(payload.notifications) ? payload.notifications : state.notifications;
        }
        if (timestamps) Object.assign(cacheTimestamps, timestamps);
        renderTasks(); renderUI(); renderWalletTables(); renderNotifications();
      });
    } catch {}
  }

  const hasNativeRealtime = setupSupabaseRealtimeIfAvailable();
  if (!realtimePollTimer) {
    realtimePollTimer = setInterval(() => {
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      const ttl = hasNativeRealtime ? 4 * 60 * 1000 : CACHE_TTL.realtimePollInterval;
      if (!isCacheFresh(cacheTimestamps.tasksAt, ttl)) refreshAll({ force: false, silent: true, reason: "realtime-poll" });
    }, 45 * 1000);
  }

  if (!initRealtimeSync._listenersBound) {
    initRealtimeSync._listenersBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && navigator.onLine) refreshAll({ force: false, silent: true, reason: "visibility" });
    });
    window.addEventListener("online", () => {
      if (document.visibilityState === "visible") refreshAll({ force: false, silent: true, reason: "online" });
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

// 5. STATE & UI HELPERS
const state = {
  user: null, profile: null, tasks: [], filteredTasks: [], posterNames: {},
  selectedTask: null, selectedRejectedSubmission: null, postedTasks: [],
  incomingSubmissions: [], mySubmissions: [], transactions: [], withdrawals: [],
  topups: [], notifications: [], activeMyTab: "posted", isConnecting: false, hasConnectedOnce: false
};

const $ = (id) => document.getElementById(id);
const setHidden = (el, hidden) => { if (el) el.classList.toggle("is-hidden", Boolean(hidden)); };

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function linkifyText(val, { lightBg = false, preserveNewlines = false } = {}) {
  const text = String(val ?? "");
  if (!text) return "";
  const urlRegex = /((?:https?:\/\/|www\.)[^\s<>"']+)/gi;
  const linkColor = lightBg ? "#0284c7" : "#facc15";
  let result = "", lastIndex = 0, match;

  while ((match = urlRegex.exec(text)) !== null) {
    if (match.index > lastIndex) result += escapeHtml(text.slice(lastIndex, match.index));
    let url = match[0], trailing = "";
    while (/[.,!?;:)\]]$/.test(url)) {
      if (url.endsWith(")") && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length) break;
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    result += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="color:${linkColor};text-decoration:underline;word-break:break-all;font-weight:600;">${escapeHtml(url)}</a>${escapeHtml(trailing)}`;
    lastIndex = urlRegex.lastIndex;
  }
  if (lastIndex < text.length) result += escapeHtml(text.slice(lastIndex));
  return preserveNewlines ? result.replace(/\r?\n/g, "<br>") : result;
}

function showToast(message, type = "info") {
  const box = $("toastContainer");
  if (!box) return;
  const el = document.createElement("div");
  el.className = `toast anim-slide-up ${type === "success" ? "toast--success" : type === "error" ? "toast--error" : ""}`;
  el.textContent = String(message || "");
  box.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function setServerStatusBanner(active, text = "Syncing with TaskJobs...") {
  const id = "serverConnectionBanner";
  let banner = $(id);
  if (!active) { if (banner) banner.remove(); return; }
  if (!banner) {
    banner = document.createElement("div");
    banner.id = id;
    banner.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:9999;background:#0f172a;color:#f8fafc;padding:7px 14px;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:8px;box-shadow:0 2px 8px rgba(0,0,0,0.2);";
    document.body.prepend(banner);
  }
  banner.innerHTML = `<span style="display:inline-block;width:9px;height:9px;border-radius:999px;background:#38bdf8;"></span><span>${escapeHtml(text)}</span>`;
}

const openModal = (id) => setHidden($(id), false);
const closeModal = (id) => setHidden($(id), true);

function openImageZoom(src, title = "Screenshot Preview") {
  if (!src) return;
  const zoomModal = $("imagePreviewModal");
  if ($("fullSizePreviewImg")) $("fullSizePreviewImg").src = src;
  if ($("imagePreviewTitle")) $("imagePreviewTitle").textContent = title;
  if (zoomModal) { zoomModal.style.position = "fixed"; zoomModal.style.zIndex = "10005"; }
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
  state.filteredTasks = !q ? [...state.tasks] : state.tasks.filter((t) =>
    String(t.title || "").toLowerCase().includes(q) || String(t.description || "").toLowerCase().includes(q)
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
      try { await onClick(); } catch (err) { showToast(err?.message || "Action failed.", "error"); }
    });
  });
  anchor.insertAdjacentElement(placement, btn);
}

function ensurePasswordRecoveryModal() {
  if ($("resetPasswordModal")) return;
  const modal = document.createElement("div");
  modal.id = "resetPasswordModal";
  modal.className = "is-hidden";
  modal.style.cssText = "position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;padding:16px;";
  modal.innerHTML = `<div style="width:100%;max-width:400px;background:#fff;border-radius:14px;padding:20px;box-shadow:0 20px 40px rgba(0,0,0,0.25);display:grid;gap:12px;">
    <div style="display:flex;align-items:center;justify-content:space-between;">
      <h3 style="margin:0;font-size:18px;color:#0f172a;">Set New Password</h3>
      <button type="button" id="closeResetPasswordModalBtn" style="background:#f1f5f9;border:none;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:700;">✕</button>
    </div>
    <p style="margin:0;font-size:13px;color:#475569;">Enter your new password (at least 6 characters) to complete account recovery.</p>
    <form id="newPasswordForm" style="display:grid;gap:10px;">
      <input type="password" id="newPasswordInput" placeholder="New password (min 6 characters)" required style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;" />
      <input type="password" id="confirmNewPasswordInput" placeholder="Confirm new password" required style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;" />
      <div id="resetPasswordError" class="is-hidden" style="color:#dc2626;font-size:12px;font-weight:600;"></div>
      <button type="submit" id="saveNewPasswordBtn" class="btn btn--primary anim-pop">Update Password</button>
    </form>
  </div>`;
  document.body.appendChild(modal);

  $("closeResetPasswordModalBtn")?.addEventListener("click", () => setHidden($("resetPasswordModal"), true));
  $("newPasswordForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pass1 = String($("newPasswordInput")?.value || ""), pass2 = String($("confirmNewPasswordInput")?.value || "");
    setFormError("resetPasswordError", "");
    if (pass1.length < 6) return setFormError("resetPasswordError", "Password must be at least 6 characters.");
    if (pass1 !== pass2) return setFormError("resetPasswordError", "Passwords do not match.");

    await runGuardedMutation({ key: "update-password", button: $("saveNewPasswordBtn") }, async () => {
      try {
        await updateUserPassword(pass1);
        setHidden($("resetPasswordModal"), true);
        $("newPasswordForm")?.reset();
        if (window.location.hash.includes("type=recovery") || window.location.hash.includes("access_token")) {
          history.replaceState(null, "", window.location.pathname + window.location.search);
        }
        showToast("Password updated successfully!", "success");
      } catch (err) { setFormError("resetPasswordError", err?.message || "Could not update password."); }
    });
  });
}

function ensureRejectedSubmissionModal() {
  if ($("rejectedSubmissionModal")) return;
  const modal = document.createElement("div");
  modal.id = "rejectedSubmissionModal";
  modal.className = "is-hidden";
  modal.style.cssText = "position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;";
  modal.innerHTML = `<div style="width:100%;max-width:480px;background:#fff;border-radius:14px;padding:20px;box-shadow:0 20px 40px rgba(0,0,0,0.25);display:grid;gap:12px;max-height:90vh;overflow-y:auto;">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <h3 style="margin:0;font-size:18px;color:#0f172a;">Rejected Submission Details</h3>
      <button type="button" id="closeRejectedSubModalBtn" style="background:#f1f5f9;border:none;border-radius:8px;width:30px;height:30px;cursor:pointer;font-weight:700;">✕</button>
    </div>
    <div id="rejectedSubSummary" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:10px;font-size:13px;display:grid;gap:6px;color:#0f172a;"></div>
    <form id="resubmitRejectedProofForm" style="display:grid;gap:10px;border-top:1px solid #e2e8f0;padding-top:10px;">
      <div style="font-size:13px;font-weight:700;color:#0f172a;">Option 1: Resubmit New Proof</div>
      <label style="font-size:12px;color:#334155;">New Screenshot 1 (PNG/JPG/WEBP, auto-compressed)
        <input type="file" id="resubmitProof1Input" accept="image/png,image/jpeg,image/webp" style="display:block;margin-top:4px;width:100%;" />
        <img id="resubmitProof1Preview" alt="New Proof 1" class="is-hidden" style="margin-top:6px;width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;" />
      </label>
      <label style="font-size:12px;color:#334155;">New Screenshot 2 (PNG/JPG/WEBP, auto-compressed)
        <input type="file" id="resubmitProof2Input" accept="image/png,image/jpeg,image/webp" style="display:block;margin-top:4px;width:100%;" />
        <img id="resubmitProof2Preview" alt="New Proof 2" class="is-hidden" style="margin-top:6px;width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;" />
      </label>
      <label style="font-size:12px;color:#334155;">Updated Worker Note
        <textarea id="resubmitNoteInput" rows="2" placeholder="Explain updated proof..." style="display:block;margin-top:4px;width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;"></textarea>
      </label>
      <div id="rejectedSubModalError" class="is-hidden" style="color:#dc2626;font-size:12px;font-weight:600;"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;margin-top:4px;">
        <button type="submit" id="resubmitProofBtn" class="btn btn--primary btn--sm anim-pop">Resubmit Proof</button>
        <button type="button" id="confirmOpenDisputeBtn" class="btn btn--danger btn--sm anim-pop">Option 2: Open Dispute to Admin</button>
        <button type="button" id="leaveRejectedTaskBtn" class="btn btn--secondary btn--sm anim-pop">Option 3: Leave / Cancel Task</button>
      </div>
    </form>
  </div>`;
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
    await runGuardedMutation({ key: `sub-worker-action:${sub.id}`, button: $("resubmitProofBtn") }, async () => {
      try {
        const f1 = $("resubmitProof1Input")?.files?.[0], f2 = $("resubmitProof2Input")?.files?.[0];
        validateImageFile(f1, "New Screenshot 1"); validateImageFile(f2, "New Screenshot 2");
        const [proof1, proof2] = await Promise.all([compressImageToDataUrl(f1), compressImageToDataUrl(f2)]);
        await resubmitTaskProof({ submissionId: sub.id, workerId: state.user.id, proof1, proof2, workerNote: String($("resubmitNoteInput")?.value || "").trim() });
        state.selectedRejectedSubmission = null;
        setHidden($("rejectedSubmissionModal"), true);
        showToast("Updated proof resubmitted for poster review.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) { setFormError("rejectedSubModalError", err?.message || "Could not resubmit proof."); }
    });
  });

  $("confirmOpenDisputeBtn")?.addEventListener("click", async () => {
    const sub = state.selectedRejectedSubmission;
    if (!sub || !state.user) return;
    setFormError("rejectedSubModalError", "");
    await runGuardedMutation({ key: `sub-worker-action:${sub.id}`, button: $("confirmOpenDisputeBtn") }, async () => {
      try {
        await disputeTaskSubmission({ submissionId: sub.id, workerId: state.user.id });
        state.selectedRejectedSubmission = null;
        setHidden($("rejectedSubmissionModal"), true);
        showToast("Dispute opened and sent to admin.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) {
        const msg = err?.message || "Could not open dispute.";
        setFormError("rejectedSubModalError", msg.includes("task_submissions_status_check")
          ? "Run the SQL fix in Supabase SQL Editor to allow 'disputed' status on task_submissions." : msg);
      }
    });
  });

  $("leaveRejectedTaskBtn")?.addEventListener("click", async () => {
    const sub = state.selectedRejectedSubmission;
    if (!sub || !state.user) return;
    setFormError("rejectedSubModalError", "");
    await runGuardedMutation({ key: `sub-worker-action:${sub.id}`, button: $("leaveRejectedTaskBtn") }, async () => {
      try {
        await leaveOrCancelSubmission({ submissionId: sub.id, workerId: state.user.id });
        state.mySubmissions = state.mySubmissions.filter((item) => String(item.id) !== String(sub.id));
        state.selectedRejectedSubmission = null;
        setHidden($("rejectedSubmissionModal"), true);
        showToast("You left / cancelled this task submission.", "info");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) { setFormError("rejectedSubModalError", err?.message || "Could not leave task."); }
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
  if ($("resubmitNoteInput")) $("resubmitNoteInput").value = sub.worker_note || sub.workerNote || "";

  const prev1 = sub.proof_1 || sub.proof1 || "", prev2 = sub.proof_2 || sub.proof2 || "";
  if ($("rejectedSubSummary")) {
    $("rejectedSubSummary").innerHTML = `
      <div><strong>Task ID:</strong> <code>${escapeHtml(String(sub.task_id || sub.taskId || "—"))}</code></div>
      <div><strong>Status:</strong> <span class="pill">${escapeHtml(sub.status || "rejected")}</span></div>
      <div><strong>Rejection Reason:</strong> ${escapeHtml(sub.rejection_reason || "Proof did not meet task instructions")}</div>
      <div><strong>Previous Note:</strong> ${linkifyText(sub.worker_note || sub.workerNote || "—", { lightBg: true })}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
        ${prev1 ? `<img src="${escapeHtml(prev1)}" alt="Previous Proof 1" loading="lazy" class="js-old-proof-zoom" data-zoom-title="Previous Screenshot 1" style="width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;cursor:zoom-in;" />` : ""}
        ${prev2 ? `<img src="${escapeHtml(prev2)}" alt="Previous Proof 2" loading="lazy" class="js-old-proof-zoom" data-zoom-title="Previous Screenshot 2" style="width:84px;height:84px;object-fit:cover;border-radius:6px;border:1px solid #cbd5e1;cursor:zoom-in;" />` : ""}
      </div>`;
    $("rejectedSubSummary").querySelectorAll(".js-old-proof-zoom").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        if (img.src) openImageZoom(img.src, img.getAttribute("data-zoom-title") || "Previous Proof Screenshot");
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
        <button type="button" id="forgotPasswordBtn" style="background:none;border:none;color:#0284c7;font-size:13px;font-weight:600;cursor:pointer;padding:0;text-decoration:underline;">Forgot Password?</button>
      </div>
      <div id="forgotPasswordPanel" class="is-hidden" style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:10px;display:grid;gap:8px;">
        <div style="font-size:12px;color:#334155;">Enter your email to receive a password reset link.</div>
        <input type="email" id="resetEmailInput" placeholder="Enter email for password reset" style="width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;" />
        <button type="button" id="sendResetLinkBtn" class="btn btn--secondary btn--sm anim-pop">Send Reset Link</button>
      </div>`;
    loginForm.appendChild(row);

    $("forgotPasswordBtn")?.addEventListener("click", () => {
      const panel = $("forgotPasswordPanel"), resetInput = $("resetEmailInput"), loginEmail = $("loginEmail")?.value || "";
      if (resetInput && loginEmail && !resetInput.value) resetInput.value = loginEmail;
      setHidden(panel, !panel?.classList.contains("is-hidden"));
    });

    $("sendResetLinkBtn")?.addEventListener("click", async () => {
      const targetEmail = $("resetEmailInput")?.value?.trim() || $("loginEmail")?.value?.trim() || "";
      if (!targetEmail) return setFormError("loginError", "Please enter your email to reset password.");
      await runGuardedMutation({ key: "send-reset-link", button: $("sendResetLinkBtn"), fingerprint: targetEmail.toLowerCase(), cooldownMs: 15000 }, async () => {
        setFormError("loginError", "");
        try {
          await sendPasswordResetEmail(targetEmail);
          showToast(`Password reset link sent to ${targetEmail}.`, "success");
          setHidden($("forgotPasswordPanel"), true);
        } catch (err) { setFormError("loginError", err?.message || "Could not send reset email."); }
      });
    });
  }

  const signupForm = $("signupForm");
  if (signupForm && !$("verifyEmailRow")) {
    const verifyRow = document.createElement("div");
    verifyRow.id = "verifyEmailRow";
    verifyRow.style.cssText = "margin-top:10px;background:#f0fdf4;border:1px solid #86efac;border-radius:10px;padding:10px;display:grid;gap:8px;";
    verifyRow.innerHTML = `
      <div id="signupVerifyStatus" style="font-size:12px;color:#166534;font-weight:500;">After signing up, verify your email via the confirmation link sent to your inbox.</div>
      <button type="button" id="resendVerifyEmailBtn" class="btn btn--secondary btn--sm anim-pop">Verify / Resend Verification Email</button>`;
    signupForm.appendChild(verifyRow);

    $("resendVerifyEmailBtn")?.addEventListener("click", async () => {
      const targetEmail = $("signupEmail")?.value?.trim() || "";
      if (!targetEmail) return setFormError("signupError", "Please enter your email address first.");
      await runGuardedMutation({ key: "resend-verify", button: $("resendVerifyEmailBtn"), fingerprint: targetEmail.toLowerCase(), cooldownMs: 15000 }, async () => {
        setFormError("signupError", "");
        try {
          await resendVerificationEmail(targetEmail);
          if ($("signupVerifyStatus")) $("signupVerifyStatus").textContent = `Verification email sent to ${targetEmail}. Please check your inbox & spam folder.`;
          showToast(`Verification email sent to ${targetEmail}.`, "success");
        } catch (err) { setFormError("signupError", err?.message || "Could not send verification email."); }
      });
    });
  }
}

function attachPasswordToggle(inputEl) {
  if (!inputEl || !inputEl.parentElement || inputEl.dataset.pwToggleAttached === "true") return;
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
  toggleBtn.style.cssText = "position:absolute;right:10px;top:50%;transform:translateY(-50%);background:none;border:none;color:#0284c7;font-size:12px;font-weight:700;cursor:pointer;padding:2px 4px;line-height:1;";
  toggleBtn.addEventListener("click", () => {
    const isHidden = inputEl.type === "password";
    inputEl.type = isHidden ? "text" : "password";
    toggleBtn.textContent = isHidden ? "Hide" : "Show";
  });
  wrapper.appendChild(toggleBtn);
}

function ensurePasswordVisibilityToggles() {
  ["loginPassword", "signupPassword", "newPasswordInput", "confirmNewPasswordInput"].forEach((id) => {
    if ($(id)) attachPasswordToggle($(id));
  });
  document.querySelectorAll('input[type="password"]').forEach(attachPasswordToggle);
}

const getResolvedDisplayName = (p) => p?.name || state.user?.user_metadata?.name || state.user?.email || "User";

function applyVerifiedAndBottomNavStyles(signedIn, p) {
  const verifiedBadgeHtml = signedIn
    ? ` <span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;background:#dcfce7;color:#15803d;border:1px solid #86efac;vertical-align:middle;">✓ Verified</span>`
    : "";

  if ($("profileName")) {
    $("profileName").innerHTML = `${escapeHtml(p?.name || state.user?.user_metadata?.name || "—")}${verifiedBadgeHtml}`;
  }
  const headerName = $("headerUserName");
  if (headerName && signedIn) {
    headerName.innerHTML = `${escapeHtml(getResolvedDisplayName(p))} <span style="display:inline-block;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;background:#22c55e;color:#fff;margin-left:4px;">✓ Verified</span>`;
  }
}

function renderTaskReferenceScreenshots(task) {
  const ref1 = task?.ref_proof_1 || task?.refProof1 || task?.reference_1 || task?.ref_1 || task?.proof_1 || (Array.isArray(task?.reference_screenshots) ? task.reference_screenshots[0] : "") || "";
  const ref2 = task?.ref_proof_2 || task?.refProof2 || task?.reference_2 || task?.ref_2 || task?.proof_2 || (Array.isArray(task?.reference_screenshots) ? task.reference_screenshots[1] : "") || "";
  const refWrap = $("detailRefImagesWrap"), img1 = $("detailRefImage1"), img2 = $("detailRefImage2");
  if (!refWrap || !img1 || !img2) return;
  if (ref1 || ref2) {
    setHidden(refWrap, false);
    img1.src = ref1; img2.src = ref2;
    img1.style.display = ref1 ? "inline-block" : "none";
    img2.style.display = ref2 ? "inline-block" : "none";
    setHidden(img1, !ref1); setHidden(img2, !ref2);
  } else {
    setHidden(refWrap, true);
    img1.src = ""; img2.src = "";
  }
}

function renderMyTasksSection() {
  const signedIn = Boolean(state.user);
  const guestEl = $("myTasksGuestState"), postedPanel = $("postedTasksPanel"), subPanel = $("mySubmissionsPanel");
  if (!guestEl || !postedPanel || !subPanel) return;
  if (!signedIn) { setHidden(guestEl, false); setHidden(postedPanel, true); setHidden(subPanel, true); return; }

  setHidden(guestEl, true);
  setHidden(postedPanel, state.activeMyTab !== "posted");
  setHidden(subPanel, state.activeMyTab !== "submitted");

  const cleared = getClearedMap();
  const visiblePostedTasks = state.postedTasks.filter((t) => !cleared.inactiveTasks.includes(String(t.id)));
  const postedGrid = $("postedTasksGrid");

  if (postedGrid) {
    ensureActionButton({
      anchorId: "postedTasksGrid", buttonId: "clearInactiveTasksBtn", label: "Clear Inactive Tasks", placement: "beforebegin",
      onClick: async () => {
        const inactiveIds = state.postedTasks.filter((t) => ["cancelled", "completed", "closed", "deleted"].includes(String(t.status || "").toLowerCase().trim())).map((t) => t.id).filter(Boolean);
        if (!inactiveIds.length) return showToast("No inactive tasks to clear.", "info");
        addClearedIds("inactiveTasks", inactiveIds);
        renderMyTasksSection();
        showToast("Inactive tasks cleared.", "success");
      }
    });

    setHidden($("postedTasksEmpty"), visiblePostedTasks.length > 0);
    postedGrid.innerHTML = visiblePostedTasks.map((t) => {
      const taskSubs = state.incomingSubmissions.filter((s) => String(s.task_id || s.taskId || "") === String(t.id));
      const status = String(t.status || "open");
      const canCancel = status === "open" || status === "active";

      const subsHtml = taskSubs.length ? `<div style="margin-top:12px;border-top:1px solid rgba(250,204,21,0.22);padding-top:12px;display:grid;gap:12px;">
        <div style="font-size:12px;font-weight:700;color:#facc15;letter-spacing:0.03em;">📥 Worker Submissions (${taskSubs.length})</div>
        ${taskSubs.map((s) => {
          const wid = String(s.worker_id || s.workerId || "");
          const workerLabel = s.workerName || s.worker_name || state.posterNames?.[wid] || "Worker";
          const workerMeta = [s.workerPhone || s.worker_phone, s.workerEmail || s.worker_email].filter(Boolean).join(" • ");
          const submittedDate = (s.created_at || s.createdAt) ? new Date(s.created_at || s.createdAt).toLocaleString() : "";
          const p1 = s.proof_1 || s.proof1 || "", p2 = s.proof_2 || s.proof2 || "";
          const subStatus = String(s.status || "pending").toLowerCase();
          const badgeStyle = subStatus === "approved"
            ? "background:rgba(34,197,94,0.18);color:#4ade80;border:1px solid rgba(34,197,94,0.45);"
            : (subStatus === "rejected" || subStatus === "disputed" || subStatus === "resolved_rejected")
            ? "background:rgba(239,68,68,0.18);color:#f87171;border:1px solid rgba(239,68,68,0.45);"
            : "background:rgba(250,204,21,0.16);color:#facc15;border:1px solid rgba(250,204,21,0.45);";

          return `<div style="background:linear-gradient(180deg,rgba(15,23,42,0.92),rgba(9,13,22,0.98));color:#f8fafc;padding:14px;border-radius:12px;border:1px solid rgba(250,204,21,0.28);display:grid;gap:10px;box-shadow:0 8px 20px rgba(0,0,0,0.35);">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
              <div style="display:flex;align-items:center;gap:9px;min-width:0;">
                <span style="width:34px;height:34px;flex:0 0 auto;border-radius:999px;background:rgba(250,204,21,0.15);border:1px solid rgba(250,204,21,0.4);display:inline-flex;align-items:center;justify-content:center;font-size:15px;">👤</span>
                <div style="min-width:0;">
                  <div style="font-size:14px;font-weight:700;color:#facc15;word-break:break-word;">${escapeHtml(workerLabel)}</div>
                  <div style="font-size:11px;color:#94a3b8;line-height:1.45;">
                    UID: <code style="color:#cbd5e1;">${escapeHtml(wid ? wid.slice(0, 12) + "…" : "—")}</code>
                    ${workerMeta ? `<br/>Contact: ${escapeHtml(workerMeta)}` : ""}
                    ${submittedDate ? `<br/>🕒 ${escapeHtml(submittedDate)}` : ""}
                  </div>
                </div>
              </div>
              <span class="pill" style="${badgeStyle}text-transform:uppercase;font-size:10px;font-weight:700;">${escapeHtml(subStatus)}</span>
            </div>

            <div style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:9px;padding:10px;font-size:13px;line-height:1.5;color:#e2e8f0;">
              <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#94a3b8;margin-bottom:4px;">💬 Worker Note / Proof Details</div>
              <div>${linkifyText(s.worker_note || s.workerNote || "No note provided.", { lightBg: false, preserveNewlines: true })}</div>
            </div>

            <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;">
              ${p1 ? `<div style="background:rgba(2,6,23,0.7);border:1px solid rgba(255,255,255,0.14);border-radius:9px;padding:6px;display:grid;gap:4px;">
                <img src="${escapeHtml(p1)}" alt="Proof 1" loading="lazy" class="js-sub-proof-zoom" data-zoom-title="Screenshot 1 — ${escapeHtml(workerLabel)}" style="width:100%;height:110px;object-fit:cover;border-radius:6px;cursor:zoom-in;" />
                <span style="font-size:11px;color:#94a3b8;text-align:center;">🔍 Screenshot 1</span>
              </div>` : ""}
              ${p2 ? `<div style="background:rgba(2,6,23,0.7);border:1px solid rgba(255,255,255,0.14);border-radius:9px;padding:6px;display:grid;gap:4px;">
                <img src="${escapeHtml(p2)}" alt="Proof 2" loading="lazy" class="js-sub-proof-zoom" data-zoom-title="Screenshot 2 — ${escapeHtml(workerLabel)}" style="width:100%;height:110px;object-fit:cover;border-radius:6px;cursor:zoom-in;" />
                <span style="font-size:11px;color:#94a3b8;text-align:center;">🔍 Screenshot 2</span>
              </div>` : ""}
            </div>

            ${subStatus === "pending" ? `<div style="display:flex;gap:10px;padding-top:2px;">
              <button type="button" class="btn btn--success btn--sm anim-pop js-approve-sub" data-sub-id="${escapeHtml(s.id)}" data-task-id="${escapeHtml(t.id)}" style="flex:1;">✓ Approve &amp; Pay</button>
              <button type="button" class="btn btn--danger btn--sm anim-pop js-reject-sub" data-sub-id="${escapeHtml(s.id)}" data-task-id="${escapeHtml(t.id)}" style="flex:1;">✕ Reject</button>
            </div>` : ""}
          </div>`;
        }).join("")}</div>` : "";

      return `<article class="task-card anim-slide-up">
        <div>
          <div class="task-card__top"><h3 class="task-card__title">${escapeHtml(t.title)}</h3><span class="pill pill--accent">${Number(t.reward_diamonds ?? t.reward ?? 0)} ♦</span></div>
          <p class="task-card__desc">${linkifyText(t.description || "")}</p>
        </div>
        <div class="task-card__footer">
          <span class="pill">${escapeHtml(status)}</span>
          <span class="pill">${Number(t.filled_slots ?? 0)}/${Number(t.max_slots ?? 0)} slots</span>
          ${canCancel ? `<button type="button" class="btn btn--danger btn--xs anim-pop js-cancel-task" data-task-id="${escapeHtml(t.id)}">Cancel &amp; Refund</button>` : ""}
        </div>
        ${subsHtml}
      </article>`;
    }).join("");

    postedGrid.querySelectorAll(".js-sub-proof-zoom").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        if (img.src) openImageZoom(img.src, img.getAttribute("data-zoom-title") || "Proof Screenshot");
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
          } catch (err) { showToast(err?.message || "Could not cancel task.", "error"); }
        });
      });
    });

    postedGrid.querySelectorAll(".js-approve-sub").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const subId = btn.getAttribute("data-sub-id"), taskId = btn.getAttribute("data-task-id");
        const submission = state.incomingSubmissions.find((item) => String(item.id) === String(subId));
        const task = state.postedTasks.find((item) => String(item.id) === String(taskId));
        if (!submission || submission.status !== "pending") return;
        await runGuardedMutation({ key: `sub-poster-action:${subId}`, button: btn, cooldownMs: 10000 }, async () => {
          try {
            await approveTaskSubmission({ submissionId: subId, task, submission });
            if (!isWalletView()) cacheTimestamps.walletAt = 0;
            showToast("Submission approved and reward credited to worker.", "success");
            await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
          } catch (err) { showToast(err?.message || "Could not approve submission.", "error"); }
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
            await rejectTaskSubmission({ submissionId: subId, submission, reason: reasonText });
            state.incomingSubmissions = state.incomingSubmissions.map((item) => String(item.id) === String(subId) ? { ...item, status: "rejected", rejection_reason: reasonText } : item);
            state.mySubmissions = state.mySubmissions.map((item) => String(item.id) === String(subId) ? { ...item, status: "rejected", rejection_reason: reasonText } : item);
            renderMyTasksSection();
            showToast("Submission rejected. Worker can review, resubmit, or open a dispute.", "info");
            await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
          } catch (err) { showToast(err?.message || "Could not reject submission.", "error"); }
        });
      });
    });
  }

  const subGrid = $("mySubmissionsGrid");
  if (subGrid) {
    const visibleSubs = state.mySubmissions.filter((s) => !cleared.sub.includes(String(s.id)));
    ensureActionButton({
      anchorId: "mySubmissionsGrid", buttonId: "clearMySubmissionsHistoryBtn", label: "Clear History", placement: "beforebegin",
      onClick: async () => {
        addClearedIds("sub", visibleSubs.map((s) => s.id).filter(Boolean));
        renderMyTasksSection();
        showToast("Submission history cleared.", "success");
      }
    });

    setHidden($("mySubmissionsEmpty"), visibleSubs.length > 0);
    subGrid.innerHTML = visibleSubs.map((s) => {
      const status = String(s.status || "pending");
      return `<article class="list-item-card anim-slide-up">
        <div class="task-card__top"><strong>Task: <code>${escapeHtml(String(s.task_id || s.taskId || "").slice(0, 8))}…</code></strong><span class="pill">${escapeHtml(status)}</span></div>
        <p class="text-muted" style="margin:6px 0 0;">${linkifyText(s.worker_note || s.workerNote || "—", { preserveNewlines: true })}</p>
        ${s.rejection_reason ? `<p class="text-muted" style="margin:4px 0 0;">Reason: ${escapeHtml(s.rejection_reason)}</p>` : ""}
        ${status === "rejected" ? `<div style="margin-top:8px;"><button type="button" class="btn btn--secondary btn--xs anim-pop js-dispute-sub" data-sub-id="${escapeHtml(s.id)}">Review / Resubmit / Dispute</button></div>` : ""}
      </article>`;
    }).join("");

    subGrid.querySelectorAll(".js-dispute-sub").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sub = state.mySubmissions.find((item) => String(item.id) === String(btn.getAttribute("data-sub-id")));
        if (sub && state.user) openRejectedSubmissionModal(sub);
      });
    });
  }
}
function renderUI() {
  const signedIn = Boolean(state.user), p = state.profile || {};
  const available = Number(p.diamonds ?? 0), held = Number(p.held_diamonds ?? 0);
  const isBlocked = Boolean(p.is_blocked), isAdmin = p.role === "admin";
  const unreadCount = state.notifications.filter((n) => !n.is_read).length;

  setHidden($("openAuthModalBtn"), signedIn);
  setHidden($("userChip"), !signedIn);
  if ($("headerUserName")) $("headerUserName").textContent = getResolvedDisplayName(p);
  setHidden($("navAdminLink"), !isAdmin);
  setHidden($("bottomAdminLink"), !isAdmin);
  setHidden($("blockedAccountCard"), !isBlocked);
  if (isBlocked && $("blockedUidDisplay")) $("blockedUidDisplay").textContent = state.user?.id || "—";

  if ($("headerDiamondCount")) $("headerDiamondCount").textContent = `${available} 💎`;
  if ($("statAvailableDiamonds")) $("statAvailableDiamonds").textContent = String(available);
  if ($("statHeldDiamonds")) $("statHeldDiamonds").textContent = String(held);
  if ($("statActiveTasks")) $("statActiveTasks").textContent = String(state.tasks.length);
  if ($("statUnreadNotifs")) $("statUnreadNotifs").textContent = String(unreadCount);
  if ($("calcAvailableDiamonds")) $("calcAvailableDiamonds").textContent = `${available} ♦`;

  const pendingWdTotal = state.withdrawals.filter((w) => (w.status || "pending") === "pending").reduce((s, w) => s + Number(w.amount || 0), 0);
  const paidWdTotal = state.withdrawals.filter((w) => w.status === "approved").reduce((s, w) => s + Number(w.net_amount ?? w.amount ?? 0), 0);

  if ($("walletAvailable")) $("walletAvailable").textContent = String(available);
  if ($("walletHeld")) $("walletHeld").textContent = String(held);
  if ($("walletPendingWithdrawal")) $("walletPendingWithdrawal").textContent = String(pendingWdTotal);
  if ($("walletPaidWithdrawal")) $("walletPaidWithdrawal").textContent = String(paidWdTotal);
  setHidden($("notifDot"), unreadCount === 0);

  const guestNote = $("profileGuestNote"), detailsList = $("profileDetailsList");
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
  const loadingEl = $("tasksLoadingState"), emptyEl = $("tasksEmptyState"), gridEl = $("tasksGrid");
  if (!gridEl) return;
  setHidden(loadingEl, true);
  const list = state.filteredTasks;
  if (!list.length) { gridEl.innerHTML = ""; setHidden(emptyEl, false); return; }

  setHidden(emptyEl, true);
  gridEl.innerHTML = list.map((t) => {
    const total = Number(t.max_slots ?? t.totalWorkers ?? 0), filled = Number(t.filled_slots ?? t.filledWorkers ?? 0);
    const reward = Number(t.reward_diamonds ?? t.reward ?? 0);
    return `<article class="task-card anim-slide-up">
      <div>
        <div class="task-card__top"><h3 class="task-card__title">${escapeHtml(t.title)}</h3><span class="pill pill--accent">${reward} ♦</span></div>
        <p class="task-card__desc">${linkifyText(t.description || "")}</p>
      </div>
      <div class="task-card__footer">
        <span class="pill">${filled}/${total} slots</span>
        <button type="button" class="btn btn--primary btn--sm anim-pop open-task-btn" data-id="${escapeHtml(t.id)}">View &amp; Submit</button>
      </div>
    </article>`;
  }).join("");

  gridEl.querySelectorAll(".open-task-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const task = state.tasks.find((item) => String(item.id) === String(btn.getAttribute("data-id")));
      if (!task) return;
      state.selectedTask = task;
      const creatorId =
  task.creator_id || task.posterId || task.poster_id || task.userId || "";
const posterName =
  state.posterNames?.[String(creatorId)] ||
  task.posterName ||
  task.poster_name ||
  task.creator_name ||
  task.createdByName ||
  (task.poster_email ? String(task.poster_email).split("@")[0] : "") ||
  (creatorId ? `Member ${String(creatorId).slice(0, 6)}` : "TaskJobs Team");


      if ($("detailTaskTitle")) $("detailTaskTitle").textContent = task.title || "Task";
      if ($("detailTaskReward")) $("detailTaskReward").textContent = `${Number(task.reward_diamonds ?? task.reward ?? 0)} ♦ / worker`;
      if ($("detailTaskSlots")) $("detailTaskSlots").textContent = `${Number(task.filled_slots ?? 0)} / ${Number(task.max_slots ?? 0)} workers`;
      if ($("detailTaskStatus")) $("detailTaskStatus").textContent = task.status || "open";
      if ($("detailTaskDesc")) $("detailTaskDesc").innerHTML = linkifyText(task.description || "", { preserveNewlines: true });
      if ($("detailPosterName")) $("detailPosterName").textContent = posterName;

      renderTaskReferenceScreenshots(task);
      setFormError("submissionError", "");
      $("submissionForm")?.reset();
      setHidden($("proof1Preview"), true); setHidden($("proof2Preview"), true);
      openModal("taskDetailModal");

      if (!task._refsLoaded && !task.ref_proof_1 && !task.ref_proof_2) {
        task._refsLoaded = true;
        const refs = await dedupeRead(`taskRefs:${task.id}`, () => fetchTaskReferenceProofs(task.id));
        task.ref_proof_1 = refs.ref_proof_1 || "";
        task.ref_proof_2 = refs.ref_proof_2 || "";
        if (state.selectedTask?.id === task.id) renderTaskReferenceScreenshots(task);
      }
    });
  });
}

function bindProofZoomEvents() {
  document.querySelectorAll(".js-proof-zoom").forEach((img) => {
    if (img.dataset.zoomBound === "true") return;
    img.dataset.zoomBound = "true";
    img.addEventListener("click", () => { if (img.src) openImageZoom(img.src, img.alt || "Screenshot Preview"); });
  });
}

function renderWalletTables() {
  const visibleTps = state.topups || [], visibleWds = state.withdrawals || [], baseTxs = state.transactions || [];
  const tpBody = $("topupsTableBody");
  if (tpBody) {
    ensureActionButton({
      anchorId: "topupsTable", buttonId: "clearTopupsHistoryBtn", label: "Clear Topup History", placement: "afterend",
      onClick: async () => {
        if (!state.user?.id) return showToast("Please sign in first.", "error");
        await deleteMyTopups(state.user.id);
        state.topups = []; syncWalletCache({ broadcast: true }); renderWalletTables();
        showToast("Topup history permanently deleted.", "success");
      }
    });
    setHidden($("topupsEmpty"), visibleTps.length > 0);
    tpBody.innerHTML = visibleTps.map((tp) => `<tr>
      <td>${escapeHtml(tp.channel || "—")}</td><td>${escapeHtml(tp.account_holder || "—")}</td>
      <td><code>${escapeHtml(tp.reference || "—")}</code></td><td><strong>${Number(tp.amount || 0)} ♦</strong></td>
      <td>${Number(tp.fee || 0)} ♦</td><td><strong>${Number(tp.net_amount ?? tp.amount ?? 0)} ♦</strong></td>
      <td>${tp.proof_image ? `<img src="${escapeHtml(tp.proof_image)}" alt="Topup proof" loading="lazy" class="js-proof-zoom" style="width:46px;height:46px;object-fit:cover;border-radius:6px;cursor:pointer;" />` : "—"}</td>
      <td><span class="pill">${escapeHtml(tp.status || "pending")}</span></td>
      <td>${tp.created_at ? escapeHtml(new Date(tp.created_at).toLocaleString()) : "—"}</td>
    </tr>`).join("");
  }

  const txBody = $("transactionsTableBody");
  if (txBody) {
    ensureActionButton({
      anchorId: "txTypeFilter", buttonId: "clearTxHistoryBtn", label: "Clear History", placement: "afterend",
      onClick: async () => {
        if (!state.user?.id) return showToast("Please sign in first.", "error");
        await deleteMyTransactions(state.user.id);
        state.transactions = []; syncWalletCache({ broadcast: true }); renderWalletTables();
        showToast("Transaction history permanently deleted.", "success");
      }
    });
    const typeFilter = $("txTypeFilter")?.value || "all";
    const visibleTxs = typeFilter === "all" ? baseTxs : baseTxs.filter((tx) => String(tx.type || "").includes(typeFilter));
    setHidden($("txEmptyState"), visibleTxs.length > 0);
    txBody.innerHTML = visibleTxs.map((tx) => `<tr>
      <td><span class="pill">${escapeHtml(tx.type || "")}</span></td><td><strong>${Number(tx.amount || 0)} ♦</strong></td>
      <td>${tx.task_id ? `<code>${escapeHtml(String(tx.task_id).slice(0, 8))}…</code>` : "—"}</td>
      <td>${escapeHtml(tx.description || "")}</td><td>${tx.created_at ? escapeHtml(new Date(tx.created_at).toLocaleString()) : "—"}</td>
    </tr>`).join("");
  }

  const wdBody = $("withdrawalsTableBody");
  if (wdBody) {
    ensureActionButton({
      anchorId: "withdrawalsTable", buttonId: "clearWithdrawalsHistoryBtn", label: "Clear History", placement: "afterend",
      onClick: async () => {
        if (!state.user?.id) return showToast("Please sign in first.", "error");
        await deleteMyWithdrawals(state.user.id);
        state.withdrawals = []; syncWalletCache({ broadcast: true }); renderWalletTables();
        showToast("Withdrawal history permanently deleted.", "success");
      }
    });
    setHidden($("withdrawalsEmpty"), visibleWds.length > 0);
    wdBody.innerHTML = visibleWds.map((w) => `<tr>
      <td>${escapeHtml(w.method || "—")}</td><td>${escapeHtml(w.account_holder || "—")}</td>
      <td><code>${escapeHtml(w.account_number || "—")}</code></td><td><strong>${Number(w.amount || 0)} ♦</strong></td>
      <td>${Number(w.fee || 0)} ♦</td><td><strong>${Number(w.net_amount ?? w.amount ?? 0)} ♦</strong></td>
      <td>${w.proof_image ? `<img src="${escapeHtml(w.proof_image)}" alt="Withdrawal proof" loading="lazy" class="js-proof-zoom" style="width:46px;height:46px;object-fit:cover;border-radius:6px;cursor:pointer;" />` : "—"}</td>
      <td><span class="pill">${escapeHtml(w.status || "pending")}</span></td>
      <td>${w.created_at ? escapeHtml(new Date(w.created_at).toLocaleString()) : "—"}</td>
    </tr>`).join("");
  }
  bindProofZoomEvents();
}

function renderNotifications() {
  const listEl = $("notificationsList");
  if (!listEl) return;
  setHidden($("notifsEmptyState"), state.notifications.length > 0);
  listEl.innerHTML = state.notifications.map((n) => `<div class="list-item-card">
    <strong>${escapeHtml(n.title || "Notification")}</strong>
    <p class="text-muted" style="margin:6px 0 0;">${escapeHtml(n.message || "")}</p>
  </div>`).join("");
}

// 6. DEDUPLICATED & CACHE-AWARE SPA SERVER SYNC
async function refreshAll({ force = false, bypassCooldown = false, silent = false, reason = "auto" } = {}) {
  if (refreshInflightPromise) {
    if (force && bypassCooldown) pendingForcedRefresh = true;
    return refreshInflightPromise;
  }
  if (reason === "manual" && !bypassCooldown) {
    if (Date.now() - lastManualRefreshAt < CACHE_TTL.manualRefreshCooldown) {
      showToast("Data is already up to date.", "info");
      return;
    }
    lastManualRefreshAt = Date.now();
  }

  const walletActive = isWalletView();
  const needTasks = force || !isCacheFresh(cacheTimestamps.tasksAt, CACHE_TTL.tasks);
  const needProfileOrNotifs = Boolean(state.user) && (force || !isCacheFresh(cacheTimestamps.notificationsAt, CACHE_TTL.notifications));
  const needWallet = Boolean(state.user) && walletActive && (force || !isCacheFresh(cacheTimestamps.walletAt, CACHE_TTL.wallet));
  const needMyTasks = Boolean(state.user) && !walletActive && (force || !isCacheFresh(cacheTimestamps.myTasksAt, CACHE_TTL.myTasks));

  if (!needTasks && !needProfileOrNotifs && !needWallet && !needMyTasks) {
    renderTasks(); renderUI(); renderWalletTables(); renderNotifications();
    return;
  }

  const hasCachedView = walletActive
    ? Boolean(cacheTimestamps.walletAt || state.transactions.length || state.withdrawals.length || state.topups.length)
    : Boolean(cacheTimestamps.tasksAt || state.tasks.length || state.postedTasks.length);
  const shouldShowBanner = !silent && (!hasCachedView || reason === "manual");

  refreshInflightPromise = (async () => {
    state.isConnecting = true;
    if (shouldShowBanner) setServerStatusBanner(true, reason === "manual" ? "Refreshing data..." : "Connecting to server...");

    try {
      if (needTasks) {
        const allTasks = await dedupeRead("listTasks", () => listTasks());
        state.tasks = (allTasks || []).filter((t) => !Boolean(t.moderated_deleted) && !["cancelled", "completed", "closed", "deleted"].includes(String(t.status || "open").toLowerCase().trim()));
        applySearchFilter();
        cacheTimestamps.tasksAt = Date.now();
        renderTasks();
      }

      fetchUsersByIdsCached([...state.tasks.map((t) => t.creator_id || t.posterId), ...state.incomingSubmissions.map((s) => s.worker_id || s.workerId)].filter(Boolean))
        .then((fetched) => { if (fetched && Object.keys(fetched).length) renderMyTasksSection(); }).catch(() => {});

      if (state.user) {
        const uid = state.user.id;
        const results = await Promise.all([
          needProfileOrNotifs ? dedupeRead(`profile:${uid}`, () => fetchUserProfile(uid)).catch(() => state.profile) : Promise.resolve(state.profile),
          needProfileOrNotifs ? dedupeRead(`notifs:${uid}`, () => fetchNotifications(uid)).catch(() => state.notifications) : Promise.resolve(state.notifications),
          needWallet ? dedupeRead(`tx:${uid}`, () => fetchTransactions(uid)).catch(() => state.transactions) : Promise.resolve(state.transactions),
          needWallet ? dedupeRead(`wd:${uid}`, () => fetchWithdrawals(uid)).catch(() => state.withdrawals) : Promise.resolve(state.withdrawals),
          needWallet ? dedupeRead(`tp:${uid}`, () => fetchTopups(uid).catch(() => [])) : Promise.resolve(state.topups),
          needMyTasks ? dedupeRead(`posted:${uid}`, () => fetchMyPostedTasks(uid)).catch(() => state.postedTasks) : Promise.resolve(state.postedTasks),
          needMyTasks ? dedupeRead(`mysubs:${uid}`, () => fetchMySubmissions(uid)).catch(() => state.mySubmissions) : Promise.resolve(state.mySubmissions)
        ]);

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
          const rawSubs = postedIds.length ? await dedupeRead(`subsForTasks:${postedIds.slice().sort().join(",")}`, () => fetchSubmissionsForTasks(postedIds)).catch(() => []) : [];
          await fetchUsersByIdsCached(Array.from(new Set(rawSubs.map((s) => s.worker_id || s.workerId).filter(Boolean))));
          state.incomingSubmissions = rawSubs.map((s) => ({ ...s, workerName: s.workerName || s.worker_name || state.posterNames?.[String(s.worker_id || s.workerId || "")] || "Worker" }));
          cacheTimestamps.myTasksAt = Date.now();
        }
        renderWalletTables(); renderNotifications();
      } else {
        state.profile = null; state.postedTasks = []; state.incomingSubmissions = []; state.mySubmissions = [];
        state.transactions = []; state.withdrawals = []; state.topups = []; state.notifications = [];
      }

      syncWalletCache({ broadcast: true });
      state.hasConnectedOnce = true;
      renderUI();
    } catch (err) {
      if (!hasCachedView || reason === "manual") showToast(err?.message || "Failed to connect to server.", "error");
      setHidden($("tasksLoadingState"), true);
      if (!state.tasks.length) setHidden($("tasksEmptyState"), false);
    } finally {
      state.isConnecting = false;
      setServerStatusBanner(false);
      refreshInflightPromise = null;
      if (pendingForcedRefresh) { pendingForcedRefresh = false; refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "queued" }); }
    }
  })();

  return refreshInflightPromise;
}

// 7. EVENT BINDING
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
    img.addEventListener("click", () => { if (img.src) openImageZoom(img.src, img.alt || "Task Reference Screenshot"); });
  });
  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => { const t = el.getAttribute("data-close-modal"); if (t) closeModal(t); });
  });

  $("openAuthModalBtn")?.addEventListener("click", () => { setFormError("loginError", ""); setFormError("signupError", ""); openModal("authModal"); });
  $("guestMyTasksAuthBtn")?.addEventListener("click", () => { setFormError("loginError", ""); setFormError("signupError", ""); openModal("authModal"); });

  document.querySelectorAll("[data-mytab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-mytab");
      if (!tab) return;
      state.activeMyTab = tab;
      document.querySelectorAll("[data-mytab]").forEach((b) => b.classList.toggle("is-active", b.getAttribute("data-mytab") === tab));
      renderMyTasksSection();
    });
  });

  $("tabLoginBtn")?.addEventListener("click", () => { $("tabLoginBtn")?.classList.add("is-active"); $("tabSignupBtn")?.classList.remove("is-active"); setHidden($("loginForm"), false); setHidden($("signupForm"), true); });
  $("tabSignupBtn")?.addEventListener("click", () => { $("tabSignupBtn")?.classList.add("is-active"); $("tabLoginBtn")?.classList.remove("is-active"); setHidden($("loginForm"), true); setHidden($("signupForm"), false); });

  $("loginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault(); setFormError("loginError", "");
    const btn = e.target?.querySelector('button[type="submit"]');
    await runGuardedMutation({ key: "auth-login", button: btn, cooldownMs: 3000 }, async () => {
      try {
        await loginWithEmail({ email: String($("loginEmail")?.value || "").trim(), password: String($("loginPassword")?.value || "") });
        closeModal("authModal"); showToast("Signed in with TaskJobs.", "success");
      } catch (err) { setFormError("loginError", err?.message || "Sign in failed."); }
    });
  });

  $("signupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault(); setFormError("signupError", "");
    const btn = e.target?.querySelector('button[type="submit"]'), emailVal = $("signupEmail")?.value?.trim() || "";
    await runGuardedMutation({ key: "auth-signup", button: btn, fingerprint: emailVal.toLowerCase(), cooldownMs: 8000 }, async () => {
      try {
        await signUpWithEmail({ name: $("signupName")?.value || "", phone: $("signupPhone")?.value || "", email: emailVal, password: $("signupPassword")?.value || "" });
        if ($("signupVerifyStatus") && emailVal) $("signupVerifyStatus").textContent = `Account created! Verification email sent to ${emailVal}. Please verify your inbox.`;
        closeModal("authModal"); showToast("Account created! Please verify your email.", "success");
      } catch (err) { setFormError("signupError", err?.message || "Sign up failed."); }
    });
  });

  $("logoutBtn")?.addEventListener("click", async () => {
    await runGuardedMutation({ key: "auth-logout", button: $("logoutBtn"), cooldownMs: 3000 }, async () => {
      saveCachedAuth(null, null); clearPrivateCachedData(); teardownSupabaseRealtime();
      state.hasConnectedOnce = false; await logoutCurrentUser(); showToast("Signed out.", "info");
    });
  });

  $("openCreateTaskBtn")?.addEventListener("click", () => {
    if (!state.user) return openModal("authModal");
    setFormError("createTaskError", ""); $("createTaskForm")?.reset();
    setHidden($("taskRefProof1Preview"), true); setHidden($("taskRefProof2Preview"), true);
    if ($("calcRequiredDiamonds")) $("calcRequiredDiamonds").textContent = "0 ♦";
    openModal("createTaskModal");
  });

  const recalcTask = () => {
    const r = Number($("taskRewardInput")?.value || 0), w = Number($("taskWorkersInput")?.value || 0);
    if ($("calcRequiredDiamonds")) $("calcRequiredDiamonds").textContent = `${r > 0 && w > 0 ? r * w : 0} ♦`;
  };
  $("taskRewardInput")?.addEventListener("input", recalcTask);
  $("taskWorkersInput")?.addEventListener("input", recalcTask);

  $("createTaskForm")?.addEventListener("submit", async (e) => {
    e.preventDefault(); setFormError("createTaskError", "");
    if (!state.user) return setFormError("createTaskError", "Sign in first.");
    const title = String($("taskTitleInput")?.value || "").trim(), description = String($("taskDescInput")?.value || "").trim();
    const rewardDiamonds = Number($("taskRewardInput")?.value || 0), maxSlots = Number($("taskWorkersInput")?.value || 0);
    const fp = buildPayloadFingerprint([state.user.id, title, description, rewardDiamonds, maxSlots]);
    const idemScope = `task_${state.user.id}_${title.slice(0, 24)}_${rewardDiamonds}_${maxSlots}`;

    await runGuardedMutation({ key: "create-task", button: $("createTaskSubmitBtn"), fingerprint: fp, cooldownMs: 12000 }, async () => {
      try {
        const f1 = $("taskRefProof1Input")?.files?.[0], f2 = $("taskRefProof2Input")?.files?.[0];
        validateImageFile(f1, "Task Reference Screenshot 1"); validateImageFile(f2, "Task Reference Screenshot 2");
        const [refProof1, refProof2] = await Promise.all([compressImageToDataUrl(f1), compressImageToDataUrl(f2)]);
        await createTaskWithEscrow({ creatorId: state.user.id, title, description, rewardDiamonds, maxSlots, refProof1, refProof2, idempotencyKey: getOrCreateScopedIdempotencyKey(idemScope, "task") });
        clearScopedIdempotencyKey(idemScope);
        if (!isWalletView()) cacheTimestamps.walletAt = 0;
        closeModal("createTaskModal"); $("createTaskForm")?.reset();
        setHidden($("taskRefProof1Preview"), true); setHidden($("taskRefProof2Preview"), true);
        if ($("calcRequiredDiamonds")) $("calcRequiredDiamonds").textContent = "0 ♦";
        showToast("Task created and diamonds locked in escrow.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) { setFormError("createTaskError", err?.message || "Could not create task."); throw err; }
    }).catch(() => {});
  });

  $("submissionForm")?.addEventListener("submit", async (e) => {
    e.preventDefault(); setFormError("submissionError", "");
    if (!state.user || !state.selectedTask) return setFormError("submissionError", "Sign in and select a task first.");
    const taskId = state.selectedTask.id, workerNote = String($("workerNoteInput")?.value || "").trim();
    const fp = buildPayloadFingerprint([state.user.id, taskId, workerNote]), idemScope = `sub_${state.user.id}_${taskId}`;

    await runGuardedMutation({ key: `submit-proof:${taskId}`, button: e.target?.querySelector('button[type="submit"]'), fingerprint: fp, cooldownMs: 15000 }, async () => {
      try {
        const f1 = $("proof1Input")?.files?.[0], f2 = $("proof2Input")?.files?.[0];
        validateImageFile(f1, "Screenshot 1"); validateImageFile(f2, "Screenshot 2");
        const [proof1, proof2] = await Promise.all([compressImageToDataUrl(f1), compressImageToDataUrl(f2)]);
        await submitTaskProof({ taskId, workerId: state.user.id, proof1, proof2, workerNote, idempotencyKey: getOrCreateScopedIdempotencyKey(idemScope, "sub") });
        clearScopedIdempotencyKey(idemScope);
        closeModal("taskDetailModal"); showToast("Proof submitted to TaskJobs.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) { setFormError("submissionError", err?.message || "Failed to submit proof."); throw err; }
    }).catch(() => {});
  });

  const recalcWithdrawal = () => {
    const gross = Math.max(0, Math.floor(Number($("withdrawAmountInput")?.value || 0)));
    const fee = gross > 0 ? Math.floor((gross * 20 + 50) / 100) : 0;
    if ($("withdrawGrossPreview")) $("withdrawGrossPreview").textContent = `${gross} ♦`;
    if ($("withdrawFeePreview")) $("withdrawFeePreview").textContent = `${fee} ♦`;
    if ($("withdrawNetPreview")) $("withdrawNetPreview").textContent = `${Math.max(0, gross - fee)} ♦`;
  };
  $("withdrawAmountInput")?.addEventListener("input", recalcWithdrawal);

  $("withdrawalForm")?.addEventListener("submit", async (e) => {
    e.preventDefault(); setFormError("withdrawalError", "");
    if (!state.user) { setFormError("withdrawalError", "Please sign in first."); return openModal("authModal"); }
    const amount = Math.floor(Number($("withdrawAmountInput")?.value || 0));
    const method = String($("withdrawMethodInput")?.value || "JazzCash").trim();
    const accountHolder = String($("withdrawHolderInput")?.value || "").trim();
    const accountNumber = String($("withdrawNumberInput")?.value || "").trim();
    if (!Number.isFinite(amount) || amount < 10) return setFormError("withdrawalError", "Minimum withdrawal amount is 10 diamonds.");
    if (!accountHolder) return setFormError("withdrawalError", "Account holder name is required.");
    if (!accountNumber) return setFormError("withdrawalError", "Account or mobile number is required.");

    const fp = buildPayloadFingerprint([state.user.id, amount, method, accountNumber, accountHolder]);
    const idemScope = `wd_${state.user.id}_${amount}_${accountNumber}`;
    await runGuardedMutation({ key: "create-withdrawal", button: $("withdrawalSubmitBtn"), fingerprint: fp, cooldownMs: 15000 }, async () => {
      try {
        await createWithdrawalRequest({ userId: state.user.id, amount, method, accountNumber, accountHolder, idempotencyKey: getOrCreateScopedIdempotencyKey(idemScope, "wd") });
        clearScopedIdempotencyKey(idemScope);
        $("withdrawalForm")?.reset(); recalcWithdrawal(); showToast("Withdrawal request submitted.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) { setFormError("withdrawalError", err?.message || "Failed to submit withdrawal request."); throw err; }
    }).catch(() => {});
  });

  const recalcTopup = () => {
    const gross = Math.max(0, Math.floor(Number($("topupAmountInput")?.value || 0)));
    const fee = gross > 0 ? Math.floor((gross * 2 + 50) / 100) : 0;
    if ($("topupGrossPreview")) $("topupGrossPreview").textContent = `${gross} ♦`;
    if ($("topupFeePreview")) $("topupFeePreview").textContent = `${fee} ♦`;
    if ($("topupNetPreview")) $("topupNetPreview").textContent = `${Math.max(0, gross - fee)} ♦`;
  };
  $("topupAmountInput")?.addEventListener("input", recalcTopup);

  $("topupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault(); setFormError("topupError", "");
    if (!state.user) { setFormError("topupError", "Please sign in first."); return openModal("authModal"); }
    if (state.profile?.is_blocked) return setFormError("topupError", "Your account is blocked.");
    const amount = Number($("topupAmountInput")?.value || 0), channel = String($("topupChannelInput")?.value || "JazzCash").trim();
    const accountHolder = String($("topupHolderInput")?.value || "").trim(), reference = String($("topupReferenceInput")?.value || "").trim();
    const fp = buildPayloadFingerprint([state.user.id, amount, channel, reference]), idemScope = `tp_${state.user.id}_${amount}_${reference}`;

    await runGuardedMutation({ key: "create-topup", button: e.target?.querySelector('button[type="submit"]'), fingerprint: fp, cooldownMs: 15000 }, async () => {
      try {
        const proofFile = $("topupProofInput")?.files?.[0];
        validateImageFile(proofFile, "Payment Screenshot Proof");
        const proofImage = await compressImageToDataUrl(proofFile);
        await createTopupRequest({ userId: state.user.id, amount, channel, accountHolder, reference, proofImage, idempotencyKey: getOrCreateScopedIdempotencyKey(idemScope, "tp") });
        clearScopedIdempotencyKey(idemScope);
        $("topupForm")?.reset(); setHidden($("topupProofPreview"), true); recalcTopup();
        showToast("Topup request submitted and saved to topup history.", "success");
        await refreshAll({ force: true, bypassCooldown: true, silent: true, reason: "mutation" });
      } catch (err) { setFormError("topupError", err?.message || "Failed to submit topup request."); throw err; }
    }).catch(() => {});
  });

  $("markAllNotifsReadBtn")?.addEventListener("click", async () => {
    if (!state.user) return;
    if (!state.notifications.some((n) => !n.is_read)) return showToast("All notifications are already read.", "info");
    await runGuardedMutation({ key: "mark-notifs-read", button: $("markAllNotifsReadBtn"), cooldownMs: 5000 }, async () => {
      try {
        await markAllNotificationsRead(state.user.id);
        state.notifications = state.notifications.map((n) => ({ ...n, is_read: true }));
        cacheTimestamps.notificationsAt = Date.now();
        syncWalletCache({ broadcast: true }); renderUI();
        showToast("All notifications marked as read.", "success");
      } catch (err) { showToast(err?.message || "Could not update notifications.", "error"); }
    });
  });

  $("txTypeFilter")?.addEventListener("change", () => renderWalletTables());
  $("taskSearchInput")?.addEventListener("input", () => { applySearchFilter(); renderTasks(); });
  $("refreshTasksBtn")?.addEventListener("click", () => refreshAll({ force: true, reason: "manual" }));
  $("refreshWalletBtn")?.addEventListener("click", () => refreshAll({ force: true, reason: "manual" }));
  $("notifBellBtn")?.addEventListener("click", () => openModal("notificationsModal"));
}

async function init() {
  bindEvents();
  const hashStr = String(window.location.hash || ""), searchStr = String(window.location.search || "");
  if (hashStr.includes("error_description=")) {
    showToast(decodeURIComponent(new URLSearchParams(hashStr.replace(/^#/, "")).get("error_description") || "Reset link expired or invalid."), "error");
  } else if (hashStr.includes("type=recovery") || searchStr.includes("type=recovery")) {
    setHidden($("resetPasswordModal"), false);
  }

  const cachedAuth = loadCachedAuth();
  if (cachedAuth?.user) { state.user = cachedAuth.user; state.profile = cachedAuth.profile || null; }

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

  renderTasks(); renderUI(); renderWalletTables(); renderNotifications();
  if (!isSupabaseConfigured) showToast("Paste SUPABASE_URL and SUPABASE_ANON_KEY in js/supabase-client.js first.", "info");
  initRealtimeSync();

  let authHandledOnce = false;
  observeAuthState(async (user, event) => {
    if (event === "PASSWORD_RECOVERY") setHidden($("resetPasswordModal"), false);
    const prevId = state.user?.id ? String(state.user.id) : "", nextId = user?.id ? String(user.id) : "";

    if (!user) {
      if (event === "SIGNED_OUT" || (!cachedAuth?.user && prevId)) {
        state.user = null; state.profile = null;
        saveCachedAuth(null, null); clearPrivateCachedData(); teardownSupabaseRealtime();
        state.hasConnectedOnce = false; renderUI(); renderWalletTables();
      } else if (!authHandledOnce) {
        await refreshAll({ force: false, silent: Boolean(cachedData), reason: "init-guest" });
      }
      authHandledOnce = true;
      return;
    }

    state.user = user;
    const isDifferentUser = Boolean(prevId && prevId !== nextId);
    if (isDifferentUser) clearPrivateCachedData();
    setupSupabaseRealtimeIfAvailable();

    if (!authHandledOnce || isDifferentUser || !state.hasConnectedOnce) {
      authHandledOnce = true;
      await refreshAll({
        force: isDifferentUser || (event === "SIGNED_IN" && isDifferentUser),
        bypassCooldown: true,
        silent: Boolean(cachedData?.sameUser) && !isDifferentUser,
        reason: "auth"
      });
    }
  });
}

/* ===== Interactive Mini Doraemon Companion ===== */
/* ===== Interactive Mini Doraemon Companion ===== */
/* ===== Interactive Mini Doraemon Companion ===== */
function initMiniDoraemon() {
  const dora = document.getElementById("doraCompanion");
  const bubble = document.getElementById("doraBubble");
  const hitBtn = document.getElementById("doraHitBtn");
  if (!dora || !bubble) return;

  let currentX = window.innerWidth - 92;
  let currentY = 120;
  let turnTimer = null;
  let walkTimer = null;
  let talkTimer = null;
  let bubbleTimer = null;
  let lastGreetingIndex = -1;
  let lastWalkIndex = -1;

  const walkPhrases = [
    "Chalo!",
    "Aaya, boss!",
    "Yahan hoon!",
    "Let's go!"
  ];

  const greetingLines = [
    "Boss kia haal h, bohat piayry lag rahy ho",
    "Aaj kon sa task crack karna hai, boss?",
    "Diamonds ready hain, bas kaam shuru karein!",
    "Escrow safe hai, tension bilkul nahi!",
    "Ek aur micro-task ho jaye to maza aa jaye!",
    "Wallet check kiya? Golden shine aa rahi hai!",
    "Proof screenshots bilkul clear rakhna boss!",
    "Aapki speed dekh kar main bhi fan ho gaya!",
    "Koi dispute aaye to main hoon na, boss!",
    "Golden Edition ka asli hero aap hi hain!"
  ];

  function pickNoRepeat(list, prevIdxSetter) {
    if (!list.length) return "";
    if (list.length === 1) return list[0];
    let idx = Math.floor(Math.random() * list.length);
    const prev = prevIdxSetter();
    if (idx === prev) idx = (idx + 1) % list.length;
    prevIdxSetter(idx);
    return list[idx];
  }

  function spawnRipple(x, y) {
    const ripple = document.createElement("span");
    ripple.className = "dora-tap-ripple";
    ripple.style.left = `${x}px`;
    ripple.style.top = `${y}px`;
    document.body.appendChild(ripple);
    setTimeout(() => ripple.remove(), 680);
  }

  function sayLine(text, ms = 2400) {
    bubble.textContent = text;
    dora.classList.add("show-bubble", "is-talking");

    // Edge-safe bubble positioning so it never clips or stacks behind Doraemon
    const nearRight = currentX > window.innerWidth - 165;
    const nearLeft = currentX < 90;
    const nearTop = currentY < 110;

    if (nearRight) {
      bubble.style.left = "auto";
      bubble.style.right = "0px";
      bubble.style.transform = "scale(1)";
    } else if (nearLeft) {
      bubble.style.left = "0px";
      bubble.style.right = "auto";
      bubble.style.transform = "scale(1)";
    } else {
      bubble.style.left = "50%";
      bubble.style.right = "auto";
      bubble.style.transform = "translateX(-50%) scale(1)";
    }

    bubble.style.top = nearTop ? "82px" : "-48px";

    clearTimeout(talkTimer);
    clearTimeout(bubbleTimer);
    talkTimer = setTimeout(() => dora.classList.remove("is-talking"), Math.min(ms, 1800));
    bubbleTimer = setTimeout(() => dora.classList.remove("show-bubble"), ms);
  }

  function straightenDora() {
    dora.classList.remove("is-walking", "is-turning", "is-facing-left");
  }

  function moveDoraTo(clientX, clientY) {
    const targetX = Math.max(8, Math.min(window.innerWidth - 74, clientX - 33));
    const targetY = Math.max(64, Math.min(window.innerHeight - 135, clientY - 40));

    const distance = Math.hypot(targetX - currentX, targetY - currentY);
    const durationMs = Math.max(750, Math.min(2600, Math.round((distance / 175) * 1000)));

    clearTimeout(turnTimer);
    clearTimeout(walkTimer);

    // Step 1: Turn face toward target side first
    dora.classList.remove("is-walking");
    dora.classList.add("is-turning");
    if (targetX < currentX - 4) {
      dora.classList.add("is-facing-left");
    } else if (targetX > currentX + 4) {
      dora.classList.remove("is-facing-left");
    }

    const walkLine = pickNoRepeat(walkPhrases, (v) =>
      v === undefined ? lastWalkIndex : (lastWalkIndex = v)
    );

    spawnRipple(clientX, clientY);
    sayLine(walkLine, Math.max(1500, durationMs + 500));

    // Step 2: Walk to target after brief face-turn
    turnTimer = setTimeout(() => {
      currentX = targetX;
      currentY = targetY;

      dora.style.transition = `transform ${durationMs}ms cubic-bezier(0.25, 0.8, 0.25, 1)`;
      dora.classList.add("is-walking");

      requestAnimationFrame(() => {
        dora.style.transform = `translate3d(${targetX}px, ${targetY}px, 0)`;
      });

      // Step 3: Straighten up once arrived
      walkTimer = setTimeout(() => {
        straightenDora();
      }, durationMs + 80);
    }, 220);
  }

  if (hitBtn) {
    hitBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      const line = pickNoRepeat(greetingLines, (v) =>
        v === undefined ? lastGreetingIndex : (lastGreetingIndex = v)
      );
      spawnRipple(e.clientX, e.clientY);
      sayLine(line, 3000);
    });
  }

  document.addEventListener("pointerdown", (e) => {
    if (e.target.closest("#doraCompanion, input, textarea, select")) return;
    moveDoraTo(e.clientX, e.clientY);
  }, { passive: true });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initMiniDoraemon, { once: true });
} else {
  initMiniDoraemon();
}


init();