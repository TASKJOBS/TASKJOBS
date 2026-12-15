import { supabase } from "./supabase-client.js";

const IDEMPOTENCY_STORAGE_PREFIX = "taskjobs_idempotency_";

const lastFailoverReport = {
  failedAll: false,
  attemptedServers: ["supabase"],
  lastError: null,
  timestamp: Date.now()
};

const failoverListeners = new Set();

export function onFailoverStateChange(listener) {
  failoverListeners.add(listener);
  listener({ ...lastFailoverReport });
  return () => failoverListeners.delete(listener);
}

export function getLastFailoverState() {
  return { ...lastFailoverReport };
}

export function generateIdempotencyKey(scope = "txn") {
  const randomPart =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `tj_${scope}_${randomPart}`;
}

export function getOrCreateScopedIdempotencyKey(fingerprint, scope = "fin") {
  const safeKey = `${IDEMPOTENCY_STORAGE_PREFIX}${fingerprint}`;
  try {
    const existing = sessionStorage.getItem(safeKey);
    if (existing) return existing;
    const fresh = generateIdempotencyKey(scope);
    sessionStorage.setItem(safeKey, fresh);
    return fresh;
  } catch {
    return generateIdempotencyKey(scope);
  }
}

export function clearScopedIdempotencyKey(fingerprint) {
  const safeKey = `${IDEMPOTENCY_STORAGE_PREFIX}${fingerprint}`;
  try {
    sessionStorage.removeItem(safeKey);
  } catch {
    // Ignore storage errors
  }
}

async function requireAuthenticatedUser() {
  const { data, error } = await supabase.auth.getUser();
  if (error || !data?.user) {
    const err = new Error("Please sign in to continue.");
    err.status = 401;
    err.code = "UNAUTHENTICATED";
    throw err;
  }
  return data.user;
}

async function requireAdminUser() {
  const user = await requireAuthenticatedUser();
  const { data: profile, error } = await supabase
    .from("users")
    .select("id, role, is_blocked, email, name")
    .eq("id", user.id)
    .single();

  if (error || !profile || profile.role !== "admin" || profile.is_blocked) {
    const err = new Error("Admin access required.");
    err.status = 403;
    err.code = "FORBIDDEN_ADMIN";
    throw err;
  }
  return { user, profile };
}

async function recordAuditLog({ adminId, action, targetType, targetId, details = {} }) {
  try {
    await supabase.from("audit_logs").insert({
      admin_id: adminId,
      action,
      target_type: targetType,
      target_id: String(targetId || ""),
      details
    });
  } catch {
    // Optional table if not created yet
  }
}

async function createUserNotification({ userId, title, message }) {
  if (!userId) return;
  try {
    await supabase.from("notifications").insert({
      user_id: userId,
      title,
      message,
      is_read: false
    });
  } catch {
    // Ignore notification insert errors
  }
}

async function recordTransaction({ userId, type, amount, taskId = null, description = "" }) {
  if (!userId) return;
  try {
    await supabase.from("transactions").insert({
      user_id: userId,
      type,
      amount: Number(amount || 0),
      task_id: taskId,
      description
    });
  } catch {
    // Ignore ledger insert error
  }
}

/* ==========================================================================
   Task & Submission Lifecycle Helpers (Poster & Worker)
   ========================================================================== */

export async function fetchSubmissionsForTasks(taskIds = []) {
  await requireAuthenticatedUser();
  if (!Array.isArray(taskIds) || taskIds.length === 0) return [];
  const { data, error } = await supabase
    .from("task_submissions")
    .select("id, task_id, worker_id, proof_1, proof_2, worker_note, status, rejection_reason, created_at, updated_at")
    .in("task_id", taskIds)
    .order("created_at", { ascending: false })
    .limit(150);
  if (error) throw error;
  return data || [];
}

export async function approveTaskSubmission({ submissionId }) {
  await requireAuthenticatedUser();
  if (!submissionId) {
    throw new Error("Invalid submission ID.");
  }

  const { data, error } = await supabase.rpc("approve_task_submission_rpc", {
    p_submission_id: submissionId
  });
  if (error) throw error;
  return data;
}

