# iCode Control Server

Access-control server for **iCode** — an English-first coding agent by **Irabizi Paisible Valentin**.

The primary flow is now **account-based and in-app**: users sign up/sign in inside
iCode Desktop, choose a plan (3-week free trial, 500 RWF/week or 2,000 RWF/month),
pay with MTN MoMo or card/bank via NardoPay, and iCode activates automatically
when the payment is confirmed. Entitlements belong to the account, so signing in
on another device activates iCode there too.

The legacy passcode/manual-payment endpoints remain only for compatibility and
admin recovery; they are no longer the primary activation path.

## Stack

- **Bun** + **`bun:sqlite`** — zero runtime npm dependencies
- Single-file SQLite DB (`icode-control.db`)
- Single-page web UI serving both:
  - `/` — user access page (passcode entry, payment details)
  - `/admin` — admin dashboard (stats, payment requests, passcodes, audit log)

## Quick start

```bash
bun install
ADMIN_TOKEN=change-me WEBHOOK_SECRET=change-me bun run src/index.ts
# http://localhost:4097  (access page)
# http://localhost:4097/admin  (admin dashboard)
```

Set `ICODE_ACCESS_DURATION_DAYS` to override how long new passcodes last (default 30).

## Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `ADMIN_TOKEN` | Yes | `icode-admin-secret` | Admin API/dashboard auth |
| `WEBHOOK_SECRET` | Yes | — | Auth for the legacy form webhook |
| `BILLING_WEBHOOK_SECRET` | No | `WEBHOOK_SECRET` | Auth for `/v1/billing/webhook/*` |
| `BESOFT_API_KEY` | For MoMo | — | BeSoft API key (`X-API-Key`) |
| `BESOFT_API_SECRET` | For MoMo | — | BeSoft API secret (`X-API-Secret`) |
| `BESOFT_API_BASE_URL` | No | `https://payment.besoft.info/api/v1` | BeSoft base URL |
| `BESOFT_MOMO_COLLECTION_METHOD` | No | `mtn_momo_collection` | Payer collection method |
| `BESOFT_MOMO_DISBURSEMENT_METHOD` | No | `mtn_momo_disbursement` | Disbursement/settlement method |
| `BESOFT_RECEIVING_PHONE` | For MoMo settlement | — | MoMo number to receive settled funds (e.g. `250792785573`) |
| `NARDOPAY_API_KEY` | For cards | — | NardoPay bearer key |
| `NARDOPAY_API_URL` | No | NardoPay hosted link function | Checkout link API |
| `NARDOPAY_STATUS_URL` | No | — | Optional status URL template using `{id}` |
| `ICODE_ACCESS_DURATION_DAYS` | No | `30` | Passcode validity in days |
| `NOTIFICATION_WEBHOOK_URL` | No | — | Outbound channel to deliver passcodes (Telegram/email relay/etc.) |
| `NOTIFICATION_WEBHOOK_TOKEN` | No | — | Optional bearer token for that outbound channel |
| `PORT` | No | `4097` | HTTP port |
| `DATA_DIR` | No | current dir | Where `icode-control.db` lives |
| `DB_PATH` | No | derived | Override the full DB path |

## How the money → access flow works

### Primary flow (iCode Desktop)

1. `POST /v1/auth/signup` with `name`, optional `username`, `email`, `phone` and
   `password`; the account starts without an active plan. `POST /v1/auth/login`
   returns a bearer token on later devices.
2. `GET /v1/plans` returns the three plans: `trial_3w`, `week_500` and
   `month_2000`.
3. `POST /v1/billing/start` creates the chosen plan or payment session:
   - `method: "none"` with `trial_3w` activates the 3-week free trial.
   - `method: "momo"` calls BeSoft `debit` with the payer's MTN number;
     the user confirms the PIN on the phone.
   - `method: "nardopay"` creates a hosted NardoPay checkout link. Raw card
     details are never collected by iCode.
4. The desktop app polls `GET /v1/billing/status?paymentId=...` (or a configured
   webhook calls `/v1/billing/webhook/momo` / `nardopay`). On success the
   entitlement is extended and the desktop app unlocks automatically.
5. `POST /v1/billing/entitlement` registers the machine under the account and
   returns the active plan/expiry. The same account works on other devices.

### Legacy flow (compatibility only)

The old 1,000 RWF Google Form + manual passcode endpoints are still present for
existing installs/admin recovery, but the website no longer presents them and
the desktop app does not use them as the primary flow.

## Security notes

- Passcodes use cryptographically random characters (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`) via `crypto.randomInt` (CSPRNG).
- Passcodes are stored hashed (SHA-256) and looked up by hash. The raw code is
  returned exactly once, at creation, and never in list endpoints; the hash is
  never exposed.
- `/v1/passcode/validate` is rate-limited per machine (10/min).
- Webhook requests are rejected without a valid token; amounts must equal 1,000.
- Admin routes are server-side protected by `ADMIN_TOKEN` — not just hidden in the UI.
- The admin token is never logged or stored as an actor; the dashboard sends a
  non-secret admin display name for the audit trail.
- An audit log records PAYMENT_APPROVED, PASSCODE_CREATED, PASSCODE_REVOKED, etc.
- Never send/request MTN/Bank PINs, passwords, or OTPs.

## Deploying

See `DEPLOY.md` for Railway / Fly.io / Render setup and the form-bridge guide.

## API surface

All routes are documented in `DEPLOY.md`. The client endpoints
(`/v1/passcode/validate`, `/v1/install/*`) are the ones the iCode binary talks to.
