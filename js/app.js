/**
 * TaskJobs — Chhota Kaam - Pakka Paisa
 * Frontend Application Controller for index.html & wallet.html
 * Part 8–16: Auth, Failover Banner, Blocked Guard, Profile, Task Listing,
 * Task Creation (2 Reference Screenshots), Proof Submission (2 Proof Screenshots),
 * Poster Review, Wallet, Withdrawals & Notifications
 */

import {
  isFirebaseConfigured,
  observeAuthState,
  signupWithEmail,
  loginWithEmail,
  logoutCurrentUser,
  mapAuthError,
  subscribeUserDoc
} from "./firebase-config.js";
import {
  onFailoverStateChange,
  getLastFailoverState,
  generateIdempotencyKey,
  getOrCreateScopedIdempotencyKey,
  clearScopedIdempotencyKey,
  apiRequest,
  syncProfileApi,
  listTasksApi,
  getTaskDetailApi,
  getMyTasksApi,
  createTaskApi,
  cancelTaskApi,
  createSubmissionApi,
  listTaskSubmissionsApi,
  approveSubmissionApi,
  rejectSubmissionApi,
  getWalletApi,
  getTransactionsApi,
  requestTopupApi,
  requestWithdrawalApi,
  getNotificationsApi,
  markNotificationsReadApi
} from "./api.js";

export const appState = {
  page: document.body.dataset.page || "home",
  firebaseUser: null,
  profile: null,
  isBlocked: false,
  isAdmin: false,
  tasks: [],
  filteredTasks: [],
  selectedTask: null,
  postedTasks: [],
  mySubmissions: [],
  wallet: {
    diamonds: 0,
    heldDiamonds: 0,
    pendingWithdrawal: 0,
    paidWithdrawal: 0,
    fees: {
      topupFeePercent: 2,
      cancellationFeePercent: 10,
      withdrawalFeePercent: 20
    }
  },
  notifications: [],
  activeMyTab: "posted",
  pendingConfirmCallback: null
};

let unsubscribeUserSnapshot = null;

/* ==========================================================================
   DOM & UI Helpers
   ========================================================================== */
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

export function showToast(message, type = "info") {
  const container = $("toastContainer");
  if (!container) return;
  const toast = document.createElement("div");
  toast.className = `toast anim-slide-up ${
    type === "success" ? "toast--success" : type === "error" ? "toast--error" : ""
  }`;
  toast.textContent = String(message || "");
  container.appendChild(toast);

  setTimeout(() => {
    toast.remove();
  }, 4200);
}

export function openModal(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  setHidden(modal, false);
}

export function closeModal(modalId) {
  const modal = $(modalId);
  if (!modal) return;
  setHidden(modal, true);
}

export function openConfirmDialog({ title, message, onConfirm }) {
  if ($("confirmModalTitle")) $("confirmModalTitle").textContent = title || "Please Confirm";
  if ($("confirmModalMessage")) $("confirmModalMessage").textContent = message || "Are you sure?";
  if ($("confirmModalError")) {
    $("confirmModalError").textContent = "";
    setHidden($("confirmModalError"), true);
  }
  appState.pendingConfirmCallback = typeof onConfirm === "function" ? onConfirm : null;
  openModal("confirmModal");
}

function setFormError(elId, msg) {
  const el = $(elId);
  if (!el) return;
  if (msg) {
    el.textContent = msg;
    setHidden(el, false);
  } else {
    el.textContent = "";
    setHidden(el, true);
  }
}

/* ==========================================================================
   Failover Banner & Retry Integration
   ========================================================================== */
function renderFailoverBanner(report) {
  const banner = $("globalBanner");
  const textEl = $("globalBannerText");
  const retryBtn = $("retryConnectionBtn");
  if (!banner || !textEl) return;

  if (report && report.failedAll) {
    textEl.textContent =
      report.lastError ||
      "Unable to connect to Netlify, Vercel, or Render servers. Tap Retry to try again.";
    setHidden(banner, false);
    setHidden(retryBtn, false);
  } else {
    setHidden(banner, true);
    setHidden(retryBtn, true);
  }
}

export async function retryFailedOperations() {
  const retryBtn = $("retryConnectionBtn");
  if (retryBtn) retryBtn.disabled = true;
  try {
    await refreshDashboardData();
    if (!getLastFailoverState().failedAll) {
      showToast("Connection restored.", "success");
    }
  } finally {
    if (retryBtn) retryBtn.disabled = false;
  }
}

/* ==========================================================================
   Auth & Blocked Account State Rendering
   ========================================================================== */
function updateAuthUI() {
  const signedIn = Boolean(appState.firebaseUser);
  const displayName =
    appState.profile?.name ||
    appState.firebaseUser?.displayName ||
    appState.firebaseUser?.email ||
    "User";

  setHidden($("openAuthModalBtn"), signedIn);
  setHidden($("userChip"), !signedIn);
  if ($("headerUserName")) $("headerUserName").textContent = displayName;

  const isAdmin = appState.isAdmin;
  setHidden($("navAdminLink"), !isAdmin);
  setHidden($("bottomAdminLink"), !isAdmin);

  const blocked = appState.isBlocked;
  setHidden($("blockedAccountCard"), !blocked);
  if (blocked && $("blockedUidDisplay")) {
    $("blockedUidDisplay").textContent = appState.firebaseUser?.uid || "—";
  }

  if ($("openCreateTaskBtn")) {
    $("openCreateTaskBtn").disabled = blocked;
  }
  if ($("topupSubmitBtn")) {
    $("topupSubmitBtn").disabled = blocked;
  }
  if ($("withdrawalSubmitBtn")) {
    $("withdrawalSubmitBtn").disabled = blocked;
  }

  renderProfileCard();
}

function renderProfileCard() {
  const guestNote = $("profileGuestNote");
  const detailsList = $("profileDetailsList");
  if (!guestNote || !detailsList) return;

  if (!appState.firebaseUser) {
    setHidden(guestNote, false);
    setHidden(detailsList, true);
    return;
  }

  setHidden(guestNote, true);
  setHidden(detailsList, false);

  const p = appState.profile || {};
  if ($("profileName")) $("profileName").textContent = p.name || appState.firebaseUser.displayName || "—";
  if ($("profileEmail")) $("profileEmail").textContent = p.email || appState.firebaseUser.email || "—";
  if ($("profilePhone")) $("profilePhone").textContent = p.phone || "—";
  if ($("profileRole")) $("profileRole").textContent = p.role === "admin" ? "admin" : "user";
  if ($("profileUid")) $("profileUid").textContent = appState.firebaseUser.uid;
}

export function renderBalanceSummary() {
  const available = Number(appState.profile?.diamonds ?? appState.wallet.diamonds ?? 0);
  const held = Number(appState.profile?.heldDiamonds ?? appState.wallet.heldDiamonds ?? 0);
  const unread = appState.notifications.filter((n) => !n.isRead).length;

  if ($("headerDiamondCount")) $("headerDiamondCount").textContent = `${available} ♦`;
  if ($("statAvailableDiamonds")) $("statAvailableDiamonds").textContent = String(available);
  if ($("statHeldDiamonds")) $("statHeldDiamonds").textContent = String(held);
  if ($("statActiveTasks")) $("statActiveTasks").textContent = String(appState.tasks.length);
  if ($("statUnreadNotifs")) $("statUnreadNotifs").textContent = String(unread);

  if ($("calcAvailableDiamonds")) $("calcAvailableDiamonds").textContent = `${available} ♦`;

  if ($("walletAvailable")) $("walletAvailable").textContent = String(available);
  if ($("walletHeld")) $("walletHeld").textContent = String(held);
  if ($("walletPendingWithdrawal")) {
    $("walletPendingWithdrawal").textContent = String(appState.wallet.pendingWithdrawal || 0);
  }
  if ($("walletPaidWithdrawal")) {
    $("walletPaidWithdrawal").textContent = String(appState.wallet.paidWithdrawal || 0);
  }

  setHidden($("notifDot"), unread === 0);
}