export async function rejectTaskSubmission({ submissionId, submission, reason = "" }) {
  await requireAuthenticatedUser();
  const cleanReason = String(reason || "Proof did not meet task instructions").trim();

  const { data, error } = await supabase
    .from("task_submissions")
    .update({
      status: "rejected",
      rejection_reason: cleanReason
    })
    .eq("id", submissionId)
    .eq("status", "pending")
    .select("id, task_id, worker_id, status, rejection_reason")
    .single();

  if (error) throw error;

  const workerId = submission?.worker_id || submission?.workerId || data?.worker_id;
  if (workerId) {
    await createUserNotification({
      userId: workerId,
      title: "Submission Rejected",
      message: cleanReason ? `Rejected: ${cleanReason}` : "Your submission was rejected."
    });
  }

  return data;
}

export async function disputeTaskSubmission({ submissionId, workerId, taskTitle = "" }) {
  const user = await requireAuthenticatedUser();
  const targetWorkerId = workerId || user.id;

  const { error } = await supabase
    .from("task_submissions")
    .update({ status: "disputed" })
    .eq("id", submissionId)
    .eq("worker_id", targetWorkerId);
  if (error) throw error;

  await createUserNotification({
    userId: targetWorkerId,
    title: "Dispute Opened",
    message: `Dispute submitted for "${taskTitle || submissionId}" for admin review.`
  });
}

export async function cancelTaskAndRefund({ task }) {
  await requireAuthenticatedUser();
  if (!task?.id) {
    throw new Error("Invalid task.");
  }

  const { data, error } = await supabase.rpc("cancel_task_with_refund_rpc", {
    p_task_id: task.id
  });
  if (error) throw error;
  return data;
}

/* ==========================================================================
   Admin Endpoints Backed by Supabase (Optimized + Idempotent)
   ========================================================================== */

export async function getAdminDashboardApi() {
  await requireAdminUser();

  const { data: rpcMetrics, error: rpcErr } = await supabase.rpc("get_admin_metrics_rpc");
  if (!rpcErr && rpcMetrics) {
    return { success: true, data: { metrics: rpcMetrics } };
  }

  const [usersRes, tasksRes, subsRes, wdRes, txRes] = await Promise.all([
    supabase.from("users").select("is_blocked"),
    supabase.from("tasks").select("status"),
    supabase.from("task_submissions").select("status"),
    supabase.from("withdrawals").select("status"),
    supabase.from("transactions").select("type, amount").in("type", ["withdrawal_fee", "topup_fee", "cancellation_fee"])
  ]);

  const users = usersRes.data || [];
  const tasks = tasksRes.data || [];
  const subs = subsRes.data || [];
  const withdrawals = wdRes.data || [];
  const txs = txRes.data || [];

  const totalUsers = users.length;
  const blockedUsers = users.filter((u) => Boolean(u.is_blocked)).length;
  const activeUsers = totalUsers - blockedUsers;
  const activeTasks = tasks.filter((t) => (t.status || "open") === "open").length;
  const completedTasks = tasks.filter((t) => t.status === "completed").length;
  const pendingSubmissions = subs.filter((s) => (s.status || "pending") === "pending").length;
  const disputedSubmissions = subs.filter((s) => ["disputed", "rejected"].includes(String(s.status || ""))).length;
  const pendingWithdrawals = withdrawals.filter((w) => (w.status || "pending") === "pending").length;

  const withdrawalFees = txs.filter((tx) => tx.type === "withdrawal_fee").reduce((s, tx) => s + Number(tx.amount || 0), 0);
  const topupFees = txs.filter((tx) => tx.type === "topup_fee").reduce((s, tx) => s + Number(tx.amount || 0), 0);
  const cancellationFees = txs.filter((tx) => tx.type === "cancellation_fee").reduce((s, tx) => s + Number(tx.amount || 0), 0);

  return {
    success: true,
    data: {
      metrics: {
        totalUsers,
        activeUsers,
        blockedUsers,
        activeTasks,
        completedTasks,
        pendingSubmissions,
        disputedSubmissions,
        pendingWithdrawals,
        topupFees,
        cancellationFees,
        withdrawalFees,
        totalProfit: withdrawalFees + topupFees + cancellationFees
      }
    }
  };
}

