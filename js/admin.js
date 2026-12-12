/**
 * TaskJobs — Chhota Kaam - Pakka Paisa
 * Admin Console Controller for admin.html
 * Part 14: Admin Auth Guard, Dashboard Metrics, Profit Ledger, Topups, Withdrawals & User Blocking
 */

import {
  isFirebaseConfigured,
  observeAuthState,
  loginWithEmail,
  logoutCurrentUser,
  mapAuthError
} from "./firebase-config.js";
import {
  onFailoverStateChange,
  getLastFailoverState,
  generateIdempotencyKey,
  apiRequest,
  getAdminDashboardApi,
  getAdminUsersApi,
  setAdminUserBlockApi,
  approveAdminTopupApi,
  rejectAdminTopupApi,
  approveAdminWithdrawalApi,
  rejectAdminWithdrawalApi
} from "./api.js";

export const adminState = {
  firebaseUser: null,
  profile: null,
  isAuthorizedAdmin: false,
  activeTab: "withdrawals",
  metrics: null,
  users: [],
  topups: [],
  withdrawals: [],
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
  if (typeof ts.toDate === "function") return ts.toDate().toLocaleString();
  if (typeof ts.seconds === "number") return new Date(ts.seconds * 1000).toLocaleString();
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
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

/* ==========================================================================
   Failover Banner & Retry
   ========================================================================== */
function renderFailoverBanner(report) {
  const banner = $("globalBanner");
  const textEl = $("globalBannerText");
  const retryBtn = $("retryConnectionBtn");
  if (!banner || !textEl) return;

  if (report && report.failedAll) {
    textEl.textContent =
      report.lastError ||
      "Unable to reach Netlify, Vercel, or Render backend servers. Tap Retry.";
    setHidden(banner, false);
    setHidden(retryBtn, false);
  } else {
    setHidden(banner, true);
    setHidden(retryBtn, true);
  }
}

/* ==========================================================================
   Admin Access State & Dashboard Metrics
   ========================================================================== */
function updateAdminAccessUI() {
  const signedIn = Boolean(adminState.firebaseUser);
  const authorized = signedIn && adminState.isAuthorizedAdmin;

  setHidden($("adminLoginOpenBtn"), signedIn);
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
  if ($("admTopupFees")) $("admTopupFees").textContent = String(Number(m.topupFees || 0));
  if ($("admCancelFees")) $("admCancelFees").textContent = String(Number(m.cancellationFees || 0));
  if ($("admWithdrawFees")) $("admWithdrawFees").textContent = String(Number(m.withdrawalFees || 0));
  if ($("admTotalProfit")) $("admTotalProfit").textContent = String(Number(m.totalProfit || 0));
}

/* ==========================================================================
   Topups, Withdrawals & Users Rendering + Actions
   ========================================================================== */
export function renderAdminTopupsTable(topups) {
  const tbody = $("adminTopupsBody");
  if (!tbody) return;

  if (!Array.isArray(topups) || topups.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-muted">No topup requests found.</td></tr>`;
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

      return `
        <tr>
          <td><code>${escapeHtml(String(t.userId || "").slice(0, 10))}…</code></td>
          <td><strong>${Number(t.amount || 0)} ♦</strong></td>
          <td>${Number(t.fee || 0)} ♦</td>
          <td><strong>${Number(t.netAmount || 0)} ♦</strong></td>
          <td>${escapeHtml(t.channel || "")} — ${escapeHtml(t.reference || "")}</td>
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

  tbody.querySelectorAll(".adm-approve-topup").forEach((btn) => {
    btn.addEventListener("click", () => {
      const topupId = btn.getAttribute("data-id");
      if (!topupId) return;
      openAdminConfirm({
        title: "Approve Topup Request?",
        message: "Confirm payment receipt has been verified. 98% net diamonds will be credited and 2% fee recorded.",
        showNote: true,
        placeholder: "Verified payment TID / note",
        onProceed: async (note) => {
          try {
            await approveAdminTopupApi(topupId, note, generateIdempotencyKey(`adm_topup_ok_${topupId}`));
            showAdminToast("Topup approved and net diamonds credited.", "success");
            await loadAdminOverviewData();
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
            await rejectAdminTopupApi(topupId, note, generateIdempotencyKey(`adm_topup_no_${topupId}`));
            showAdminToast("Topup request rejected.", "info");
            await loadAdminOverviewData();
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
    tbody.innerHTML = `<tr><td colspan="8" class="text-muted">No withdrawal requests found.</td></tr>`;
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

      return `
        <tr>
          <td><code>${escapeHtml(String(w.userId || "").slice(0, 10))}…</code></td>
          <td>${escapeHtml(w.method || "")}</td>
          <td><code>${escapeHtml(w.number || "")}</code></td>
          <td><strong>${Number(w.amount || 0)} ♦</strong></td>
          <td>${Number(w.fee || 0)} ♦</td>
          <td><strong>${Number(w.netAmount || 0)} ♦</strong></td>
          <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
          <td>
            ${
              status === "pending"
                ? `<div class="toolbar">
                    <button type="button" class="btn btn--success btn--xs anim-pop adm-approve-wd" data-id="${escapeHtml(w.id)}" data-net="${Number(w.netAmount || 0)}" data-method="${escapeHtml(w.method || "")}">Mark Paid</button>
                    <button type="button" class="btn btn--danger btn--xs anim-pop adm-reject-wd" data-id="${escapeHtml(w.id)}">Reject &amp; Refund</button>
                  </div>`
                : escapeHtml(w.paymentRef || "—")
            }
          </td>
        </tr>
      `;
    })
    .join("");

  tbody.querySelectorAll(".adm-approve-wd").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wdId = btn.getAttribute("data-id");
      const net = btn.getAttribute("data-net");
      const method = btn.getAttribute("data-method");
      if (!wdId) return;
      openAdminConfirm({
        title: "Confirm Manual Payout?",
        message: `Only mark paid AFTER sending ${net} net payout via ${method}. Enter payment reference below.`,
        showNote: true,
        placeholder: `${method} transaction ID / reference`,
        onProceed: async (paymentRef) => {
          try {
            await approveAdminWithdrawalApi(
              wdId,
              paymentRef,
              generateIdempotencyKey(`adm_wd_ok_${wdId}`)
            );
            showAdminToast("Withdrawal approved and marked paid.", "success");
            await loadAdminOverviewData();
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
      openAdminConfirm({
        title: "Reject & Refund Withdrawal?",
        message: "Reject this withdrawal and refund the reserved diamonds back to the user's available balance?",
        showNote: true,
        placeholder: "Reason for rejection",
        onProceed: async (reason) => {
          try {
            await rejectAdminWithdrawalApi(
              wdId,
              reason,
              generateIdempotencyKey(`adm_wd_no_${wdId}`)
            );
            showAdminToast("Withdrawal rejected and diamonds refunded.", "info");
            await loadAdminOverviewData();
          } catch (err) {
            showAdminToast(err?.message || "Failed to reject withdrawal.", "error");
          }
        }
      });
    });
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
      return `
        <tr>
          <td><strong>${escapeHtml(u.name || "User")}</strong></td>
          <td>${escapeHtml(u.email || "")}<br/><span class="text-muted">${escapeHtml(u.phone || "")}</span></td>
          <td><strong>${Number(u.diamonds || 0)} ♦</strong></td>
          <td>${Number(u.heldDiamonds || 0)} ♦</td>
          <td><span class="pill">${escapeHtml(u.role || "user")}</span></td>
          <td><span class="pill ${blocked ? "pill--danger" : "pill--success"}">${blocked ? "Blocked" : "Active"}</span></td>
          <td>
            <button
              type="button"
              class="btn ${blocked ? "btn--success" : "btn--danger"} btn--xs anim-pop adm-toggle-block"
              data-uid="${escapeHtml(u.uid || u.id)}"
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
            await setAdminUserBlockApi(
              uid,
              nextBlocked,
              generateIdempotencyKey(`adm_block_${uid}_${nextBlocked}`)
            );
            showAdminToast(nextBlocked ? "User blocked." : "User unblocked.", "success");
            await loadAdminOverviewData();
          } catch (err) {
            showAdminToast(err?.message || "Failed to update user status.", "error");
          }
        }
      });
    });
  });
}