/* ==========================================================================
   Task Listing & Task Detail Modal
   ========================================================================== */
export async function loadTasks(searchQuery = "") {
  const loadingEl = $("tasksLoadingState");
  const emptyEl = $("tasksEmptyState");
  const gridEl = $("tasksGrid");

  if (!gridEl) return;

  setHidden(loadingEl, false);
  setHidden(emptyEl, true);
  gridEl.innerHTML = "";

  try {
    const queryStr = searchQuery ? `q=${encodeURIComponent(searchQuery)}` : "";
    const res = await listTasksApi(queryStr);
    const list = Array.isArray(res?.data?.tasks) ? res.data.tasks : [];
    appState.tasks = list;
    appState.filteredTasks = list;
    renderBalanceSummary();
    renderTasksGrid();
  } catch (err) {
    showToast(err?.message || "Failed to load tasks.", "error");
    setHidden(emptyEl, false);
  } finally {
    setHidden(loadingEl, true);
  }
}

export function renderTasksGrid() {
  const emptyEl = $("tasksEmptyState");
  const gridEl = $("tasksGrid");
  if (!gridEl) return;

  const list = appState.filteredTasks;
  if (!Array.isArray(list) || list.length === 0) {
    gridEl.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  gridEl.innerHTML = list
    .map((task) => {
      const totalWorkers = Number(task.totalWorkers || 0);
      const filledWorkers = Number(task.filledWorkers || 0);
      const remaining = Math.max(0, totalWorkers - filledWorkers);
      const reward = Number(task.reward || 0);

      return `
        <article class="task-card anim-slide-up" data-task-id="${escapeHtml(task.id)}">
          <div>
            <div class="task-card__top">
              <h3 class="task-card__title">${escapeHtml(task.title)}</h3>
              <span class="pill pill--accent">${reward} ♦</span>
            </div>
            <p class="task-card__desc">${escapeHtml(task.description)}</p>
          </div>
          <div>
            <div class="task-card__footer">
              <span class="pill">${filledWorkers}/${totalWorkers} filled (${remaining} left)</span>
              <button
                type="button"
                class="btn btn--primary btn--sm anim-pop open-task-detail-btn"
                data-task-id="${escapeHtml(task.id)}"
              >
                View &amp; Submit
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  gridEl.querySelectorAll(".open-task-detail-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = btn.getAttribute("data-task-id");
      if (tid) openTaskDetail(tid);
    });
  });
}

export async function openTaskDetail(taskId) {
  if (!taskId) return;
  try {
    const res = await getTaskDetailApi(taskId);
    const task = res?.data?.task;
    const poster = res?.data?.poster;
    if (!task) {
      showToast("Task details could not be loaded.", "error");
      return;
    }

    appState.selectedTask = { ...task, posterName: poster?.name || "Poster" };

    if ($("detailTaskTitle")) $("detailTaskTitle").textContent = task.title || "Task Details";
    if ($("detailTaskReward")) $("detailTaskReward").textContent = `${Number(task.reward || 0)} ♦ / worker`;
    if ($("detailTaskSlots")) {
      $("detailTaskSlots").textContent = `${Number(task.filledWorkers || 0)} / ${Number(task.totalWorkers || 0)} workers`;
    }
    if ($("detailTaskStatus")) $("detailTaskStatus").textContent = task.status || "active";
    if ($("detailTaskDesc")) $("detailTaskDesc").textContent = task.description || "";
    if ($("detailPosterName")) $("detailPosterName").textContent = poster?.name || "Poster";
    if ($("detailPosterMeta")) {
      $("detailPosterMeta").textContent = poster?.uid ? ` (ID: ${String(poster.uid).slice(0, 8)}…)` : "";
    }

    const refWrap = $("detailRefImagesWrap");
    const refImg1 = $("detailRefImage1");
    const refImg2 = $("detailRefImage2");
    if (refWrap && refImg1 && refImg2) {
      if (task.referenceProof1 && task.referenceProof2) {
        refImg1.src = task.referenceProof1;
        refImg1.setAttribute("data-preview-url", task.referenceProof1);
        refImg1.setAttribute("data-preview-title", `Reference Screenshot 1 — ${task.title || "Task"}`);

        refImg2.src = task.referenceProof2;
        refImg2.setAttribute("data-preview-url", task.referenceProof2);
        refImg2.setAttribute("data-preview-title", `Reference Screenshot 2 — ${task.title || "Task"}`);

        setHidden(refWrap, false);
      } else {
        refImg1.src = "";
        refImg2.src = "";
        setHidden(refWrap, true);
      }
    }

    setFormError("submissionError", "");
    if ($("submissionForm")) $("submissionForm").reset();
    if ($("proof1Preview")) {
      $("proof1Preview").src = "";
      setHidden($("proof1Preview"), true);
    }
    if ($("proof2Preview")) {
      $("proof2Preview").src = "";
      setHidden($("proof2Preview"), true);
    }

    const formWrapper = $("submissionFormWrapper");
    const blockedNotice = $("submissionBlockedNotice");
    const slotsLeft = Number(task.totalWorkers || 0) - Number(task.filledWorkers || 0);

    let blockReason = "";
    if (!appState.firebaseUser) {
      blockReason = "Please sign in to submit two proof screenshots for this task.";
    } else if (appState.isBlocked) {
      blockReason = "Your account is blocked and cannot submit task proofs.";
    } else if (task.status !== "active") {
      blockReason = `This task is currently "${task.status}" and no longer accepting submissions.`;
    } else if (task.posterId === appState.firebaseUser.uid) {
      blockReason = "You cannot submit proof for your own posted task.";
    } else if (slotsLeft <= 0) {
      blockReason = "All worker slots for this task are already filled.";
    }

    if (blockReason) {
      setHidden(formWrapper, true);
      if (blockedNotice) {
        blockedNotice.textContent = blockReason;
        setHidden(blockedNotice, false);
      }
    } else {
      setHidden(formWrapper, false);
      setHidden(blockedNotice, true);
    }

    openModal("taskDetailModal");
  } catch (err) {
    showToast(err?.message || "Failed to open task detail.", "error");
  }
}

/* ==========================================================================
   Notifications Loading & Rendering
   ========================================================================== */
export async function loadNotifications() {
  const emptyEl = $("notifsEmptyState");
  const listEl = $("notificationsList");
  if (!listEl) return;

  if (!appState.firebaseUser) {
    appState.notifications = [];
    listEl.innerHTML = "";
    setHidden(emptyEl, false);
    renderBalanceSummary();
    return;
  }

  try {
    const res = await getNotificationsApi();
    appState.notifications = Array.isArray(res?.data?.notifications) ? res.data.notifications : [];
    renderBalanceSummary();

    if (appState.notifications.length === 0) {
      listEl.innerHTML = "";
      setHidden(emptyEl, false);
      return;
    }

    setHidden(emptyEl, true);
    listEl.innerHTML = appState.notifications
      .map(
        (n) => `
        <div class="list-item-card">
          <div class="task-card__top">
            <strong>${escapeHtml(n.title || "Notification")}</strong>
            <span class="pill ${n.isRead ? "" : "pill--accent"}">${n.isRead ? "Read" : "New"}</span>
          </div>
          <p class="text-muted" style="margin:6px 0 0;">${escapeHtml(n.message || "")}</p>
        </div>
      `
      )
      .join("");
  } catch {
    // Non-blocking notification fetch
  }
}

/* ==========================================================================
   Dashboard Refresh Hook
   ========================================================================== */
export async function refreshDashboardData() {
  if (appState.page === "home") {
    const searchVal = $("taskSearchInput")?.value?.trim() || "";
    await loadTasks(searchVal);
  }

  if (!appState.firebaseUser) return;

  await loadNotifications();

  if (typeof window.__taskjobsRefreshExtra === "function") {
    await window.__taskjobsRefreshExtra();
  }
}

/* ==========================================================================
   Auth & Common UI Events
   ========================================================================== */
function bindAuthEvents() {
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
    if (!isFirebaseConfigured) {
      setFormError("loginError", "Firebase Web config in js/firebase-config.js is not configured yet.");
      return;
    }

    const email = $("loginEmail")?.value || "";
    const password = $("loginPassword")?.value || "";
    const btn = $("loginSubmitBtn");
    if (btn) btn.disabled = true;

    try {
      await loginWithEmail({ email, password });
      closeModal("authModal");
      showToast("Signed in successfully.", "success");
    } catch (err) {
      setFormError("loginError", mapAuthError(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("signupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("signupError", "");
    if (!isFirebaseConfigured) {
      setFormError("signupError", "Firebase Web config in js/firebase-config.js is not configured yet.");
      return;
    }

    const name = $("signupName")?.value || "";
    const phone = $("signupPhone")?.value || "";
    const email = $("signupEmail")?.value || "";
    const password = $("signupPassword")?.value || "";
    const btn = $("signupSubmitBtn");
    if (btn) btn.disabled = true;

    try {
      await signupWithEmail({ name, email, password });
      const syncKey = getOrCreateScopedIdempotencyKey(`sync_${email}`, "profile");
      try {
        await syncProfileApi({ name, phone }, syncKey);
        clearScopedIdempotencyKey(`sync_${email}`);
      } catch {
        // Profile will also auto-provision on first authenticated API call
      }
      closeModal("authModal");
      showToast("Account created and signed in.", "success");
    } catch (err) {
      setFormError("signupError", mapAuthError(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("logoutBtn")?.addEventListener("click", async () => {
    try {
      await logoutCurrentUser();
      showToast("Signed out.", "info");
    } catch (err) {
      showToast(mapAuthError(err), "error");
    }
  });
}

function bindCommonUIEvents() {
  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", () => {
      const targetId = el.getAttribute("data-close-modal");
      if (targetId) closeModal(targetId);
    });
  });

  document.querySelectorAll(".detail-ref-zoom").forEach((img) => {
    img.addEventListener("click", () => {
      const url = img.getAttribute("data-preview-url") || img.src;
      const title = img.getAttribute("data-preview-title") || "Reference Screenshot";
      if (url) openFullSizePreview(url, title);
    });
  });

  $("confirmCancelBtn")?.addEventListener("click", () => {
    appState.pendingConfirmCallback = null;
    closeModal("confirmModal");
  });

  $("confirmProceedBtn")?.addEventListener("click", async () => {
    const fn = appState.pendingConfirmCallback;
    appState.pendingConfirmCallback = null;
    closeModal("confirmModal");
    if (typeof fn === "function") {
      await fn();
    }
  });

  $("retryConnectionBtn")?.addEventListener("click", () => {
    retryFailedOperations();
  });

  $("taskSearchInput")?.addEventListener("input", (e) => {
    const q = String(e.target.value || "").trim().toLowerCase();
    if (!q) {
      appState.filteredTasks = [...appState.tasks];
    } else {
      appState.filteredTasks = appState.tasks.filter(
        (t) =>
          String(t.title || "").toLowerCase().includes(q) ||
          String(t.description || "").toLowerCase().includes(q)
      );
    }
    renderTasksGrid();
  });

  $("refreshTasksBtn")?.addEventListener("click", () => {
    const q = $("taskSearchInput")?.value?.trim() || "";
    loadTasks(q);
  });
}

/* ==========================================================================
   PART 9: Poster Task Creation (2 Mandatory Reference Screenshots) & My Tasks
   ========================================================================== */
const CREATE_TASK_IDEMPOTENCY_SCOPE = "create_task_modal";

function computeTaskRequiredDiamonds() {
  const reward = Number($("taskRewardInput")?.value || 0);
  const workers = Number($("taskWorkersInput")?.value || 0);
  if (!Number.isInteger(reward) || reward <= 0 || !Number.isInteger(workers) || workers <= 0) {
    return 0;
  }
  const total = reward * workers;
  return Number.isSafeInteger(total) ? total : 0;
}

function updateCreateTaskCalculator() {
  const required = computeTaskRequiredDiamonds();
  const available = Number(appState.profile?.diamonds ?? appState.wallet.diamonds ?? 0);

  if ($("calcRequiredDiamonds")) {
    $("calcRequiredDiamonds").textContent = `${required} ♦`;
  }
  if ($("calcAvailableDiamonds")) {
    $("calcAvailableDiamonds").textContent = `${available} ♦`;
  }

  const submitBtn = $("createTaskSubmitBtn");
  if (submitBtn) {
    if (appState.isBlocked) {
      submitBtn.disabled = true;
    } else if (required > 0 && available < required) {
      setFormError(
        "createTaskError",
        `Insufficient available diamonds. Required: ${required} ♦, Available: ${available} ♦.`
      );
    } else if (
      $("createTaskError")?.textContent?.startsWith("Insufficient available diamonds")
    ) {
      setFormError("createTaskError", "");
    }
  }
}

export async function loadMyTasksAndSubmissions() {
  const guestState = $("myTasksGuestState");
  const postedPanel = $("postedTasksPanel");
  const subPanel = $("mySubmissionsPanel");

  if (!postedPanel || !subPanel) return;

  if (!appState.firebaseUser) {
    setHidden(guestState, false);
    setHidden(postedPanel, true);
    setHidden(subPanel, true);
    return;
  }

  setHidden(guestState, true);
  setHidden(postedPanel, appState.activeMyTab !== "posted");
  setHidden(subPanel, appState.activeMyTab !== "submitted");

  try {
    const res = await getMyTasksApi();
    appState.postedTasks = Array.isArray(res?.data?.postedTasks) ? res.data.postedTasks : [];
    appState.mySubmissions = Array.isArray(res?.data?.submissions) ? res.data.submissions : [];
    renderPostedTasksGrid();
    if (typeof renderMySubmissionsGrid === "function") {
      renderMySubmissionsGrid();
    }
  } catch (err) {
    showToast(err?.message || "Failed to load My Tasks.", "error");
  }
}

export function renderPostedTasksGrid() {
  const gridEl = $("postedTasksGrid");
  const emptyEl = $("postedTasksEmpty");
  if (!gridEl) return;

  const tasks = appState.postedTasks;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    gridEl.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  gridEl.innerHTML = tasks
    .map((task) => {
      const status = String(task.status || "active");
      const statusClass =
        status === "active"
          ? "pill--success"
          : status === "completed"
          ? "pill--accent"
          : "pill--warning";
      const totalWorkers = Number(task.totalWorkers || 0);
      const filledWorkers = Number(task.filledWorkers || 0);
      const reward = Number(task.reward || 0);
      const remainingSlots = Math.max(0, totalWorkers - filledWorkers);
      const unallocated = remainingSlots * reward;
      const cancelFeePercent = Number(appState.wallet?.fees?.cancellationFeePercent ?? 10);
      const estFee = Math.floor((unallocated * cancelFeePercent + 50) / 100);
      const estRefund = Math.max(0, unallocated - estFee);

      return `
        <article class="task-card anim-slide-up" data-posted-task-id="${escapeHtml(task.id)}">
          <div>
            <div class="task-card__top">
              <h3 class="task-card__title">${escapeHtml(task.title)}</h3>
              <span class="pill ${statusClass}">${escapeHtml(status)}</span>
            </div>
            <p class="task-card__desc">${escapeHtml(task.description)}</p>
            <div class="task-meta-bar" style="margin-top:10px;">
              <span class="pill pill--accent">${reward} ♦ / worker</span>
              <span class="pill">${filledWorkers}/${totalWorkers} filled</span>
              <span class="pill">Reserved: ${Number(task.reservedDiamonds || reward * totalWorkers)} ♦</span>
            </div>
          </div>
          <div class="task-card__footer" style="flex-wrap:wrap;">
            <button
              type="button"
              class="btn btn--secondary btn--xs anim-pop review-task-subs-btn"
              data-task-id="${escapeHtml(task.id)}"
              data-task-title="${escapeHtml(task.title)}"
            >
              Review Proofs
            </button>
            ${
              status === "active"
                ? `<button
                    type="button"
                    class="btn btn--ghost btn--xs anim-pop cancel-posted-task-btn"
                    data-task-id="${escapeHtml(task.id)}"
                    data-task-title="${escapeHtml(task.title)}"
                    data-est-refund="${estRefund}"
                    data-est-fee="${estFee}"
                    ${appState.isBlocked ? "disabled" : ""}
                  >
                    Cancel (${cancelFeePercent}% fee)
                  </button>`
                : ""
            }
          </div>
        </article>
      `;
    })
    .join("");

  gridEl.querySelectorAll(".review-task-subs-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const taskId = btn.getAttribute("data-task-id");
      const taskTitle = btn.getAttribute("data-task-title") || "Task";
      if (taskId && typeof openReviewSubmissionsModal === "function") {
        openReviewSubmissionsModal(taskId, taskTitle);
      } else {
        showToast("Submission review UI is unavailable.", "info");
      }
    });
  });

  gridEl.querySelectorAll(".cancel-posted-task-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const taskId = btn.getAttribute("data-task-id");
      const taskTitle = btn.getAttribute("data-task-title") || "this task";
      const estRefund = Number(btn.getAttribute("data-est-refund") || 0);
      const estFee = Number(btn.getAttribute("data-est-fee") || 0);
      if (!taskId) return;

      openConfirmDialog({
        title: "Cancel Active Task?",
        message: `Cancel "${taskTitle}"? Estimated refund on unfilled slots: ${estRefund} ♦ (Cancellation fee: ${estFee} ♦).`,
        onConfirm: async () => {
          try {
            const cancelKey = generateIdempotencyKey(`cancel_${taskId}`);
            const res = await cancelTaskApi(taskId, cancelKey);
            const summary = res?.data?.cancellation;
            showToast(
              summary
                ? `Task cancelled. Refunded: ${summary.refundAmount} ♦, Fee: ${summary.feeAmount} ♦.`
                : "Task cancelled.",
              "success"
            );
            await refreshDashboardData();
          } catch (err) {
            showToast(err?.message || "Failed to cancel task.", "error");
          }
        }
      });
    });
  });
}

function bindPart9Events() {
  attachImagePreview($("taskRefProof1Input"), $("taskRefProof1Preview"));
  attachImagePreview($("taskRefProof2Input"), $("taskRefProof2Preview"));

  $("openCreateTaskBtn")?.addEventListener("click", () => {
    if (!appState.firebaseUser) {
      showToast("Please sign in to create a task.", "info");
      openModal("authModal");
      return;
    }
    if (appState.isBlocked) {
      showToast("Blocked accounts cannot create tasks.", "error");
      return;
    }
    setFormError("createTaskError", "");
    $("createTaskForm")?.reset();
    if ($("taskRefProof1Preview")) {
      $("taskRefProof1Preview").src = "";
      setHidden($("taskRefProof1Preview"), true);
    }
    if ($("taskRefProof2Preview")) {
      $("taskRefProof2Preview").src = "";
      setHidden($("taskRefProof2Preview"), true);
    }
    updateCreateTaskCalculator();
    openModal("createTaskModal");
  });

  $("taskRewardInput")?.addEventListener("input", updateCreateTaskCalculator);
  $("taskWorkersInput")?.addEventListener("input", updateCreateTaskCalculator);

  $("createTaskForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("createTaskError", "");

    if (!appState.firebaseUser) {
      setFormError("createTaskError", "Please sign in first.");
      return;
    }
    if (appState.isBlocked) {
      setFormError("createTaskError", "Your account is blocked.");
      return;
    }

    const title = String($("taskTitleInput")?.value || "").trim();
    const description = String($("taskDescInput")?.value || "").trim();
    const reward = Number($("taskRewardInput")?.value);
    const totalWorkers = Number($("taskWorkersInput")?.value);
    const refFile1 = $("taskRefProof1Input")?.files?.[0] || null;
    const refFile2 = $("taskRefProof2Input")?.files?.[0] || null;

    if (title.length < 4) {
      setFormError("createTaskError", "Task title must be at least 4 characters.");
      return;
    }
    if (description.length < 10) {
      setFormError("createTaskError", "Task description must be at least 10 characters.");
      return;
    }
    if (!Number.isInteger(reward) || reward < 1) {
      setFormError("createTaskError", "Reward per worker must be a whole number of at least 1.");
      return;
    }
    if (!Number.isInteger(totalWorkers) || totalWorkers < 1) {
      setFormError("createTaskError", "Total workers must be a whole number of at least 1.");
      return;
    }

    try {
      validateClientProofFile(refFile1, "Task Reference Screenshot 1");
      validateClientProofFile(refFile2, "Task Reference Screenshot 2");
    } catch (imgErr) {
      setFormError("createTaskError", imgErr.message);
      return;
    }

    const required = reward * totalWorkers;
    const available = Number(appState.profile?.diamonds ?? appState.wallet.diamonds ?? 0);
    if (available < required) {
      setFormError(
        "createTaskError",
        `Insufficient available diamonds (${available} ♦). You need ${required} ♦.`
      );
      return;
    }

    const submitBtn = $("createTaskSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    const fingerprint = `${appState.firebaseUser.uid}_${title}_${reward}_${totalWorkers}`;
    const idempotencyKey = getOrCreateScopedIdempotencyKey(fingerprint, CREATE_TASK_IDEMPOTENCY_SCOPE);

    try {
      const [referenceProof1, referenceProof2] = await Promise.all([
        fileToBase64DataUrl(refFile1),
        fileToBase64DataUrl(refFile2)
      ]);

      const res = await createTaskApi(
        {
          title,
          description,
          reward,
          totalWorkers,
          referenceProof1,
          referenceProof2
        },
        idempotencyKey
      );
      clearScopedIdempotencyKey(fingerprint);
      closeModal("createTaskModal");
      showToast(
        `Task published! ${res?.data?.reservedDiamonds ?? required} ♦ moved to held escrow.`,
        "success"
      );
      await refreshDashboardData();
    } catch (err) {
      if (err?.isBusinessError) {
        clearScopedIdempotencyKey(fingerprint);
      }
      setFormError("createTaskError", err?.message || "Failed to create task.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  document.querySelectorAll("[data-mytab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-mytab");
      if (!tab) return;
      appState.activeMyTab = tab;
      document.querySelectorAll("[data-mytab]").forEach((b) => {
        const active = b.getAttribute("data-mytab") === tab;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-selected", String(active));
      });
      setHidden($("postedTasksPanel"), tab !== "posted");
      setHidden($("mySubmissionsPanel"), tab !== "submitted");
    });
  });

  const prevExtra = window.__taskjobsRefreshExtra;
  window.__taskjobsRefreshExtra = async () => {
    if (typeof prevExtra === "function") await prevExtra();
    if (appState.page === "home") {
      await loadMyTasksAndSubmissions();
    }
  };
}

bindPart9Events();

/* ==========================================================================
   PART 10: Base64 Two-Screenshot Upload, Proof Submission & My Submissions
   ========================================================================== */
const ALLOWED_PROOF_MIME_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp"]);
const MAX_PROOF_BYTES = 2 * 1024 * 1024; // 2 MB raw file limit for Base64 storage

function validateClientProofFile(file, label) {
  if (!file || !(file instanceof File) || file.size === 0) {
    throw new Error(`${label} is mandatory. Please choose an image file.`);
  }
  if (!ALLOWED_PROOF_MIME_TYPES.includes(file.type)) {
    throw new Error(`${label} must be a PNG, JPEG, or WEBP image.`);
  }
  if (file.size > MAX_PROOF_BYTES) {
    throw new Error(`${label} must be 2 MB or smaller.`);
  }
}

function fileToBase64DataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string" && reader.result.startsWith("data:image/")) {
        resolve(reader.result);
      } else {
        reject(new Error("Failed to encode image as Base64."));
      }
    };
    reader.onerror = () => reject(new Error("Error reading selected screenshot."));
    reader.readAsDataURL(file);
  });
}

async function uploadProofAsBase64({ file, taskId, slot, idempotencyKey }) {
  const base64Data = await fileToBase64DataUrl(file);
  const res = await apiRequest("/uploads/proof-base64", {
    method: "POST",
    body: {
      taskId,
      slot,
      mimeType: file.type,
      fileName: file.name,
      base64Data
    },
    idempotencyKey
  });
  return res?.data?.url || res?.data?.base64Data || base64Data;
}

function attachImagePreview(inputEl, previewEl) {
  if (!inputEl || !previewEl) return;
  inputEl.addEventListener("change", () => {
    const file = inputEl.files && inputEl.files[0];
    if (!file) {
      previewEl.src = "";
      setHidden(previewEl, true);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        previewEl.src = reader.result;
        setHidden(previewEl, false);
      }
    };
    reader.readAsDataURL(file);
  });
}

export function renderMySubmissionsGrid() {
  const gridEl = $("mySubmissionsGrid");
  const emptyEl = $("mySubmissionsEmpty");
  if (!gridEl) return;

  const subs = appState.mySubmissions;
  if (!Array.isArray(subs) || subs.length === 0) {
    gridEl.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  gridEl.innerHTML = subs
    .map((sub) => {
      const status = String(sub.status || "pending");
      const pillClass =
        status === "approved"
          ? "pill--success"
          : status === "rejected" || status === "resolved_rejected"
          ? "pill--danger"
          : "pill--warning";

      return `
        <article class="list-item-card anim-slide-up" data-submission-id="${escapeHtml(sub.id)}">
          <div class="task-card__top">
            <div>
              <strong>${escapeHtml(sub.taskTitle || `Task ${String(sub.taskId || "").slice(0, 8)}`)}</strong>
              <div class="text-muted">Note: ${escapeHtml(sub.workerNote || "—")}</div>
            </div>
            <span class="pill ${pillClass}">${escapeHtml(status)}</span>
          </div>
          <div class="proof-pair">
            ${
              sub.proof1
                ? `<img
                    src="${escapeHtml(sub.proof1)}"
                    alt="Submitted Screenshot 1"
                    class="proof-thumb previewable-proof-img"
                    data-preview-url="${escapeHtml(sub.proof1)}"
                    data-preview-title="Screenshot 1"
                  />`
                : ""
            }
            ${
              sub.proof2
                ? `<img
                    src="${escapeHtml(sub.proof2)}"
                    alt="Submitted Screenshot 2"
                    class="proof-thumb previewable-proof-img"
                    data-preview-url="${escapeHtml(sub.proof2)}"
                    data-preview-title="Screenshot 2"
                  />`
                : ""
            }
          </div>
          ${
            sub.rejectionReason
              ? `<p class="text-muted" style="margin:6px 0 0;">Note: ${escapeHtml(sub.rejectionReason)}</p>`
              : ""
          }
        </article>
      `;
    })
    .join("");

  gridEl.querySelectorAll(".previewable-proof-img").forEach((img) => {
    img.addEventListener("click", () => {
      const url = img.getAttribute("data-preview-url");
      const title = img.getAttribute("data-preview-title") || "Screenshot Preview";
      if (url && typeof openFullSizePreview === "function") {
        openFullSizePreview(url, title);
      } else if (url && $("fullSizePreviewImg")) {
        $("fullSizePreviewImg").src = url;
        if ($("imagePreviewTitle")) $("imagePreviewTitle").textContent = title;
        openModal("imagePreviewModal");
      }
    });
  });
}

function bindPart10Events() {
  attachImagePreview($("proof1Input"), $("proof1Preview"));
  attachImagePreview($("proof2Input"), $("proof2Preview"));

  $("submissionForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("submissionError", "");

    if (!appState.firebaseUser) {
      setFormError("submissionError", "Please sign in before submitting proof.");
      return;
    }
    if (appState.isBlocked) {
      setFormError("submissionError", "Your account is blocked and cannot submit proof.");
      return;
    }

    const task = appState.selectedTask;
    if (!task || !task.id) {
      setFormError("submissionError", "No task selected.");
      return;
    }

    const file1 = $("proof1Input")?.files?.[0] || null;
    const file2 = $("proof2Input")?.files?.[0] || null;
    const workerNote = String($("workerNoteInput")?.value || "").trim();

    try {
      validateClientProofFile(file1, "Screenshot 1");
      validateClientProofFile(file2, "Screenshot 2");
    } catch (validationErr) {
      setFormError("submissionError", validationErr.message);
      return;
    }

    if (workerNote.length < 3) {
      setFormError("submissionError", "Please enter a written note (at least 3 characters).");
      return;
    }

    const submitBtn = $("submissionSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    const fingerprint = `sub_${appState.firebaseUser.uid}_${task.id}`;
    const idempotencyKey = getOrCreateScopedIdempotencyKey(fingerprint, "submit_proof");

    try {
      const uid = appState.firebaseUser.uid;
      const [proof1Url, proof2Url] = await Promise.all([
        uploadProofAsBase64({
          file: file1,
          taskId: task.id,
          slot: "proof1",
          idempotencyKey: generateIdempotencyKey(`b64_${uid}_${task.id}_1`)
        }),
        uploadProofAsBase64({
          file: file2,
          taskId: task.id,
          slot: "proof2",
          idempotencyKey: generateIdempotencyKey(`b64_${uid}_${task.id}_2`)
        })
      ]);

      await createSubmissionApi(
        task.id,
        {
          proof1: proof1Url,
          proof2: proof2Url,
          workerNote
        },
        idempotencyKey
      );

      clearScopedIdempotencyKey(fingerprint);
      closeModal("taskDetailModal");
      showToast("Proof submitted with two screenshots! Awaiting poster review.", "success");
      await refreshDashboardData();
    } catch (err) {
      if (err?.isBusinessError) {
        clearScopedIdempotencyKey(fingerprint);
      }
      setFormError("submissionError", err?.message || "Failed to submit task proof.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

bindPart10Events();

/* ==========================================================================
   PART 11: Poster Submission Review (Full-Size Preview, Approve & Reject)
   ========================================================================== */
let activeReviewTaskId = null;
let activeReviewTaskTitle = "Task";

export function openFullSizePreview(imageUrl, title = "Screenshot Preview") {
  if (!imageUrl || !$("fullSizePreviewImg")) return;
  $("fullSizePreviewImg").src = imageUrl;
  if ($("imagePreviewTitle")) $("imagePreviewTitle").textContent = title;
  openModal("imagePreviewModal");
}

export async function openReviewSubmissionsModal(taskId, taskTitle = "Task") {
  if (!taskId) return;
  if (!appState.firebaseUser) {
    showToast("Please sign in to review submissions.", "info");
    openModal("authModal");
    return;
  }

  activeReviewTaskId = taskId;
  activeReviewTaskTitle = taskTitle;

  if ($("reviewModalTitle")) {
    $("reviewModalTitle").textContent = `Review Submissions — ${taskTitle}`;
  }

  const loadingEl = $("reviewLoadingState");
  const emptyEl = $("reviewEmptyState");
  const listEl = $("submissionsList");

  setHidden(loadingEl, false);
  setHidden(emptyEl, true);
  if (listEl) listEl.innerHTML = "";

  openModal("reviewSubmissionsModal");

  try {
    const res = await listTaskSubmissionsApi(taskId);
    const submissions = Array.isArray(res?.data?.submissions) ? res.data.submissions : [];

    if (!submissions.length) {
      setHidden(emptyEl, false);
      return;
    }

    setHidden(emptyEl, true);
    renderPosterSubmissionsList(submissions);
  } catch (err) {
    showToast(err?.message || "Failed to load task submissions.", "error");
    setHidden(emptyEl, false);
  } finally {
    setHidden(loadingEl, true);
  }
}

function renderPosterSubmissionsList(submissions) {
  const listEl = $("submissionsList");
  if (!listEl) return;

  listEl.innerHTML = submissions
    .map((sub) => {
      const status = String(sub.status || "pending");
      const statusPill =
        status === "approved"
          ? "pill--success"
          : status === "rejected" || status === "resolved_rejected"
          ? "pill--danger"
          : "pill--warning";

      const isActionable = status === "pending" && !appState.isBlocked;

      return `
        <article class="list-item-card anim-slide-up" data-review-sub-id="${escapeHtml(sub.id)}">
          <div class="task-card__top">
            <div>
              <strong>${escapeHtml(sub.workerName || "Worker")}</strong>
              <div class="text-muted">
                UID: <code>${escapeHtml(String(sub.workerId || "").slice(0, 10))}…</code>
                ${sub.workerPhone ? ` • Phone: ${escapeHtml(sub.workerPhone)}` : ""}
              </div>
            </div>
            <span class="pill ${statusPill}">${escapeHtml(status)}</span>
          </div>

          <p style="margin:10px 0 6px;"><strong>Worker Note:</strong> ${escapeHtml(sub.workerNote || "—")}</p>

          <div class="proof-pair">
            ${
              sub.proof1
                ? `<div>
                    <small class="text-muted">Screenshot 1 (tap to zoom)</small>
                    <img
                      src="${escapeHtml(sub.proof1)}"
                      alt="Worker Screenshot 1"
                      class="proof-thumb review-zoom-img"
                      data-preview-url="${escapeHtml(sub.proof1)}"
                      data-preview-title="Screenshot 1 — ${escapeHtml(sub.workerName || "Worker")}"
                    />
                  </div>`
                : `<div class="notice-box">Missing Screenshot 1</div>`
            }
            ${
              sub.proof2
                ? `<div>
                    <small class="text-muted">Screenshot 2 (tap to zoom)</small>
                    <img
                      src="${escapeHtml(sub.proof2)}"
                      alt="Worker Screenshot 2"
                      class="proof-thumb review-zoom-img"
                      data-preview-url="${escapeHtml(sub.proof2)}"
                      data-preview-title="Screenshot 2 — ${escapeHtml(sub.workerName || "Worker")}"
                    />
                  </div>`
                : `<div class="notice-box">Missing Screenshot 2</div>`
            }
          </div>

          ${
            sub.rejectionReason
              ? `<p class="text-muted" style="margin:6px 0 0;">Reason: ${escapeHtml(sub.rejectionReason)}</p>`
              : ""
          }

          ${
            isActionable
              ? `<div class="modal__footer-actions" style="margin-top:12px;">
                  <button
                    type="button"
                    class="btn btn--danger btn--sm anim-pop reject-sub-btn"
                    data-sub-id="${escapeHtml(sub.id)}"
                    data-worker-name="${escapeHtml(sub.workerName || "Worker")}"
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    class="btn btn--success btn--sm anim-pop approve-sub-btn"
                    data-sub-id="${escapeHtml(sub.id)}"
                    data-worker-name="${escapeHtml(sub.workerName || "Worker")}"
                  >
                    Approve &amp; Release Reward
                  </button>
                </div>`
              : ""
          }
        </article>
      `;
    })
    .join("");

  listEl.querySelectorAll(".review-zoom-img").forEach((img) => {
    img.addEventListener("click", () => {
      const url = img.getAttribute("data-preview-url");
      const title = img.getAttribute("data-preview-title") || "Screenshot Preview";
      if (url) openFullSizePreview(url, title);
    });
  });

  listEl.querySelectorAll(".approve-sub-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const subId = btn.getAttribute("data-sub-id");
      const workerName = btn.getAttribute("data-worker-name") || "this worker";
      if (!subId) return;

      openConfirmDialog({
        title: "Approve Submission?",
        message: `Approve ${workerName}'s submission and release the held diamond reward? This cannot be undone.`,
        onConfirm: async () => {
          btn.disabled = true;
          try {
            const idemKey = generateIdempotencyKey(`approve_sub_${subId}`);
            await approveSubmissionApi(subId, idemKey);
            showToast("Submission approved and reward released to worker!", "success");
            await refreshDashboardData();
            if (activeReviewTaskId) {
              await openReviewSubmissionsModal(activeReviewTaskId, activeReviewTaskTitle);
            }
          } catch (err) {
            btn.disabled = false;
            showToast(err?.message || "Failed to approve submission.", "error");
          }
        }
      });
    });
  });

  listEl.querySelectorAll(".reject-sub-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const subId = btn.getAttribute("data-sub-id");
      const workerName = btn.getAttribute("data-worker-name") || "this worker";
      if (!subId) return;

      openConfirmDialog({
        title: "Reject Submission?",
        message: `Reject ${workerName}'s submission? The reward will stay held in escrow and may be reviewed by an admin in a dispute.`,
        onConfirm: async () => {
          btn.disabled = true;
          try {
            const idemKey = generateIdempotencyKey(`reject_sub_${subId}`);
            await rejectSubmissionApi(subId, { reason: "Rejected by poster" }, idemKey);
            showToast("Submission rejected. Reward remains held for dispute review.", "info");
            await refreshDashboardData();
            if (activeReviewTaskId) {
              await openReviewSubmissionsModal(activeReviewTaskId, activeReviewTaskTitle);
            }
          } catch (err) {
            btn.disabled = false;
            showToast(err?.message || "Failed to reject submission.", "error");
          }
        }
      });
    });
  });
}

