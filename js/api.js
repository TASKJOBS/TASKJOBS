/**
 * TaskJobs — Centralized API Client & Three-Server Failover System
 * Priority order:
 *   1. Netlify: https://taskjobs.netlify.app/.netlify/functions/api
 *   2. Vercel:  https://taskjobs.vercel.app/api
 *   3. Render:  https://taskjobs.onrender.com
 */

import { getCurrentIdToken } from "./firebase-config.js";

export const API_ENDPOINTS = Object.freeze({
  netlify: "https://taskjobs-1.netlify.app/.netlify/functions/api",
  vercel: "https://taskjobs-1.netlify.app/.netlify/functions/api",
  render: "https://taskjobs-1.netlify.app/.netlify/functions/api"
});

export const API_FAILOVER_ORDER = Object.freeze([
  { name: "netlify", baseUrl: API_ENDPOINTS.netlify },
  { name: "vercel", baseUrl: API_ENDPOINTS.vercel },
  { name: "render", baseUrl: API_ENDPOINTS.render }
]);

const DEFAULT_TIMEOUT_MS = 10000;
const SAFE_GET_RETRIES = 1;
const IDEMPOTENCY_STORAGE_PREFIX = "taskjobs_idempotency_";

let lastFailoverReport = {
  failedAll: false,
  attemptedServers: [],
  lastError: null,
  timestamp: null
};

const failoverListeners = new Set();

/**
 * Subscribes to failover status updates (useful for displaying banners & Retry buttons).
 * @param {(report: typeof lastFailoverReport) => void} listener
 * @returns {() => void}
 */
export function onFailoverStateChange(listener) {
  failoverListeners.add(listener);
  listener({ ...lastFailoverReport });
  return () => failoverListeners.delete(listener);
}

function emitFailoverState(nextReport) {
  lastFailoverReport = {
    failedAll: Boolean(nextReport.failedAll),
    attemptedServers: Array.isArray(nextReport.attemptedServers)
      ? [...nextReport.attemptedServers]
      : [],
    lastError: nextReport.lastError || null,
    timestamp: Date.now()
  };
  for (const fn of failoverListeners) {
    try {
      fn({ ...lastFailoverReport });
    } catch {
      // Ignore listener errors
    }
  }
}

export function getLastFailoverState() {
  return { ...lastFailoverReport };
}

/**
 * Generates a unique idempotency key for financial or write operations.
 * @param {string} [scope="txn"]
 * @returns {string}
 */
export function generateIdempotencyKey(scope = "txn") {
  const randomPart =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `tj_${scope}_${randomPart}`;
}

/**
 * Gets or creates a persistent idempotency key keyed by a logical action fingerprint
 * (for example, form submission or modal open) so accidental double-clicks or
 * re-submissions reuse the same key until cleared.
 * @param {string} fingerprint
 * @param {string} [scope="fin"]
 * @returns {string}
 */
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

/**
 * Clears a stored idempotency key after an operation reaches a terminal state.
 * @param {string} fingerprint
 */
export function clearScopedIdempotencyKey(fingerprint) {
  const safeKey = `${IDEMPOTENCY_STORAGE_PREFIX}${fingerprint}`;
  try {
    sessionStorage.removeItem(safeKey);
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Builds a clean normalized URL joining baseUrl and path without double slashes.
 * @param {string} baseUrl
 * @param {string} path
 * @returns {string}
 */
export function buildEndpointUrl(baseUrl, path) {
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  const cleanPath = String(path || "").startsWith("/") ? String(path) : `/${String(path || "")}`;
  return `${cleanBase}${cleanPath}`;
}

/**
 * Custom API error class preserving HTTP status, server name, business code, and failover flags.
 */
export class ApiClientError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   status?: number,
   *   code?: string,
   *   server?: string,
   *   isBusinessError?: boolean,
   *   isServerUnavailable?: boolean,
   *   allServersFailed?: boolean,
   *   details?: unknown
   * }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "ApiClientError";
    this.status = meta.status ?? 0;
    this.code = meta.code || "API_ERROR";
    this.server = meta.server || null;
    this.isBusinessError = Boolean(meta.isBusinessError);
    this.isServerUnavailable = Boolean(meta.isServerUnavailable);
    this.allServersFailed = Boolean(meta.allServersFailed);
    this.details = meta.details ?? null;
  }
}

function isTransportOrServerFailure(err, httpStatus) {
  if (typeof httpStatus === "number") {
    // 502, 503, 504, 520-524 or any 5xx indicates upstream/server availability failure
    return httpStatus >= 500;
  }
  if (!err) return true;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  if (err instanceof TypeError) return true; // fetch network failure / CORS / unreachable host
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("network") ||
    msg.includes("failed to fetch") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound")
  );
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { success: false, message: text };
  }
}

