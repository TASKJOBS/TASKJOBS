/**
 * TaskJobs — Firebase Client Configuration & Authentication Module
 * Uses Firebase Web SDK v10+ modular ESM imports for GitHub Pages / static hosting.
 * Replace FIREBASE_CONFIG placeholders with your Firebase project's Web App settings.
 */

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getStorage,
  ref,
  uploadBytes,
  getDownloadURL
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";

/**
 * Public Firebase Web App configuration.
 * Safe for frontend code when Firestore & Storage security rules are properly enforced.
 * NEVER place Firebase Admin SDK credentials or service account secrets here.
 */
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyBuGIOBBbymnvGjONXEVlF6IR_urPxnLog",
  authDomain: "easyreferral-b8f14.firebaseapp.com",
  projectId: "easyreferral-b8f14",
  storageBucket: "easyreferral-b8f14.firebasestorage.app",
  messagingSenderId: "1072648638138",
  appId: "1:1072648638138:web:deb38ddcf388d4c00bfc83"
};

function hasPlaceholderConfig(cfg) {
  return Object.values(cfg).some(
    (val) => typeof val !== "string" || val.trim() === "" || val.startsWith("YOUR_")
  );
}

export const isFirebaseConfigured = !hasPlaceholderConfig(FIREBASE_CONFIG);

const app = getApps().length ? getApp() : initializeApp(FIREBASE_CONFIG);

export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);

/**
 * Maps Firebase Auth error codes into clear, user-friendly messages.
 * @param {unknown} err
 * @returns {string}
 */
export function mapAuthError(err) {
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  switch (code) {
    case "auth/email-already-in-use":
      return "This email address is already registered. Please sign in instead.";
    case "auth/invalid-email":
      return "Please enter a valid email address.";
    case "auth/weak-password":
      return "Password must be at least 6 characters long.";
    case "auth/user-not-found":
    case "auth/wrong-password":
    case "auth/invalid-credential":
      return "Invalid email or password.";
    case "auth/user-disabled":
      return "This account has been disabled.";
    case "auth/too-many-requests":
      return "Too many login attempts. Please wait a moment and try again.";
    case "auth/network-request-failed":
      return "Network error while contacting Firebase Authentication. Check your connection.";
    default:
      return err instanceof Error && err.message ? err.message : "Authentication failed.";
  }
}

/**
 * Signs up a new user with email/password and sets displayName.
 * Note: Initial user profile document & defaults are created/verified via backend/rules.
 * @param {{ name: string, email: string, password: string }} params
 * @returns {Promise<import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js").User>}
 */
export async function signupWithEmail({ name, email, password }) {
  const cleanName = String(name || "").trim();
  const cleanEmail = String(email || "").trim();
  const rawPassword = String(password || "");

  if (cleanName.length < 2) {
    throw new Error("Please enter your full name (at least 2 characters).");
  }
  if (!cleanEmail) {
    throw new Error("Email is required.");
  }
  if (rawPassword.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }

  const credential = await createUserWithEmailAndPassword(auth, cleanEmail, rawPassword);
  if (credential.user && cleanName) {
    try {
      await updateProfile(credential.user, { displayName: cleanName });
    } catch {
      // Profile displayName update is non-fatal; backend profile sync still uses submitted name
    }
  }
  return credential.user;
}

/**
 * Signs in an existing user with email and password.
 * @param {{ email: string, password: string }} params
 * @returns {Promise<import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js").User>}
 */
export async function loginWithEmail({ email, password }) {
  const cleanEmail = String(email || "").trim();
  const rawPassword = String(password || "");

  if (!cleanEmail || !rawPassword) {
    throw new Error("Please enter both email and password.");
  }

  const credential = await signInWithEmailAndPassword(auth, cleanEmail, rawPassword);
  return credential.user;
}

/**
 * Signs out the currently authenticated user.
 * @returns {Promise<void>}
 */
export async function logoutCurrentUser() {
  await signOut(auth);
}

/**
 * Returns a fresh Firebase ID token for the current user, or null if signed out.
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<string|null>}
 */
export async function getCurrentIdToken(forceRefresh = false) {
  const currentUser = auth.currentUser;
  if (!currentUser) return null;
  return currentUser.getIdToken(forceRefresh);
}

/**
 * Subscribes to Firebase Authentication state changes.
 * @param {(user: import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js").User | null) => void} callback
 * @returns {() => void}
 */
export function observeAuthState(callback) {
  return onAuthStateChanged(auth, callback);
}

/**
 * Reads a user's Firestore profile document once (if permitted by Firestore rules).
 * @param {string} uid
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function fetchUserDocOnce(uid) {
  if (!uid) return null;
  const snap = await getDoc(doc(db, "users", uid));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

/**
 * Subscribes to live updates on a user's Firestore profile document.
 * @param {string} uid
 * @param {(data: Record<string, unknown> | null) => void} onData
 * @param {(err: Error) => void} [onError]
 * @returns {() => void}
 */
export function subscribeUserDoc(uid, onData, onError) {
  if (!uid) {
    onData(null);
    return () => {};
  }
  return onSnapshot(
    doc(db, "users", uid),
    (snap) => {
      onData(snap.exists() ? { id: snap.id, ...snap.data() } : null);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}

/**
 * Uploads a validated proof screenshot file to Firebase Storage and returns its download URL & storage path.
 * @param {{ uid: string, taskId: string, slot: "proof1" | "proof2", file: File }} params
 * @returns {Promise<{ downloadUrl: string, storagePath: string }>}
 */
export async function uploadProofScreenshot({ uid, taskId, slot, file }) {
  if (!uid) throw new Error("You must be signed in to upload proof screenshots.");
  if (!taskId) throw new Error("Missing task identifier.");
  if (!file) throw new Error(`Missing ${slot} file.`);

  const allowedTypes = ["image/png", "image/jpeg", "image/webp"];
  if (!allowedTypes.includes(file.type)) {
    throw new Error("Only PNG, JPEG, or WEBP images are allowed.");
  }

  const maxBytes = 5 * 1024 * 1024; // 5 MB
  if (file.size <= 0 || file.size > maxBytes) {
    throw new Error("Each screenshot must be between 1 byte and 5 MB.");
  }

  const extMap = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp"
  };
  const ext = extMap[file.type] || "jpg";
  const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const storagePath = `submissions/${uid}/${taskId}/${slot}_${uniqueSuffix}.${ext}`;
  const storageRef = ref(storage, storagePath);

  await uploadBytes(storageRef, file, {
    contentType: file.type,
    customMetadata: {
      uploadedBy: uid,
      taskId,
      slot
    }
  });

  const downloadUrl = await getDownloadURL(storageRef);
  return { downloadUrl, storagePath };
}
