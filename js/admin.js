import {
  supabase,
  isSupabaseConfigured,
  observeAuthState,
  loginWithEmail,
  logoutCurrentUser
} from "./supabase-client.js";
import {
  onFailoverStateChange,
  generateIdempotencyKey,
  getAdminDashboardApi,
  getAdminUsersApi,
  setAdminUserBlockApi,
  getAdminTopupsApi,
  approveAdminTopupApi,
  rejectAdminTopupApi,
  getAdminWithdrawalsApi,
  approveAdminWithdrawalApi,
  rejectAdminWithdrawalApi,
  getAdminDisputesApi,
  resolveAdminDisputeApi,
  getAdminTasksApi,
  deleteAdminTaskApi,
  getAdminLogsApi
} from "./api.js";

const DIAMOND_UNIT = "diamonds";
const DIAMOND_ICON = "💎";
const ADMIN_CACHE_TTL_MS = 60 * 1000;

let adminInflightLoadPromise = null;
let lastAdminLoadAt = 0;
let adminRealtimeChannel = null;
let adminRealtimeDebounce = null;
const activeAdminActions = new Set();

function formatDiamonds(amount) {
  return `${Number(amount || 0)} ${DIAMOND_UNIT} ${DIAMOND_ICON}`;
}

export const adminState = {
  supabaseUser: null,
  profile: null,
  isAuthorizedAdmin: false,
  activeTab: "overview",
  metrics: null,
  users: [],
  tasks: [],
  topups: [],
  withdrawals: [],
  disputes: [],
  transactions: [],
  auditLogs: [],
  pendingConfirmAction: null
};

const $ = (id) => document.getElementById(id);

function setHidden(el, hidden) {
  if (!el) return;
  el.classList.toggle("is-hidden", Boolean(hidden));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatTimestamp(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function pickFirst(obj, keys, fallback = "") {
  if (!obj || typeof obj !== "object") return fallback;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") {
      return obj[key];
    }
  }
  return fallback;
}

async function runAdminGuardedAction(key, button, asyncFn) {
  if (activeAdminActions.has(key)) {
    showAdminToast("Action already in progress, please wait...", "info");
    return;
  }
  activeAdminActions.add(key);
  const prevDisabled = button ? Boolean(button.disabled) : false;
  if (button) button.disabled = true;
  try {
    return await asyncFn();
  } finally {
    activeAdminActions.delete(key);
    if (button && !prevDisabled) button.disabled = false;
  }
}

function getUserDisplayName(userId, fallbackName = "") {
  const cleanFallback = String(fallbackName || "").trim();
  if (cleanFallback) return cleanFallback;
  const uid = String(userId || "").trim();
  if (!uid) return "Unknown User";
  const found = (adminState.users || []).find(
    (u) => String(u.uid || u.id || "") === uid
  );
  return found?.name || found?.full_name || found?.email || "User";
}

function getTaskDisplayTitle(taskId, fallbackTitle = "") {
  const cleanFallback = String(fallbackTitle || "").trim();
  if (cleanFallback) return cleanFallback;
  const tid = String(taskId || "").trim();
  if (!tid) return "Task";
  const found = (adminState.tasks || []).find((t) => String(t.id || "") === tid);
  return found?.title || "Task";
}