export async function getAdminUsersApi() {
  await requireAdminUser();
  const { data, error } = await supabase
    .from("users")
    .select("id, name, phone, email, diamonds, held_diamonds, role, is_blocked, created_at, updated_at")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;

  const users = (data || []).map((u) => ({
    ...u,
    uid: u.id,
    isBlocked: Boolean(u.is_blocked),
    heldDiamonds: Number(u.held_diamonds ?? 0),
    diamonds: Number(u.diamonds ?? 0)
  }));

  return { success: true, data: { users } };
}

export async function setAdminUserBlockApi(uid, isBlocked) {
  const { user: adminUser } = await requireAdminUser();
  const nextBlocked = Boolean(isBlocked);

  const { error } = await supabase
    .from("users")
    .update({ is_blocked: nextBlocked })
    .eq("id", uid);
  if (error) throw error;

  await recordAuditLog({
    adminId: adminUser.id,
    action: nextBlocked ? "block_user" : "unblock_user",
    targetType: "user",
    targetId: uid,
    details: { is_blocked: nextBlocked }
  });

  return { success: true, data: { uid, isBlocked: nextBlocked } };
}

export async function getAdminTopupsApi() {
  await requireAdminUser();
  const { data, error } = await supabase
    .from("topups")
    .select("id, user_id, amount, fee, net_amount, channel, account_holder, reference, proof_image, status, admin_note, created_at")
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    return { success: true, data: { topups: [] } };
  }

  const topups = (data || []).map((t) => ({
    ...t,
    userId: t.user_id,
    netAmount: Number(t.net_amount ?? t.amount ?? 0),
    fee: Number(t.fee ?? 0),
    amount: Number(t.amount ?? 0)
  }));

  return { success: true, data: { topups } };
}

export async function approveAdminTopupApi(topupId, note = "", idempotencyKey = null) {
  const { user: adminUser } = await requireAdminUser();

  const { data: rpcRes, error: rpcErr } = await supabase.rpc("approve_admin_topup_rpc", {
    p_topup_id: topupId,
    p_note: note,
    p_idempotency_key: idempotencyKey
  });

  if (!rpcErr) return rpcRes || { success: true };
  if (!/function .*approve_admin_topup_rpc.* does not exist/i.test(rpcErr.message || "")) {
    throw rpcErr;
  }

  const { data: topup, error: fetchErr } = await supabase.from("topups").select("*").eq("id", topupId).single();
  if (fetchErr) throw fetchErr;
  if (topup.status !== "pending") throw new Error("Topup already processed.");

  const amount = Number(topup.amount || 0);
  const fee = Number(topup.fee ?? Math.floor((amount * 2 + 50) / 100));
  const net = Number(topup.net_amount ?? Math.max(0, amount - fee));

  const { data: targetUser, error: uErr } = await supabase.from("users").select("diamonds").eq("id", topup.user_id).single();
  if (uErr) throw uErr;

  await supabase.from("users").update({ diamonds: Number(targetUser.diamonds || 0) + net }).eq("id", topup.user_id);
  await supabase.from("topups").update({ status: "approved", admin_note: note }).eq("id", topupId).eq("status", "pending");

  await recordTransaction({ userId: topup.user_id, type: "topup_credit", amount: net, description: `Topup approved (${note || topupId})` });
  if (fee > 0) await recordTransaction({ userId: topup.user_id, type: "topup_fee", amount: fee, description: `Topup fee for ${topupId}` });
  await createUserNotification({ userId: topup.user_id, title: "Topup Approved", message: `${net} ♦ credited to your wallet.` });
  await recordAuditLog({ adminId: adminUser.id, action: "approve_topup", targetType: "topup", targetId: topupId, details: { net, fee, note } });

  return { success: true };
}