/**
 * Core request dispatcher with 3-server failover (Netlify -> Vercel -> Render).
 * - Never treats 4xx business/validation/auth errors as server failures.
 * - Never blindly retries non-GET mutations across or within servers.
 * - Only retries safe GET requests when a server fails due to network/timeout/5xx.
 *
 * @param {string} path
 * @param {{
 *   method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
 *   body?: Record<string, unknown> | null,
 *   requiresAuth?: boolean,
 *   idempotencyKey?: string | null,
 *   timeoutMs?: number,
 *   customServers?: ReadonlyArray<{ name: string, baseUrl: string }>
 * }} [options]
 * @returns {Promise<any>}
 */
export async function apiRequest(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const requiresAuth = options.requiresAuth !== false;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const servers = options.customServers || API_FAILOVER_ORDER;
  const isSafeRead = method === "GET";

  const headers = {
    Accept: "application/json"
  };

  if (options.body !== undefined && options.body !== null) {
    headers["Content-Type"] = "application/json";
  }

  if (!isSafeRead && options.idempotencyKey) {
    headers["Idempotency-Key"] = String(options.idempotencyKey);
  }

  if (requiresAuth) {
    const token = await getCurrentIdToken(false);
    if (!token) {
      throw new ApiClientError("Please sign in to continue.", {
        status: 401,
        code: "UNAUTHENTICATED",
        isBusinessError: true
      });
    }
    headers.Authorization = `Bearer ${token}`;
  }

  const fetchInit = {
    method,
    headers,
    mode: "cors",
    credentials: "omit"
  };

  if (options.body !== undefined && options.body !== null && method !== "GET") {
    fetchInit.body = JSON.stringify(options.body);
  }

  const attemptedServers = [];
  let lastTransportError = null;

  for (const server of servers) {
    const url = buildEndpointUrl(server.baseUrl, path);
    const maxAttemptsForServer = isSafeRead ? 1 + SAFE_GET_RETRIES : 1;

    for (let attempt = 1; attempt <= maxAttemptsForServer; attempt += 1) {
      attemptedServers.push(`${server.name}#${attempt}`);
      try {
        const response = await fetchWithTimeout(url, fetchInit, timeoutMs);
        const payload = await parseJsonSafe(response);

        if (response.ok) {
          emitFailoverState({
            failedAll: false,
            attemptedServers,
            lastError: null
          });
          return payload;
        }

        // Server responded with HTTP error status
        if (isTransportOrServerFailure(null, response.status)) {
          lastTransportError = new ApiClientError(
            (payload && payload.message) || `Server ${server.name} returned HTTP ${response.status}`,
            {
              status: response.status,
              code: (payload && payload.code) || "UPSTREAM_UNAVAILABLE",
              server: server.name,
              isServerUnavailable: true,
              details: payload
            }
          );
          // Retry once on GET if attempts remain, otherwise failover to next server
          if (isSafeRead && attempt < maxAttemptsForServer) {
            continue;
          }
          break;
        }

        // 4xx Business / Auth / Validation error: do NOT treat as server failure or failover
        emitFailoverState({
          failedAll: false,
          attemptedServers,
          lastError: null
        });

        throw new ApiClientError(
          (payload && payload.message) || `Request rejected with status ${response.status}`,
          {
            status: response.status,
            code: (payload && payload.code) || "BUSINESS_ERROR",
            server: server.name,
            isBusinessError: true,
            details: payload
          }
        );
      } catch (err) {
        if (err instanceof ApiClientError && err.isBusinessError) {
          throw err;
        }

        if (isTransportOrServerFailure(err)) {
          lastTransportError = new ApiClientError(
            err instanceof Error && err.message
              ? err.message
              : `Unable to reach ${server.name}`,
            {
              status: err instanceof ApiClientError ? err.status : 0,
              code: "SERVER_UNREACHABLE",
              server: server.name,
              isServerUnavailable: true
            }
          );
          if (isSafeRead && attempt < maxAttemptsForServer) {
            continue;
          }
          break;
        }

        throw err;
      }
    }
  }

  // All three servers (Netlify, Vercel, Render) failed
  const allFailedMsg =
    "All three servers (Netlify, Vercel, Render) are currently unreachable. Please check your connection and tap Retry.";

  emitFailoverState({
    failedAll: true,
    attemptedServers,
    lastError: allFailedMsg
  });

  throw new ApiClientError(allFailedMsg, {
    status: lastTransportError ? lastTransportError.status : 0,
    code: "ALL_SERVERS_FAILED",
    isServerUnavailable: true,
    allServersFailed: true,
    details: { attemptedServers }
  });
}

/* ==========================================================================
   Domain API Helpers Matching Backend Endpoints
   ========================================================================== */

export async function checkHealthAcrossServers() {
  const results = [];
  for (const server of API_FAILOVER_ORDER) {
    try {
      const res = await fetchWithTimeout(
        buildEndpointUrl(server.baseUrl, "/health"),
        { method: "GET", mode: "cors", credentials: "omit" },
        5000
      );
      const data = await parseJsonSafe(res);
      results.push({
        server: server.name,
        ok: res.ok,
        status: res.status,
        data
      });
    } catch (err) {
      results.push({
        server: server.name,
        ok: false,
        status: 0,
        error: err instanceof Error ? err.message : "Failed"
      });
    }
  }
  return results;
}