export function showAdminToast(message, type = "info") {
  const container = $("toastContainer");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast anim-slide-up ${
    type === "success" ? "toast--success" : type === "error" ? "toast--error" : ""
  }`;
  el.textContent = String(message || "");
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

export function openAdminModal(id) {
  setHidden($(id), false);
}

export function closeAdminModal(id) {
  setHidden($(id), true);
}

function openFeaturesDrawer() {
  const drawer = $("adminFeaturesDrawer");
  if (!drawer) return;
  setHidden(drawer, false);
  drawer.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
}

function closeFeaturesDrawer() {
  const drawer = $("adminFeaturesDrawer");
  if (!drawer) return;
  setHidden(drawer, true);
  drawer.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
}

function openAdminImagePreview(url, title = "Payment Proof Screenshot") {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) {
    showAdminToast("No payment proof screenshot attached.", "info");
    return;
  }
  const imgEl = $("fullSizePreviewImg");
  if (imgEl) imgEl.src = cleanUrl;
  if ($("imagePreviewTitle")) $("imagePreviewTitle").textContent = title;
  openAdminModal("imagePreviewModal");
}

function renderProofThumbnail(proofUrl, title = "Payment Proof") {
  const cleanUrl = String(proofUrl || "").trim();
  if (!cleanUrl) {
    return `<span class="text-muted">No proof</span>`;
  }
  return `
    <div style="display:flex;align-items:center;gap:6px;">
      <img
        src="${escapeHtml(cleanUrl)}"
        alt="${escapeHtml(title)}"
        loading="lazy"
        class="proof-thumb adm-proof-zoom"
        data-url="${escapeHtml(cleanUrl)}"
        data-title="${escapeHtml(title)}"
        style="width:48px;height:48px;object-fit:cover;border-radius:6px;border:1px solid rgba(255,215,0,0.35);cursor:pointer;"
      />
      <button
        type="button"
        class="btn btn--ghost btn--xs adm-proof-zoom"
        data-url="${escapeHtml(cleanUrl)}"
        data-title="${escapeHtml(title)}"
      >
        View
      </button>
    </div>
  `;
}

function bindProofZoomListeners(root = document) {
  root.querySelectorAll(".adm-proof-zoom").forEach((el) => {
    if (el.dataset.zoomBound === "true") return;
    el.dataset.zoomBound = "true";
    el.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const url = el.getAttribute("data-url");
      const title = el.getAttribute("data-title") || "Payment Proof Screenshot";
      openAdminImagePreview(url, title);
    });
  });
}

function setFormError(id, msg) {
  const el = $(id);
  if (!el) return;
  el.textContent = msg || "";
  setHidden(el, !msg);
}

export function openAdminConfirm({ title, message, showNote = false, placeholder = "", onProceed }) {
  if ($("confirmModalTitle")) $("confirmModalTitle").textContent = title || "Confirm Admin Action";
  if ($("confirmModalMessage")) $("confirmModalMessage").textContent = message || "Are you sure?";
  const noteGroup = $("confirmNoteGroup");
  const noteInput = $("confirmNoteInput");
  if (noteGroup && noteInput) {
    setHidden(noteGroup, !showNote);
    noteInput.value = "";
    noteInput.placeholder = placeholder || "Enter reference or decision note...";
  }
  adminState.pendingConfirmAction = typeof onProceed === "function" ? onProceed : null;
  openAdminModal("confirmModal");
}

function renderFailoverBanner() {
  const banner = $("globalBanner");
  const retryBtn = $("retryConnectionBtn");
  setHidden(banner, true);
  setHidden(retryBtn, true);
}

function updateAdminAccessUI() {
  const signedIn = Boolean(adminState.supabaseUser);
  const authorized = signedIn && adminState.isAuthorizedAdmin;

  setHidden($("adminLoginOpenBtn"), signedIn);
  setHidden($("userChip"), !signedIn);
  setHidden($("adminLogoutBtn"), !signedIn);
  setHidden($("adminAccessDeniedCard"), authorized);
  setHidden($("adminConsoleBody"), !authorized);
}

export function renderAdminDashboardMetrics(metrics) {
  const m = metrics || {};
  if ($("admTotalUsers")) $("admTotalUsers").textContent = String(Number(m.totalUsers || 0));
  if ($("admActiveBlockedHint")) {
    $("admActiveBlockedHint").textContent = `Active: ${Number(m.activeUsers || 0)} | Blocked: ${Number(
      m.blockedUsers || 0
    )}`;
  }
  if ($("admTasksSummary")) {
    $("admTasksSummary").textContent = `${Number(m.activeTasks || 0)} / ${Number(
      m.completedTasks || 0
    )}`;
  }
  if ($("admSubmissionsSummary")) {
    $("admSubmissionsSummary").textContent = `${Number(m.pendingSubmissions || 0)} / ${Number(
      m.disputedSubmissions || 0
    )}`;
  }
  if ($("admPendingWithdrawals")) {
    $("admPendingWithdrawals").textContent = String(Number(m.pendingWithdrawals || 0));
  }
  if ($("admTopupFees")) $("admTopupFees").textContent = formatDiamonds(m.topupFees);
  if ($("admCancelFees")) $("admCancelFees").textContent = formatDiamonds(m.cancellationFees);
  if ($("admWithdrawFees")) $("admWithdrawFees").textContent = formatDiamonds(m.withdrawalFees);
  if ($("admTotalProfit")) $("admTotalProfit").textContent = formatDiamonds(m.totalProfit);
}

export function renderAdminTopupsTable(topups) {
  const tbody = $("adminTopupsBody");
  if (!tbody) return;

  if (!Array.isArray(topups) || topups.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="text-muted">No topup requests found.</td></tr>`;
    return;
  }

  tbody.innerHTML = topups
    .map((t) => {
      const status = String(t.status || "pending");
      const pillClass =
        status === "approved"
          ? "pill--success"
          : status === "rejected"
          ? "pill--danger"
          : "pill--warning";

      const proofUrl =
        t.proof_image ||
        t.proofImage ||
        t.proof_url ||
        t.payment_proof ||
        t.screenshot ||
        "";
      const holder = t.account_holder || t.accountHolder || "";
      const channel = t.channel || t.method || "";
      const ref = t.reference || t.ref || "";
      const uid = String(t.userId || t.user_id || "");
      const uname = getUserDisplayName(uid);

      return `
        <tr>
          <td>
            <strong>${escapeHtml(uname)}</strong><br/>
            <code>${escapeHtml(uid.slice(0, 10))}…</code>
          </td>
          <td><strong>${escapeHtml(formatDiamonds(t.amount))}</strong></td>
          <td>${escapeHtml(formatDiamonds(t.fee))}</td>
          <td><strong>${escapeHtml(formatDiamonds(t.netAmount ?? t.net_amount ?? 0))}</strong></td>
          <td>
            <div>${escapeHtml(channel)}${ref ? ` — ${escapeHtml(ref)}` : ""}</div>
            ${holder ? `<small class="text-muted">Holder: ${escapeHtml(holder)}</small>` : ""}
          </td>
          <td>${renderProofThumbnail(proofUrl, `Topup Proof (${channel || "Topup"})`)}</td>
          <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
          <td>
            ${
              status === "pending"
                ? `<div class="toolbar">
                    <button type="button" class="btn btn--success btn--xs anim-pop adm-approve-topup" data-id="${escapeHtml(t.id)}">Approve</button>
                    <button type="button" class="btn btn--danger btn--xs anim-pop adm-reject-topup" data-id="${escapeHtml(t.id)}">Reject</button>
                  </div>`
                : "—"
            }
          </td>
        </tr>
      `;
    })
    .join("");

  bindProofZoomListeners(tbody);

  tbody.querySelectorAll(".adm-approve-topup").forEach((btn) => {
    btn.addEventListener("click", () => {
      const topupId = btn.getAttribute("data-id");
      if (!topupId) return;
      const idemKey = generateIdempotencyKey(`adm_topup_ok_${topupId}`);
      openAdminConfirm({
        title: "Approve Topup Request?",
        message: "Confirm payment receipt has been verified. Net diamonds will be credited.",
        showNote: true,
        placeholder: "Verified payment TID / note",
        onProceed: async (note) => {
          try {
            await approveAdminTopupApi(topupId, note, idemKey);
            showAdminToast("Topup approved and net diamonds credited.", "success");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to approve topup.", "error");
          }
        }
      });
    });
  });

  tbody.querySelectorAll(".adm-reject-topup").forEach((btn) => {
    btn.addEventListener("click", () => {
      const topupId = btn.getAttribute("data-id");
      if (!topupId) return;
      openAdminConfirm({
        title: "Reject Topup Request?",
        message: "Reject this unverified or invalid topup request?",
        showNote: true,
        placeholder: "Reason for rejection",
        onProceed: async (note) => {
          try {
            await rejectAdminTopupApi(topupId, note);
            showAdminToast("Topup request rejected.", "info");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to reject topup.", "error");
          }
        }
      });
    });
  });
}

