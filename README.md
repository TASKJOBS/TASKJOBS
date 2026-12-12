# TaskJobs — Chhota Kaam - Pakka Paisa

Mobile-first micro-task marketplace built with **Vanilla HTML5, CSS3, and JavaScript** on the frontend and **Node.js + Express + Firebase Admin SDK** on the backend, backed by **Firebase Authentication, Cloud Firestore, and Firebase Storage**, with a **three-server failover system** across **Netlify**, **Vercel**, and **Render**.

> **Financial Accounting Notice:** **Diamonds** (`♦`) are internal accounting units—not instant real-world money until a verified payment or payout is completed. Topups are never treated as settled until an admin verifies payment evidence; withdrawals are paid only after admin payout confirmation. Balances are strictly separated into **available diamonds** (`diamonds`), **held diamonds** (`heldDiamonds`), **pending withdrawal**, **paid withdrawal**, **platform fee**, and **refund**.

---

## Project Folder Structure

```text
TaskJobs/
├── index.html
├── wallet.html
├── admin.html
├── css/
│   └── style.css
├── js/
│   ├── firebase-config.js
│   ├── api.js
│   ├── app.js
│   └── admin.js
├── server.js
├── netlify/
│   └── functions/
│       └── api.js
├── package.json
├── netlify.toml
├── vercel.json
├── render.yaml
├── .gitignore
├── firestore.rules
├── storage.rules
└── README.md
```

---

## Fee & Accounting Rules

* **Topup Fee (default 2%)**: Example: `1,000` deposit → `20` admin fee → `980` net diamonds credited upon admin approval.
* **Task Cancellation Fee (default 10%)**: Example: `500` held for unallocated slots → `50` admin fee → `450` diamonds refunded to poster.
* **Withdrawal Fee (default 20%)**: Example: `1,000` requested → `200` admin fee → `800` net payout upon approval.

---

## Deployment Guide

### 1. GitHub & GitHub Pages
1. Create a repository named `TaskJobs` on GitHub.
2. In your local `TaskJobs/` folder, ensure `.gitignore` is in place and no service account JSON or `.env` files are staged.
3. Fill in `FIREBASE_CONFIG` in `js/firebase-config.js` (public Web App config only).
4. Commit and push to GitHub:
   ```bash
   git init
   git add .
   git commit -m "Initial TaskJobs production build"
   git branch -M main
   git remote add origin [https://github.com/](https://github.com/)<your-username>/TaskJobs.git
   git push -u origin main
   ```
5. In GitHub repository **Settings → Pages**, select **Deploy from a branch**, choose `main` and `/ (root)`, and save.

### 2. Firebase Setup
1. Create a Firebase project in the Firebase Console.
2. Enable **Authentication → Sign-in method → Email/Password**.
3. Create **Cloud Firestore** database and publish `firestore.rules`.
4. Enable **Firebase Storage** and publish `storage.rules`.
5. Generate a **Firebase Admin SDK** service account private key JSON in **Project Settings → Service accounts** (keep this secret strictly in backend environment variables—never in GitHub or frontend code).
6. For Firestore queries: if you add composite index queries later, create the suggested composite indexes in **Firestore Database → Indexes**.
7. To grant admin access to an account: sign up/log in once so `users/{uid}` exists, then set `role: "admin"` on `users/{uid}` in Firestore Console (and optionally set an `admin: true` custom claim via a secure Admin SDK script).

### 3. Netlify (Server 1: `https://taskjobs.netlify.app/.netlify/functions/api`)
1. Import the `TaskJobs` repository into Netlify.
2. Verify `netlify.toml` is detected (`publish = "."`, `functions = "netlify/functions"`).
3. Add environment variables in Netlify **Site settings → Environment variables**:
   * `FIREBASE_SERVICE_ACCOUNT_JSON` (full single-line JSON string of your Firebase service account)
   * `FIREBASE_STORAGE_BUCKET` (`<your-project-id>.appspot.com`)
   * `ALLOWED_ORIGINS` (comma-separated allowed frontend origins, e.g. `https://<your-username>.github.io,https://taskjobs.netlify.app,https://taskjobs.vercel.app,https://taskjobs.onrender.com`)
4. Deploy the site and verify `https://taskjobs.netlify.app/.netlify/functions/api/health`.