export async function rejectAdminTopupApi(topupId, note = "") {
  const { user: adminUser } = await requireAdminUser();
  const { data: topup, error: fetchErr } = await supabase
    .from("topups")
    .select("id, user_id, status")
    .eq("id", topupId)
    .single();
  if (fetchErr) throw fetchErr;
  if (topup.status !== "pending") throw new Error("Topup already processed.");

  const { error: updErr } = await supabase
    .from("topups")
    .update({ status: "rejected", admin_note: note })
    .eq("id", topupId)
    .eq("status", "pending");
  if (updErr) throw updErr;

  await createUserNotification({
    userId: topup.user_id,
    title: "Topup Rejected",
    message: note ? `Topup rejected: ${note}` : "Your topup request was rejected."
  });
  await recordAuditLog({
    adminId: adminUser.id,
    action: "reject_topup",
    targetType: "topup",
    targetId: topupId,
    details: { note }
  });

  return { success: true };
}

export async function getAdminWithdrawalsApi() {
  await requireAdminUser();
  const { data, error } = await supabase
    .from("withdrawals")
    .select("id, user_id, amount, fee, net_amount, method, account_holder, account_number, proof_image, status, payment_ref, created_at")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;

  const withdrawals = (data || []).map((w) => ({
    ...w,
    userId: w.user_id,
    number: w.account_number || w.number || "",
    netAmount: Number(w.net_amount ?? w.amount ?? 0),
    fee: Number(w.fee ?? 0),
    amount: Number(w.amount ?? 0),
    paymentRef: w.payment_ref || ""
  }));

  return { success: true, data: { withdrawals } };
}

export async function approveAdminWithdrawalApi(withdrawalId, paymentRef = "") {
  const { user: adminUser } = await requireAdminUser();
  const { data: wd, error: fetchErr } = await supabase
    .from("withdrawals")
    .select("id, user_id, amount, fee, net_amount, status")
    .eq("id", withdrawalId)
    .single();
  if (fetchErr) throw fetchErr;
  if (wd.status !== "pending") throw new Error("Withdrawal already processed.");

  const { error: updErr } = await supabase
    .from("withdrawals")
    .update({
      status: "approved",
      payment_ref: paymentRef || ""
    })
    .eq("id", withdrawalId)
    .eq("status", "pending");
  if (updErr) throw updErr;

  if (Number(wd.fee || 0) > 0) {
    await recordTransaction({
      userId: wd.user_id,
      type: "withdrawal_fee",
      amount: Number(wd.fee || 0),
      description: `Withdrawal fee (${paymentRef || withdrawalId})`
    });
  }

  await createUserNotification({
    userId: wd.user_id,
    title: "Withdrawal Paid",
    message: `Your withdrawal (${wd.net_amount ?? wd.amount} ♦) has been marked paid. Ref: ${paymentRef || "—"}`
  });
  await recordAuditLog({
    adminId: adminUser.id,
    action: "approve_withdrawal",
    targetType: "withdrawal",
    targetId: withdrawalId,
    details: { payment_ref: paymentRef }
  });

  return { success: true };
}

export async function rejectAdminWithdrawalApi(withdrawalId, reason = "", idempotencyKey = null) {
  const { user: adminUser } = await requireAdminUser();

  const { data: rpcRes, error: rpcErr } = await supabase.rpc("reject_admin_withdrawal_rpc", {
    p_withdrawal_id: withdrawalId,
    p_reason: reason,
    p_idempotency_key: idempotencyKey
  });

  if (!rpcErr) return rpcRes || { success: true };
  if (!/function .*reject_admin_withdrawal_rpc.* does not exist/i.test(rpcErr.message || "")) {
    throw rpcErr;
  }

  const { data: wd, error: fetchErr } = await supabase.from("withdrawals").select("*").eq("id", withdrawalId).single();
  if (fetchErr) throw fetchErr;
  if (wd.status !== "pending") throw new Error("Withdrawal already processed.");

  const refundAmount = Number(wd.amount || 0);
  const { data: targetUser, error: uErr } = await supabase.from("users").select("diamonds").eq("id", wd.user_id).single();
  if (uErr) throw uErr;

  if (refundAmount > 0) {
    await supabase.from("users").update({ diamonds: Number(targetUser.diamonds || 0) + refundAmount }).eq("id", wd.user_id);
  }

  await supabase.from("withdrawals").update({ status: "rejected", payment_ref: reason || "" }).eq("id", withdrawalId).eq("status", "pending");

  await recordTransaction({ userId: wd.user_id, type: "withdrawal_refund", amount: refundAmount, description: `Refunded rejected withdrawal: ${reason || withdrawalId}` });
  await createUserNotification({ userId: wd.user_id, title: "Withdrawal Rejected & Refunded", message: `${refundAmount} ♦ refunded to your available balance.${reason ? ` Reason: ${reason}` : ""}` });
  await recordAuditLog({ adminId: adminUser.id, action: "reject_withdrawal", targetType: "withdrawal", targetId: withdrawalId, details: { reason, refundAmount } });

  return { success: true };
}