export function renderAdminWithdrawalsTable(withdrawals) {
  const tbody = $("adminWithdrawalsBody");
  if (!tbody) return;

  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" class="text-muted">No withdrawal requests found.</td></tr>`;
    return;
  }

  tbody.innerHTML = withdrawals
    .map((w) => {
      const status = String(w.status || "pending");
      const pillClass =
        status === "approved"
          ? "pill--success"
          : status === "rejected"
          ? "pill--danger"
          : "pill--warning";

      const proofUrl =
        w.proof_image ||
        w.proofImage ||
        w.proof_url ||
        w.screenshot ||
        "";
      const holder = w.account_holder || w.accountHolder || "";
      const accNo = w.number || w.account_number || w.accountNumber || "";
      const netVal = Number(w.netAmount ?? w.net_amount ?? 0);
      const uid = String(w.userId || w.user_id || "");
      const uname = getUserDisplayName(uid, holder);

      return `
        <tr>
          <td>
            <strong>${escapeHtml(uname)}</strong><br/>
            <code>${escapeHtml(uid.slice(0, 10))}…</code>
          </td>
          <td>${escapeHtml(w.method || "")}</td>
          <td>
            <code>${escapeHtml(accNo)}</code>
            ${holder ? `<br/><small class="text-muted">Holder: ${escapeHtml(holder)}</small>` : ""}
          </td>
          <td><strong>${escapeHtml(formatDiamonds(w.amount))}</strong></td>
          <td>${escapeHtml(formatDiamonds(w.fee))}</td>
          <td><strong>${escapeHtml(formatDiamonds(netVal))}</strong></td>
          <td>${renderProofThumbnail(proofUrl, `Withdrawal Proof (${w.method || "Withdrawal"})`)}</td>
          <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
          <td>
            ${
              status === "pending"
                ? `<div class="toolbar">
                    <button type="button" class="btn btn--success btn--xs anim-pop adm-approve-wd" data-id="${escapeHtml(w.id)}" data-net="${netVal}" data-method="${escapeHtml(w.method || "")}">Mark Paid</button>
                    <button type="button" class="btn btn--danger btn--xs anim-pop adm-reject-wd" data-id="${escapeHtml(w.id)}">Reject &amp; Refund</button>
                  </div>`
                : escapeHtml(w.paymentRef || w.payment_ref || "—")
            }
          </td>
        </tr>
      `;
    })
    .join("");

  bindProofZoomListeners(tbody);

  tbody.querySelectorAll(".adm-approve-wd").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wdId = btn.getAttribute("data-id");
      const net = btn.getAttribute("data-net");
      const method = btn.getAttribute("data-method");
      if (!wdId) return;
      openAdminConfirm({
        title: "Confirm Manual Payout?",
        message: `Only mark paid AFTER sending ${formatDiamonds(net)} net payout via ${method}. Enter payment reference below.`,
        showNote: true,
        placeholder: `${method} transaction ID / reference`,
        onProceed: async (paymentRef) => {
          try {
            await approveAdminWithdrawalApi(wdId, paymentRef);
            showAdminToast("Withdrawal approved and marked paid.", "success");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to approve withdrawal.", "error");
          }
        }
      });
    });
  });

  tbody.querySelectorAll(".adm-reject-wd").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wdId = btn.getAttribute("data-id");
      if (!wdId) return;
      const idemKey = generateIdempotencyKey(`adm_wd_no_${wdId}`);
      openAdminConfirm({
        title: "Reject & Refund Withdrawal?",
        message: "Reject this withdrawal and refund the diamonds back to the user's available balance?",
        showNote: true,
        placeholder: "Reason for rejection",
        onProceed: async (reason) => {
          try {
            await rejectAdminWithdrawalApi(wdId, reason, idemKey);
            showAdminToast("Withdrawal rejected and diamonds refunded.", "info");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to reject withdrawal.", "error");
          }
        }
      });
    });
  });
}

async function gatherUserCompleteRecord(userObj) {
  const uid = String(pickFirst(userObj, ["uid", "id", "user_id"], "")).trim();
  const matchesId = (rec) => {
    if (!rec || typeof rec !== "object" || !uid) return false;
    const candidates = [
      rec.userId,
      rec.user_id,
      rec.uid,
      rec.workerId,
      rec.worker_id,
      rec.posterId,
      rec.poster_id,
      rec.authorId,
      rec.author_id
    ].map((v) => String(v || "").trim());
    return candidates.includes(uid);
  };

  const extraCalls = [];
  if (!adminState.tasks?.length) {
    extraCalls.push(
      getAdminTasksApi()
        .then((r) => {
          adminState.tasks = Array.isArray(r?.data?.tasks) ? r.data.tasks : [];
        })
        .catch(() => {})
    );
  }
  if (!adminState.disputes?.length) {
    extraCalls.push(
      getAdminDisputesApi()
        .then((r) => {
          adminState.disputes = Array.isArray(r?.data?.disputes) ? r.data.disputes : [];
        })
        .catch(() => {})
    );
  }
  if (!adminState.transactions?.length && !adminState.auditLogs?.length) {
    extraCalls.push(
      getAdminLogsApi()
        .then((r) => {
          adminState.transactions = Array.isArray(r?.data?.transactions) ? r.data.transactions : [];
          adminState.auditLogs = Array.isArray(r?.data?.auditLogs) ? r.data.auditLogs : [];
        })
        .catch(() => {})
    );
  }

  if (extraCalls.length) {
    await Promise.all(extraCalls);
  }

  return {
    uid,
    tasks: (adminState.tasks || []).filter(matchesId),
    topups: (adminState.topups || []).filter(matchesId),
    withdrawals: (adminState.withdrawals || []).filter(matchesId),
    disputes: (adminState.disputes || []).filter(matchesId),
    transactions: (adminState.transactions || []).filter(matchesId),
    auditLogs: (adminState.auditLogs || []).filter((a) => {
      const targetId = String(a?.targetId || "").trim();
      const adminUid = String(a?.adminUid || "").trim();
      return targetId === uid || adminUid === uid;
    })
  };
}