export async function loadAdminOverviewData() {
  if (!adminState.firebaseUser || !adminState.isAuthorizedAdmin) return;

  try {
    const [dashRes, usersRes, topupsRes, wdRes] = await Promise.all([
      getAdminDashboardApi(),
      getAdminUsersApi(),
      apiRequest("/admin/topups", { method: "GET" }),
      getAdminWithdrawalsApi()
    ]);

    adminState.metrics = dashRes?.data?.metrics || null;
    adminState.users = Array.isArray(usersRes?.data?.users) ? usersRes.data.users : [];
    adminState.topups = Array.isArray(topupsRes?.data?.topups) ? topupsRes.data.topups : [];
    adminState.withdrawals = Array.isArray(wdRes?.data?.withdrawals) ? wdRes.data.withdrawals : [];

    renderAdminDashboardMetrics(adminState.metrics);
    renderAdminTopupsTable(adminState.topups);
    renderAdminWithdrawalsTable(adminState.withdrawals);
    renderAdminUsersTable(adminState.users);

    if (typeof window.__taskjobsAdminLoadExtra === "function") {
      await window.__taskjobsAdminLoadExtra();
    }
  } catch (err) {
    if (err?.status === 403 || err?.code === "FORBIDDEN_ADMIN") {
      adminState.isAuthorizedAdmin = false;
      updateAdminAccessUI();
      showAdminToast("Server denied admin access for this account.", "error");
    } else {
      showAdminToast(err?.message || "Failed to load admin data.", "error");
    }
  }
}

