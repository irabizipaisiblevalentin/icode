import { validate, heartbeat, status, trial, activateByCode, type ValidateRequest, type HeartbeatRequest, type StatusRequest, type TrialRequest, type ActivateRequest } from "./routes/client"
import {
  isAdminAuth,
  adminListPasscodes,
  adminListInstalls,
  adminBlockPasscode,
  adminUnblockPasscode,
  adminDeletePasscode,
  adminBlockInstall,
  adminUnblockInstall,
  adminDeleteInstall,
  adminGeneratePublicCode,
  adminGeneratePersonalCode,
  adminCreatePasscode,
  adminIssuePasscode,
  adminListCustomers,
  adminListTrials,
  adminListUsers,
  adminListAccountUsers,
  adminDeleteCustomer,
  type AdminPasscodeCreateRequest,
  type IssuePasscodeRequest,
} from "./routes/admin"
import {
  handleFormWebhook,
  adminApprovePaymentRequest,
  adminRejectPaymentRequest,
  adminRevokePasscode,
  adminReactivatePasscode,
  type WebhookFormInput,
  type ApproveRequest,
} from "./routes/payments"
import {
  listPaymentRequests,
  getPaymentRequest,
  getPaymentStats,
  listAuditLog,
  isValidWebhook,
  listPendingTrialAlerts,
  markTrialAlerted,
  backendName,
} from "./db"
import { hitRateLimit } from "./rate-limit"
import { sendTrialExpiryNotification } from "./notify"
import {
  PLANS,
  signup,
  login,
  logout,
  authState,
  bearerToken,
  registerDevice,
  toPublicUser,
} from "./accounts"
import { startPayment, paymentStatus, paymentDebug, handleBillingWebhook, listBillingPayments } from "./billing"
import { listPlans, savePlans } from "./accounts"
import { getDesktopRuntimeConfig, getModelsConfigForAdmin, getPaymentConfigForAdmin, getAdminPaymentsSummary, saveModelsConfig, savePaymentConfig } from "./app-config"
import { getModelCatalog } from "./model-catalog"

const PORT = parseInt(process.env.PORT ?? "4097")
const DASHBOARD_PATH = new URL("../public/index.html", import.meta.url).pathname
const WWW_INDEX_PATH = new URL("../www/index.html", import.meta.url).pathname

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  txt: "text/plain; charset=utf-8",
  webmanifest: "application/manifest+json",
  map: "application/json",
}

function mimeFor(p: string): string {
  const ext = p.split(".").pop()?.toLowerCase() ?? ""
  return MIME[ext] ?? "application/octet-stream"
}

function corsHeaders(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-webhook-token",
  }
}

function json(data: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  })
}

function parseBody<T>(request: Request): Promise<T> {
  return request.json() as Promise<T>
}

// ─── Server ───────────────────────────────────────────────────────────

