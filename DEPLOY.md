# iCode Control — Deployment Files

This folder contains ready-to-use deploy configs for the iCode control server.
The server is a zero-dependency Bun + SQLite app in a single small container.

## Environment variables (set all of them)

| Variable | Required | Purpose |
|---|---|---|
| `ADMIN_TOKEN` | **Yes** | The password for your admin dashboard (`/admin`). Make it long and random. There is a weak default (`icode-admin-secret`) — you MUST set a real one. |
| `WEBHOOK_SECRET` | **Yes** | Shared secret used by the legacy payment form bridge. |
| `BILLING_WEBHOOK_SECRET` | No | Shared secret for new billing webhooks (`x-webhook-token`). Falls back to `WEBHOOK_SECRET`. |
| `BESOFT_API_KEY` | For MoMo | BeSoft API key (`X-API-Key`) — set as a secret, never in source. |
| `BESOFT_API_SECRET` | For MoMo | BeSoft API secret (`X-API-Secret`). |
| `BESOFT_API_BASE_URL` | No | Defaults to `https://payment.besoft.info/api/v1`. |
| `BESOFT_MOMO_COLLECTION_METHOD` | No | Defaults to `mtn_momo_collection`. |
| `BESOFT_MOMO_DISBURSEMENT_METHOD` | No | Defaults to `mtn_momo_disbursement`. |
| `BESOFT_RECEIVING_PHONE` | No | Merchant MoMo number used as the settlement payee. |
| `NARDOPAY_API_KEY` | For cards | NardoPay bearer key — set as a secret, never in source. |
| `NARDOPAY_API_URL` | No | NardoPay hosted checkout-link endpoint. |
| `NARDOPAY_STATUS_URL` | No | Optional status URL template with `{id}` placeholder. |
| `ICODE_ACCESS_DURATION_DAYS` | No | How many days a new approved passcode lasts (default `30`). |
| `NOTIFICATION_WEBHOOK_URL` | No | Optional outbound channel for delivering generated passcodes to users (e.g. a Telegram bot / email relay). Nothing is sent if unset. |
| `NOTIFICATION_WEBHOOK_TOKEN` | No | Optional bearer token for the outbound notification channel. |
| `PORT` | No | HTTP port the container listens on (default 8080). Providers inject their own; on Fly use `fly.toml`. |
| `DATA_DIR` | No | Directory for the SQLite DB. Defaults to the app dir; **point it at a persistent volume** so your passcodes survive restarts/deploys. |

## Configure live payments (Render — no keys in source)

The desktop app signs users in and starts payments correctly, but **live MoMo and card/bank payments require provider credentials on the server**. If these are missing, the API returns “MoMo payments are not configured on the server yet” / “NardoPay payments are not configured on the server yet”.

Do **not** paste keys into chat, source files, or the desktop app. Add them directly in the Render dashboard:

1. Open https://dashboard.render.com → the `icode-control` service → **Environment**.
2. Add these variables:

   | Variable | Value source |
   |---|---|
   | `BESOFT_API_KEY` | BeSoft dashboard API key (sent as `X-API-Key`) |
   | `BESOFT_API_SECRET` | BeSoft dashboard API secret (sent as `X-API-Secret`) |
   | `BESOFT_RECEIVING_PHONE` | Your merchant MTN MoMo number, e.g. `2507...` |
   | `NARDOPAY_API_KEY` | NardoPay dashboard bearer key |
   | `BILLING_WEBHOOK_SECRET` | A long random secret you choose (also configure this in provider webhooks) |

   Optional (defaults are usually correct): `BESOFT_API_BASE_URL`, `BESOFT_MOMO_COLLECTION_METHOD`, `BESOFT_MOMO_DISBURSEMENT_METHOD`, `NARDOPAY_API_URL`, `NARDOPAY_STATUS_URL`.

3. **Save** — Render restarts the service automatically.
4. Verify configuration without revealing secrets:
   ```sh
   curl https://icode-s05p.onrender.com/v1/payment-methods
   ```
   Expected when ready: `{"ok":true,"momo":true,"cards":true}`.
5. In NardoPay, set the webhook URL to `https://icode-s05p.onrender.com/v1/billing/webhook/nardopay` with header `x-webhook-token` equal to `BILLING_WEBHOOK_SECRET`. Configure the equivalent MoMo webhook in BeSoft if available. Without webhooks, the app still polls provider status when supported.

## Persistent storage (IMPORTANT)

The app stores everything in a single SQLite file (`icode-control.db`).
To avoid losing passcodes/customers/installs on each redeploy, mount a
**persistent volume** at `/app/data` and set `DATA_DIR=/app/data`.

If you don't set DATA_DIR, the DB lives in the container and is wiped on
every restart — you will lose all passcodes. Always use a volume.

---

## Option A — Railway (easiest)

1. Create a new project → "Deploy from GitHub repo" pointing at
   `packages/icode-control` (set Root Directory to `packages/icode-control`).
2. Railway auto-detects the `Dockerfile` (or use Nixpacks with `bun run src/index.ts`).
3. Add a **Volume** mounted at `/app/data` (Railway: Settings → Data → Volume).
4. Set env vars: `ADMIN_TOKEN`, `DATA_DIR=/app/data`, `PORT=8080`.
5. Railway gives you a public URL like `https://icode-control.up.railway.app`.
6. Your admin dashboard: `https://icode-control.up.railway.app/admin`
   Your baked URL for binaries: `https://icode-control.up.railway.app`

## Option B — Fly.io

Run from this folder (which contains `fly.toml`):