/* ==========================================================================
   Tabs, Auth & Modal Events
   ========================================================================== */
function switchAdminTab(tabName) {
  adminState.activeTab = tabName;
  document.querySelectorAll("[data-admintab]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.getAttribute("data-admintab") === tabName);
  });

  setHidden($("adminTabWithdrawals"), tabName !== "withdrawals");
  setHidden($("adminTabDisputes"), tabName !== "disputes");
  setHidden($("adminTabUsers"), tabName !== "users");
  setHidden($("adminTabTasks"), tabName !== "tasks");
  setHidden($("adminTabLogs"), tabName !== "logs");
}

function bindAdminEvents() {
  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = el.getAttribute("data-close-modal");
      if (target) closeAdminModal(target);
    });
  });

  $("adminLoginOpenBtn")?.addEventListener("click", () => {
    setFormError("adminLoginError", "");
    openAdminModal("adminAuthModal");
  });

  $("guardSignInBtn")?.addEventListener("click", () => {
    setFormError("adminLoginError", "");
    openAdminModal("adminAuthModal");
  });

  $("adminLogoutBtn")?.addEventListener("click", async () => {
    await logoutCurrentUser();
    adminState.isAuthorizedAdmin = false;
    updateAdminAccessUI();
    showAdminToast("Signed out.", "info");
  });

  $("adminLoginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("adminLoginError", "");
    if (!isFirebaseConfigured) {
      setFormError("adminLoginError", "Configure FIREBASE_CONFIG in js/firebase-config.js first.");
      return;
    }

    const email = $("adminEmailInput")?.value || "";
    const password = $("adminPasswordInput")?.value || "";

    try {
      await loginWithEmail({ email, password });
      closeAdminModal("adminAuthModal");
    } catch (err) {
      setFormError("adminLoginError", mapAuthError(err));
    }
  });

  $("adminRefreshBtn")?.addEventListener("click", () => {
    loadAdminOverviewData();
  });

  $("retryConnectionBtn")?.addEventListener("click", () => {
    if (!getLastFailoverState().failedAll || adminState.firebaseUser) {
      loadAdminOverviewData();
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
    adminState.pendingConfirmAction = null;
    closeAdminModal("confirmModal");
    if (typeof fn === "function") {
      await fn(note);
    }
  });
}

function initAdmin() {
  onFailoverStateChange(renderFailoverBanner);
  bindAdminEvents();
  switchAdminTab("withdrawals");
  updateAdminAccessUI();

  observeAuthState(async (user) => {
    adminState.firebaseUser = user || null;
    if (!user) {
      adminState.isAuthorizedAdmin = false;
      updateAdminAccessUI();
      return;
    }

    // Verify admin role authoritatively via protected backend endpoint
    try {
      await getAdminDashboardApi();
      adminState.isAuthorizedAdmin = true;
      updateAdminAccessUI();
      await loadAdminOverviewData();
    } catch {
      adminState.isAuthorizedAdmin = false;
      updateAdminAccessUI();
    }
  });
}