const server = Bun.serve({
  port: PORT,
  async fetch(request) {
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method

    // CORS preflight
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() })
    }

    // ── Accounts, plans and in-app billing (v2) ──────────────────────

    if (path === "/v1/plans" && method === "GET") {
      return json({ plans: await listPlans() })
    }

    // Public configuration check (booleans only — never expose secret values).
    if (path === "/v1/payment-methods" && method === "GET") {
      const cfg = await getDesktopRuntimeConfig()
      return json({
        ok: true,
        momo: cfg.paymentMethods.momo,
        cards: cfg.paymentMethods.cards,
      })
    }

    // Desktop runtime config (plans + enabled models + fallback). No secrets.
    if ((path === "/v1/app-config" || path === "/v1/desktop/config") && method === "GET") {
      return json(await getDesktopRuntimeConfig())
    }

    if (path === "/v1/auth/signup" && method === "POST") {
      const limiter = hitRateLimit("auth:signup", 10, 60_000)
      if (!limiter.allowed) return json({ ok: false, error: "Too many attempts. Try again shortly." }, 429)
      const body = await parseBody<Parameters<typeof signup>[0]>(request)
      const result = await signup(body)
      return json(result, result.ok ? 201 : 400)
    }

    if (path === "/v1/auth/login" && method === "POST") {
      const limiter = hitRateLimit("auth:login", 20, 60_000)
      if (!limiter.allowed) return json({ ok: false, error: "Too many attempts. Try again shortly." }, 429)
      const body = await parseBody<Parameters<typeof login>[0]>(request)
      const result = await login(body)
      return json(result, result.ok ? 200 : 401)
    }

    if (path === "/v1/auth/logout" && method === "POST") {
      return json(await logout(bearerToken(request)))
    }

    if (path === "/v1/auth/me" && method === "GET") {
      const auth = await authState(request)
      if (!auth) return json({ ok: false, error: "Sign in to continue." }, 401)
      return json({ ok: true, user: toPublicUser(auth.user), entitlement: auth.entitlement })
    }

    if (path === "/v1/billing/entitlement" && method === "POST") {
      const auth = await authState(request)
      if (!auth) return json({ ok: false, error: "Sign in to continue." }, 401)
      const body = await parseBody<Record<string, string>>(request).catch(() => ({}))
      await registerDevice(auth.user.id, body)
      return json({
        ok: true,
        active: auth.entitlement.active,
        plan: auth.entitlement.plan.id,
        planDetails: auth.entitlement.plan,
        status: auth.entitlement.status,
        expiresAt: auth.entitlement.expiresAt,
        daysLeft: auth.entitlement.daysLeft,
        isTrial: auth.entitlement.isTrial,
        isPaid: auth.entitlement.isPaid,
        accessTier: auth.entitlement.accessTier,
        canUseModelFallback: auth.entitlement.canUseModelFallback,
        message: auth.entitlement.active
          ? `${auth.entitlement.plan.name} is active.`
          : "Activate iCode or continue the free trial.",
      })
    }

    if (path === "/v1/billing/start" && method === "POST") {
      const auth = await authState(request)
      if (!auth) return json({ ok: false, error: "Sign in to continue." }, 401)
      const limiter = hitRateLimit("billing:start", 20, 60_000)
      if (!limiter.allowed) return json({ ok: false, error: "Too many payment attempts. Try again shortly." }, 429)
      const body = await parseBody<{ plan: string; method: "none" | "momo" | "nardopay"; phone?: string }>(request)
      if (!["none", "momo", "nardopay"].includes(body.method)) {
        return json({ ok: false, error: "Choose MoMo, card/bank via NardoPay, or the free trial." }, 400)
      }
      const result = await startPayment(auth.user.id, body)
      return json(result, result.ok ? 200 : 400)
    }

    if (path === "/v1/billing/status" && method === "GET") {
      const auth = await authState(request)
      if (!auth) return json({ ok: false, error: "Sign in to continue." }, 401)
      const paymentId = url.searchParams.get("paymentId")
      if (!paymentId) return json({ ok: false, error: "Missing paymentId." }, 400)
      return json(await paymentStatus(auth.user.id, paymentId))
    }

    if (path === "/v1/billing/debug" && method === "GET") {
      const auth = await authState(request)
      if (!auth) return json({ ok: false, error: "Sign in to continue." }, 401)
      const paymentId = url.searchParams.get("paymentId")
      if (!paymentId) return json({ ok: false, error: "Missing paymentId." }, 400)
      return json(await paymentDebug(auth.user.id, paymentId))
    }

    if (path === "/v1/billing/webhook/momo" && method === "POST") {
      const body = await parseBody<unknown>(request)
      return json(await handleBillingWebhook("momo", request, body))
    }

    if (path === "/v1/billing/webhook/nardopay" && method === "POST") {
      const body = await parseBody<unknown>(request)
      return json(await handleBillingWebhook("nardopay", request, body))
    }

    // ── Client API (legacy compatibility) ────────────────────────────

    if (path === "/v1/passcode/validate" && method === "POST") {
      const body = await parseBody<ValidateRequest>(request)
      const result = await validate(body)
      return json(result, result.ok ? 200 : 403)
    }

    if (path === "/v1/install/heartbeat" && method === "POST") {
      const body = await parseBody<HeartbeatRequest>(request)
      const result = await heartbeat(body)
      return json(result, result.ok ? 200 : 403)
    }

    if (path === "/v1/install/status" && method === "POST") {
      const body = await parseBody<StatusRequest>(request)
      const result = await status(body)
      return json(result, result.ok ? 200 : 403)
    }

    if (path === "/v1/trial/start" && method === "POST") {
      const limiter = hitRateLimit("trial:start", 20, 60_000)
      if (!limiter.allowed) {
        return json({ ok: false, error: "Rate limited. Try again shortly." }, 429)
      }
      const body = await parseBody<TrialRequest>(request)
      const result = await trial(body)
      return json(result, 200)
    }

    if (path === "/v1/install/activate" && method === "POST") {
      const body = await parseBody<ActivateRequest>(request)
      const result = await activateByCode(body)
      return json(result, result.ok ? 200 : 403)
    }

    // ── Webhook: external form submission (Google Forms / Apps Script) ─
    if (path === "/v1/webhook/form" && method === "POST") {
      const limiter = hitRateLimit("webhook:form", 60, 60_000)
      if (!limiter.allowed) {
        return json({ ok: false, error: "Rate limited. Try again shortly." }, 429)
      }
      if (!isValidWebhook(request)) {
        return json({ ok: false, error: "Invalid webhook token." }, 401)
      }
      const body = await parseBody<WebhookFormInput>(request)
      const result = await handleFormWebhook(body)
      return json(result, result.ok ? 201 : 400)
    }

    // ── Health check ──────────────────────────────────────────────────

    if (path === "/v1/health") {
      return json({ ok: true, timestamp: new Date().toISOString() })
    }

    // ── Admin API (auth required) ─────────────────────────────────────

    if (path.startsWith("/v1/admin/")) {
      if (!isAdminAuth(request)) {
        return json({ error: "Unauthorized" }, 401)
      }

      // Dashboard statistics
      if (path === "/v1/admin/dashboard/stats" && method === "GET") {
        return json(await getPaymentStats())
      }

      // Audit log
      if (path === "/v1/admin/audit-log" && method === "GET") {
        return json({ entries: await listAuditLog() })
      }

      // New in-app billing sessions
      if (path === "/v1/admin/billing/payments" && method === "GET") {
        return json({ payments: await listBillingPayments() })
      }

      // Paid users + income summary
      if (path === "/v1/admin/billing/summary" && method === "GET") {
        return json(await getAdminPaymentsSummary())
      }

      // Plans (admin editable)
      if (path === "/v1/admin/plans" && method === "GET") {
        return json({ plans: await listPlans({ includeInactive: true }) })
      }
      if (path === "/v1/admin/plans" && method === "PUT") {
        const body = await parseBody<{ plans: any[] }>(request)
        const plans = await savePlans(body.plans || [])
        return json({ ok: true, plans })
      }

      // Payment provider config (secrets stored server-side; masked on read)
      if (path === "/v1/admin/payment-config" && method === "GET") {
        return json(await getPaymentConfigForAdmin())
      }
      if (path === "/v1/admin/payment-config" && method === "PUT") {
        const body = await parseBody<any>(request)
        await savePaymentConfig(body || {})
        return json({ ok: true, config: await getPaymentConfigForAdmin() })
      }

      // Models + fallback policy
      if (path === "/v1/admin/models/catalog" && method === "GET") {
        return json(await getModelCatalog())
      }
      if (path === "/v1/admin/models" && method === "GET") {
        return json(await getModelsConfigForAdmin())
      }
      if (path === "/v1/admin/models" && method === "PUT") {
        const body = await parseBody<any>(request)
        const saved = await saveModelsConfig(body || {})
        return json({ ok: true, ...(await getModelsConfigForAdmin()) })
      }

      // Legacy payment requests
      if (path === "/v1/admin/payment-requests" && method === "GET") {
        return json({ requests: await listPaymentRequests() })
      }

      const approveMatch = path.match(/^\/v1\/admin\/payment-requests\/([^/]+)\/approve$/)
      if (approveMatch && method === "POST") {
        const body = await parseBody<ApproveRequest>(request)
        const result = await adminApprovePaymentRequest(approveMatch[1], body)
        return json(result, result.ok ? 200 : 400)
      }

      const rejectMatch = path.match(/^\/v1\/admin\/payment-requests\/([^/]+)\/reject$/)
      if (rejectMatch && method === "POST") {
        const body = await parseBody<{ adminNote?: string }>(request)
        const result = await adminRejectPaymentRequest(rejectMatch[1], body.adminNote)
        return json(result, result.ok ? 200 : 400)
      }

      const paymentMatch = path.match(/^\/v1\/admin\/payment-requests\/([^/]+)$/)
      if (paymentMatch && method === "GET") {
        const req = await getPaymentRequest(paymentMatch[1])
        if (!req) return json({ error: "Payment request not found" }, 404)
        return json({ request: req })
      }

      // Passcodes
      if (path === "/v1/admin/passcodes" && method === "GET") {
        return json(await adminListPasscodes())
      }

      if (path === "/v1/admin/passcodes" && method === "POST") {
        const body = await parseBody<AdminPasscodeCreateRequest>(request)
        const passcode = await adminCreatePasscode(body)
        return json(passcode, 201)
      }

      if (path === "/v1/admin/passcodes/generate" && method === "POST") {
        const body = await parseBody<{ type: "public" | "personal"; weeks?: number; days?: number }>(request)
        if (body.type === "public") {
          return json(await adminGeneratePublicCode(body.weeks ?? 3), 201)
        } else {
          return json(await adminGeneratePersonalCode(body.days ?? 30), 201)
        }
      }

      // Issue/renew a passcode for a confirmed-paying customer
      if (path === "/v1/admin/passcodes/issue" && method === "POST") {
        const body = await parseBody<IssuePasscodeRequest>(request)
        const result = await adminIssuePasscode(body)
        return json(result, 201)
      }

      const passcodeSubMatch = path.match(/^\/v1\/admin\/passcodes\/([^/]+)\/(revoke|reactivate)$/)
      if (passcodeSubMatch && method === "POST") {
        const id = passcodeSubMatch[1]
        if (passcodeSubMatch[2] === "revoke") return json(await adminRevokePasscode(id))
        return json(await adminReactivatePasscode(id))
      }

      const passcodeMatch = path.match(/^\/v1\/admin\/passcodes\/([^/]+)$/)
      if (passcodeMatch) {
        const id = passcodeMatch[1]
        if (method === "PATCH") {
          const body = await parseBody<{ blocked?: boolean }>(request)
          if (body.blocked === true) return json(await adminBlockPasscode(id))
          if (body.blocked === false) return json(await adminUnblockPasscode(id))
          return json({ error: "Invalid patch" }, 400)
        }
        if (method === "DELETE") {
          return json(await adminDeletePasscode(id))
        }
      }

      // Installs
      if (path === "/v1/admin/installs" && method === "GET") {
        return json(await adminListInstalls())
      }

      // Users (installations enriched with passcode + customer + usage)
      if (path === "/v1/admin/users" && method === "GET") {
        return json(await adminListUsers())
      }

      // Account users (desktop signup/signin accounts)
      if (path === "/v1/admin/accounts" && method === "GET") {
        return json(await adminListAccountUsers())
      }

      // Trials
      if (path === "/v1/admin/trials" && method === "GET") {
        return json(await adminListTrials())
      }

      // Customers
      if (path === "/v1/admin/customers" && method === "GET") {
        return json(await adminListCustomers())
      }

      const customerMatch = path.match(/^\/v1\/admin\/customers\/([^/]+)$/)
      if (customerMatch && method === "DELETE") {
        return json(await adminDeleteCustomer(customerMatch[1]))
      }

      const installMatch = path.match(/^\/v1\/admin\/installs\/([^/]+)$/)
      if (installMatch) {
        const id = installMatch[1]
        if (method === "PATCH") {
          const body = await parseBody<{ blocked?: boolean; reason?: string }>(request)
          if (body.blocked === true) return json(await adminBlockInstall(id, body.reason))
          if (body.blocked === false) return json(await adminUnblockInstall(id))
          return json({ error: "Invalid patch" }, 400)
        }
        if (method === "DELETE") {
          return json(await adminDeleteInstall(id))
        }
      }

      return json({ error: "Not found" }, 404)
    }

    // ── Marketing website (root + SPA routes, served from www/) ───────

    const clean = path.replace(/^\/+/, "")
    if (clean !== "" && /\.\w+$/.test(clean)) {
      const asset = new URL("../www/" + clean, import.meta.url).pathname
      if (await Bun.file(asset).exists()) {
        return new Response(Bun.file(asset), {
          headers: { "Content-Type": mimeFor(clean), "Cache-Control": "no-cache" },
        })
      }
      return json({ error: "Not found" }, 404)
    }

    return new Response(Bun.file(WWW_INDEX_PATH), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    })
  },
})

console.log(`iCode Control Server running on port ${server.port} (db: ${backendName()})`)

// ─── Trial expiry scheduler ───────────────────────────────────────────
// Checks every hour for trials expiring within 48h that haven't been alerted
// yet, and fires the outbound notification once per machine. No-op unless
// NOTIFICATION_WEBHOOK_URL is configured.
const TRIAL_ALERT_WINDOW_HOURS = 48

async function checkTrialExpiries(): Promise<void> {
  try {
    const pending = await listPendingTrialAlerts(TRIAL_ALERT_WINDOW_HOURS)
    for (const t of pending) {
      const sent = await sendTrialExpiryNotification({
        machineId: t.machine_id,
        expiresAt: t.expires_at ?? "",
        platform: t.platform,
      })
      if (sent) {
        await markTrialAlerted(t.machine_id, t.passcode_id, t.expires_at ?? "")
      }
    }
  } catch (e) {
    // Scheduler must never crash the server.
  }
}

setInterval(checkTrialExpiries, 60 * 60 * 1000)
// Fire once shortly after boot so an already-due trial gets noticed.
setTimeout(checkTrialExpiries, 5_000)