export async function openUserCompleteDetailsModal(userId) {
  const targetId = String(userId || "").trim();
  const userObj = (adminState.users || []).find(
    (u) => String(pickFirst(u, ["uid", "id", "user_id"], "")).trim() === targetId
  );

  if (!userObj) {
    showAdminToast("User record not found.", "error");
    return;
  }

  const name = pickFirst(userObj, ["name", "full_name", "username"], "User");
  const email = pickFirst(userObj, ["email"], "—");
  const phone = pickFirst(userObj, ["phone", "mobile", "phone_number"], "—");
  const role = pickFirst(userObj, ["role"], "user");
  const blocked = Boolean(pickFirst(userObj, ["isBlocked", "is_blocked", "blocked"], false));
  const diamonds = pickFirst(userObj, ["diamonds", "balance"], 0);
  const held = pickFirst(userObj, ["heldDiamonds", "held_diamonds", "held"], 0);
  const uid = String(pickFirst(userObj, ["uid", "id", "user_id"], "—"));
  const createdAt = pickFirst(userObj, ["createdAt", "created_at", "joinedAt"], "");
  const updatedAt = pickFirst(userObj, ["updatedAt", "updated_at", "lastSeen"], "");

  if ($("userDetailsModalTitle")) {
    $("userDetailsModalTitle").textContent = `${name} — Complete Details`;
  }

  const bodyEl = $("userDetailsModalBody");
  if (bodyEl) {
    bodyEl.innerHTML = `<div class="state-box"><div class="spinner anim-spin"></div><p>Loading complete user records...</p></div>`;
  }
  openAdminModal("userDetailsModal");

  const activity = await gatherUserCompleteRecord(userObj);

  const extraFieldsHtml = Object.entries(userObj)
    .filter(
      ([k]) =>
        ![
          "name",
          "full_name",
          "username",
          "email",
          "phone",
          "mobile",
          "phone_number",
          "role",
          "isBlocked",
          "is_blocked",
          "blocked",
          "diamonds",
          "balance",
          "heldDiamonds",
          "held_diamonds",
          "held",
          "uid",
          "id",
          "user_id",
          "createdAt",
          "created_at",
          "joinedAt",
          "updatedAt",
          "updated_at",
          "lastSeen"
        ].includes(k)
    )
    .map(([k, v]) => {
      const displayVal = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—");
      return `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(displayVal)}</dd></div>`;
    })
    .join("");

  if (!bodyEl) return;

  bodyEl.innerHTML = `
    <div class="card">
      <div class="profile-card__header" style="margin-bottom:10px;padding-bottom:8px;">
        <div>
          <h3 class="profile-card__title">${escapeHtml(name)}</h3>
          <span class="pill ${blocked ? "pill--danger" : "pill--success"}">${blocked ? "Blocked" : "Active"}</span>
          <span class="pill">${escapeHtml(role)}</span>
        </div>
        <button
          type="button"
          class="btn btn--ghost btn--xs adm-copy-uid"
          data-uid="${escapeHtml(uid)}"
        >
          Copy UID
        </button>
      </div>

      <dl class="detail-list">
        <div><dt>Full Name</dt><dd>${escapeHtml(name)}</dd></div>
        <div><dt>Email</dt><dd>${escapeHtml(email)}</dd></div>
        <div><dt>Phone</dt><dd>${escapeHtml(phone)}</dd></div>
        <div><dt>UID</dt><dd><code>${escapeHtml(uid)}</code></dd></div>
        <div><dt>Available Diamonds</dt><dd>${escapeHtml(formatDiamonds(diamonds))}</dd></div>
        <div><dt>Held Diamonds</dt><dd>${escapeHtml(formatDiamonds(held))}</dd></div>
        <div><dt>Created At</dt><dd>${escapeHtml(formatTimestamp(createdAt))}</dd></div>
        <div><dt>Updated At</dt><dd>${escapeHtml(formatTimestamp(updatedAt))}</dd></div>
        ${extraFieldsHtml}
      </dl>
    </div>

    <div class="card">
      <h3 class="profile-card__title">Activity Summary</h3>
      <div class="stats-grid" style="margin-top:8px;">
        <div class="stat-card">
          <span class="stat-card__label">Tasks</span>
          <strong class="stat-card__value">${activity.tasks.length}</strong>
        </div>
        <div class="stat-card">
          <span class="stat-card__label">Topups</span>
          <strong class="stat-card__value">${activity.topups.length}</strong>
        </div>
        <div class="stat-card">
          <span class="stat-card__label">Withdrawals</span>
          <strong class="stat-card__value">${activity.withdrawals.length}</strong>
        </div>
        <div class="stat-card">
          <span class="stat-card__label">Transactions</span>
          <strong class="stat-card__value">${activity.transactions.length}</strong>
        </div>
      </div>

      ${
        activity.tasks.length
          ? `<div style="margin-top:12px;">
              <strong>Tasks (${activity.tasks.length}):</strong>
              <ul style="margin:6px 0 0 16px;font-size:0.82rem;">
                ${activity.tasks
                  .map(
                    (t) =>
                      `<li><strong>${escapeHtml(t.title || "Task")}</strong> — ${escapeHtml(
                        formatDiamonds(t.reward)
                      )} (${escapeHtml(t.status || "open")})</li>`
                  )
                  .join("")}
              </ul>
            </div>`
          : ""
      }

      ${
        activity.topups.length
          ? `<div style="margin-top:12px;">
              <strong>Topups (${activity.topups.length}):</strong>
              <ul style="margin:6px 0 0 16px;font-size:0.82rem;">
                ${activity.topups
                  .map(
                    (tp) =>
                      `<li>${escapeHtml(formatDiamonds(tp.amount))} via ${escapeHtml(
                        tp.channel || tp.method || "—"
                      )} — <strong>${escapeHtml(tp.status || "pending")}</strong></li>`
                  )
                  .join("")}
              </ul>
            </div>`
          : ""
      }

      ${
        activity.withdrawals.length
          ? `<div style="margin-top:12px;">
              <strong>Withdrawals (${activity.withdrawals.length}):</strong>
              <ul style="margin:6px 0 0 16px;font-size:0.82rem;">
                ${activity.withdrawals
                  .map(
                    (wd) =>
                      `<li>${escapeHtml(formatDiamonds(wd.amount))} via ${escapeHtml(
                        wd.method || "—"
                      )} (${escapeHtml(wd.number || wd.account_number || "—")}) — <strong>${escapeHtml(
                        wd.status || "pending"
                      )}</strong></li>`
                  )
                  .join("")}
              </ul>
            </div>`
          : ""
      }

      ${
        activity.disputes.length
          ? `<div style="margin-top:12px;">
              <strong>Disputes (${activity.disputes.length}):</strong>
              <ul style="margin:6px 0 0 16px;font-size:0.82rem;">
                ${activity.disputes
                  .map(
                    (ds) =>
                      `<li>Submission <code>${escapeHtml(String(ds.id || "").slice(0, 10))}…</code> — <strong>${escapeHtml(
                        ds.status || "rejected"
                      )}</strong> (${escapeHtml(ds.workerNote || "—")})</li>`
                  )
                  .join("")}
              </ul>
            </div>`
          : ""
      }

      ${
        activity.transactions.length
          ? `<div style="margin-top:12px;">
              <strong>Transactions (${activity.transactions.length}):</strong>
              <ul style="margin:6px 0 0 16px;font-size:0.82rem;">
                ${activity.transactions
                  .map(
                    (tx) =>
                      `<li>[${escapeHtml(tx.type || "tx")}] ${escapeHtml(
                        formatDiamonds(tx.amount)
                      )} — ${escapeHtml(tx.description || "—")}</li>`
                  )
                  .join("")}
              </ul>
            </div>`
          : ""
      }

      ${
        activity.auditLogs.length
          ? `<div style="margin-top:12px;">
              <strong>Audit Logs (${activity.auditLogs.length}):</strong>
              <ul style="margin:6px 0 0 16px;font-size:0.82rem;">
                ${activity.auditLogs
                  .map(
                    (al) =>
                      `<li><strong>${escapeHtml(al.action || "action")}</strong> — ${escapeHtml(
                        formatTimestamp(al.createdAt)
                      )}</li>`
                  )
                  .join("")}
              </ul>
            </div>`
          : ""
      }
    </div>
  `;

  bodyEl.querySelector(".adm-copy-uid")?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(uid);
      showAdminToast("UID copied to clipboard.", "success");
    } catch {
      showAdminToast(uid, "info");
    }
  });
}