### 4. Vercel (Server 2: `https://taskjobs.vercel.app/api`)
1. Import the `TaskJobs` repository into Vercel.
2. Ensure `vercel.json` rewrites `/api/(.*)` and `/health` to `/server.js`.
3. Add environment variables in Vercel **Project Settings → Environment Variables**:
   * `FIREBASE_SERVICE_ACCOUNT_JSON`
   * `FIREBASE_STORAGE_BUCKET`
   * `ALLOWED_ORIGINS`
4. Deploy and verify `https://taskjobs.vercel.app/api/health`.

### 5. Render (Server 3: `https://taskjobs.onrender.com`)
1. Create a new Web Service from the `TaskJobs` repository (or apply `render.yaml`).
2. Confirm build command `npm install`, start command `npm start`, and health check path `/health`.
3. Add environment variables in Render **Environment**:
   * `NODE_ENV=production`
   * `FIREBASE_SERVICE_ACCOUNT_JSON`
   * `FIREBASE_STORAGE_BUCKET`
   * `ALLOWED_ORIGINS`
4. Deploy and verify `https://taskjobs.onrender.com/health`.

---

## Security Review Checklist

* **Token & Role Enforcement**: Every authenticated API call verifies the Firebase ID token via `admin.auth().verifyIdToken(...)`, loads `users/{uid}` server-side, checks `isBlocked`, and verifies `role === "admin"` on all `/admin/*` routes.
* **No Client Trust**: Frontend never supplies trusted balances, escrow holds, fee percentages, or admin privileges; all ledger updates occur inside `firestore.runTransaction(...)` with integer checks and non-negative balance guards.
* **Idempotency & Rate Limiting**: Financial and state-changing writes require an `Idempotency-Key` header backed by `idempotency_keys` and are protected by `express-rate-limit`, `helmet`, and strict `cors` allowlists.
* **Rules & Secrets Hygiene**: `firestore.rules` block direct client writes to financial/role/audit collections; `storage.rules` enforce auth, active non-blocked user, `<= 5 MB` size, and `image/(png|jpeg|webp)` MIME types; `.gitignore` blocks `.env` and service account JSON files.

---

## Two-Device Testing Checklist (Device 1: Poster | Device 2: Worker)

1. **Signup & Login**: Register/sign in on Device 1 (Poster) and Device 2 (Worker); confirm profile records and `0` initial balances.
2. **Topup Request & 2% Fee Approval**: On Device 2 (or Device 1), submit a `1,000` diamond topup request on `wallet.html`; confirm it starts `pending`. In `admin.html`, approve it and confirm `980` net diamonds are credited, `20` topup fee is recorded, and a notification is sent.
3. **Create Task & Reserve Escrow**: On Device 1, create a task (`Reward = 500`, `Workers = 10` → `5,000` required). Confirm `5,000` moves from `diamonds` to `heldDiamonds` and test that insufficient balance is rejected.
4. **Two-Screenshot Submission & Validation**: On Device 2, open the task, attempt submission with only 1 screenshot and confirm it is blocked; upload 2 valid screenshots (`<= 5 MB`, PNG/JPEG/WEBP) + worker note and submit. Attempt a duplicate submission on the same task and confirm it is blocked (`409` / duplicate prevented).
5. **Poster Review — Approve**: On Device 1, open **Review Proofs**, preview full-size screenshots, and approve a submission. Confirm reward moves from poster `heldDiamonds` to worker `diamonds`, `filledWorkers` increments, `earn`/`spend` transactions appear, and worker receives a notification.
6. **Poster Review — Reject & Admin Dispute Decision**: Submit proof with a second worker account (or task slot), reject it as poster, confirm reward remains held in escrow, and in `admin.html` under **Disputes**, test both **Approve Worker & Pay Reward** and **Uphold Rejection**.
7. **Task Cancellation & 10% Fee**: On Device 1, cancel an active task with remaining unfilled slots and confirm `10%` cancellation fee and `90%` refund on unallocated diamonds.
8. **Withdrawal Request & 20% Fee**: On Device 2 (`wallet.html`), request a `1,000` diamond withdrawal via `JazzCash` or `EasyPaisa`, confirm preview (`200` fee, `800` net payout), and confirm `1,000` moves to `heldDiamonds`. In `admin.html`, test both **Mark Paid** (records `20%` withdrawal fee) and **Reject & Refund** (refunds `1,000` to available diamonds).
9. **Notifications, Block/Unblock, Task Moderation & Failover**: Verify bell/unread badges and mark-as-read; block/unblock a user in `admin.html` and confirm blocked actions return `403`; delete a task in `admin.html` and verify refund + audit log; test server failover (`Netlify` → `Vercel` → `Render`) and the **Retry** button when all three are down.
