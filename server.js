/**
 * TaskJobs — Core Node.js + Express + Firebase Admin SDK Backend
 * Shared across Netlify Functions, Vercel Serverless/Node, and Render Web Service.
 */

"use strict";

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const admin = require("firebase-admin");

/* ==========================================================================
   Firebase Admin Initialization (Safe Env / Service Account Support)
   ========================================================================== */
function initFirebaseAdmin() {
  if (admin.apps.length > 0) {
    return admin.app();
  }

  let credential = null;

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    credential = admin.credential.cert(parsed);
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) {
    const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, "base64").toString("utf8");
    credential = admin.credential.cert(JSON.parse(decoded));
  } else if (
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    process.env.FIREBASE_PRIVATE_KEY
  ) {
    credential = admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n")
    });
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    credential = admin.credential.applicationDefault();
  }

  if (!credential) {
    throw new Error(
      "Missing Firebase Admin credentials. Configure FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY."
    );
  }

  return admin.initializeApp({
    credential,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET || undefined
  });
}

let firebaseApp = null;
let db = null;

function getDb() {
  if (!firebaseApp) {
    firebaseApp = initFirebaseAdmin();
    db = admin.firestore();
  }
  return db;
}

const FieldValue = admin.firestore.FieldValue;

/* ==========================================================================
   Express App, CORS, Security Headers & Rate Limiting
   ========================================================================== */
const app = express();
app.set("trust proxy", 1);

const allowedOrigins = (
  process.env.ALLOWED_ORIGINS ||
  "https://taskjobs.netlify.app,https://taskjobs.vercel.app,https://taskjobs.onrender.com,http://localhost:5500,http://127.0.0.1:5500,http://localhost:3000"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    if (url.hostname.endsWith(".github.io") && url.protocol === "https:") {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
  })
);

app.use(
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origin not allowed by CORS policy"));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
    credentials: false,
    maxAge: 86400
  })
);

// Allow up to 6MB JSON body so two Base64 proof screenshots can be validated cleanly
app.use(express.json({ limit: "6mb" }));

const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: "RATE_LIMITED", message: "Too many requests. Please slow down." }
});

const financialLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: "FINANCIAL_RATE_LIMITED",
    message: "Too many financial requests. Please wait a moment."
  }
});

app.use(generalLimiter);

/* ==========================================================================
   Helper Utilities & Validation
   ========================================================================== */
function sendOk(res, data = {}, status = 200, message = "OK") {
  return res.status(status).json({
    success: true,
    message,
    data
  });
}

function sendErr(res, status, code, message, details = null) {
  return res.status(status).json({
    success: false,
    code,
    message,
    ...(details ? { details } : {})
  });
}

function toSafeInt(value, fieldName, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new HttpError(400, "INVALID_INTEGER", `${fieldName} must be an integer between ${min} and ${max}.`);
  }
  return num;
}

function sanitizeString(value, fieldName, { min = 1, max = 500, required = true } = {}) {
  if (value === undefined || value === null) {
    if (required) {
      throw new HttpError(400, "MISSING_FIELD", `${fieldName} is required.`);
    }
    return "";
  }
  const cleaned = String(value).replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (required && cleaned.length < min) {
    throw new HttpError(400, "INVALID_STRING", `${fieldName} must be at least ${min} characters.`);
  }
  if (cleaned.length > max) {
    throw new HttpError(400, "INVALID_STRING", `${fieldName} cannot exceed ${max} characters.`);
  }
  return cleaned;
}

function validateBase64ImageDataUrl(value, fieldName, maxBytes = 2 * 1024 * 1024) {
  if (typeof value !== "string") {
    throw new HttpError(400, "INVALID_BASE64", `${fieldName} must be a valid image.`);
  }
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new HttpError(400, "INVALID_BASE64_TYPE", `${fieldName} must be PNG, JPEG, or WEBP.`);
  }
  const decoded = Buffer.from(match[2], "base64");
  if (decoded.length === 0 || decoded.length > maxBytes) {
    throw new HttpError(400, "BASE64_TOO_LARGE", `${fieldName} exceeds the 2 MB size limit.`);
  }
  return value;
}

function validateProofUrl(urlValue, fieldName) {
  const cleaned = sanitizeString(urlValue, fieldName, { min: 10, max: 3200000, required: true });
  if (cleaned.startsWith("data:image/")) {
    return validateBase64ImageDataUrl(cleaned, fieldName);
  }
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new HttpError(400, "INVALID_PROOF_URL", `${fieldName} must be a valid URL or image.`);
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "INVALID_PROOF_PROTOCOL", `${fieldName} must use HTTPS.`);
  }
  const host = parsed.hostname.toLowerCase();
  const isStorageHost =
    host === "firebasestorage.googleapis.com" ||
    host === "storage.googleapis.com" ||
    host.endsWith(".appspot.com") ||
    host.endsWith(".firebasestorage.app");
  if (!isStorageHost) {
    throw new HttpError(
      400,
      "UNTRUSTED_PROOF_HOST",
      `${fieldName} must be a valid TaskJobs proof image.`
    );
  }
  return cleaned;
}

class HttpError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function getFeeSettings(transaction = null) {
  const firestore = getDb();
  const ref = firestore.collection("settings").doc("platform_fees");
  const snap = transaction ? await transaction.get(ref) : await ref.get();

  const defaults = {
    topupFeePercent: 2,
    cancellationFeePercent: 10,
    withdrawalFeePercent: 20
  };

  if (!snap.exists) {
    return defaults;
  }
  const d = snap.data() || {};
  return {
    topupFeePercent:
      Number.isInteger(d.topupFeePercent) && d.topupFeePercent >= 0 && d.topupFeePercent <= 90
        ? d.topupFeePercent
        : 2,
    cancellationFeePercent:
      Number.isInteger(d.cancellationFeePercent) && d.cancellationFeePercent >= 0 && d.cancellationFeePercent <= 90
        ? d.cancellationFeePercent
        : 10,
    withdrawalFeePercent:
      Number.isInteger(d.withdrawalFeePercent) && d.withdrawalFeePercent >= 0 && d.withdrawalFeePercent <= 90
        ? d.withdrawalFeePercent
        : 20
  };
}

function calcPercentFee(grossAmount, percent) {
  const fee = Math.floor((grossAmount * percent + 50) / 100);
  const net = grossAmount - fee;
  return { fee, net };
}

function recordTransaction(transaction, firestore, { userId, type, amount, taskId = null, description, idempotencyKey = null }) {
  const txRef = firestore.collection("transactions").doc();
  transaction.set(txRef, {
    id: txRef.id,
    userId,
    type,
    amount: Math.trunc(amount),
    taskId,
    description,
    idempotencyKey,
    createdAt: FieldValue.serverTimestamp()
  });
  return txRef.id;
}

function createNotification(transaction, firestore, { userId, title, message }) {
  const notifRef = firestore.collection("notifications").doc();
  transaction.set(notifRef, {
    id: notifRef.id,
    userId,
    title,
    message,
    isRead: false,
    createdAt: FieldValue.serverTimestamp()
  });
  return notifRef.id;
}