/* ==========================================================================
   PART 12: Wallet Balances, Topup Request (2% Fee) & Transaction History
   ========================================================================== */
function updateTopupCalculator() {
  const rawVal = Number($("topupAmountInput")?.value || 0);
  const gross = Number.isInteger(rawVal) && rawVal > 0 ? rawVal : 0;
  const feePercent = Number(appState.wallet?.fees?.topupFeePercent ?? 2);
  const fee = Math.floor((gross * feePercent + 50) / 100);
  const net = Math.max(0, gross - fee);

  if ($("topupGrossPreview")) $("topupGrossPreview").textContent = `${gross} ♦`;
  if ($("topupFeePreview")) $("topupFeePreview").textContent = `${fee} ♦`;
  if ($("topupNetPreview")) $("topupNetPreview").textContent = `${net} ♦`;
}

function formatLedgerTimestamp(ts) {
  if (!ts) return "—";
  if (typeof ts.toDate === "function") {
    return ts.toDate().toLocaleString();
  }
  if (typeof ts.seconds === "number") {
    return new Date(ts.seconds * 1000).toLocaleString();
  }
  const parsed = new Date(ts);
  return Number.isNaN(parsed.getTime()) ? "—" : parsed.toLocaleString();
}

export async function loadWalletAndTransactions() {
  if (!appState.firebaseUser) return;

  try {
    const typeFilter = $("txTypeFilter")?.value || "all";
    const [walletRes, txRes] = await Promise.all([
      getWalletApi(),
      getTransactionsApi(typeFilter)
    ]);

    if (walletRes?.data?.wallet) {
      appState.wallet = {
        ...appState.wallet,
        ...walletRes.data.wallet,
        fees: {
          ...appState.wallet.fees,
          ...(walletRes.data.wallet.fees || {})
        }
      };
      if (appState.profile) {
        appState.profile = {
          ...appState.profile,
          diamonds: appState.wallet.diamonds,
          heldDiamonds: appState.wallet.heldDiamonds
        };
      }
      renderBalanceSummary();
      updateTopupCalculator();
      if (typeof updateWithdrawalCalculator === "function") {
        updateWithdrawalCalculator();
      }
    }

    const withdrawals = Array.isArray(walletRes?.data?.withdrawals) ? walletRes.data.withdrawals : [];
    if (typeof renderWithdrawalsTable === "function") {
      renderWithdrawalsTable(withdrawals);
    }

    const transactions = Array.isArray(txRes?.data?.transactions) ? txRes.data.transactions : [];
    renderTransactionsTable(transactions);
  } catch (err) {
    showToast(err?.message || "Failed to load wallet data.", "error");
  }
}