export function renderAdminUsersTable(users) {
  const tbody = $("adminUsersBody");
  if (!tbody) return;

  if (!Array.isArray(users) || users.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-muted">No users found.</td></tr>`;
    return;
  }

  tbody.innerHTML = users
    .map((u) => {
      const blocked = Boolean(u.isBlocked);
      const uidVal = String(u.uid || u.id || "");
      return `
        <tr>
          <td>
            <button
              type="button"
              class="btn btn--ghost btn--xs adm-view-user"
              data-uid="${escapeHtml(uidVal)}"
              style="padding:4px 8px;font-weight:800;text-align:left;"
            >
              ${escapeHtml(u.name || "User")}
            </button>
          </td>
          <td>${escapeHtml(u.email || "")}<br/><span class="text-muted">${escapeHtml(u.phone || "")}</span></td>
          <td><strong>${escapeHtml(formatDiamonds(u.diamonds))}</strong></td>
          <td>${escapeHtml(formatDiamonds(u.heldDiamonds))}</td>
          <td><span class="pill">${escapeHtml(u.role || "user")}</span></td>
          <td><span class="pill ${blocked ? "pill--danger" : "pill--success"}">${blocked ? "Blocked" : "Active"}</span></td>
          <td>
            <button
              type="button"
              class="btn ${blocked ? "btn--success" : "btn--danger"} btn--xs anim-pop adm-toggle-block"
              data-uid="${escapeHtml(uidVal)}"
              data-next-blocked="${blocked ? "false" : "true"}"
              data-name="${escapeHtml(u.name || "User")}"
            >
              ${blocked ? "Unblock" : "Block"}
            </button>
          </td>
        </tr>
      `;
    })
    .join("");

  tbody.querySelectorAll(".adm-view-user").forEach((btn) => {
    btn.addEventListener("click", () => {
      const uid = btn.getAttribute("data-uid");
      if (uid) openUserCompleteDetailsModal(uid);
    });
  });

  tbody.querySelectorAll(".adm-toggle-block").forEach((btn) => {
    btn.addEventListener("click", () => {
      const uid = btn.getAttribute("data-uid");
      const nextBlocked = btn.getAttribute("data-next-blocked") === "true";
      const name = btn.getAttribute("data-name") || "this user";
      if (!uid) return;

      openAdminConfirm({
        title: nextBlocked ? "Block User Account?" : "Unblock User Account?",
        message: `${nextBlocked ? "Block" : "Unblock"} ${name} (${uid})?`,
        showNote: false,
        onProceed: async () => {
          try {
            await setAdminUserBlockApi(uid, nextBlocked);
            showAdminToast(nextBlocked ? "User blocked." : "User unblocked.", "success");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to update user status.", "error");
          }
        }
      });
    });
  });
}