// Profile & User
export const getProfileApi = () => apiRequest("/profile", { method: "GET" });
export const syncProfileApi = (payload, idempotencyKey) =>
  apiRequest("/profile/sync", { method: "POST", body: payload, idempotencyKey });

// Tasks
export const listTasksApi = (query = "") =>
  apiRequest(`/tasks${query ? `?${query}` : ""}`, { method: "GET", requiresAuth: false });
export const getTaskDetailApi = (taskId) =>
  apiRequest(`/tasks/${encodeURIComponent(taskId)}`, { method: "GET", requiresAuth: false });
export const createTaskApi = (payload, idempotencyKey) =>
  apiRequest("/tasks", { method: "POST", body: payload, idempotencyKey });
export const cancelTaskApi = (taskId, idempotencyKey) =>
  apiRequest(`/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    body: {},
    idempotencyKey
  });
export const getMyTasksApi = () => apiRequest("/my-tasks", { method: "GET" });

// Submissions
export const createSubmissionApi = (taskId, payload, idempotencyKey) =>
  apiRequest(`/tasks/${encodeURIComponent(taskId)}/submissions`, {
    method: "POST",
    body: payload,
    idempotencyKey
  });
export const listTaskSubmissionsApi = (taskId) =>
  apiRequest(`/tasks/${encodeURIComponent(taskId)}/submissions`, { method: "GET" });
export const approveSubmissionApi = (submissionId, idempotencyKey) =>
  apiRequest(`/submissions/${encodeURIComponent(submissionId)}/approve`, {
    method: "POST",
    body: {},
    idempotencyKey
  });
export const rejectSubmissionApi = (submissionId, payload, idempotencyKey) =>
  apiRequest(`/submissions/${encodeURIComponent(submissionId)}/reject`, {
    method: "POST",
    body: payload || {},
    idempotencyKey
  });

// Wallet, Topups, Withdrawals & Transactions
export const getWalletApi = () => apiRequest("/wallet", { method: "GET" });
export const getTransactionsApi = (type = "all") =>
  apiRequest(`/transactions${type && type !== "all" ? `?type=${encodeURIComponent(type)}` : ""}`, {
    method: "GET"
  });
export const requestTopupApi = (payload, idempotencyKey) =>
  apiRequest("/wallet/topups", { method: "POST", body: payload, idempotencyKey });
export const requestWithdrawalApi = (payload, idempotencyKey) =>
  apiRequest("/wallet/withdrawals", { method: "POST", body: payload, idempotencyKey });

// Notifications
export const getNotificationsApi = () => apiRequest("/notifications", { method: "GET" });
export const markNotificationsReadApi = (payload = {}, idempotencyKey) =>
  apiRequest("/notifications/read", { method: "POST", body: payload, idempotencyKey });

// Admin Endpoints
export const getAdminDashboardApi = () => apiRequest("/admin/dashboard", { method: "GET" });
export const getAdminUsersApi = () => apiRequest("/admin/users", { method: "GET" });
export const setAdminUserBlockApi = (uid, isBlocked, idempotencyKey) =>
  apiRequest(`/admin/users/${encodeURIComponent(uid)}/block`, {
    method: "POST",
    body: { isBlocked: Boolean(isBlocked) },
    idempotencyKey
  });
export const approveAdminTopupApi = (topupId, note, idempotencyKey) =>
  apiRequest(`/admin/topups/${encodeURIComponent(topupId)}/approve`, {
    method: "POST",
    body: { note: note || "" },
    idempotencyKey
  });
export const rejectAdminTopupApi = (topupId, note, idempotencyKey) =>
  apiRequest(`/admin/topups/${encodeURIComponent(topupId)}/reject`, {
    method: "POST",
    body: { note: note || "" },
    idempotencyKey
  });
export const approveAdminWithdrawalApi = (withdrawalId, paymentRef, idempotencyKey) =>
  apiRequest(`/admin/withdrawals/${encodeURIComponent(withdrawalId)}/approve`, {
    method: "POST",
    body: { paymentRef: paymentRef || "" },
    idempotencyKey
  });
export const rejectAdminWithdrawalApi = (withdrawalId, reason, idempotencyKey) =>
  apiRequest(`/admin/withdrawals/${encodeURIComponent(withdrawalId)}/reject`, {
    method: "POST",
    body: { reason: reason || "" },
    idempotencyKey
  });
export const getAdminDisputesApi = () => apiRequest("/admin/disputes", { method: "GET" });
export const resolveAdminDisputeApi = (submissionId, decision, note, idempotencyKey) =>
  apiRequest(`/admin/disputes/${encodeURIComponent(submissionId)}/resolve`, {
    method: "POST",
    body: { decision, note: note || "" },
    idempotencyKey
  });
export const getAdminTasksApi = () => apiRequest("/admin/tasks", { method: "GET" });
export const deleteAdminTaskApi = (taskId, reason, idempotencyKey) =>
  apiRequest(`/admin/tasks/${encodeURIComponent(taskId)}/delete`, {
    method: "POST",
    body: { reason: reason || "" },
    idempotencyKey
  });
export const getAdminLogsApi = () => apiRequest("/admin/logs", { method: "GET" });
