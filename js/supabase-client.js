import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = "https://coafujjoynafotjjrbnn.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_t1ol5fyPrRfFlCEmbpqKGg_N3BlZme2";
const STORAGE_BUCKET = "proofs";

// Layer 1 (Primary): Cloudinary Free Unsigned Upload
const CLOUDINARY_CLOUD_NAME = "ir9noijr";
const CLOUDINARY_UPLOAD_PRESET = "TASKJOBS";
const CLOUDINARY_TIMEOUT_MS = 10000;

export const isSupabaseConfigured =
  !SUPABASE_URL.includes("PASTE_YOUR_") && !SUPABASE_ANON_KEY.includes("PASTE_YOUR_");

export const isCloudinaryConfigured =
  Boolean(CLOUDINARY_CLOUD_NAME && CLOUDINARY_UPLOAD_PRESET) &&
  !CLOUDINARY_CLOUD_NAME.includes("PASTE_YOUR_") &&
  !CLOUDINARY_UPLOAD_PRESET.includes("PASTE_YOUR_");

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true
  }
});

export function observeAuthState(callback) {
  let initialEmitted = false;

  supabase.auth
    .getSession()
    .then(({ data }) => {
      if (!initialEmitted) {
        initialEmitted = true;
        callback(data?.session?.user || null, "INITIAL_SESSION");
      }
    })
    .catch(() => {
      if (!initialEmitted) {
        initialEmitted = true;
        callback(null, "INITIAL_SESSION");
      }
    });

  const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
    if (initialEmitted && event === "INITIAL_SESSION") return;
    initialEmitted = true;
    callback(session?.user || null, event);
  });

  return () => authListener?.subscription?.unsubscribe?.();
}