/* ==========================================================================
   PART 15: Dispute Resolution, Task Moderation & Transaction/Audit Logs
   ========================================================================== */

function openAdminImagePreview(url, title = "Screenshot Preview") {
  if (!url || !$("fullSizePreviewImg")) return;
  $("fullSizePreviewImg").src = url;
  if ($("imagePreviewTitle")) $("imagePreviewTitle").textContent = title;
  openAdminModal("imagePreviewModal");
}

export async function loadAdminDisputes() {
  const container = $("adminDisputesList");
  if (!container || !adminState.firebaseUser || !adminState.isAuthorizedAdmin) return;

  try {
    const res = await apiRequest("/admin/disputes", { method: "GET" });
    const disputes = Array.isArray(res?.data?.disputes) ? res.data.disputes : [];

    if (!disputes.length) {
      container.innerHTML = `<div class="state-box"><p class="state-box__title">No disputed or rejected submissions</p></div>`;
      return;
    }

    container.innerHTML = disputes
      .map((d) => {
        const status = String(d.status || "rejected");
        const isResolved = status === "approved" || status === "resolved_rejected";
        const pillClass = isResolved ? "pill--success" : "pill--warning";

        return `
          <article class="list-item-card anim-slide-up" data-dispute-id="${escapeHtml(d.id)}">
            <div class="task-card__top">
              <div>
                <strong>Submission: <code>${escapeHtml(d.id)}</code></strong>
                <div class="text-muted">
                  Task: <code>${escapeHtml(String(d.taskId || "").slice(0, 10))}…</code> •
                  Worker: <code>${escapeHtml(String(d.workerId || "").slice(0, 10))}…</code> •
                  Poster: <code>${escapeHtml(String(d.posterId || "").slice(0, 10))}…</code>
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
                      class="proof-thumb adm-dispute-zoom"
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
                      class="proof-thumb adm-dispute-zoom"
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

    container.querySelectorAll(".adm-dispute-zoom").forEach((img) => {
      img.addEventListener("click", () => {
        const url = img.getAttribute("data-url");
        const title = img.getAttribute("data-title") || "Screenshot Preview";
        if (url) openAdminImagePreview(url, title);
      });
    });

    container.querySelectorAll(".adm-rule-approve").forEach((btn) => {
      btn.addEventListener("click", () => {
        const subId = btn.getAttribute("data-sub-id");
        if (!subId) return;
        openAdminConfirm({
          title: "Rule in Favor of Worker?",
          message: "Release the held diamond reward from the poster to the worker?",
          showNote: true,
          placeholder: "Admin ruling note",
          onProceed: async (note) => {
            try {
              await apiRequest(`/admin/disputes/${encodeURIComponent(subId)}/resolve`, {
                method: "POST",
                body: { decision: "approve_worker", note },
                idempotencyKey: generateIdempotencyKey(`disp_ok_${subId}`)
              });
              showAdminToast("Dispute resolved: reward credited to worker.", "success");
              await loadAdminOverviewData();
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
        openAdminConfirm({
          title: "Uphold Poster Rejection?",
          message: "Finalize this submission as rejected?",
          showNote: true,
          placeholder: "Admin ruling note",
          onProceed: async (note) => {
            try {
              await apiRequest(`/admin/disputes/${encodeURIComponent(subId)}/resolve`, {
                method: "POST",
                body: { decision: "uphold_rejection", note },
                idempotencyKey: generateIdempotencyKey(`disp_no_${subId}`)
              });
              showAdminToast("Dispute resolved: rejection upheld.", "info");
              await loadAdminOverviewData();
            } catch (err) {
              showAdminToast(err?.message || "Failed to resolve dispute.", "error");
            }
          }
        });
      });
    });
  } catch (err) {
    showAdminToast(err?.message || "Failed to load disputes.", "error");
  }
}

export async function loadAdminTasksModeration() {
  const tbody = $("adminTasksBody");
  if (!tbody || !adminState.firebaseUser || !adminState.isAuthorizedAdmin) return;

  try {
    const res = await apiRequest("/admin/tasks", { method: "GET" });
    const tasks = Array.isArray(res?.data?.tasks) ? res.data.tasks : [];

    if (!tasks.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-muted">No tasks found.</td></tr>`;
      return;
    }

    tbody.innerHTML = tasks
      .map((t) => {
        const status = String(t.status || "active");
        const pillClass =
          status === "active"
            ? "pill--success"
            : status === "completed"
            ? "pill--accent"
            : "pill--danger";

        return `
          <tr>
            <td>
              <strong>${escapeHtml(t.title || "Untitled")}</strong>
              ${t.moderatedDeleted ? `<br/><span class="pill pill--danger">Moderated</span>` : ""}
            </td>
            <td><code>${escapeHtml(String(t.posterId || "").slice(0, 10))}…</code></td>
            <td><strong>${Number(t.reward || 0)} ♦</strong></td>
            <td>${Number(t.filledWorkers || 0)} / ${Number(t.totalWorkers || 0)}</td>
            <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
            <td>
              ${
                !t.moderatedDeleted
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
              await apiRequest(`/admin/tasks/${encodeURIComponent(taskId)}/delete`, {
                method: "POST",
                body: { reason },
                idempotencyKey: generateIdempotencyKey(`del_task_${taskId}`)
              });
              showAdminToast("Task removed and audit log recorded.", "success");
              await loadAdminOverviewData();
            } catch (err) {
              showAdminToast(err?.message || "Failed to delete task.", "error");
            }
          }
        });
      });
    });
  } catch (err) {
    showAdminToast(err?.message || "Failed to load tasks for moderation.", "error");
  }
}

export async function loadAdminLogs() {
  const txBody = $("adminTxBody");
  const auditBody = $("adminAuditBody");
  if (!adminState.firebaseUser || !adminState.isAuthorizedAdmin) return;

  try {
    const res = await apiRequest("/admin/logs", { method: "GET" });
    const txs = Array.isArray(res?.data?.transactions) ? res.data.transactions : [];
    const logs = Array.isArray(res?.data?.auditLogs) ? res.data.auditLogs : [];

    if (txBody) {
      txBody.innerHTML = txs.length
        ? txs
            .map(
              (tx) => `
              <tr>
                <td><span class="pill">${escapeHtml(tx.type || "")}</span></td>
                <td><code>${escapeHtml(String(tx.userId || "").slice(0, 10))}…</code></td>
                <td><strong>${Number(tx.amount || 0)} ♦</strong></td>
                <td>${tx.taskId ? `<code>${escapeHtml(String(tx.taskId).slice(0, 8))}…</code>` : "—"}</td>
                <td>${escapeHtml(tx.description || "")}</td>
                <td>${escapeHtml(formatTimestamp(tx.createdAt))}</td>
              </tr>
            `
            )
            .join("")
        : `<tr><td colspan="6" class="text-muted">No financial transactions yet.</td></tr>`;
    }

    if (auditBody) {
      auditBody.innerHTML = logs.length
        ? logs
            .map(
              (a) => `
              <tr>
                <td><strong>${escapeHtml(a.action || "")}</strong></td>
                <td><code>${escapeHtml(String(a.adminUid || "").slice(0, 10))}…</code></td>
                <td>${escapeHtml(a.targetType || "")}: <code>${escapeHtml(String(a.targetId || "").slice(0, 10))}…</code></td>
                <td>${escapeHtml(JSON.stringify(a.details || {}))}</td>
                <td>${escapeHtml(formatTimestamp(a.createdAt))}</td>
              </tr>
            `
            )
            .join("")
        : `<tr><td colspan="5" class="text-muted">No audit logs recorded yet.</td></tr>`;
    }
  } catch (err) {
    showAdminToast(err?.message || "Failed to load logs.", "error");
  }
}

window.__taskjobsAdminLoadExtra = async () => {
  await Promise.all([
    loadAdminDisputes(),
    loadAdminTasksModeration(),
    loadAdminLogs()
  ]);
};

initAdmin();