export async function getAdminDisputesApi() {
  await requireAdminUser();
  const { data: subs, error } = await supabase
    .from("task_submissions")
    .select("id, task_id, worker_id, worker_note, rejection_reason, proof_1, proof_2, status, admin_decision, admin_note, created_at")
    .in("status", ["disputed", "rejected", "resolved_rejected", "approved"])
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;

  const taskIds = [...new Set((subs || []).map((s) => s.task_id).filter(Boolean))];
  let taskMap = new Map();
  if (taskIds.length) {
    const { data: tasks } = await supabase
      .from("tasks")
      .select("id, title, creator_id, reward_diamonds")
      .in("id", taskIds);
    taskMap = new Map((tasks || []).map((t) => [t.id, t]));
  }

  const disputes = (subs || []).map((s) => {
    const t = taskMap.get(s.task_id) || {};
    return {
      ...s,
      taskId: s.task_id,
      taskTitle: t.title || "",
      workerId: s.worker_id,
      posterId: t.creator_id || "",
      workerNote: s.worker_note || "",
      rejectionReason: s.rejection_reason || "",
      proof1: s.proof_1 || "",
      proof2: s.proof_2 || "",
      adminDecision: s.admin_decision || "",
      adminNote: s.admin_note || ""
    };
  });

  return { success: true, data: { disputes } };
}

export async function resolveAdminDisputeApi(submissionId, decision, note = "", idempotencyKey = null) {
  const { user: adminUser } = await requireAdminUser();

  const { data: rpcRes, error: rpcErr } = await supabase.rpc("resolve_admin_dispute_rpc", {
    p_submission_id: submissionId,
    p_decision: decision,
    p_note: note,
    p_idempotency_key: idempotencyKey
  });

  if (!rpcErr) return rpcRes || { success: true };
  if (!/function .*resolve_admin_dispute_rpc.* does not exist/i.test(rpcErr.message || "")) {
    throw rpcErr;
  }

  const { data: sub, error: sErr } = await supabase.from("task_submissions").select("*").eq("id", submissionId).single();
  if (sErr) throw sErr;

  const { data: task, error: tErr } = await supabase.from("tasks").select("id, creator_id, reward_diamonds").eq("id", sub.task_id).single();
  if (tErr) throw tErr;

  if (decision === "approve_worker") {
    const reward = Number(task.reward_diamonds || 0);
    const [posterRes, workerRes] = await Promise.all([
      supabase.from("users").select("held_diamonds").eq("id", task.creator_id).single(),
      supabase.from("users").select("diamonds").eq("id", sub.worker_id).single()
    ]);

    if (posterRes.data && reward > 0) {
      await supabase.from("users").update({ held_diamonds: Math.max(0, Number(posterRes.data.held_diamonds || 0) - reward) }).eq("id", task.creator_id);
    }
    if (workerRes.data && reward > 0) {
      await supabase.from("users").update({ diamonds: Number(workerRes.data.diamonds || 0) + reward }).eq("id", sub.worker_id);
    }

    await supabase.from("task_submissions").update({ status: "approved", admin_decision: "approve_worker", admin_note: note }).eq("id", submissionId);
    await recordTransaction({ userId: sub.worker_id, type: "task_reward", amount: reward, taskId: sub.task_id, description: `Dispute won: ${note || submissionId}` });
    await createUserNotification({ userId: sub.worker_id, title: "Dispute Approved", message: `${reward} ♦ reward credited to your wallet.` });
  } else {
    await supabase.from("task_submissions").update({ status: "resolved_rejected", admin_decision: "uphold_rejection", admin_note: note }).eq("id", submissionId);
    await createUserNotification({ userId: sub.worker_id, title: "Dispute Reviewed", message: note ? `Rejection upheld: ${note}` : "Poster rejection was upheld by admin." });
  }

  await recordAuditLog({ adminId: adminUser.id, action: "resolve_dispute", targetType: "submission", targetId: submissionId, details: { decision, note } });
  return { success: true };
}