function renderAdminDisputesList(disputes) {
  const container = $("adminDisputesList");
  if (!container) return;

  if (!Array.isArray(disputes) || !disputes.length) {
    container.innerHTML = `<div class="state-box"><p class="state-box__title">No disputed or rejected submissions</p></div>`;
    return;
  }

  container.innerHTML = disputes
    .map((d) => {
      const status = String(d.status || "rejected");
      const isResolved = status === "approved" || status === "resolved_rejected";
      const pillClass = isResolved ? "pill--success" : "pill--warning";

      const taskTitle = getTaskDisplayTitle(d.taskId, d.taskTitle || d.task_title);
      const workerName = getUserDisplayName(d.workerId, d.workerName || d.worker_name);
      const posterName = getUserDisplayName(d.posterId, d.posterName || d.poster_name);

      return `
        <article class="list-item-card card anim-slide-up" data-dispute-id="${escapeHtml(d.id)}">
          <div class="task-card__top">
            <div>
              <strong>Submission: <code>${escapeHtml(d.id)}</code></strong>
              <div class="text-muted" style="margin-top:4px;">
                <strong>Task:</strong> ${escapeHtml(taskTitle)} (<code>${escapeHtml(String(d.taskId || "").slice(0, 10))}…</code>)<br/>
                <strong>Worker:</strong> ${escapeHtml(workerName)} (<code>${escapeHtml(String(d.workerId || "").slice(0, 10))}…</code>)<br/>
                <strong>Poster:</strong> ${escapeHtml(posterName)} (<code>${escapeHtml(String(d.posterId || "").slice(0, 10))}…</code>)
              </div>
            </div>
            <span class="pill ${pillClass}">${escapeHtml(status)}</span>
          </div>

          <p style="margin:10px 0 6px;"><strong>Worker Note:</strong> ${escapeHtml(d.workerNote || "—")}</p>
          ${
            d.rejectionReason
              ? `<p class="text-muted" style="margin:0 0 8px;">Poster Note: ${escapeHtml(d.rejectionReason)}</p>`
              : ""
          }

          <div class="proof-pair">
            ${
              d.proof1
                ? `<img
                    src="${escapeHtml(d.proof1)}"
                    alt="Dispute Screenshot 1"
                    loading="lazy"
                    class="proof-thumb adm-proof-zoom"
                    data-url="${escapeHtml(d.proof1)}"
                    data-title="Dispute Screenshot 1"
                  />`
                : ""
            }
            ${
              d.proof2
                ? `<img
                    src="${escapeHtml(d.proof2)}"
                    alt="Dispute Screenshot 2"
                    loading="lazy"
                    class="proof-thumb adm-proof-zoom"
                    data-url="${escapeHtml(d.proof2)}"
                    data-title="Dispute Screenshot 2"
                  />`
                : ""
            }
          </div>

          ${
            !isResolved
              ? `<div class="modal__footer-actions" style="margin-top:12px;">
                  <button
                    type="button"
                    class="btn btn--danger btn--xs anim-pop adm-rule-reject"
                    data-sub-id="${escapeHtml(d.id)}"
                  >
                    Uphold Rejection
                  </button>
                  <button
                    type="button"
                    class="btn btn--success btn--xs anim-pop adm-rule-approve"
                    data-sub-id="${escapeHtml(d.id)}"
                  >
                    Approve Worker &amp; Pay Reward
                  </button>
                </div>`
              : `<p class="text-muted" style="margin:8px 0 0;">Final Decision: <strong>${escapeHtml(
                  d.adminDecision || status
                )}</strong>${d.adminNote ? ` — ${escapeHtml(d.adminNote)}` : ""}</p>`
          }
        </article>
      `;
    })
    .join("");

  bindProofZoomListeners(container);

  container.querySelectorAll(".adm-rule-approve").forEach((btn) => {
    btn.addEventListener("click", () => {
      const subId = btn.getAttribute("data-sub-id");
      if (!subId) return;
      const idemKey = generateIdempotencyKey(`disp_ok_${subId}`);
      openAdminConfirm({
        title: "Rule in Favor of Worker?",
        message: "Release the held diamonds reward from the poster to the worker?",
        showNote: true,
        placeholder: "Admin ruling note",
        onProceed: async (note) => {
          try {
            await resolveAdminDisputeApi(subId, "approve_worker", note, idemKey);
            showAdminToast("Dispute resolved: reward credited to worker.", "success");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to resolve dispute.", "error");
          }
        }
      });
    });
  });

  container.querySelectorAll(".adm-rule-reject").forEach((btn) => {
    btn.addEventListener("click", () => {
      const subId = btn.getAttribute("data-sub-id");
      if (!subId) return;
      const idemKey = generateIdempotencyKey(`disp_no_${subId}`);
      openAdminConfirm({
        title: "Uphold Poster Rejection?",
        message: "Finalize this submission as rejected?",
        showNote: true,
        placeholder: "Admin ruling note",
        onProceed: async (note) => {
          try {
            await resolveAdminDisputeApi(subId, "uphold_rejection", note, idemKey);
            showAdminToast("Dispute resolved: rejection upheld.", "info");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to resolve dispute.", "error");
          }
        }
      });
    });
  });
}

export async function loadAdminDisputes() {
  if (!adminState.supabaseUser || !adminState.isAuthorizedAdmin) return;
  try {
    const res = await getAdminDisputesApi();
    adminState.disputes = Array.isArray(res?.data?.disputes) ? res.data.disputes : [];
    renderAdminDisputesList(adminState.disputes);
  } catch (err) {
    showAdminToast(err?.message || "Failed to load disputes.", "error");
  }
}

function renderAdminTasksModerationTable(tasks) {
  const tbody = $("adminTasksBody");
  if (!tbody) return;

  if (!Array.isArray(tasks) || tasks.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-muted">No tasks found.</td></tr>`;
    return;
  }

  tbody.innerHTML = tasks
    .map((t) => {
      const status = String(t.status || "open");
      const pillClass =
        status === "open" || status === "active"
          ? "pill--success"
          : status === "completed"
          ? "pill--accent"
          : "pill--danger";
      const posterName = getUserDisplayName(t.posterId, t.posterName || t.poster_name);
      const alreadyDeleted = Boolean(t.moderatedDeleted || status === "cancelled" || status === "deleted");

      return `
        <tr>
          <td>
            <strong>${escapeHtml(t.title || "Untitled")}</strong>
            ${t.moderatedDeleted ? `<br/><span class="pill pill--danger">Moderated</span>` : ""}
          </td>
          <td>
            <strong>${escapeHtml(posterName)}</strong><br/>
            <code>${escapeHtml(String(t.posterId || "").slice(0, 10))}…</code>
          </td>
          <td><strong>${escapeHtml(formatDiamonds(t.reward))}</strong></td>
          <td>${Number(t.filledWorkers || 0)} / ${Number(t.totalWorkers || 0)}</td>
          <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
          <td>
            ${
              !alreadyDeleted
                ? `<button
                    type="button"
                    class="btn btn--danger btn--xs anim-pop adm-delete-task"
                    data-task-id="${escapeHtml(t.id)}"
                    data-task-title="${escapeHtml(t.title || "Task")}"
                  >
                    Delete Task
                  </button>`
                : "—"
            }
          </td>
        </tr>
      `;
    })
    .join("");

  tbody.querySelectorAll(".adm-delete-task").forEach((btn) => {
    btn.addEventListener("click", () => {
      const taskId = btn.getAttribute("data-task-id");
      const taskTitle = btn.getAttribute("data-task-title") || "this task";
      if (!taskId) return;
      openAdminConfirm({
        title: "Delete Fake or Fraudulent Task?",
        message: `Remove "${taskTitle}" and refund any unspent held diamonds to the poster?`,
        showNote: true,
        placeholder: "Reason for task deletion",
        onProceed: async (reason) => {
          try {
            await deleteAdminTaskApi(taskId, reason);
            showAdminToast("Task removed and audit log recorded.", "success");
            await loadAdminOverviewData({ force: true });
          } catch (err) {
            showAdminToast(err?.message || "Failed to delete task.", "error");
          }
        }
      });
    });
  });
}