export function renderTransactionsTable(transactions) {
  const tbody = $("transactionsTableBody");
  const emptyEl = $("txEmptyState");
  if (!tbody) return;

  if (!Array.isArray(transactions) || transactions.length === 0) {
    tbody.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  tbody.innerHTML = transactions
    .map((tx) => {
      const type = String(tx.type || "earn");
      const badgeClass =
        type === "earn" || type === "refund"
          ? "pill--success"
          : type === "fee" || type === "spend"
          ? "pill--warning"
          : "pill--accent";

      return `
        <tr>
          <td><span class="pill ${badgeClass}">${escapeHtml(type)}</span></td>
          <td><strong>${Number(tx.amount || 0)} ♦</strong></td>
          <td>${tx.taskId ? `<code>${escapeHtml(String(tx.taskId).slice(0, 8))}…</code>` : "—"}</td>
          <td>${escapeHtml(tx.description || "")}</td>
          <td>${escapeHtml(formatLedgerTimestamp(tx.createdAt))}</td>
        </tr>
      `;
    })
    .join("");
}

function bindPart12Events() {
  $("topupAmountInput")?.addEventListener("input", updateTopupCalculator);

  $("topupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("topupError", "");

    if (!appState.firebaseUser) {
      setFormError("topupError", "Please sign in to submit a topup request.");
      openModal("authModal");
      return;
    }
    if (appState.isBlocked) {
      setFormError("topupError", "Your account is blocked and cannot request topups.");
      return;
    }

    const amount = Number($("topupAmountInput")?.value);
    const channel = String($("topupChannelInput")?.value || "").trim();
    const reference = String($("topupReferenceInput")?.value || "").trim();

    if (!Number.isInteger(amount) || amount < 10) {
      setFormError("topupError", "Topup amount must be a whole number of at least 10 diamonds.");
      return;
    }
    if (!channel) {
      setFormError("topupError", "Please select a payment method.");
      return;
    }
    if (reference.length < 4) {
      setFormError("topupError", "Please enter a valid payment reference / proof note (at least 4 characters).");
      return;
    }

    const submitBtn = $("topupSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    const fingerprint = `topup_${appState.firebaseUser.uid}_${amount}_${channel}_${reference}`;
    const idempotencyKey = getOrCreateScopedIdempotencyKey(fingerprint, "topup_req");

    try {
      await requestTopupApi({ amount, channel, reference }, idempotencyKey);
      clearScopedIdempotencyKey(fingerprint);
      $("topupForm")?.reset();
      updateTopupCalculator();
      showToast(
        "Topup request submitted! Diamonds will be credited only after admin payment verification (2% fee).",
        "success"
      );
      await loadWalletAndTransactions();
    } catch (err) {
      if (err?.isBusinessError) {
        clearScopedIdempotencyKey(fingerprint);
      }
      setFormError("topupError", err?.message || "Failed to submit topup request.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $("txTypeFilter")?.addEventListener("change", () => {
    if (appState.firebaseUser) {
      loadWalletAndTransactions();
    }
  });

  $("refreshWalletBtn")?.addEventListener("click", () => {
    if (!appState.firebaseUser) {
      showToast("Please sign in to refresh your wallet.", "info");
      return;
    }
    loadWalletAndTransactions();
  });

  const prevExtra = window.__taskjobsRefreshExtra;
  window.__taskjobsRefreshExtra = async () => {
    if (typeof prevExtra === "function") await prevExtra();
    if (appState.page === "wallet") {
      await loadWalletAndTransactions();
    }
  };
}

bindPart12Events();

/* ==========================================================================
   PART 13: JazzCash / EasyPaisa Withdrawal Requests & Status Table
   ========================================================================== */
function updateWithdrawalCalculator() {
  const rawVal = Number($("withdrawAmountInput")?.value || 0);
  const gross = Number.isInteger(rawVal) && rawVal > 0 ? rawVal : 0;
  const feePercent = Number(appState.wallet?.fees?.withdrawalFeePercent ?? 20);
  const fee = Math.floor((gross * feePercent + 50) / 100);
  const net = Math.max(0, gross - fee);

  if ($("withdrawGrossPreview")) $("withdrawGrossPreview").textContent = `${gross} ♦`;
  if ($("withdrawFeePreview")) $("withdrawFeePreview").textContent = `${fee} ♦`;
  if ($("withdrawNetPreview")) $("withdrawNetPreview").textContent = `${net} ♦`;
}

export function renderWithdrawalsTable(withdrawals) {
  const tbody = $("withdrawalsTableBody");
  const emptyEl = $("withdrawalsEmpty");
  if (!tbody) return;

  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    tbody.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  tbody.innerHTML = withdrawals
    .map((w) => {
      const status = String(w.status || "pending");
      const statusPill =
        status === "approved"
          ? "pill--success"
          : status === "rejected"
          ? "pill--danger"
          : "pill--warning";

      return `
        <tr>
          <td>${escapeHtml(w.method || "—")}</td>
          <td><code>${escapeHtml(w.number || "—")}</code></td>
          <td><strong>${Number(w.amount || 0)} ♦</strong></td>
          <td>${Number(w.fee || 0)} ♦</td>
          <td><strong>${Number(w.netAmount || 0)} ♦</strong></td>
          <td><span class="pill ${statusPill}">${escapeHtml(status)}</span></td>
          <td>${escapeHtml(formatLedgerTimestamp(w.createdAt))}</td>
        </tr>
      `;
    })
    .join("");
}

function bindPart13Events() {
  $("withdrawAmountInput")?.addEventListener("input", updateWithdrawalCalculator);

  $("withdrawalForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setFormError("withdrawalError", "");

    if (!appState.firebaseUser) {
      setFormError("withdrawalError", "Please sign in to request a withdrawal.");
      openModal("authModal");
      return;
    }
    if (appState.isBlocked) {
      setFormError("withdrawalError", "Your account is blocked and cannot request withdrawals.");
      return;
    }

    const amount = Number($("withdrawAmountInput")?.value);
    const method = String($("withdrawMethodInput")?.value || "").trim();
    const number = String($("withdrawNumberInput")?.value || "").trim();
    const available = Number(appState.profile?.diamonds ?? appState.wallet.diamonds ?? 0);

    if (!Number.isInteger(amount) || amount < 10) {
      setFormError("withdrawalError", "Withdrawal amount must be a whole number of at least 10 diamonds.");
      return;
    }
    if (method !== "JazzCash" && method !== "EasyPaisa") {
      setFormError("withdrawalError", "Please select JazzCash or EasyPaisa.");
      return;
    }
    if (number.length < 7) {
      setFormError("withdrawalError", "Please enter a valid account or mobile number.");
      return;
    }
    if (available < amount) {
      setFormError(
        "withdrawalError",
        `Insufficient available diamonds (${available} ♦). Requested: ${amount} ♦.`
      );
      return;
    }

    const submitBtn = $("withdrawalSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    const fingerprint = `wd_${appState.firebaseUser.uid}_${amount}_${method}_${number}`;
    const idempotencyKey = getOrCreateScopedIdempotencyKey(fingerprint, "withdraw_req");

    try {
      await requestWithdrawalApi({ amount, method, number }, idempotencyKey);
      clearScopedIdempotencyKey(fingerprint);
      $("withdrawalForm")?.reset();
      updateWithdrawalCalculator();
      showToast(
        "Withdrawal request submitted! Amount moved to held balance pending admin approval (20% fee).",
        "success"
      );
      await loadWalletAndTransactions();
    } catch (err) {
      if (err?.isBusinessError) {
        clearScopedIdempotencyKey(fingerprint);
      }
      setFormError("withdrawalError", err?.message || "Failed to submit withdrawal request.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

bindPart13Events();

/* ==========================================================================
   PART 16: Notifications Center, Live Updates & Mark-As-Read Controls
   ========================================================================== */
let notificationsLoading = false;

export async function refreshNotificationsCenter({ showSpinner = false } = {}) {
  const emptyEl = $("notifsEmptyState");
  const listEl = $("notificationsList");
  if (!listEl) return;

  if (!appState.firebaseUser) {
    appState.notifications = [];
    listEl.innerHTML = `<div class="notice-box">Sign in to view your TaskJobs notifications.</div>`;
    setHidden(emptyEl, true);
    renderBalanceSummary();
    return;
  }

  if (notificationsLoading) return;
  notificationsLoading = true;

  if (showSpinner) {
    listEl.innerHTML = `
      <div class="state-box">
        <div class="spinner anim-spin" aria-hidden="true"></div>
        <p>Loading notifications...</p>
      </div>
    `;
    setHidden(emptyEl, true);
  }

  try {
    const res = await getNotificationsApi();
    const items = Array.isArray(res?.data?.notifications) ? res.data.notifications : [];
    appState.notifications = items;
    renderBalanceSummary();
    renderNotificationsModalList();
  } catch (err) {
    listEl.innerHTML = `<div class="form-error">${escapeHtml(err?.message || "Failed to load notifications.")}</div>`;
    setHidden(emptyEl, true);
  } finally {
    notificationsLoading = false;
  }
}

function renderNotificationsModalList() {
  const emptyEl = $("notifsEmptyState");
  const listEl = $("notificationsList");
  const markAllBtn = $("markAllNotifsReadBtn");
  if (!listEl) return;

  const items = appState.notifications;
  const hasUnread = items.some((n) => !n.isRead);
  if (markAllBtn) {
    markAllBtn.disabled = !hasUnread || appState.isBlocked;
  }

  if (!items.length) {
    listEl.innerHTML = "";
    setHidden(emptyEl, false);
    return;
  }

  setHidden(emptyEl, true);
  listEl.innerHTML = items
    .map((n) => {
      const isRead = Boolean(n.isRead);
      const createdText =
        typeof formatLedgerTimestamp === "function" ? formatLedgerTimestamp(n.createdAt) : "";

      return `
        <article
          class="list-item-card anim-slide-up"
          data-notif-id="${escapeHtml(n.id)}"
          style="${isRead ? "opacity:0.78;" : "border-left:4px solid var(--accent-primary);"}"
        >
          <div class="task-card__top">
            <div>
              <strong>${escapeHtml(n.title || "TaskJobs Alert")}</strong>
              ${createdText ? `<div class="text-muted">${escapeHtml(createdText)}</div>` : ""}
            </div>
            <span class="pill ${isRead ? "" : "pill--accent"}">${isRead ? "Read" : "Unread"}</span>
          </div>
          <p class="text-muted" style="margin:8px 0 0;">${escapeHtml(n.message || "")}</p>
          ${
            !isRead
              ? `<div style="margin-top:10px; display:flex; justify-content:flex-end;">
                  <button
                    type="button"
                    class="btn btn--ghost btn--xs anim-pop mark-single-notif-btn"
                    data-notif-id="${escapeHtml(n.id)}"
                    ${appState.isBlocked ? "disabled" : ""}
                  >
                    Mark as read
                  </button>
                </div>`
              : ""
          }
        </article>
      `;
    })
    .join("");

  listEl.querySelectorAll(".mark-single-notif-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const notifId = btn.getAttribute("data-notif-id");
      if (!notifId || !appState.firebaseUser) return;
      btn.disabled = true;
      try {
        await markNotificationsReadApi({ id: notifId }, generateIdempotencyKey(`notif_one_${notifId}`));
        await refreshNotificationsCenter();
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || "Could not mark notification as read.", "error");
      }
    });
  });
}

function bindPart16Events() {
  const bellBtn = $("notifBellBtn");
  if (bellBtn) {
    bellBtn.addEventListener(
      "click",
      async () => {
        if (!appState.firebaseUser) {
          showToast("Sign in to check your notifications.", "info");
          openModal("authModal");
          return;
        }
        openModal("notificationsModal");
        await refreshNotificationsCenter({ showSpinner: true });
      },
      { capture: true }
    );
  }

  $("markAllNotifsReadBtn")?.addEventListener("click", async () => {
    if (!appState.firebaseUser || appState.isBlocked) return;
    const btn = $("markAllNotifsReadBtn");
    if (btn) btn.disabled = true;
    try {
      await markNotificationsReadApi({}, generateIdempotencyKey("notif_all"));
      await refreshNotificationsCenter();
      showToast("All notifications marked as read.", "success");
    } catch (err) {
      showToast(err?.message || "Failed to mark notifications as read.", "error");
      if (btn) btn.disabled = false;
    }
  });
}

bindPart16Events();

/* ==========================================================================
   Bootstrap
   ========================================================================== */
function initApp() {
  onFailoverStateChange(renderFailoverBanner);
  bindCommonUIEvents();
  bindAuthEvents();
  updateAuthUI();
  renderBalanceSummary();

  if (!isFirebaseConfigured) {
    showToast("Configure FIREBASE_CONFIG in js/firebase-config.js to connect Firebase.", "info");
  }

  if (appState.page === "home") {
    loadTasks();
  }

  observeAuthState(async (user) => {
    appState.firebaseUser = user || null;

    if (unsubscribeUserSnapshot) {
      unsubscribeUserSnapshot();
      unsubscribeUserSnapshot = null;
    }

    if (!user) {
      appState.profile = null;
      appState.isBlocked = false;
      appState.isAdmin = false;
      appState.notifications = [];
      updateAuthUI();
      renderBalanceSummary();
      return;
    }

    try {
      const syncRes = await syncProfileApi(
        { name: user.displayName || "", phone: user.phoneNumber || "" },
        generateIdempotencyKey("auto_sync")
      );
      if (syncRes?.data?.user) {
        appState.profile = syncRes.data.user;
        appState.isBlocked = Boolean(appState.profile.isBlocked);
        appState.isAdmin = appState.profile.role === "admin";
      }
    } catch {
      // Ignore if offline; snapshot/wallet call will update once reachable
    }

    updateAuthUI();
    renderBalanceSummary();

    unsubscribeUserSnapshot = subscribeUserDoc(
      user.uid,
      (docData) => {
        if (docData) {
          appState.profile = docData;
          appState.isBlocked = Boolean(docData.isBlocked);
          appState.isAdmin = docData.role === "admin";
          updateAuthUI();
          renderBalanceSummary();
        }
      },
      () => {
        // Handled gracefully if rules/network restrict
      }
    );

    await loadNotifications();
    if (typeof window.__taskjobsRefreshExtra === "function") {
      await window.__taskjobsRefreshExtra();
    }
  });
}

initApp();