export async function getAdminTasksApi() {
  await requireAdminUser();
  const { data, error } = await supabase
    .from("tasks")
    .select("id, creator_id, title, reward_diamonds, max_slots, filled_slots, status, created_at, moderated_deleted")
    .order("created_at", { ascending: false })
    .limit(150);

  let rows = data;
  if (error) {
    const retry = await supabase
      .from("tasks")
      .select("id, creator_id, title, reward_diamonds, max_slots, filled_slots, status, created_at")
      .order("created_at", { ascending: false })
      .limit(150);
    if (retry.error) throw retry.error;
    rows = retry.data;
  }

  const tasks = (rows || []).map((t) => ({
    ...t,
    posterId: t.creator_id,
    reward: Number(t.reward_diamonds ?? t.reward ?? 0),
    filledWorkers: Number(t.filled_slots ?? 0),
    totalWorkers: Number(t.max_slots ?? 0),
    moderatedDeleted: Boolean(t.moderated_deleted)
  }));

  return { success: true, data: { tasks } };
}

export async function deleteAdminTaskApi(taskId, reason = "") {
  const { user: adminUser } = await requireAdminUser();
  const { data: task, error: tErr } = await supabase
    .from("tasks")
    .select("id, creator_id, max_slots, filled_slots, reward_diamonds, status")
    .eq("id", taskId)
    .single();
  if (tErr) throw tErr;

  if (["cancelled", "deleted"].includes(String(task.status || "").toLowerCase())) {
    throw new Error("Task is already cancelled.");
  }

  const remainingSlots = Math.max(0, Number(task.max_slots || 0) - Number(task.filled_slots || 0));
  const refundAmount = remainingSlots * Number(task.reward_diamonds || 0);

  if (refundAmount > 0 && task.creator_id) {
    const { data: poster } = await supabase
      .from("users")
      .select("diamonds, held_diamonds")
      .eq("id", task.creator_id)
      .single();

    if (poster) {
      await supabase
        .from("users")
        .update({
          diamonds: Number(poster.diamonds || 0) + refundAmount,
          held_diamonds: Math.max(0, Number(poster.held_diamonds || 0) - refundAmount)
        })
        .eq("id", task.creator_id);

      await recordTransaction({
        userId: task.creator_id,
        type: "task_refund",
        amount: refundAmount,
        taskId,
        description: `Moderated task refund: ${reason || taskId}`
      });
    }
  }

  const { error: updErr } = await supabase
    .from("tasks")
    .update({
      status: "cancelled",
      moderated_deleted: true
    })
    .eq("id", taskId);

  if (updErr) {
    const retry = await supabase
      .from("tasks")
      .update({ status: "cancelled" })
      .eq("id", taskId);
    if (retry.error) throw retry.error;
  }

  await recordAuditLog({
    adminId: adminUser.id,
    action: "delete_task",
    targetType: "task",
    targetId: taskId,
    details: { reason, refundAmount }
  });

  return { success: true };
}

export async function getAdminLogsApi() {
  await requireAdminUser();

  const [txRes, auditRes] = await Promise.all([
    supabase
      .from("transactions")
      .select("id, user_id, type, amount, task_id, description, created_at")
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("audit_logs")
      .select("id, admin_id, action, target_type, target_id, details, created_at")
      .order("created_at", { ascending: false })
      .limit(100)
  ]);

  const transactions = (txRes.data || []).map((tx) => ({
    ...tx,
    userId: tx.user_id,
    taskId: tx.task_id,
    createdAt: tx.created_at
  }));

  const auditLogs = auditRes.error
    ? []
    : (auditRes.data || []).map((a) => ({
        ...a,
        adminUid: a.admin_id,
        targetType: a.target_type,
        targetId: a.target_id,
        createdAt: a.created_at
      }));

  return { success: true, data: { transactions, auditLogs } };
}