export async function loadAdminTasksModeration() {
  if (!adminState.supabaseUser || !adminState.isAuthorizedAdmin) return;
  try {
    const res = await getAdminTasksApi();
    adminState.tasks = Array.isArray(res?.data?.tasks) ? res.data.tasks : [];
    renderAdminTasksModerationTable(adminState.tasks);
  } catch (err) {
    showAdminToast(err?.message || "Failed to load tasks for moderation.", "error");
  }
}

function renderAdminLogsTables(txs, logs) {
  const txBody = $("adminTxBody");
  const auditBody = $("adminAuditBody");

  if (txBody) {
    txBody.innerHTML = Array.isArray(txs) && txs.length
      ? txs
          .map((tx) => {
            const uname = getUserDisplayName(tx.userId);
            const tname = tx.taskId ? getTaskDisplayTitle(tx.taskId) : "";
            return `
              <tr>
                <td><span class="pill">${escapeHtml(tx.type || "")}</span></td>
                <td>
                  <strong>${escapeHtml(uname)}</strong><br/>
                  <code>${escapeHtml(String(tx.userId || "").slice(0, 10))}…</code>
                </td>
                <td><strong>${escapeHtml(formatDiamonds(tx.amount))}</strong></td>
                <td>
                  ${
                    tx.taskId
                      ? `<div>${escapeHtml(tname)}</div><code>${escapeHtml(String(tx.taskId).slice(0, 8))}…</code>`
                      : "—"
                  }
                </td>
                <td>${escapeHtml(tx.description || "")}</td>
                <td>${escapeHtml(formatTimestamp(tx.createdAt))}</td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="6" class="text-muted">No financial transactions yet.</td></tr>`;
  }

  if (auditBody) {
    auditBody.innerHTML = Array.isArray(logs) && logs.length
      ? logs
          .map((a) => {
            const adminName = getUserDisplayName(a.adminUid, "Admin");
            return `
              <tr>
                <td><strong>${escapeHtml(a.action || "")}</strong></td>
                <td>
                  <strong>${escapeHtml(adminName)}</strong><br/>
                  <code>${escapeHtml(String(a.adminUid || "").slice(0, 10))}…</code>
                </td>
                <td>${escapeHtml(a.targetType || "")}: <code>${escapeHtml(String(a.targetId || "").slice(0, 10))}…</code></td>
                <td>${escapeHtml(JSON.stringify(a.details || {}))}</td>
                <td>${escapeHtml(formatTimestamp(a.createdAt))}</td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="5" class="text-muted">No audit logs recorded yet.</td></tr>`;
  }
}

export async function loadAdminLogs() {
  if (!adminState.supabaseUser || !adminState.isAuthorizedAdmin) return;
  try {
    const res = await getAdminLogsApi();
    adminState.transactions = Array.isArray(res?.data?.transactions) ? res.data.transactions : [];
    adminState.auditLogs = Array.isArray(res?.data?.auditLogs) ? res.data.auditLogs : [];
    renderAdminLogsTables(adminState.transactions, adminState.auditLogs);
  } catch (err) {
    showAdminToast(err?.message || "Failed to load logs.", "error");
  }
}

export async function loadAdminOverviewData({ force = false } = {}) {
  if (!adminState.supabaseUser || !adminState.isAuthorizedAdmin) return;

  if (adminInflightLoadPromise) return adminInflightLoadPromise;

  if (!force && lastAdminLoadAt && Date.now() - lastAdminLoadAt < ADMIN_CACHE_TTL_MS) {
    return;
  }

  adminInflightLoadPromise = (async () => {
    try {
      const [dashRes, usersRes, topupsRes, wdRes, tasksRes, disputesRes, logsRes] = await Promise.all([
        getAdminDashboardApi(),
        getAdminUsersApi(),
        getAdminTopupsApi(),
        getAdminWithdrawalsApi(),
        getAdminTasksApi(),
        getAdminDisputesApi(),
        getAdminLogsApi()
      ]);

      adminState.metrics = dashRes?.data?.metrics || null;
      adminState.users = Array.isArray(usersRes?.data?.users) ? usersRes.data.users : [];
      adminState.tasks = Array.isArray(tasksRes?.data?.tasks) ? tasksRes.data.tasks : [];
      adminState.topups = Array.isArray(topupsRes?.data?.topups) ? topupsRes.data.topups : [];
      adminState.withdrawals = Array.isArray(wdRes?.data?.withdrawals) ? wdRes.data.withdrawals : [];
      adminState.disputes = Array.isArray(disputesRes?.data?.disputes) ? disputesRes.data.disputes : [];
      adminState.transactions = Array.isArray(logsRes?.data?.transactions) ? logsRes.data.transactions : [];
      adminState.auditLogs = Array.isArray(logsRes?.data?.auditLogs) ? logsRes.data.auditLogs : [];

      lastAdminLoadAt = Date.now();

      renderAdminDashboardMetrics(adminState.metrics);
      renderAdminTopupsTable(adminState.topups);
      renderAdminWithdrawalsTable(adminState.withdrawals);
      renderAdminUsersTable(adminState.users);
      renderAdminTasksModerationTable(adminState.tasks);
      renderAdminDisputesList(adminState.disputes);
      renderAdminLogsTables(adminState.transactions, adminState.auditLogs);
    } catch (err) {
      if (err?.status === 403 || err?.code === "FORBIDDEN_ADMIN") {
        adminState.isAuthorizedAdmin = false;
        updateAdminAccessUI();
        showAdminToast("Admin access denied for this account.", "error");
      } else {
        showAdminToast(err?.message || "Failed to load admin data.", "error");
      }
    } finally {
      adminInflightLoadPromise = null;
    }
  })();

  return adminInflightLoadPromise;
}

function setupAdminRealtime() {
  if (!supabase || typeof supabase.channel !== "function" || adminRealtimeChannel) return;

  const scheduleAdminSync = () => {
    if (document.visibilityState !== "visible" || !adminState.isAuthorizedAdmin) return;
    if (adminRealtimeDebounce) clearTimeout(adminRealtimeDebounce);
    adminRealtimeDebounce = setTimeout(() => {
      adminRealtimeDebounce = null;
      loadAdminOverviewData({ force: true });
    }, 2200);
  };

  adminRealtimeChannel = supabase
    .channel("taskjobs-admin-rt")
    .on("postgres_changes", { event: "*", schema: "public", table: "topups" }, scheduleAdminSync)
    .on("postgres_changes", { event: "*", schema: "public", table: "withdrawals" }, scheduleAdminSync)
    .on("postgres_changes", { event: "*", schema: "public", table: "task_submissions" }, scheduleAdminSync)
    .on("postgres_changes", { event: "*", schema: "public", table: "tasks" }, scheduleAdminSync)
    .subscribe();
}

function teardownAdminRealtime() {
  if (adminRealtimeChannel && supabase) {
    try {
      supabase.removeChannel(adminRealtimeChannel);
    } catch {
      // Ignore cleanup error
    }
  }
  adminRealtimeChannel = null;
}

function switchAdminTab(tabName) {
  adminState.activeTab = tabName;
  document.querySelectorAll("[data-admintab]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-admintab") === tabName);
  });

  setHidden($("adminTabOverview"), tabName !== "overview");
  setHidden($("adminTabWithdrawals"), tabName !== "withdrawals");
  setHidden($("adminTabDisputes"), tabName !== "disputes");
  setHidden($("adminTabUsers"), tabName !== "users");
  setHidden($("adminTabTasks"), tabName !== "tasks");
  setHidden($("adminTabLogs"), tabName !== "logs");
  setHidden($("adminTabProfile"), tabName !== "profile");

  closeFeaturesDrawer();
}

function bindAdminEvents() {
  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = el.getAttribute("data-close-modal");
      if (target) closeAdminModal(target);
    });
  });

  $("adminSideToggleBtn")?.addEventListener("click", openFeaturesDrawer);
  $("closeAdminDrawerBtn")?.addEventListener("click", closeFeaturesDrawer);
  $("closeAdminDrawerBackdrop")?.addEventListener("click", closeFeaturesDrawer);

  $("adminLoginOpenBtn")?.addEventListener("click", () => {
    setFormError("adminLoginError", "");
    openAdminModal("adminAuthModal");
  });

  $("guardSignInBtn")?.addEventListener("click", () => {
    setFormError("adminLoginError", "");
    openAdminModal("adminAuthModal");
  });

  $("adminLogoutBtn")?.addEventListener("click", async () => {
    await runAdminGuardedAction("admin-logout", $("adminLogoutBtn"), async () => {
      teardownAdminRealtime();
      await logoutCurrentUser();
      adminState.isAuthorizedAdmin = false;
      lastAdminLoadAt = 0;
      updateAdminAccessUI();
      showAdminToast("Signed out.", "info");
    });
  });

  $("adminLoginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("adminLoginError", "");
    if (!isSupabaseConfigured) {
      setFormError("adminLoginError", "Configure SUPABASE_URL and SUPABASE_ANON_KEY in js/supabase-client.js first.");
      return;
    }

    const submitBtn = e.target?.querySelector('button[type="submit"]');
    const email = $("adminEmailInput")?.value || "";
    const password = $("adminPasswordInput")?.value || "";

    await runAdminGuardedAction("admin-login", submitBtn, async () => {
      try {
        await loginWithEmail({ email, password });
        closeAdminModal("adminAuthModal");
      } catch (err) {
        setFormError("adminLoginError", err?.message || "Sign in failed.");
      }
    });
  });

  $("adminRefreshBtn")?.addEventListener("click", async () => {
    await runAdminGuardedAction("admin-refresh", $("adminRefreshBtn"), async () => {
      await loadAdminOverviewData({ force: true });
      showAdminToast("Admin data refreshed.", "success");
    });
  });

  $("retryConnectionBtn")?.addEventListener("click", () => {
    if (adminState.supabaseUser) {
      loadAdminOverviewData({ force: true });
    }
  });

  document.querySelectorAll("[data-admintab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-admintab");
      if (tab) switchAdminTab(tab);
    });
  });

  $("confirmCancelBtn")?.addEventListener("click", () => {
    adminState.pendingConfirmAction = null;
    closeAdminModal("confirmModal");
  });

  $("confirmProceedBtn")?.addEventListener("click", async () => {
    const fn = adminState.pendingConfirmAction;
    const note = $("confirmNoteInput")?.value?.trim() || "";
    const btn = $("confirmProceedBtn");

    await runAdminGuardedAction("admin-confirm-proceed", btn, async () => {
      adminState.pendingConfirmAction = null;
      closeAdminModal("confirmModal");
      if (typeof fn === "function") {
        await fn(note);
      }
    });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && navigator.onLine && adminState.isAuthorizedAdmin) {
      loadAdminOverviewData({ force: false });
    }
  });

  window.addEventListener("beforeunload", () => {
    teardownAdminRealtime();
    if (adminRealtimeDebounce) clearTimeout(adminRealtimeDebounce);
  });
}