```
flyctl launch
flyctl volumes create icode_data --size 1   # persistent volume
flyctl secrets set ADMIN_TOKEN=<your-token> DATA_DIR=/app/data
flyctl deploy
flyctl open
```

Admin dashboard: `https://<app>.fly.dev/admin`

## Option C — Render

1. New → Web Service → connect repo, root dir `packages/icode-control`.
2. Environment: Docker (uses the Dockerfile). Or Nixpacks.
3. Add a **Disk** mounted at `/app/data`.
4. Env: `ADMIN_TOKEN`, `DATA_DIR=/app/data`, `PORT=8080`.
5. URL like `https://icode-control.onrender.com` → dashboard at `/admin`.
   Production URL for this project: **https://icode-2.onrender.com** (admin at
   `https://icode-2.onrender.com/admin`).

---

## After deploying

1. Open `/admin`, enter your `ADMIN_TOKEN`.
2. The **Dashboard** tab shows live stats (pending/approved/rejected, active/expired passcodes).
3. **Payment Requests** arrive here from the linked Google Form (see "Form bridge" below).
   Click **View** to check a submission, then **Approve** (generates a unique
   `ICODE-XXXX-XXXX` passcode to copy and send to the user) or **Reject**.
4. The **Passcodes** tab lists all codes with revoke/reactivate controls.
5. The **Audit Log** tab records every important action.
6. The **Tools** tab keeps the original quick actions: generate a free public code
   and manually issue a passcode for a paying customer.
7. Tell me the public URL (e.g. `https://icode-control.up.railway.app`)
   and I'll rebuild all iCode platform binaries with it baked in, then republish.

## Payment & access flow (primary)

```
iCode Desktop → signup (name, email, phone, password; optional username)
      ↓
Choose plan: Free 3 weeks / 500 RWF per week / 2000 RWF per month
      ↓
MoMo: phone number → BeSoft debit-credit → user confirms PIN on phone
   OR
Card/Bank: NardoPay hosted checkout link (no card data handled by iCode)
      ↓
Desktop polls /v1/billing/status (or provider webhook confirms)
      ↓
Entitlement activated for the account → iCode unlocks automatically
      ↓
Same account signs in on another device → device activates automatically
```

The old Google Form/manual passcode flow remains only as a compatibility/admin
recovery path; the website no longer presents it and the desktop app no longer
uses it as the primary activation method.

For automatic NardoPay confirmation, configure a webhook in your NardoPay
dashboard to `POST https://icode-s05p.onrender.com/v1/billing/webhook/nardopay`
with header `x-webhook-token: $BILLING_WEBHOOK_SECRET`. If NardoPay only supplies
a status endpoint, set `NARDOPAY_STATUS_URL` (use `{id}` as the payment-id
placeholder) instead. The desktop app polls while the session is pending.

## Form bridge (Google Forms → backend)

Google Forms don't send webhooks. Link the form to a Google Sheet, then:

1. Open the sheet → Extensions → Apps Script.
2. Paste the contents of `scripts/form-bridge.gs`.
3. This repo's `scripts/form-bridge.gs` is pre-set for
   `WEBHOOK_URL = https://icode-2.onrender.com/v1/webhook/form` and
   `WEBHOOK_TOKEN = <the WEBHOOK_SECRET you set on Render>`. Keep them in sync.
4. Adjust the `mapColumns()` function so the column indices match your form.
5. Save, run `onFormSubmit` once to authorize, then add a Trigger:
   **On form submit** → `onFormSubmit`.

Each submission hits `POST /v1/webhook/form` with a valid `x-webhook-token`.
Requests without the token, invalid fields, or non-1000 RWF amounts are rejected.
Duplicate transaction references are flagged but never auto-approved.

## API routes

Accounts/billing (primary desktop flow):
- `GET /v1/plans` — list the three plans
- `GET /v1/payment-methods` — booleans showing whether MoMo/cards are configured (never returns secret values)
- `POST /v1/auth/signup` — name, optional username, email, phone, password
- `POST /v1/auth/login` — email/username + password
- `POST /v1/auth/logout`, `GET /v1/auth/me` — bearer-token session
- `POST /v1/billing/start` — start a trial or MoMo/NardoPay payment
- `GET /v1/billing/status?paymentId=...` — poll payment/activation state
- `POST /v1/billing/entitlement` — account-wide entitlement + device registration
- `POST /v1/billing/webhook/momo`, `POST /v1/billing/webhook/nardopay` — provider confirmation
- `GET /v1/admin/billing/payments` — admin view of billing sessions

Client (legacy compatibility):
- `POST /v1/passcode/validate` — validate a passcode (rate-limited per machine)
- `POST /v1/install/heartbeat`, `POST /v1/install/status` — client liveness/usage
- `GET /v1/health` — health check

Webhook (requires `x-webhook-token`):
- `POST /v1/webhook/form` — ingest a payment-form submission

Admin (requires `Authorization: Bearer $ADMIN_TOKEN`):
- `GET /v1/admin/dashboard/stats`
- `GET /v1/admin/payment-requests`, `GET /v1/admin/payment-requests/:id`
- `POST /v1/admin/payment-requests/:id/approve`, `POST /v1/admin/payment-requests/:id/reject`
- `GET /v1/admin/passcodes`, `POST /v1/admin/passcodes/generate`, `POST /v1/admin/passcodes/issue`
- `POST /v1/admin/passcodes/:id/revoke`, `POST /v1/admin/passcodes/:id/reactivate`
- `GET /v1/admin/audit-log`
- Plus the existing install/customer management routes.