function dataUrlToBlob(dataUrl) {
  const [header, b64] = String(dataUrl).split(",");
  const mimeMatch = header?.match(/data:([^;]+);base64/);
  const mime = mimeMatch?.[1] || "image/webp";
  const binary = atob(b64 || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { blob: new Blob([bytes], { type: mime }), mime };
}

async function uploadToCloudinary(blob, mime) {
  if (!isCloudinaryConfigured) {
    throw new Error("Cloudinary not configured");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLOUDINARY_TIMEOUT_MS);

  try {
    const ext = mime.includes("webp") ? "webp" : mime.includes("png") ? "png" : "jpg";
    const fileName = `proof_${Date.now()}.${ext}`;
    const formData = new FormData();
    formData.append("file", blob, fileName);
    formData.append("upload_preset", CLOUDINARY_UPLOAD_PRESET);

    const res = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(CLOUDINARY_CLOUD_NAME)}/image/upload`,
      {
        method: "POST",
        body: formData,
        signal: controller.signal
      }
    );

    if (!res.ok) {
      throw new Error(`Cloudinary upload failed (${res.status})`);
    }

    const data = await res.json();
    if (!data?.secure_url) {
      throw new Error("Cloudinary did not return URL");
    }
    return data.secure_url;
  } finally {
    clearTimeout(timer);
  }
}

async function uploadToSupabaseStorage(blob, mime, { folder, userId }) {
  const ext = mime.includes("webp") ? "webp" : mime.includes("png") ? "png" : "jpg";
  const safeUser = String(userId || "anon").replace(/[^a-zA-Z0-9_-]/g, "");
  const safeFolder = String(folder || "general").replace(/[^a-zA-Z0-9_-]/g, "");
  const uniqueName =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const path = `${safeFolder}/${safeUser}/${uniqueName}.${ext}`;

  const { error: uploadErr } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(path, blob, {
      contentType: mime,
      cacheControl: "31536000",
      upsert: false
    });

  if (uploadErr) throw uploadErr;

  const { data: pub } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(path);
  if (!pub?.publicUrl) throw new Error("Supabase Storage did not return URL");
  return pub.publicUrl;
}

// 2-Layer Failover Upload: Layer 1 (Cloudinary) -> Layer 2 (Supabase Storage) -> Safe Compressed Fallback
export async function uploadProofImage(imageInput, { folder = "general", userId = "anon" } = {}) {
  if (!imageInput) return "";
  if (typeof imageInput === "string" && /^https?:\/\//i.test(imageInput)) {
    return imageInput;
  }

  let blob;
  let mime = "image/webp";

  try {
    if (imageInput instanceof Blob) {
      blob = imageInput;
      mime = imageInput.type || "image/webp";
    } else if (typeof imageInput === "string" && imageInput.startsWith("data:")) {
      const converted = dataUrlToBlob(imageInput);
      blob = converted.blob;
      mime = converted.mime;
    } else {
      return String(imageInput);
    }

    // Layer 1: Try Cloudinary Primary
    if (isCloudinaryConfigured) {
      try {
        return await uploadToCloudinary(blob, mime);
      } catch (err) {
        console.warn("Cloudinary fallback to Supabase Storage:", err?.message || err);
      }
    }

    // Layer 2: Try Supabase Storage Backup
    try {
      return await uploadToSupabaseStorage(blob, mime, { folder, userId });
    } catch (err) {
      console.warn("Supabase Storage fallback to compressed DataURL:", err?.message || err);
    }

    // Emergency Safety Fallback
    return typeof imageInput === "string" ? imageInput : "";
  } catch {
    return typeof imageInput === "string" ? imageInput : "";
  }
}

export async function signUpWithEmail({ name, phone = "", email, password }) {
  const cleanName = String(name || "").trim();
  const cleanPhone = String(phone || "").trim();
  const cleanEmail = String(email || "").trim();
  const rawPassword = String(password || "");

  if (cleanName.length < 2) throw new Error("Full name must be at least 2 characters.");
  if (!cleanEmail) throw new Error("Email is required.");
  if (rawPassword.length < 6) throw new Error("Password must be at least 6 characters.");

  const { data, error } = await supabase.auth.signUp({
    email: cleanEmail,
    password: rawPassword,
    options: {
      data: { name: cleanName, phone: cleanPhone },
      emailRedirectTo: window.location.origin
    }
  });
  if (error) throw error;

  if (data?.user?.id) {
    const { error: profileErr } = await supabase.from("users").upsert(
      {
        id: data.user.id,
        name: cleanName,
        phone: cleanPhone,
        email: cleanEmail
      },
      { onConflict: "id", ignoreDuplicates: false }
    );
    if (profileErr) {
      console.warn("Profile upsert note:", profileErr.message);
    }
  }

  return data.user;
}

export async function resendVerificationEmail(email) {
  const cleanEmail = String(email || "").trim();
  if (!cleanEmail) throw new Error("Please enter your email address first.");

  const { error } = await supabase.auth.resend({
    type: "signup",
    email: cleanEmail,
    options: { emailRedirectTo: window.location.origin }
  });
  if (error) throw error;
}

export async function sendPasswordResetEmail(email) {
  const cleanEmail = String(email || "").trim();
  if (!cleanEmail) throw new Error("Please enter your email address first.");

  const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
    redirectTo: window.location.origin
  });
  if (error) throw error;
}

export async function updateUserPassword(newPassword) {
  const cleanPassword = String(newPassword || "");
  if (cleanPassword.length < 6) {
    throw new Error("New password must be at least 6 characters.");
  }

  const { data, error } = await supabase.auth.updateUser({
    password: cleanPassword
  });
  if (error) throw error;
  return data?.user || null;
}

export async function loginWithEmail({ email, password }) {
  const { data, error } = await supabase.auth.signInWithPassword({
    email: String(email || "").trim(),
    password: String(password || "")
  });
  if (error) throw error;
  return data.user;
}

export async function logoutCurrentUser() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function fetchUserProfile(userId) {
  if (!userId) return null;
  const { data, error } = await supabase
    .from("users")
    .select("id, name, phone, email, diamonds, held_diamonds, role, is_blocked, created_at, updated_at")
    .eq("id", userId)
    .single();
  if (error) throw error;
  return data;
}

export async function listTasks({ limit = 60 } = {}) {
  const { data, error } = await supabase
    .from("tasks")
    .select("id, creator_id, title, description, reward_diamonds, max_slots, remaining_slots, filled_slots, status, created_at, updated_at, moderated_deleted")
    .eq("status", "open")
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    const retry = await supabase
      .from("tasks")
      .select("id, creator_id, title, description, reward_diamonds, max_slots, remaining_slots, filled_slots, status, created_at, updated_at")
      .eq("status", "open")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (retry.error) throw retry.error;
    return retry.data || [];
  }

  return (data || []).filter((t) => !Boolean(t.moderated_deleted));
}

export async function fetchTaskReferenceProofs(taskId) {
  if (!taskId) return { ref_proof_1: "", ref_proof_2: "" };
  const { data, error } = await supabase
    .from("tasks")
    .select("id, ref_proof_1, ref_proof_2")
    .eq("id", taskId)
    .maybeSingle();
  if (error) return { ref_proof_1: "", ref_proof_2: "" };
  return {
    ref_proof_1: data?.ref_proof_1 || "",
    ref_proof_2: data?.ref_proof_2 || ""
  };
}

export async function fetchMyPostedTasks(userId) {
  if (!userId) return [];
  const { data, error } = await supabase
    .from("tasks")
    .select("id, creator_id, title, description, reward_diamonds, max_slots, remaining_slots, filled_slots, status, created_at, updated_at")
    .eq("creator_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  return data || [];
}

export async function saveTaskReferenceProofs({ taskId, refProof1 = "", refProof2 = "" }) {
  if (!taskId || (!refProof1 && !refProof2)) return;
  const { error } = await supabase
    .from("tasks")
    .update({
      ref_proof_1: refProof1 || "",
      ref_proof_2: refProof2 || ""
    })
    .eq("id", taskId);
  if (error) {
    console.warn("Reference proofs note:", error.message);
  }
}

export async function createTaskWithEscrow({
  creatorId,
  title,
  description = "",
  rewardDiamonds,
  maxSlots,
  refProof1 = "",
  refProof2 = "",
  idempotencyKey = null
}) {
  const cleanTitle = String(title || "").trim();
  const cleanDesc = String(description || "").trim();

  const [url1, url2] = await Promise.all([
    uploadProofImage(refProof1, { folder: "task-refs", userId: creatorId }),
    uploadProofImage(refProof2, { folder: "task-refs", userId: creatorId })
  ]);

  let { data, error } = await supabase.rpc("create_task_with_escrow", {
    p_creator_id: creatorId,
    p_title: cleanTitle,
    p_description: cleanDesc,
    p_reward_diamonds: Number(rewardDiamonds),
    p_max_slots: Number(maxSlots),
    p_ref_proof_1: url1,
    p_ref_proof_2: url2,
    p_idempotency_key: idempotencyKey
  });

  if (error && /function .* does not exist/i.test(error.message || "")) {
    const legacy = await supabase.rpc("create_task_with_escrow", {
      p_creator_id: creatorId,
      p_title: cleanTitle,
      p_description: cleanDesc,
      p_reward_diamonds: Number(rewardDiamonds),
      p_max_slots: Number(maxSlots)
    });
    if (legacy.error) throw legacy.error;
    data = legacy.data;

    const taskId =
      typeof data === "string"
        ? data
        : data?.id || data?.task_id || data?.[0]?.id || data?.[0]?.task_id || null;
    if (taskId && (url1 || url2)) {
      await saveTaskReferenceProofs({ taskId, refProof1: url1, refProof2: url2 });
    }
  } else if (error) {
    throw error;
  }

  return data;
}

export async function submitTaskProof({
  taskId,
  workerId,
  proof1,
  proof2,
  workerNote,
  idempotencyKey = null
}) {
  const [url1, url2] = await Promise.all([
    uploadProofImage(proof1, { folder: "submissions", userId: workerId }),
    uploadProofImage(proof2, { folder: "submissions", userId: workerId })
  ]);

  const payload = {
    task_id: taskId,
    worker_id: workerId,
    proof_1: url1,
    proof_2: url2,
    worker_note: String(workerNote || "").trim(),
    status: "pending"
  };
  if (idempotencyKey) payload.idempotency_key = idempotencyKey;

  const { data, error } = await supabase
    .from("task_submissions")
    .insert(payload)
    .select("id, task_id, worker_id, status, worker_note, proof_1, proof_2, created_at")
    .single();

  if (error) {
    if (error.code === "23505") {
      throw new Error("You have already submitted proof for this task.");
    }
    throw error;
  }
  return data;
}

export async function resubmitTaskProof({
  submissionId,
  workerId,
  proof1,
  proof2,
  workerNote = ""
}) {
  const [url1, url2] = await Promise.all([
    uploadProofImage(proof1, { folder: "submissions", userId: workerId }),
    uploadProofImage(proof2, { folder: "submissions", userId: workerId })
  ]);

  const { data, error } = await supabase
    .from("task_submissions")
    .update({
      proof_1: url1,
      proof_2: url2,
      worker_note: String(workerNote || "").trim(),
      status: "pending",
      rejection_reason: "",
      admin_decision: ""
    })
    .eq("id", submissionId)
    .eq("worker_id", workerId)
    .select("id, task_id, worker_id, status, worker_note, proof_1, proof_2, updated_at")
    .single();

  if (error) throw error;
  return data;
}

export async function leaveOrCancelSubmission({ submissionId, workerId }) {
  const { error } = await supabase
    .from("task_submissions")
    .delete()
    .eq("id", submissionId)
    .eq("worker_id", workerId);

  if (error) throw error;
}

export async function fetchMySubmissions(workerId) {
  if (!workerId) return [];
  const { data, error } = await supabase
    .from("task_submissions")
    .select("id, task_id, worker_id, status, worker_note, rejection_reason, admin_decision, admin_note, proof_1, proof_2, created_at, updated_at")
    .eq("worker_id", workerId)
    .order("created_at", { ascending: false })
    .limit(60);
  if (error) throw error;
  return data || [];
}

export async function fetchTransactions(userId) {
  if (!userId) return [];
  const { data, error } = await supabase
    .from("transactions")
    .select("id, user_id, type, amount, status, task_id, description, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  return data || [];
}

export async function fetchWithdrawals(userId) {
  if (!userId) return [];
  const { data, error } = await supabase
    .from("withdrawals")
    .select("id, user_id, amount, fee, net_amount, method, account_holder, account_number, status, payment_ref, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  return data || [];
}

export async function fetchTopups(userId) {
  if (!userId) return [];
  const { data, error } = await supabase
    .from("topups")
    .select("id, user_id, amount, fee, net_amount, channel, account_holder, reference, proof_image, status, admin_note, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  return data || [];
}

export async function createWithdrawalRequest({
  userId,
  amount,
  method,
  accountHolder = "",
  accountNumber,
  proofImage = "",
  idempotencyKey = null
}) {
  const gross = Number(amount);
  const cleanHolder = String(accountHolder || "").trim();
  const cleanAccount = String(accountNumber || "").trim();

  if (!Number.isFinite(gross) || gross < 10) {
    throw new Error("Minimum withdrawal amount is 10 diamonds.");
  }
  if (!cleanHolder) {
    throw new Error("Account holder name is required.");
  }
  if (!cleanAccount) {
    throw new Error("Account or mobile number is required.");
  }

  const uploadedProof = proofImage
    ? await uploadProofImage(proofImage, { folder: "withdrawals", userId })
    : "";

  const { data, error } = await supabase.rpc("create_withdrawal_request_rpc", {
    p_amount: gross,
    p_method: String(method || "").trim(),
    p_account_holder: cleanHolder,
    p_account_number: cleanAccount,
    p_proof_image: uploadedProof,
    p_idempotency_key: idempotencyKey
  });

  if (error) {
    if (/function .*create_withdrawal_request_rpc.* does not exist/i.test(error.message || "")) {
      throw new Error("Run the SQL upgrade script in Supabase SQL Editor first to enable secure withdrawals.");
    }
    throw error;
  }
  return data;
}

export async function fetchNotifications(userId) {
  if (!userId) return [];
  const { data, error } = await supabase
    .from("notifications")
    .select("id, user_id, title, message, is_read, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  return data || [];
}

export async function markAllNotificationsRead(userId) {
  if (!userId) return;
  const { error } = await supabase
    .from("notifications")
    .update({ is_read: true })
    .eq("user_id", userId)
    .eq("is_read", false);
  if (error) throw error;
}

export async function createTopupRequest({
  userId,
  amount,
  channel,
  accountHolder = "",
  reference,
  proofImage = "",
  idempotencyKey = null
}) {
  const gross = Number(amount);
  if (!Number.isFinite(gross) || gross <= 0) {
    throw new Error("Enter a valid deposit amount.");
  }
  const cleanHolder = String(accountHolder || "").trim();
  const cleanChannel = String(channel || "").trim();
  const cleanRef = String(reference || "").trim();

  if (!cleanHolder) {
    throw new Error("Account holder name is required.");
  }
  if (!cleanChannel || !cleanRef) {
    throw new Error("Payment channel and reference are required.");
  }

  const fee = Math.floor((gross * 2 + 50) / 100);
  const netAmount = Math.max(0, gross - fee);
  const uploadedProof = proofImage
    ? await uploadProofImage(proofImage, { folder: "topups", userId })
    : "";

  const payload = {
    user_id: userId,
    amount: gross,
    fee,
    net_amount: netAmount,
    channel: cleanChannel,
    account_holder: cleanHolder,
    reference: cleanRef,
    proof_image: uploadedProof,
    status: "pending"
  };
  if (idempotencyKey) payload.idempotency_key = idempotencyKey;

  const { data, error } = await supabase
    .from("topups")
    .insert(payload)
    .select("id, user_id, amount, fee, net_amount, channel, account_holder, reference, proof_image, status, created_at")
    .single();

  if (error) {
    if (error.code === "23505") {
      throw new Error("Duplicate topup request prevented.");
    }
    throw error;
  }
  return data;
}

export async function fetchUsersByIds(userIds = []) {
  const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) return {};

  const { data, error } = await supabase
    .from("users")
    .select("id, name, email")
    .in("id", uniqueIds);

  if (error) {
    console.warn("Could not fetch poster names:", error.message);
    return {};
  }

  const map = {};
  for (const row of data || []) {
    map[String(row.id)] = row.name || row.email || "Poster";
  }
  return map;
}

export async function deleteMyTopups(userId) {
  if (!userId) return;
  const { error } = await supabase
    .from("topups")
    .delete()
    .eq("user_id", userId);
  if (error) throw error;
}

export async function deleteMyTransactions(userId) {
  if (!userId) return;
  const { error } = await supabase
    .from("transactions")
    .delete()
    .eq("user_id", userId);
  if (error) throw error;
}

export async function deleteMyWithdrawals(userId) {
  if (!userId) return;
  const { error } = await supabase
    .from("withdrawals")
    .delete()
    .eq("user_id", userId);
  if (error) throw error;
}