function addPlatformProfit(transaction, firestore, bucket, feeAmount) {
  if (!feeAmount || feeAmount <= 0) return;
  const ledgerRef = firestore.collection("platform_ledger").doc("summary");
  transaction.set(
    ledgerRef,
    {
      [bucket]: FieldValue.increment(feeAmount),
      totalProfit: FieldValue.increment(feeAmount),
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

function writeAuditLog(transaction, firestore, { adminUid, action, targetType, targetId, details = {} }) {
  const auditRef = firestore.collection("audit_logs").doc();
  transaction.set(auditRef, {
    id: auditRef.id,
    adminUid,
    action,
    targetType,
    targetId,
    details,
    createdAt: FieldValue.serverTimestamp()
  });
}

/* ==========================================================================
   Idempotency Wrapper for Financial & Critical Mutations
   ========================================================================== */
async function executeIdempotent(req, res, scope, handlerFn) {
  const firestore = getDb();
  const rawKey = req.header("Idempotency-Key");
  const key = rawKey ? String(rawKey).trim().slice(0, 128) : "";

  if (!key) {
    return sendErr(res, 400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required for this operation.");
  }

  const docId = `${req.authUser.uid}_${scope}_${encodeURIComponent(key)}`.slice(0, 500);
  const idemRef = firestore.collection("idempotency_keys").doc(docId);

  const existing = await idemRef.get();
  if (existing.exists) {
    const data = existing.data() || {};
    if (data.status === "completed" && data.responsePayload) {
      return res.status(data.httpStatus || 200).json(data.responsePayload);
    }
    if (data.status === "processing") {
      return sendErr(res, 409, "REQUEST_IN_PROGRESS", "A matching request is already being processed.");
    }
  }

  await idemRef.set({
    key,
    scope,
    uid: req.authUser.uid,
    status: "processing",
    createdAt: FieldValue.serverTimestamp()
  });

  try {
    const result = await handlerFn();
    const responsePayload = {
      success: true,
      message: result.message || "OK",
      data: result.data || {}
    };
    const statusCode = result.status || 200;

    await idemRef.set(
      {
        status: "completed",
        httpStatus: statusCode,
        responsePayload,
        completedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );

    return res.status(statusCode).json(responsePayload);
  } catch (err) {
    await idemRef.delete().catch(() => {});
    throw err;
  }
}

/* ==========================================================================
   Authentication & Authorization Middleware
   ========================================================================== */
async function authenticateRequest(req, res, next) {
  try {
    getDb();
    const authHeader = req.header("Authorization") || "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return sendErr(res, 401, "UNAUTHORIZED", "Missing or invalid Bearer authentication token.");
    }

    const decoded = await admin.auth().verifyIdToken(match[1].trim(), true);
    const firestore = getDb();
    const userRef = firestore.collection("users").doc(decoded.uid);
    const userSnap = await userRef.get();

    let userRecord;
    if (!userSnap.exists) {
      const fallbackName =
        (decoded.name && String(decoded.name).trim()) ||
        (decoded.email ? String(decoded.email).split("@")[0] : "TaskJobs User");
      const profileData = {
        uid: decoded.uid,
        name: fallbackName.slice(0, 80),
        phone: decoded.phone_number ? String(decoded.phone_number) : "",
        email: decoded.email ? String(decoded.email) : "",
        diamonds: 0,
        heldDiamonds: 0,
        role: "user",
        isBlocked: false,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };
      await userRef.set(profileData);
      userRecord = { id: decoded.uid, ...profileData };
    } else {
      userRecord = { id: userSnap.id, ...userSnap.data() };
    }

    req.authUser = {
      uid: decoded.uid,
      email: decoded.email || userRecord.email || "",
      role: userRecord.role === "admin" ? "admin" : "user",
      isBlocked: Boolean(userRecord.isBlocked),
      profile: userRecord
    };

    return next();
  } catch {
    return sendErr(res, 401, "INVALID_TOKEN", "Authentication token verification failed.");
  }
}

function requireActiveUser(req, res, next) {
  if (!req.authUser) {
    return sendErr(res, 401, "UNAUTHORIZED", "Authentication required.");
  }
  if (req.authUser.isBlocked) {
    return sendErr(
      res,
      403,
      "ACCOUNT_BLOCKED",
      "Your account is blocked. Contact an administrator for assistance."
    );
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.authUser) {
    return sendErr(res, 401, "UNAUTHORIZED", "Authentication required.");
  }
  if (req.authUser.isBlocked) {
    return sendErr(res, 403, "ACCOUNT_BLOCKED", "Your account is blocked.");
  }
  if (req.authUser.role !== "admin") {
    return sendErr(res, 403, "FORBIDDEN_ADMIN", "Administrator privileges are required.");
  }
  return next();
}

/* ==========================================================================
   Health Check Routes (Root & /health & /api/health)
   ========================================================================== */
function handleHealth(req, res) {
  return sendOk(res, {
    service: "TaskJobs API",
    tagline: "Chhota Kaam - Pakka Paisa",
    status: "healthy",
    timestamp: new Date().toISOString()
  });
}

app.get("/", handleHealth);
app.get("/health", handleHealth);
app.get("/api/health", handleHealth);

/* ==========================================================================
   Base64 Proof Upload Validation Route (No Firebase Storage Billing Needed)
   ========================================================================== */
app.post(["/uploads/proof-base64", "/api/uploads/proof-base64"], authenticateRequest, requireActiveUser, (req, res, next) => {
  try {
    const taskId = sanitizeString(req.body?.taskId, "Task ID", { min: 1, max: 128 });
    const slot = sanitizeString(req.body?.slot, "Screenshot slot", { min: 4, max: 20 });
    if (slot !== "proof1" && slot !== "proof2") {
      throw new HttpError(400, "INVALID_SLOT", "Screenshot slot must be proof1 or proof2.");
    }
    const base64Data = validateBase64ImageDataUrl(req.body?.base64Data, "Screenshot image");
    return sendOk(res, {
      taskId,
      slot,
      url: base64Data
    });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   User Profile Routes
   ========================================================================== */
app.get("/profile", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const userSnap = await firestore.collection("users").doc(req.authUser.uid).get();
    const user = userSnap.exists ? { id: userSnap.id, ...userSnap.data() } : req.authUser.profile;
    return sendOk(res, { user });
  } catch (err) {
    next(err);
  }
});

app.post("/profile/sync", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const name = sanitizeString(req.body.name, "Name", { min: 2, max: 80, required: false });
    const phone = sanitizeString(req.body.phone, "Phone", { min: 0, max: 25, required: false });

    const userRef = firestore.collection("users").doc(req.authUser.uid);
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      const updates = {
        updatedAt: FieldValue.serverTimestamp()
      };
      if (name) updates.name = name;
      if (phone) updates.phone = phone;
      if (!snap.exists) {
        updates.uid = req.authUser.uid;
        updates.email = req.authUser.email || "";
        updates.diamonds = 0;
        updates.heldDiamonds = 0;
        updates.role = "user";
        updates.isBlocked = false;
        updates.createdAt = FieldValue.serverTimestamp();
        tx.set(userRef, updates);
      } else {
        tx.set(userRef, updates, { merge: true });
      }
    });

    const fresh = await userRef.get();
    return sendOk(res, { user: { id: fresh.id, ...fresh.data() } }, 200, "Profile synced.");
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   Task Routes
   ========================================================================== */
app.get("/tasks", async (req, res, next) => {
  try {
    const firestore = getDb();
    const snap = await firestore.collection("tasks").where("status", "==", "active").get();

    const posterIds = new Set();
    const rawTasks = [];
    snap.forEach((doc) => {
      const data = doc.data();
      rawTasks.push({ id: doc.id, ...data });
      if (data.posterId) posterIds.add(data.posterId);
    });

    const posterMap = {};
    if (posterIds.size > 0) {
      const userDocs = await Promise.all(
        Array.from(posterIds).map((pid) => firestore.collection("users").doc(pid).get())
      );
      for (const uDoc of userDocs) {
        if (uDoc.exists) {
          const ud = uDoc.data();
          posterMap[uDoc.id] = {
            uid: uDoc.id,
            name: ud.name || "Poster"
          };
        }
      }
    }

    const search = String(req.query.q || "").trim().toLowerCase();
    const tasks = rawTasks
      .map((t) => ({
        ...t,
        posterName: posterMap[t.posterId]?.name || "Poster"
      }))
      .filter((t) => {
        if (!search) return true;
        return (
          String(t.title || "").toLowerCase().includes(search) ||
          String(t.description || "").toLowerCase().includes(search)
        );
      })
      .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    return sendOk(res, { tasks });
  } catch (err) {
    next(err);
  }
});

app.get("/tasks/:taskId", async (req, res, next) => {
  try {
    const firestore = getDb();
    const taskId = sanitizeString(req.params.taskId, "Task ID", { min: 1, max: 128 });
    const taskSnap = await firestore.collection("tasks").doc(taskId).get();
    if (!taskSnap.exists) {
      return sendErr(res, 404, "TASK_NOT_FOUND", "Task not found.");
    }
    const taskData = { id: taskSnap.id, ...taskSnap.data() };
    let poster = { uid: taskData.posterId, name: "Poster" };
    if (taskData.posterId) {
      const posterSnap = await firestore.collection("users").doc(taskData.posterId).get();
      if (posterSnap.exists) {
        const pd = posterSnap.data();
        poster = {
          uid: posterSnap.id,
          name: pd.name || "Poster"
        };
      }
    }
    return sendOk(res, { task: taskData, poster });
  } catch (err) {
    next(err);
  }
});

app.post("/tasks", authenticateRequest, requireActiveUser, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, "create_task", async () => {
      const firestore = getDb();
      const title = sanitizeString(req.body.title, "Task title", { min: 4, max: 120 });
      const description = sanitizeString(req.body.description, "Task description", { min: 10, max: 2000 });
      const reward = toSafeInt(req.body.reward, "Reward per worker", { min: 1, max: 1000000 });
      const totalWorkers = toSafeInt(req.body.totalWorkers, "Total workers", { min: 1, max: 1000 });
      const referenceProof1 = validateBase64ImageDataUrl(
        req.body.referenceProof1,
        "Task Reference Screenshot 1"
      );
      const referenceProof2 = validateBase64ImageDataUrl(
        req.body.referenceProof2,
        "Task Reference Screenshot 2"
      );

      const totalRequired = reward * totalWorkers;
      if (!Number.isSafeInteger(totalRequired) || totalRequired <= 0) {
        throw new HttpError(400, "INVALID_TOTAL", "Calculated diamond requirement is invalid.");
      }

      const uid = req.authUser.uid;
      const userRef = firestore.collection("users").doc(uid);
      const taskRef = firestore.collection("tasks").doc();

      await firestore.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "User profile not found.");
        }
        const userData = userSnap.data();
        if (userData.isBlocked) {
          throw new HttpError(403, "ACCOUNT_BLOCKED", "Account is blocked.");
        }

        const available = Number(userData.diamonds || 0);
        const held = Number(userData.heldDiamonds || 0);
        if (!Number.isInteger(available) || available < totalRequired) {
          throw new HttpError(
            400,
            "INSUFFICIENT_BALANCE",
            `Insufficient available diamonds. Required: ${totalRequired}, Available: ${available}.`
          );
        }

        tx.update(userRef, {
          diamonds: available - totalRequired,
          heldDiamonds: held + totalRequired,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.set(taskRef, {
          id: taskRef.id,
          title,
          description,
          referenceProof1,
          referenceProof2,
          reward,
          totalWorkers,
          filledWorkers: 0,
          reservedDiamonds: totalRequired,
          status: "active",
          posterId: uid,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        recordTransaction(tx, firestore, {
          userId: uid,
          type: "hold",
          amount: totalRequired,
          taskId: taskRef.id,
          description: `Held ${totalRequired} diamonds for task "${title}" (${totalWorkers} x ${reward})`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        createNotification(tx, firestore, {
          userId: uid,
          title: "Task Published & Diamonds Held",
          message: `${totalRequired} diamonds were reserved in escrow for "${title}".`
        });
      });

      const createdSnap = await taskRef.get();
      return {
        status: 201,
        message: "Task created and diamonds reserved.",
        data: { task: { id: createdSnap.id, ...createdSnap.data() }, reservedDiamonds: totalRequired }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.post("/tasks/:taskId/cancel", authenticateRequest, requireActiveUser, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `cancel_task_${req.params.taskId}`, async () => {
      const firestore = getDb();
      const taskId = sanitizeString(req.params.taskId, "Task ID", { min: 1, max: 128 });
      const uid = req.authUser.uid;
      const taskRef = firestore.collection("tasks").doc(taskId);
      const posterRef = firestore.collection("users").doc(uid);

      let refundSummary = null;

      await firestore.runTransaction(async (tx) => {
        const fees = await getFeeSettings(tx);
        const [taskSnap, posterSnap] = await Promise.all([tx.get(taskRef), tx.get(posterRef)]);

        if (!taskSnap.exists) {
          throw new HttpError(404, "TASK_NOT_FOUND", "Task not found.");
        }
        if (!posterSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "Poster profile not found.");
        }

        const task = taskSnap.data();
        const poster = posterSnap.data();

        if (task.posterId !== uid && req.authUser.role !== "admin") {
          throw new HttpError(403, "NOT_TASK_OWNER", "Only the task poster can cancel this task.");
        }
        if (task.status !== "active") {
          throw new HttpError(400, "TASK_NOT_ACTIVE", `Cannot cancel a task with status "${task.status}".`);
        }

        const reward = Number(task.reward || 0);
        const totalWorkers = Number(task.totalWorkers || 0);
        const filledWorkers = Number(task.filledWorkers || 0);
        const remainingSlots = Math.max(0, totalWorkers - filledWorkers);

        const unallocatedDiamonds = remainingSlots * reward;
        const posterHeld = Number(poster.heldDiamonds || 0);
        const posterAvailable = Number(poster.diamonds || 0);

        if (posterHeld < unallocatedDiamonds) {
          throw new HttpError(409, "HELD_BALANCE_MISMATCH", "Insufficient held diamonds to process cancellation.");
        }

        const { fee: cancelFee, net: refundAmount } = calcPercentFee(
          unallocatedDiamonds,
          fees.cancellationFeePercent
        );

        const nextStatus = filledWorkers > 0 ? "completed" : "cancelled";

        tx.update(taskRef, {
          status: nextStatus,
          cancelledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.update(posterRef, {
          heldDiamonds: posterHeld - unallocatedDiamonds,
          diamonds: posterAvailable + refundAmount,
          updatedAt: FieldValue.serverTimestamp()
        });

        if (unallocatedDiamonds > 0) {
          if (refundAmount > 0) {
            recordTransaction(tx, firestore, {
              userId: uid,
              type: "refund",
              amount: refundAmount,
              taskId,
              description: `Refunded ${refundAmount} diamonds from cancelled task "${task.title}" (after ${fees.cancellationFeePercent}% fee)`,
              idempotencyKey: req.header("Idempotency-Key") || null
            });
          }
          if (cancelFee > 0) {
            recordTransaction(tx, firestore, {
              userId: uid,
              type: "fee",
              amount: cancelFee,
              taskId,
              description: `Task cancellation fee (${fees.cancellationFeePercent}%) on "${task.title}"`,
              idempotencyKey: req.header("Idempotency-Key") || null
            });
            addPlatformProfit(tx, firestore, "cancellationFees", cancelFee);
          }
        }

        createNotification(tx, firestore, {
          userId: task.posterId,
          title: "Task Cancelled",
          message: `"${task.title}" was cancelled. Refunded: ${refundAmount} diamonds, Cancellation fee: ${cancelFee} diamonds.`
        });

        refundSummary = {
          grossCancelled: unallocatedDiamonds,
          feePercent: fees.cancellationFeePercent,
          feeAmount: cancelFee,
          refundAmount
        };
      });

      return {
        status: 200,
        message: "Task cancelled.",
        data: { cancellation: refundSummary }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/my-tasks", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const uid = req.authUser.uid;

    const [postedSnap, submittedSnap] = await Promise.all([
      firestore.collection("tasks").where("posterId", "==", uid).get(),
      firestore.collection("task_submissions").where("workerId", "==", uid).get()
    ]);

    const postedTasks = [];
    postedSnap.forEach((doc) => postedTasks.push({ id: doc.id, ...doc.data() }));
    postedTasks.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    const mySubmissions = [];
    const taskIds = new Set();
    submittedSnap.forEach((doc) => {
      const data = doc.data();
      mySubmissions.push({ id: doc.id, ...data });
      if (data.taskId) taskIds.add(data.taskId);
    });

    const taskTitleMap = {};
    if (taskIds.size > 0) {
      const tDocs = await Promise.all(
        Array.from(taskIds).map((tid) => firestore.collection("tasks").doc(tid).get())
      );
      for (const td of tDocs) {
        if (td.exists) {
          taskTitleMap[td.id] = td.data().title || "Task";
        }
      }
    }

    const enrichedSubmissions = mySubmissions
      .map((s) => ({
        ...s,
        taskTitle: taskTitleMap[s.taskId] || "Task"
      }))
      .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    return sendOk(res, {
      postedTasks,
      submissions: enrichedSubmissions
    });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   Submission & Review Routes
   ========================================================================== */
app.post("/tasks/:taskId/submissions", authenticateRequest, requireActiveUser, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `submit_${req.params.taskId}`, async () => {
      const firestore = getDb();
      const taskId = sanitizeString(req.params.taskId, "Task ID", { min: 1, max: 128 });
      const proof1 = validateProofUrl(req.body.proof1, "Screenshot 1");
      const proof2 = validateProofUrl(req.body.proof2, "Screenshot 2");
      const workerNote = sanitizeString(req.body.workerNote, "Worker note", { min: 3, max: 1000 });

      const workerId = req.authUser.uid;
      const taskRef = firestore.collection("tasks").doc(taskId);
      const duplicateId = `${taskId}_${workerId}`;
      const subRef = firestore.collection("task_submissions").doc(duplicateId);

      await firestore.runTransaction(async (tx) => {
        const [taskSnap, existingSubSnap] = await Promise.all([tx.get(taskRef), tx.get(subRef)]);

        if (!taskSnap.exists) {
          throw new HttpError(404, "TASK_NOT_FOUND", "Task does not exist.");
        }
        const task = taskSnap.data();

        if (task.status !== "active") {
          throw new HttpError(400, "TASK_INACTIVE", "This task is no longer active.");
        }
        if (task.posterId === workerId) {
          throw new HttpError(400, "SELF_SUBMISSION", "You cannot submit proof for your own task.");
        }
        if (existingSubSnap.exists) {
          throw new HttpError(409, "DUPLICATE_SUBMISSION", "You have already submitted proof for this task.");
        }

        const totalWorkers = Number(task.totalWorkers || 0);
        const filledWorkers = Number(task.filledWorkers || 0);
        if (filledWorkers >= totalWorkers) {
          throw new HttpError(400, "TASK_FULL", "All worker slots for this task have already been filled.");
        }

        tx.set(subRef, {
          id: subRef.id,
          taskId,
          workerId,
          posterId: task.posterId,
          proof1,
          proof2,
          workerNote,
          status: "pending",
          adminDecision: null,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        createNotification(tx, firestore, {
          userId: task.posterId,
          title: "New Task Proof Submitted",
          message: `A worker submitted 2 screenshots for "${task.title}". Review it in My Tasks.`
        });
      });

      const createdSub = await subRef.get();
      return {
        status: 201,
        message: "Submission uploaded and sent for poster review.",
        data: { submission: { id: createdSub.id, ...createdSub.data() } }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/tasks/:taskId/submissions", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const taskId = sanitizeString(req.params.taskId, "Task ID", { min: 1, max: 128 });
    const taskSnap = await firestore.collection("tasks").doc(taskId).get();
    if (!taskSnap.exists) {
      return sendErr(res, 404, "TASK_NOT_FOUND", "Task not found.");
    }
    const task = taskSnap.data();
    if (task.posterId !== req.authUser.uid && req.authUser.role !== "admin") {
      return sendErr(res, 403, "FORBIDDEN", "Only the task poster or an admin can view all task submissions.");
    }

    const subSnap = await firestore.collection("task_submissions").where("taskId", "==", taskId).get();
    const rawSubs = [];
    const workerIds = new Set();
    subSnap.forEach((doc) => {
      const data = doc.data();
      rawSubs.push({ id: doc.id, ...data });
      if (data.workerId) workerIds.add(data.workerId);
    });

    const workerMap = {};
    if (workerIds.size > 0) {
      const wDocs = await Promise.all(
        Array.from(workerIds).map((wid) => firestore.collection("users").doc(wid).get())
      );
      for (const wd of wDocs) {
        if (wd.exists) {
          const wData = wd.data();
          workerMap[wd.id] = {
            uid: wd.id,
            name: wData.name || "Worker",
            phone: wData.phone || ""
          };
        }
      }
    }

    const submissions = rawSubs
      .map((s) => ({
        ...s,
        workerName: workerMap[s.workerId]?.name || "Worker",
        workerPhone: workerMap[s.workerId]?.phone || ""
      }))
      .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    return sendOk(res, { submissions });
  } catch (err) {
    next(err);
  }
});

app.post("/submissions/:submissionId/approve", authenticateRequest, requireActiveUser, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `approve_sub_${req.params.submissionId}`, async () => {
      const firestore = getDb();
      const submissionId = sanitizeString(req.params.submissionId, "Submission ID", { min: 1, max: 160 });
      const actorUid = req.authUser.uid;
      const subRef = firestore.collection("task_submissions").doc(submissionId);

      await firestore.runTransaction(async (tx) => {
        const subSnap = await tx.get(subRef);
        if (!subSnap.exists) {
          throw new HttpError(404, "SUBMISSION_NOT_FOUND", "Submission not found.");
        }
        const sub = subSnap.data();

        if (sub.posterId !== actorUid && req.authUser.role !== "admin") {
          throw new HttpError(403, "NOT_POSTER", "Only the task poster can approve this submission.");
        }
        if (sub.status === "approved") {
          throw new HttpError(409, "ALREADY_APPROVED", "This submission has already been approved.");
        }
        if (sub.status !== "pending" && sub.status !== "disputed") {
          throw new HttpError(400, "INVALID_STATUS", `Cannot approve submission in "${sub.status}" state.`);
        }

        const taskRef = firestore.collection("tasks").doc(sub.taskId);
        const posterRef = firestore.collection("users").doc(sub.posterId);
        const workerRef = firestore.collection("users").doc(sub.workerId);

        const [taskSnap, posterSnap, workerSnap] = await Promise.all([
          tx.get(taskRef),
          tx.get(posterRef),
          tx.get(workerRef)
        ]);

        if (!taskSnap.exists || !posterSnap.exists || !workerSnap.exists) {
          throw new HttpError(404, "RELATED_DOC_MISSING", "Task, poster, or worker record missing.");
        }

        const task = taskSnap.data();
        const poster = posterSnap.data();
        const worker = workerSnap.data();
        const reward = Number(task.reward || 0);
        const filledWorkers = Number(task.filledWorkers || 0);
        const totalWorkers = Number(task.totalWorkers || 0);

        if (reward <= 0) {
          throw new HttpError(400, "INVALID_REWARD", "Invalid task reward amount.");
        }
        if (filledWorkers >= totalWorkers) {
          throw new HttpError(400, "SLOTS_EXHAUSTED", "All worker slots for this task are already filled.");
        }

        const posterHeld = Number(poster.heldDiamonds || 0);
        if (posterHeld < reward) {
          throw new HttpError(409, "ESCROW_SHORTFALL", "Insufficient held diamonds on poster account.");
        }

        const nextFilled = filledWorkers + 1;
        const nextTaskStatus = nextFilled >= totalWorkers ? "completed" : task.status;

        tx.update(subRef, {
          status: "approved",
          rewardReleased: reward,
          approvedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.update(taskRef, {
          filledWorkers: nextFilled,
          status: nextTaskStatus,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.update(posterRef, {
          heldDiamonds: posterHeld - reward,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.update(workerRef, {
          diamonds: Number(worker.diamonds || 0) + reward,
          updatedAt: FieldValue.serverTimestamp()
        });

        recordTransaction(tx, firestore, {
          userId: sub.workerId,
          type: "earn",
          amount: reward,
          taskId: sub.taskId,
          description: `Earned ${reward} diamonds for approved work on "${task.title}"`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        recordTransaction(tx, firestore, {
          userId: sub.posterId,
          type: "spend",
          amount: reward,
          taskId: sub.taskId,
          description: `Released ${reward} held diamonds to worker for "${task.title}"`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        createNotification(tx, firestore, {
          userId: sub.workerId,
          title: "Submission Approved!",
          message: `Your proof for "${task.title}" was approved. +${reward} diamonds credited.`
        });
      });

      return {
        status: 200,
        message: "Submission approved and reward released to worker.",
        data: { submissionId }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.post("/submissions/:submissionId/reject", authenticateRequest, requireActiveUser, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `reject_sub_${req.params.submissionId}`, async () => {
      const firestore = getDb();
      const submissionId = sanitizeString(req.params.submissionId, "Submission ID", { min: 1, max: 160 });
      const reason = sanitizeString(req.body.reason, "Rejection reason", { min: 0, max: 500, required: false });
      const actorUid = req.authUser.uid;
      const subRef = firestore.collection("task_submissions").doc(submissionId);
      const disputeRef = firestore.collection("disputes").doc(submissionId);

      await firestore.runTransaction(async (tx) => {
        const subSnap = await tx.get(subRef);
        if (!subSnap.exists) {
          throw new HttpError(404, "SUBMISSION_NOT_FOUND", "Submission not found.");
        }
        const sub = subSnap.data();

        if (sub.posterId !== actorUid && req.authUser.role !== "admin") {
          throw new HttpError(403, "NOT_POSTER", "Only the task poster can reject this submission.");
        }
        if (sub.status === "approved") {
          throw new HttpError(409, "ALREADY_APPROVED", "Approved submissions cannot be rejected.");
        }
        if (sub.status !== "pending") {
          throw new HttpError(400, "INVALID_STATUS", `Submission is already "${sub.status}".`);
        }

        const taskSnap = await tx.get(firestore.collection("tasks").doc(sub.taskId));
        const taskTitle = taskSnap.exists ? taskSnap.data().title : "Task";

        tx.update(subRef, {
          status: "rejected",
          rejectionReason: reason || "Rejected by poster; eligible for admin dispute review.",
          rejectedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.set(
          disputeRef,
          {
            id: disputeRef.id,
            submissionId,
            taskId: sub.taskId,
            taskTitle,
            workerId: sub.workerId,
            posterId: sub.posterId,
            reason: reason || "Rejected by poster",
            status: "open",
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );

        createNotification(tx, firestore, {
          userId: sub.workerId,
          title: "Submission Rejected",
          message: `Your proof for "${taskTitle}" was rejected. Escrow remains held for admin dispute review.`
        });
      });

      return {
        status: 200,
        message: "Submission rejected; reward remains held for dispute review.",
        data: { submissionId }
      };
    });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   Wallet, Topup, Withdrawal & Transaction Routes
   ========================================================================== */
app.get("/wallet", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const uid = req.authUser.uid;

    const [userSnap, withdrawalsSnap, topupsSnap] = await Promise.all([
      firestore.collection("users").doc(uid).get(),
      firestore.collection("withdrawals").where("userId", "==", uid).get(),
      firestore.collection("topups").where("userId", "==", uid).get()
    ]);

    const userData = userSnap.exists ? userSnap.data() : req.authUser.profile;
    const withdrawals = [];
    let pendingWithdrawalTotal = 0;
    let paidWithdrawalTotal = 0;

    withdrawalsSnap.forEach((doc) => {
      const w = { id: doc.id, ...doc.data() };
      withdrawals.push(w);
      if (w.status === "pending") {
        pendingWithdrawalTotal += Number(w.amount || 0);
      } else if (w.status === "approved") {
        paidWithdrawalTotal += Number(w.netAmount || 0);
      }
    });

    withdrawals.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    const topups = [];
    topupsSnap.forEach((doc) => topups.push({ id: doc.id, ...doc.data() }));
    topups.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    const fees = await getFeeSettings();

    return sendOk(res, {
      wallet: {
        diamonds: Number(userData.diamonds || 0),
        heldDiamonds: Number(userData.heldDiamonds || 0),
        pendingWithdrawal: pendingWithdrawalTotal,
        paidWithdrawal: paidWithdrawalTotal,
        fees
      },
      withdrawals,
      topups
    });
  } catch (err) {
    next(err);
  }
});

app.get("/transactions", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const uid = req.authUser.uid;
    const typeFilter = String(req.query.type || "all").trim().toLowerCase();

    const snap = await firestore.collection("transactions").where("userId", "==", uid).get();
    const items = [];
    snap.forEach((doc) => {
      const d = { id: doc.id, ...doc.data() };
      if (typeFilter && typeFilter !== "all" && d.type !== typeFilter) return;
      items.push(d);
    });

    items.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    return sendOk(res, { transactions: items });
  } catch (err) {
    next(err);
  }
});

app.post("/wallet/topups", authenticateRequest, requireActiveUser, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, "request_topup", async () => {
      const firestore = getDb();
      const amount = toSafeInt(req.body.amount, "Topup amount", { min: 10, max: 10000000 });
      const channel = sanitizeString(req.body.channel, "Payment channel", { min: 2, max: 50 });
      const reference = sanitizeString(req.body.reference, "Payment reference", { min: 4, max: 200 });
      const uid = req.authUser.uid;

      const fees = await getFeeSettings();
      const { fee: feeAmount, net: netAmount } = calcPercentFee(amount, fees.topupFeePercent);

      const topupRef = firestore.collection("topups").doc();
      await topupRef.set({
        id: topupRef.id,
        userId: uid,
        amount,
        feePercent: fees.topupFeePercent,
        fee: feeAmount,
        netAmount,
        channel,
        reference,
        status: "pending",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      const created = await topupRef.get();
      return {
        status: 201,
        message: "Topup request submitted for admin payment verification.",
        data: { topup: { id: created.id, ...created.data() } }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.post("/wallet/withdrawals", authenticateRequest, requireActiveUser, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, "request_withdrawal", async () => {
      const firestore = getDb();
      const amount = toSafeInt(req.body.amount, "Withdrawal amount", { min: 10, max: 10000000 });
      const methodRaw = sanitizeString(req.body.method, "Withdrawal method", { min: 3, max: 30 });
      const method =
        methodRaw.toLowerCase() === "jazzcash"
          ? "JazzCash"
          : methodRaw.toLowerCase() === "easypaisa"
          ? "EasyPaisa"
          : null;

      if (!method) {
        throw new HttpError(400, "INVALID_METHOD", "Withdrawal method must be JazzCash or EasyPaisa.");
      }

      const number = sanitizeString(req.body.number, "Account/mobile number", { min: 7, max: 25 });
      const uid = req.authUser.uid;
      const userRef = firestore.collection("users").doc(uid);
      const withdrawalRef = firestore.collection("withdrawals").doc();

      let createdSummary = null;

      await firestore.runTransaction(async (tx) => {
        const fees = await getFeeSettings(tx);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "User profile not found.");
        }
        const user = userSnap.data();
        if (user.isBlocked) {
          throw new HttpError(403, "ACCOUNT_BLOCKED", "Account is blocked.");
        }

        const available = Number(user.diamonds || 0);
        const held = Number(user.heldDiamonds || 0);
        if (!Number.isInteger(available) || available < amount) {
          throw new HttpError(
            400,
            "INSUFFICIENT_BALANCE",
            `Insufficient available diamonds. Requested: ${amount}, Available: ${available}.`
          );
        }

        const { fee, net: netAmount } = calcPercentFee(amount, fees.withdrawalFeePercent);

        tx.update(userRef, {
          diamonds: available - amount,
          heldDiamonds: held + amount,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.set(withdrawalRef, {
          id: withdrawalRef.id,
          userId: uid,
          amount,
          method,
          number,
          status: "pending",
          feePercent: fees.withdrawalFeePercent,
          fee,
          netAmount,
          paymentRef: null,
          createdAt: FieldValue.serverTimestamp(),
          processedAt: null
        });

        recordTransaction(tx, firestore, {
          userId: uid,
          type: "hold",
          amount,
          taskId: null,
          description: `Reserved ${amount} diamonds for ${method} withdrawal (Net payout: ${netAmount}, Fee: ${fee})`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        createdSummary = {
          id: withdrawalRef.id,
          amount,
          method,
          number,
          fee,
          netAmount,
          status: "pending"
        };
      });

      return {
        status: 201,
        message: "Withdrawal request submitted and reserved.",
        data: { withdrawal: createdSummary }
      };
    });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   Notifications Routes
   ========================================================================== */
app.get("/notifications", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const uid = req.authUser.uid;
    const snap = await firestore.collection("notifications").where("userId", "==", uid).get();
    const items = [];
    snap.forEach((doc) => items.push({ id: doc.id, ...doc.data() }));
    items.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    return sendOk(res, { notifications: items });
  } catch (err) {
    next(err);
  }
});

app.post("/notifications/read", authenticateRequest, async (req, res, next) => {
  try {
    const firestore = getDb();
    const uid = req.authUser.uid;
    const notifId = req.body?.id ? sanitizeString(req.body.id, "Notification ID", { min: 1, max: 128 }) : null;

    const snap = await firestore.collection("notifications").where("userId", "==", uid).get();
    const batch = firestore.batch();
    snap.forEach((doc) => {
      const data = doc.data();
      if (data.isRead) return;
      if (!notifId || doc.id === notifId) {
        batch.update(doc.ref, { isRead: true });
      }
    });
    await batch.commit();

    return sendOk(res, {}, 200, "Notifications updated.");
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   Admin Routes (Server-Side Role Enforced)
   ========================================================================== */
app.get("/admin/dashboard", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const [usersSnap, tasksSnap, subsSnap, withdrawalsSnap, ledgerSnap] = await Promise.all([
      firestore.collection("users").get(),
      firestore.collection("tasks").get(),
      firestore.collection("task_submissions").get(),
      firestore.collection("withdrawals").get(),
      firestore.collection("platform_ledger").doc("summary").get()
    ]);

    let totalUsers = 0;
    let blockedUsers = 0;
    usersSnap.forEach((d) => {
      totalUsers += 1;
      if (d.data().isBlocked) blockedUsers += 1;
    });
    const activeUsers = Math.max(0, totalUsers - blockedUsers);

    let activeTasks = 0;
    let completedTasks = 0;
    tasksSnap.forEach((d) => {
      const st = d.data().status;
      if (st === "active") activeTasks += 1;
      if (st === "completed") completedTasks += 1;
    });

    let pendingSubmissions = 0;
    let disputedSubmissions = 0;
    subsSnap.forEach((d) => {
      const st = d.data().status;
      if (st === "pending") pendingSubmissions += 1;
      if (st === "rejected" || st === "disputed") disputedSubmissions += 1;
    });

    let pendingWithdrawals = 0;
    withdrawalsSnap.forEach((d) => {
      if (d.data().status === "pending") pendingWithdrawals += 1;
    });

    const ledger = ledgerSnap.exists ? ledgerSnap.data() : {};
    const topupFees = Number(ledger.topupFees || 0);
    const cancellationFees = Number(ledger.cancellationFees || 0);
    const withdrawalFees = Number(ledger.withdrawalFees || 0);
    const totalProfit = Number(ledger.totalProfit ?? topupFees + cancellationFees + withdrawalFees);

    return sendOk(res, {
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
        totalProfit
      }
    });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/users", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const snap = await firestore.collection("users").get();
    const users = [];
    snap.forEach((doc) => users.push({ id: doc.id, ...doc.data() }));
    users.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    return sendOk(res, { users });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/users/:uid/block", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `block_user_${req.params.uid}`, async () => {
      const firestore = getDb();
      const targetUid = sanitizeString(req.params.uid, "Target UID", { min: 1, max: 128 });
      if (typeof req.body.isBlocked !== "boolean") {
        throw new HttpError(400, "INVALID_BLOCK_FLAG", "isBlocked must be a boolean.");
      }
      if (targetUid === req.authUser.uid && req.body.isBlocked) {
        throw new HttpError(400, "CANNOT_BLOCK_SELF", "Admin cannot block their own account.");
      }

      const userRef = firestore.collection("users").doc(targetUid);
      await firestore.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);
        if (!snap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "Target user not found.");
        }
        tx.update(userRef, {
          isBlocked: req.body.isBlocked,
          updatedAt: FieldValue.serverTimestamp()
        });
        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: req.body.isBlocked ? "BLOCK_USER" : "UNBLOCK_USER",
          targetType: "user",
          targetId: targetUid,
          details: { isBlocked: req.body.isBlocked }
        });
      });

      return {
        status: 200,
        message: req.body.isBlocked ? "User blocked." : "User unblocked.",
        data: { uid: targetUid, isBlocked: req.body.isBlocked }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/topups", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const snap = await firestore.collection("topups").get();
    const topups = [];
    snap.forEach((doc) => topups.push({ id: doc.id, ...doc.data() }));
    topups.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    return sendOk(res, { topups });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/topups/:topupId/approve", authenticateRequest, requireAdmin, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `approve_topup_${req.params.topupId}`, async () => {
      const firestore = getDb();
      const topupId = sanitizeString(req.params.topupId, "Topup ID", { min: 1, max: 128 });
      const note = sanitizeString(req.body.note, "Admin note", { min: 0, max: 300, required: false });
      const topupRef = firestore.collection("topups").doc(topupId);

      await firestore.runTransaction(async (tx) => {
        const fees = await getFeeSettings(tx);
        const topupSnap = await tx.get(topupRef);
        if (!topupSnap.exists) {
          throw new HttpError(404, "TOPUP_NOT_FOUND", "Topup request not found.");
        }
        const topup = topupSnap.data();
        if (topup.status !== "pending") {
          throw new HttpError(409, "TOPUP_NOT_PENDING", `Topup is already "${topup.status}".`);
        }

        const userRef = firestore.collection("users").doc(topup.userId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
        }

        const gross = Number(topup.amount || 0);
        const { fee, net } = calcPercentFee(gross, fees.topupFeePercent);
        const currentDiamonds = Number(userSnap.data().diamonds || 0);

        tx.update(topupRef, {
          status: "approved",
          feePercent: fees.topupFeePercent,
          fee,
          netAmount: net,
          adminNote: note,
          processedBy: req.authUser.uid,
          processedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.update(userRef, {
          diamonds: currentDiamonds + net,
          updatedAt: FieldValue.serverTimestamp()
        });

        recordTransaction(tx, firestore, {
          userId: topup.userId,
          type: "earn",
          amount: net,
          taskId: null,
          description: `Topup approved: +${net} diamonds credited (Gross ${gross}, ${fees.topupFeePercent}% fee: ${fee})`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        if (fee > 0) {
          recordTransaction(tx, firestore, {
            userId: topup.userId,
            type: "fee",
            amount: fee,
            taskId: null,
            description: `Topup platform fee (${fees.topupFeePercent}%) on ${gross} diamonds`,
            idempotencyKey: req.header("Idempotency-Key") || null
          });
          addPlatformProfit(tx, firestore, "topupFees", fee);
        }

        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: "APPROVE_TOPUP",
          targetType: "topup",
          targetId: topupId,
          details: { userId: topup.userId, gross, fee, net, note }
        });

        createNotification(tx, firestore, {
          userId: topup.userId,
          title: "Topup Approved",
          message: `${net} diamonds credited to your wallet (${fees.topupFeePercent}% fee: ${fee}).`
        });
      });

      return {
        status: 200,
        message: "Topup approved and net diamonds credited.",
        data: { topupId }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/topups/:topupId/reject", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `reject_topup_${req.params.topupId}`, async () => {
      const firestore = getDb();
      const topupId = sanitizeString(req.params.topupId, "Topup ID", { min: 1, max: 128 });
      const note = sanitizeString(req.body.note, "Rejection reason", { min: 0, max: 300, required: false });
      const topupRef = firestore.collection("topups").doc(topupId);

      await firestore.runTransaction(async (tx) => {
        const topupSnap = await tx.get(topupRef);
        if (!topupSnap.exists) {
          throw new HttpError(404, "TOPUP_NOT_FOUND", "Topup request not found.");
        }
        const topup = topupSnap.data();
        if (topup.status !== "pending") {
          throw new HttpError(409, "TOPUP_NOT_PENDING", `Topup is already "${topup.status}".`);
        }

        tx.update(topupRef, {
          status: "rejected",
          adminNote: note,
          processedBy: req.authUser.uid,
          processedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: "REJECT_TOPUP",
          targetType: "topup",
          targetId: topupId,
          details: { userId: topup.userId, note }
        });

        createNotification(tx, firestore, {
          userId: topup.userId,
          title: "Topup Rejected",
          message: `Your topup request (${topup.amount} diamonds) was rejected.${note ? ` Note: ${note}` : ""}`
        });
      });

      return {
        status: 200,
        message: "Topup rejected.",
        data: { topupId }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/withdrawals", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const snap = await firestore.collection("withdrawals").get();
    const withdrawals = [];
    snap.forEach((doc) => withdrawals.push({ id: doc.id, ...doc.data() }));
    withdrawals.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    return sendOk(res, { withdrawals });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/withdrawals/:withdrawalId/approve", authenticateRequest, requireAdmin, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `approve_wd_${req.params.withdrawalId}`, async () => {
      const firestore = getDb();
      const withdrawalId = sanitizeString(req.params.withdrawalId, "Withdrawal ID", { min: 1, max: 128 });
      const paymentRef = sanitizeString(req.body.paymentRef, "Payment reference", { min: 1, max: 200, required: false });
      const wdRef = firestore.collection("withdrawals").doc(withdrawalId);

      await firestore.runTransaction(async (tx) => {
        const wdSnap = await tx.get(wdRef);
        if (!wdSnap.exists) {
          throw new HttpError(404, "WITHDRAWAL_NOT_FOUND", "Withdrawal request not found.");
        }
        const wd = wdSnap.data();
        if (wd.status !== "pending") {
          throw new HttpError(409, "WITHDRAWAL_NOT_PENDING", `Withdrawal is already "${wd.status}".`);
        }

        const userRef = firestore.collection("users").doc(wd.userId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
        }

        const gross = Number(wd.amount || 0);
        const fee = Number(wd.fee || 0);
        const net = Number(wd.netAmount || 0);
        const currentHeld = Number(userSnap.data().heldDiamonds || 0);

        if (currentHeld < gross) {
          throw new HttpError(409, "HELD_SHORTFALL", "User held balance is less than withdrawal amount.");
        }

        tx.update(wdRef, {
          status: "approved",
          paymentRef: paymentRef || "CONFIRMED_MANUAL_PAYOUT",
          processedBy: req.authUser.uid,
          processedAt: FieldValue.serverTimestamp()
        });

        tx.update(userRef, {
          heldDiamonds: currentHeld - gross,
          updatedAt: FieldValue.serverTimestamp()
        });

        recordTransaction(tx, firestore, {
          userId: wd.userId,
          type: "spend",
          amount: net,
          taskId: null,
          description: `Withdrawal paid via ${wd.method} (${wd.number}) — Net: ${net}, Fee: ${fee}`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        if (fee > 0) {
          recordTransaction(tx, firestore, {
            userId: wd.userId,
            type: "fee",
            amount: fee,
            taskId: null,
            description: `Withdrawal fee on ${gross} diamonds (${wd.method})`,
            idempotencyKey: req.header("Idempotency-Key") || null
          });
          addPlatformProfit(tx, firestore, "withdrawalFees", fee);
        }

        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: "APPROVE_WITHDRAWAL",
          targetType: "withdrawal",
          targetId: withdrawalId,
          details: { userId: wd.userId, gross, fee, net, paymentRef }
        });

        createNotification(tx, firestore, {
          userId: wd.userId,
          title: "Withdrawal Paid",
          message: `Your ${wd.method} withdrawal of ${gross} diamonds (Net: ${net}) has been approved and paid.`
        });
      });

      return {
        status: 200,
        message: "Withdrawal approved and marked paid.",
        data: { withdrawalId }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/withdrawals/:withdrawalId/reject", authenticateRequest, requireAdmin, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `reject_wd_${req.params.withdrawalId}`, async () => {
      const firestore = getDb();
      const withdrawalId = sanitizeString(req.params.withdrawalId, "Withdrawal ID", { min: 1, max: 128 });
      const reason = sanitizeString(req.body.reason, "Rejection reason", { min: 0, max: 300, required: false });
      const wdRef = firestore.collection("withdrawals").doc(withdrawalId);

      await firestore.runTransaction(async (tx) => {
        const wdSnap = await tx.get(wdRef);
        if (!wdSnap.exists) {
          throw new HttpError(404, "WITHDRAWAL_NOT_FOUND", "Withdrawal request not found.");
        }
        const wd = wdSnap.data();
        if (wd.status !== "pending") {
          throw new HttpError(409, "WITHDRAWAL_NOT_PENDING", `Withdrawal is already "${wd.status}".`);
        }

        const userRef = firestore.collection("users").doc(wd.userId);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
        }

        const gross = Number(wd.amount || 0);
        const userData = userSnap.data();
        const currentHeld = Number(userData.heldDiamonds || 0);
        const currentAvailable = Number(userData.diamonds || 0);

        if (currentHeld < gross) {
          throw new HttpError(409, "HELD_SHORTFALL", "Held balance insufficient for refund.");
        }

        tx.update(wdRef, {
          status: "rejected",
          rejectionReason: reason || "Rejected by admin",
          processedBy: req.authUser.uid,
          processedAt: FieldValue.serverTimestamp()
        });

        tx.update(userRef, {
          heldDiamonds: currentHeld - gross,
          diamonds: currentAvailable + gross,
          updatedAt: FieldValue.serverTimestamp()
        });

        recordTransaction(tx, firestore, {
          userId: wd.userId,
          type: "refund",
          amount: gross,
          taskId: null,
          description: `Refunded ${gross} diamonds from rejected ${wd.method} withdrawal`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: "REJECT_WITHDRAWAL",
          targetType: "withdrawal",
          targetId: withdrawalId,
          details: { userId: wd.userId, refundedAmount: gross, reason }
        });

        createNotification(tx, firestore, {
          userId: wd.userId,
          title: "Withdrawal Rejected & Refunded",
          message: `${gross} diamonds were refunded to your available balance.${reason ? ` Reason: ${reason}` : ""}`
        });
      });

      return {
        status: 200,
        message: "Withdrawal rejected and diamonds refunded.",
        data: { withdrawalId }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/disputes", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const snap = await firestore.collection("task_submissions").where("status", "in", ["rejected", "disputed"]).get();
    const disputes = [];
    snap.forEach((doc) => disputes.push({ id: doc.id, ...doc.data() }));
    disputes.sort((a, b) => (b.updatedAt?.seconds || 0) - (a.updatedAt?.seconds || 0));
    return sendOk(res, { disputes });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/disputes/:submissionId/resolve", authenticateRequest, requireAdmin, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `resolve_dispute_${req.params.submissionId}`, async () => {
      const firestore = getDb();
      const submissionId = sanitizeString(req.params.submissionId, "Submission ID", { min: 1, max: 160 });
      const decision = sanitizeString(req.body.decision, "Decision", { min: 3, max: 30 }).toLowerCase();
      const note = sanitizeString(req.body.note, "Decision note", { min: 0, max: 400, required: false });

      if (decision !== "approve_worker" && decision !== "uphold_rejection") {
        throw new HttpError(400, "INVALID_DECISION", "Decision must be approve_worker or uphold_rejection.");
      }

      const subRef = firestore.collection("task_submissions").doc(submissionId);
      const disputeRef = firestore.collection("disputes").doc(submissionId);

      await firestore.runTransaction(async (tx) => {
        const subSnap = await tx.get(subRef);
        if (!subSnap.exists) {
          throw new HttpError(404, "SUBMISSION_NOT_FOUND", "Submission not found.");
        }
        const sub = subSnap.data();

        if (sub.status === "approved" || sub.status === "resolved_rejected") {
          throw new HttpError(409, "ALREADY_RESOLVED", "Dispute has already been finalized.");
        }

        const taskRef = firestore.collection("tasks").doc(sub.taskId);
        const posterRef = firestore.collection("users").doc(sub.posterId);
        const workerRef = firestore.collection("users").doc(sub.workerId);

        const [taskSnap, posterSnap, workerSnap] = await Promise.all([
          tx.get(taskRef),
          tx.get(posterRef),
          tx.get(workerRef)
        ]);

        const task = taskSnap.exists ? taskSnap.data() : {};
        const reward = Number(task.reward || 0);

        if (decision === "approve_worker") {
          if (!taskSnap.exists || !posterSnap.exists || !workerSnap.exists) {
            throw new HttpError(404, "MISSING_RECORDS", "Task, poster, or worker record missing.");
          }
          const posterHeld = Number(posterSnap.data().heldDiamonds || 0);
          if (posterHeld < reward || reward <= 0) {
            throw new HttpError(409, "ESCROW_UNAVAILABLE", "Insufficient held diamonds to award worker.");
          }

          const nextFilled = Number(task.filledWorkers || 0) + 1;
          const nextTaskStatus = nextFilled >= Number(task.totalWorkers || 0) ? "completed" : task.status;

          tx.update(subRef, {
            status: "approved",
            adminDecision: "approve_worker",
            adminNote: note,
            resolvedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });

          tx.update(taskRef, {
            filledWorkers: nextFilled,
            status: nextTaskStatus,
            updatedAt: FieldValue.serverTimestamp()
          });

          tx.update(posterRef, {
            heldDiamonds: posterHeld - reward,
            updatedAt: FieldValue.serverTimestamp()
          });

          tx.update(workerRef, {
            diamonds: Number(workerSnap.data().diamonds || 0) + reward,
            updatedAt: FieldValue.serverTimestamp()
          });

          recordTransaction(tx, firestore, {
            userId: sub.workerId,
            type: "earn",
            amount: reward,
            taskId: sub.taskId,
            description: `Dispute won: +${reward} diamonds awarded for "${task.title || "Task"}"`,
            idempotencyKey: req.header("Idempotency-Key") || null
          });

          recordTransaction(tx, firestore, {
            userId: sub.posterId,
            type: "spend",
            amount: reward,
            taskId: sub.taskId,
            description: `Dispute ruling released ${reward} held diamonds for "${task.title || "Task"}"`,
            idempotencyKey: req.header("Idempotency-Key") || null
          });
        } else {
          tx.update(subRef, {
            status: "resolved_rejected",
            adminDecision: "uphold_rejection",
            adminNote: note,
            resolvedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        }

        tx.set(
          disputeRef,
          {
            status: "resolved",
            decision,
            note,
            resolvedBy: req.authUser.uid,
            resolvedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );

        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: "RESOLVE_DISPUTE",
          targetType: "submission",
          targetId: submissionId,
          details: { decision, note, taskId: sub.taskId }
        });

        createNotification(tx, firestore, {
          userId: sub.workerId,
          title: "Dispute Resolved",
          message:
            decision === "approve_worker"
              ? `Admin ruled in your favor on "${task.title || "Task"}". Reward credited.`
              : `Admin upheld the rejection on "${task.title || "Task"}".${note ? ` Note: ${note}` : ""}`
        });
      });

      return {
        status: 200,
        message: "Dispute decision recorded.",
        data: { submissionId, decision }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/tasks", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const snap = await firestore.collection("tasks").get();
    const tasks = [];
    snap.forEach((doc) => tasks.push({ id: doc.id, ...doc.data() }));
    tasks.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    return sendOk(res, { tasks });
  } catch (err) {
    next(err);
  }
});

app.post("/admin/tasks/:taskId/delete", authenticateRequest, requireAdmin, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, `delete_task_${req.params.taskId}`, async () => {
      const firestore = getDb();
      const taskId = sanitizeString(req.params.taskId, "Task ID", { min: 1, max: 128 });
      const reason = sanitizeString(req.body.reason, "Moderation reason", { min: 0, max: 400, required: false });
      const taskRef = firestore.collection("tasks").doc(taskId);

      await firestore.runTransaction(async (tx) => {
        const taskSnap = await tx.get(taskRef);
        if (!taskSnap.exists) {
          throw new HttpError(404, "TASK_NOT_FOUND", "Task not found.");
        }
        const task = taskSnap.data();
        const posterRef = firestore.collection("users").doc(task.posterId);
        const posterSnap = await tx.get(posterRef);

        if (task.status === "active" && posterSnap.exists) {
          const remainingSlots = Math.max(0, Number(task.totalWorkers || 0) - Number(task.filledWorkers || 0));
          const unspentHold = remainingSlots * Number(task.reward || 0);
          const posterData = posterSnap.data();
          const currentHeld = Number(posterData.heldDiamonds || 0);
          const refund = Math.min(currentHeld, unspentHold);

          if (refund > 0) {
            tx.update(posterRef, {
              heldDiamonds: currentHeld - refund,
              diamonds: Number(posterData.diamonds || 0) + refund,
              updatedAt: FieldValue.serverTimestamp()
            });
            recordTransaction(tx, firestore, {
              userId: task.posterId,
              type: "refund",
              amount: refund,
              taskId,
              description: `Refunded ${refund} unspent held diamonds after admin removed task "${task.title}"`,
              idempotencyKey: req.header("Idempotency-Key") || null
            });
          }
        }

        tx.update(taskRef, {
          status: "cancelled",
          moderatedDeleted: true,
          moderationReason: reason || "Removed by admin moderation",
          moderatedBy: req.authUser.uid,
          updatedAt: FieldValue.serverTimestamp()
        });

        writeAuditLog(tx, firestore, {
          adminUid: req.authUser.uid,
          action: "DELETE_TASK",
          targetType: "task",
          targetId: taskId,
          details: { title: task.title, posterId: task.posterId, reason }
        });

        if (task.posterId) {
          createNotification(tx, firestore, {
            userId: task.posterId,
            title: "Task Removed by Admin",
            message: `Your task "${task.title}" was removed by moderation.${reason ? ` Reason: ${reason}` : ""}`
          });
        }
      });

      return {
        status: 200,
        message: "Task removed by admin.",
        data: { taskId }
      };
    });
  } catch (err) {
    next(err);
  }
});

app.get("/admin/logs", authenticateRequest, requireAdmin, async (req, res, next) => {
  try {
    const firestore = getDb();
    const [txSnap, auditSnap] = await Promise.all([
      firestore.collection("transactions").get(),
      firestore.collection("audit_logs").get()
    ]);

    const transactions = [];
    txSnap.forEach((doc) => transactions.push({ id: doc.id, ...doc.data() }));
    transactions.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    const auditLogs = [];
    auditSnap.forEach((doc) => auditLogs.push({ id: doc.id, ...doc.data() }));
    auditLogs.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    return sendOk(res, {
      transactions: transactions.slice(0, 200),
      auditLogs: auditLogs.slice(0, 200)
    });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   404 & Centralized Error Handler
   ========================================================================== */
app.use((req, res) => {
  return sendErr(res, 404, "NOT_FOUND", `Endpoint ${req.method} ${req.originalUrl} not found.`);
});

app.use((err, req, res, next) => {
  if (err instanceof HttpError) {
    return sendErr(res, err.status, err.code, err.message, err.details);
  }
  if (err && err.message && err.message.includes("CORS")) {
    return sendErr(res, 403, "CORS_REJECTED", err.message);
  }
  console.error("[TaskJobs Server Error]:", err);
  return sendErr(res, 500, "INTERNAL_SERVER_ERROR", "An unexpected server error occurred.");
});

/* ==========================================================================
   Standalone Listen for Render / Local Node Execution
   ========================================================================== */
const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`TaskJobs server listening on port ${PORT}`);
  });
}

module.exports = app;