window.__taskjobsAdminLoadExtra = async () => {
  await Promise.all([
    loadAdminDisputes(),
    loadAdminTasksModeration(),
    loadAdminLogs()
  ]);
};

function initAdmin() {
  onFailoverStateChange(renderFailoverBanner);
  bindAdminEvents();
  switchAdminTab("overview");
  updateAdminAccessUI();

  observeAuthState(async (user, event) => {
    const prevUid = adminState.supabaseUser?.id ? String(adminState.supabaseUser.id) : "";
    const nextUid = user?.id ? String(user.id) : "";

    adminState.supabaseUser = user || null;
    if ($("headerUserName") && user) {
      $("headerUserName").textContent = user.email || "Admin";
    }

    if (!user) {
      if (event === "SIGNED_OUT" || !prevUid) {
        teardownAdminRealtime();
        adminState.isAuthorizedAdmin = false;
        lastAdminLoadAt = 0;
        updateAdminAccessUI();
      }
      return;
    }

    // Skip redundant reload on tab-switch TOKEN_REFRESHED / SIGNED_IN for same admin
    if (prevUid && prevUid === nextUid && adminState.isAuthorizedAdmin) {
      return;
    }

    try {
      await getAdminDashboardApi();
      adminState.isAuthorizedAdmin = true;
      updateAdminAccessUI();
      setupAdminRealtime();
      await loadAdminOverviewData({ force: prevUid !== nextUid });
    } catch {
      adminState.isAuthorizedAdmin = false;
      updateAdminAccessUI();
    }
  });
}

initAdmin();

