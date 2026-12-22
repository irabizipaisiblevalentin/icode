import { randomUUID } from "crypto"
import { getDriver, type SqlDriver } from "./db-driver"
import { ensureSchema } from "./db"
import { getPlan, grantEntitlement, type PublicEntitlement, listPlans } from "./accounts"
import { getPaymentConfig } from "./app-config"

type PaymentStatus = "PENDING" | "PROCESSING" | "SUCCEEDED" | "FAILED" | "CANCELLED"

interface PaymentRow {
  id: string
  user_id: string
  plan_id: string
  method: "none" | "momo" | "nardopay"
  amount_rwf: number
  phone: string | null
  status: PaymentStatus
  provider: string | null
  provider_id: string | null
  checkout_url: string | null
  provider_response: string | null
  error: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

export interface StartPaymentResult {
  ok: boolean
  paymentId?: string
  status?: PaymentStatus
  checkoutUrl?: string | null
  message?: string
  error?: string
  entitlement?: PublicEntitlement | null
}

let _ready: Promise<SqlDriver> | null = null
async function db(): Promise<SqlDriver> {
  if (!_ready) {
    _ready = (async () => {
      const d = getDriver()
      await ensureSchema(d)
      return d
    })()
  }
  return _ready
}

function normalizePhone(value: string): string | null {
  const digits = String(value ?? "").replace(/\D/g, "")
  if (/^07\d{8}$/.test(digits)) return `25${digits}`
  if (/^2507\d{8}$/.test(digits)) return digits
  return null
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function collectProviderId(value: unknown): string | null {
  if (!asObject(value)) return null
  const obj = value as Record<string, unknown>
  for (const key of ["id", "transaction_id", "transactionId", "payment_id", "paymentId", "uuid"]) {
    const v = obj[key]
    if (typeof v === "string" && v.trim()) return v.trim()
    if (typeof v === "number") return String(v)
  }
  for (const value2 of Object.values(obj)) {
    const found = collectProviderId(value2)
    if (found) return found
  }
  return null
}

function detectStatus(value: unknown, httpStatus = 200): PaymentStatus {
  if (httpStatus >= 400 && httpStatus < 500) return "FAILED"
  const statuses: string[] = []
  let completed = false
  const settlement: string[] = []
  const debit: string[] = []
  const credits: string[] = []

  const walk = (node: unknown, parent = "") => {
    const obj = asObject(node)
    if (!obj) return
    for (const key of ["completed_at", "completedAt", "completed_on", "completedOn"]) {
      if (typeof obj[key] === "string" && String(obj[key]).trim()) completed = true
    }
    const norm = (v: unknown) => typeof v === "string" && v.trim() ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : null
    const st = norm(obj.status)
    if (parent === "debit" && st) debit.push(st)
    if (parent === "credits" && st) credits.push(st)
    const ss = norm(obj.settlement_status ?? obj.settlementStatus)
    if (ss) settlement.push(ss)
    for (const key of ["status", "payment_status", "transaction_status", "settlement_status", "event", "type"]) {
      const v = norm(obj[key])
      if (v) statuses.push(v)
    }
    for (const [k, v] of Object.entries(obj)) walk(v, k.toLowerCase())
  }
  walk(value)

  const fail = (s: string) => /fail|declined|rejected|cancel|expired/.test(s)
  const ok = (s: string) => /success|succeed|completed|complete|paid|settled/.test(s)
  const pend = (s: string) => /pending|processing|initiated|submitted|in_progress|awaiting_payment/.test(s)

  // For debit-credit flows: require settlement/credit success, not just acceptance.
  if (settlement.length || credits.length) {
    if (settlement.some(fail) || debit.some(fail) || credits.some(fail)) return "FAILED"
    const settledOk = settlement.some(ok) && (credits.length === 0 || credits.every(ok))
    const creditsOk = credits.length > 0 && credits.every(ok) && (debit.length === 0 || debit.every(ok))
    if (settledOk || creditsOk) return "SUCCEEDED"
    if (settlement.some(pend) || debit.some(pend) || credits.some(pend)) return "PROCESSING"
    return "PROCESSING"
  }

  if (completed || statuses.some(ok)) return "SUCCEEDED"
  if (statuses.some(fail)) return "FAILED"
  if (statuses.some(pend)) return "PROCESSING"
  return httpStatus >= 200 && httpStatus < 300 ? "PROCESSING" : "PENDING"
}

async function getPayment(id: string, userId?: string): Promise<PaymentRow | null> {
  const d = await db()
  if (userId) {
    return d.get<PaymentRow>(`SELECT * FROM payment_sessions WHERE id = ? AND user_id = ?`, [id, userId])
  }
  return d.get<PaymentRow>(`SELECT * FROM payment_sessions WHERE id = ?`, [id])
}

async function findPaymentByProviderId(providerId: string): Promise<PaymentRow | null> {
  return (await db()).get<PaymentRow>(`SELECT * FROM payment_sessions WHERE provider_id = ? ORDER BY created_at DESC LIMIT 1`, [providerId])
}

async function updatePayment(
  id: string,
  patch: Partial<Pick<PaymentRow, "status" | "provider" | "provider_id" | "checkout_url" | "provider_response" | "error" | "completed_at">>,
): Promise<PaymentRow | null> {
  const fields: string[] = []
  const values: string[] = []
  for (const [key, value] of Object.entries(patch)) {
    fields.push(`${key} = ?`)
    values.push(value === null || value === undefined ? "" : String(value))
  }
  fields.push("updated_at = ?")
  values.push(new Date().toISOString())
  values.push(id)
  await (await db()).run(`UPDATE payment_sessions SET ${fields.join(", ")} WHERE id = ?`, values)
  return getPayment(id)
}

async function activate(session: PaymentRow): Promise<PublicEntitlement | null> {
  if (session.status !== "SUCCEEDED") return null
  const entitlement = await grantEntitlement(session.user_id, session.plan_id, "payment", session.id)
  return entitlement
}

async function fetchJson(url: string, init: RequestInit, timeoutMs = 20_000): Promise<{ http: number; json: unknown; raw: string }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const raw = await response.text()
  let json: unknown = null
  try {
    json = JSON.parse(raw)
  } catch {
    json = { raw }
  }
  return { http: response.status, json, raw }
}

function getErrorMessage(json: unknown): string | null {
  const obj = asObject(json)
  if (!obj) return null
  for (const key of ["message", "error", "detail", "description"]) {
    const value = obj[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return null
}

function providerFailureReason(value: unknown): string | null {
  const ignored = new Set([
    "transaction retrieved", "transaction status retrieved", "debit-credit transaction processed",
    "success", "failed", "pending", "processing", "completed",
  ])
  const found: string[] = []
  const walk = (node: unknown) => {
    const obj = asObject(node)
    if (!obj) return
    for (const key of ["message", "error", "detail", "description", "reason", "response_code"]) {
      const raw = obj[key]
      const text = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : ""
      const lower = text.toLowerCase()
      if (text && text.length < 300 && !ignored.has(lower) && !lower.startsWith("icode ") && !found.includes(text)) found.push(text)
    }
    for (const child of Object.values(obj)) walk(child)
  }
  walk(value)
  return found[0] ?? null
}

export async function startPayment(
  userId: string,
  input: { plan: string; method: "none" | "momo" | "nardopay"; phone?: string },
): Promise<StartPaymentResult> {
  const plan = await getPlan(input.plan)
  if (!plan || plan.active === false) return { ok: false, error: "Choose one of the available plans." }

  const id = randomUUID()
  const now = new Date().toISOString()
  let phone: string | null = null
  if (input.method === "momo") {
    phone = normalizePhone(input.phone ?? "")
    if (!phone) return { ok: false, error: "Enter a valid Rwanda MTN MoMo number, e.g. 078XXXXXXX." }
  }

  await (await db()).run(
    `INSERT INTO payment_sessions
      (id, user_id, plan_id, method, amount_rwf, phone, status, provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
    [id, userId, plan.id, input.method, plan.amountRwf, phone, input.method, now, now],
  )

  if (input.method === "none") {
    if (plan.amountRwf !== 0) return { ok: false, error: "This plan requires payment." }
    await updatePayment(id, { status: "SUCCEEDED", completed_at: new Date().toISOString() })
    const entitlement = await activate((await getPayment(id))!)
    return {
      ok: true,
      paymentId: id,
      status: "SUCCEEDED",
      message: "Your free trial is active.",
      entitlement,
    }
  }

  if (input.method === "momo") {
    const payCfg = await getPaymentConfig()
    const apiBase = (payCfg.besoft.apiBaseUrl || "https://payment.besoft.info/api/v1").replace(/\/$/, "")
    const apiKey = payCfg.besoft.apiKey
    const apiSecret = payCfg.besoft.apiSecret
    if (!payCfg.besoft.enabled || !apiKey || !apiSecret) {
      await updatePayment(id, { status: "FAILED", error: "MoMo is not configured", completed_at: new Date().toISOString() })
      return { ok: false, error: "MoMo payments are not configured on the server yet." }
    }
    const collectionMethod = payCfg.besoft.collectionMethod || "mtn_momo_collection"
    const disbursementMethod = payCfg.besoft.disbursementMethod || "mtn_momo_disbursement"
    const receivingPhone = (payCfg.besoft.receivingPhone || "").replace(/\D+/g, "")
    const reference = `icode-${id}`

    // If a receiving MoMo number is configured, use BeSoft debit-credit so the
    // collected amount is credited to that merchant MoMo number.
    const payload = receivingPhone
      ? {
          idempotency_key: reference,
          debit: {
            amount: plan.amountRwf,
            currency: "RWF",
            payment_method: collectionMethod,
            payer_identifier: phone,
            description: `iCode ${plan.name}`,
            idempotency_key: reference + "-debit",
            country: "RW",
          },
          credits: [
            {
              amount: plan.amountRwf,
              currency: "RWF",
              payment_method: disbursementMethod,
              payee_identifier: receivingPhone,
              description: `iCode ${plan.name} settlement`,
              idempotency_key: reference + "-credit",
              country: "RW",
            },
          ],
        }
      : {
          amount: plan.amountRwf,
          currency: "RWF",
          payment_method: collectionMethod,
          payer_identifier: phone,
          description: `iCode ${plan.name}`,
          idempotency_key: reference,
          country: "RW",
        }

    const endpoint = receivingPhone ? `${apiBase}/public/payments/debit-credit` : `${apiBase}/public/payments/debit`
    try {
      const result = await fetchJson(endpoint, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-api-key": apiKey,
          "x-api-secret": apiSecret,
        },
        body: JSON.stringify(payload),
      }, payCfg.besoft.timeoutMs)
      const status = detectStatus(result.json, result.http)
      const providerId = collectProviderId(result.json)
      await updatePayment(id, {
        status,
        provider: "besoft-momo",
        provider_id: providerId,
        provider_response: result.raw.slice(0, 8000),
        error: status === "FAILED" ? getErrorMessage(result.json) : null,
        completed_at: status === "SUCCEEDED" || status === "FAILED" ? new Date().toISOString() : null,
      })
      const session = (await getPayment(id))!
      const entitlement = await activate(session)
      if (session.status === "FAILED" || session.status === "CANCELLED") {
        return {
          ok: false,
          paymentId: id,
          status: session.status,
          error: `MoMo payment was not accepted. ${session.error || "Check the number and try again."}`,
        }
      }
      return {
        ok: true,
        paymentId: id,
        status: session.status,
        message:
          session.status === "SUCCEEDED"
            ? "MoMo payment confirmed. iCode is activated."
            : "Check your phone and confirm the MoMo PIN to activate iCode.",
        entitlement,
      }
    } catch (e) {
      await updatePayment(id, { status: "PENDING", error: e instanceof Error ? e.message : "Network error" })
      return { ok: true, paymentId: id, status: "PENDING", message: "Payment request may have been sent. Checking status…" }
    }
  }

  const payCfg = await getPaymentConfig()
  const apiUrl = payCfg.nardopay.apiUrl
  const apiKey = payCfg.nardopay.apiKey
  if (!payCfg.nardopay.enabled || !apiKey) {
    await updatePayment(id, { status: "FAILED", error: "NardoPay is not configured", completed_at: new Date().toISOString() })
    return { ok: false, error: "NardoPay payments are not configured on the server yet." }
  }
  try {
    const result = await fetchJson(apiUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        link_type: "payment",
        product_name: `iCode ${plan.name} (${id})`,
        amount: plan.amountRwf,
        reference: id,
        external_id: id,
      }),
    }, payCfg.nardopay.timeoutMs)
    const obj = asObject(result.json)
    const data = asObject(obj?.data)
    const checkoutUrl =
      (typeof obj?.url === "string" && obj.url) ||
      (typeof obj?.payment_url === "string" && obj.payment_url) ||
      (typeof obj?.checkout_url === "string" && obj.checkout_url) ||
      (typeof data?.url === "string" && data.url) ||
      null
    if (result.http < 200 || result.http >= 300 || !checkoutUrl) {
      await updatePayment(id, {
        status: "FAILED",
        provider: "nardopay",
        provider_response: result.raw.slice(0, 8000),
        error: getErrorMessage(result.json) ?? "NardoPay did not return a checkout link",
        completed_at: new Date().toISOString(),
      })
      return { ok: false, error: "Could not open NardoPay checkout. Please try again." }
    }
    await updatePayment(id, {
      status: "PROCESSING",
      provider: "nardopay",
      provider_id: collectProviderId(result.json) ?? id,
      checkout_url: checkoutUrl,
      provider_response: result.raw.slice(0, 8000),
    })
    return {
      ok: true,
      paymentId: id,
      status: "PROCESSING",
      checkoutUrl,
      message: "Complete the payment in NardoPay. iCode activates automatically when payment is confirmed.",
    }
  } catch (e) {
    await updatePayment(id, { status: "FAILED", error: e instanceof Error ? e.message : "Network error" })
    return { ok: false, error: "Could not reach NardoPay. Please try again." }
  }
}

export async function paymentStatus(userId: string, paymentId: string): Promise<StartPaymentResult> {
  const session = await getPayment(paymentId, userId)
  if (!session) return { ok: false, error: "Payment not found." }
  if (session.status === "SUCCEEDED" || session.status === "FAILED" || session.status === "CANCELLED") {
    return {
      ok: true,
      paymentId: session.id,
      status: session.status,
      message:
        session.status === "SUCCEEDED"
          ? "Payment confirmed. iCode is active."
          : session.error ?? "Payment was not completed.",
      entitlement: await activate(session),
    }
  }

  if (session.method === "momo" && session.provider_id) {
    const payCfg = await getPaymentConfig()
    const apiBase = (payCfg.besoft.apiBaseUrl || "https://payment.besoft.info/api/v1").replace(/\/$/, "")
    const apiKey = payCfg.besoft.apiKey
    const apiSecret = payCfg.besoft.apiSecret
    if (payCfg.besoft.enabled && apiKey && apiSecret) {
      try {
        const headers = {
          accept: "application/json",
          "x-api-key": apiKey,
          "x-api-secret": apiSecret,
        }
        const [details, statusResult] = await Promise.all([
          fetchJson(`${apiBase}/public/payments/${encodeURIComponent(session.provider_id)}`, { headers }, payCfg.besoft.timeoutMs),
          fetchJson(`${apiBase}/public/payments/${encodeURIComponent(session.provider_id)}/status`, { headers }, payCfg.besoft.timeoutMs),
        ])
        const status = detectStatus(details.json, details.http) === "SUCCEEDED" || detectStatus(statusResult.json, statusResult.http) === "SUCCEEDED"
          ? "SUCCEEDED"
          : detectStatus(details.json, details.http) === "FAILED" || detectStatus(statusResult.json, statusResult.http) === "FAILED"
            ? "FAILED"
            : "PROCESSING"
        if (status !== session.status) {
          await updatePayment(session.id, {
            status,
            provider_response: JSON.stringify({ details: details.json, status: statusResult.json }).slice(0, 8000),
            error: status === "FAILED"
              ? providerFailureReason(statusResult.json) ?? providerFailureReason(details.json) ?? "MoMo payment was not completed."
              : null,
            completed_at: status === "SUCCEEDED" || status === "FAILED" ? new Date().toISOString() : null,
          })
        }
      } catch {
        // Keep the previous status; the app will poll again.
      }
    }
  }

  if (session.method === "nardopay") {
    const payCfg = await getPaymentConfig()
    const statusUrl = payCfg.nardopay.statusUrl
    if (statusUrl) {
    const url = statusUrl.replace("{id}", encodeURIComponent(session.provider_id ?? session.id))
    try {
      const result = await fetchJson(url, {
        headers: { authorization: `Bearer ${payCfg.nardopay.apiKey ?? ""}`, accept: "application/json" },
      }, payCfg.nardopay.timeoutMs)
      const status = detectStatus(result.json, result.http)
      if (status === "SUCCEEDED" || status === "FAILED") {
        await updatePayment(session.id, {
          status,
          provider_response: result.raw.slice(0, 8000),
          completed_at: new Date().toISOString(),
        })
      }
    } catch {
      // Webhook may be the only confirmation channel for NardoPay.
    }
    }
  }

  const fresh = (await getPayment(session.id))!
  return {
    ok: true,
    paymentId: fresh.id,
    status: fresh.status,
    message:
      fresh.status === "SUCCEEDED"
        ? "Payment confirmed. iCode is active."
        : fresh.status === "FAILED"
          ? fresh.error ?? "Payment was not completed."
          : "Waiting for payment confirmation…",
    entitlement: await activate(fresh),
  }
}

function webhookTokenValid(request: Request): boolean {
  const secret = process.env.BILLING_WEBHOOK_SECRET ?? process.env.WEBHOOK_SECRET
  if (!secret) return false
  return request.headers.get("x-webhook-token") === secret
}

export async function paymentDebug(userId: string, paymentId: string) {
  const session = await getPayment(paymentId, userId)
  if (!session) return { ok: false, error: "Payment not found." }

  const detailKeys = new Set([
    "status", "payment_status", "transaction_status", "settlement_status", "state",
    "code", "message", "error", "description", "reason", "result", "response_code",
  ])
  const found: string[] = []
  const seen = new Set<string>()
  const walk = (node: unknown) => {
    const obj = asObject(node)
    if (!obj) return
    for (const [key, value] of Object.entries(obj)) {
      if (detailKeys.has(key.toLowerCase())) {
        const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : ""
        if (text && text.length < 300 && !seen.has(text)) {
          seen.add(text)
          found.push(`${key}: ${text}`)
        }
      }
      walk(value)
    }
    if (Array.isArray(node)) node.forEach(walk)
  }
  try {
    walk(JSON.parse(session.provider_response || "{}"))
  } catch {
    // ignore malformed provider responses
  }
  return {
    ok: true,
    paymentId: session.id,
    status: session.status,
    provider: session.provider,
    storedError: session.error,
    providerDetail: found.slice(0, 30),
  }
}

export async function handleBillingWebhook(kind: "momo" | "nardopay", request: Request, payload: unknown): Promise<{ ok: boolean; error?: string }> {
  if (!webhookTokenValid(request)) return { ok: false, error: "Invalid webhook token." }
  const session = await findSessionFromPayloadAsync(payload)
  if (!session) return { ok: false, error: "Payment session not found." }

  const status = detectStatus(payload)
  if (status === "SUCCEEDED" || status === "FAILED") {
    await updatePayment(session.id, {
      status,
      provider: kind === "momo" ? "besoft-momo" : "nardopay",
      provider_response: JSON.stringify(payload).slice(0, 8000),
      completed_at: new Date().toISOString(),
    })
    if (status === "SUCCEEDED") await activate((await getPayment(session.id))!)
  }
  return { ok: true }
}

async function findSessionFromPayloadAsync(payload: unknown): Promise<PaymentRow | null> {
  const obj = asObject(payload)
  if (!obj) return null
  const candidates: string[] = []
  const keys = ["payment_id", "paymentId", "reference", "external_id", "transaction_id", "id", "product_name", "order_id"]
  const collect = (node: Record<string, unknown>) => {
    for (const key of keys) {
      const value = node[key]
      if (typeof value === "string" && value.trim()) candidates.push(value.trim())
      if (typeof value === "number") candidates.push(String(value))
    }
  }
  collect(obj)
  for (const key of ["data", "metadata", "event", "payment", "transaction"]) {
    const nested = asObject(obj[key])
    if (nested) collect(nested)
  }
  const providerId = collectProviderId(payload)
  if (providerId) candidates.push(providerId)

  for (const candidate of candidates) {
    const direct = await getPayment(candidate)
    if (direct) return direct
    const byProvider = await findPaymentByProviderId(candidate)
    if (byProvider) return byProvider
    const match = await (await db()).get<PaymentRow>(
      `SELECT * FROM payment_sessions WHERE checkout_url LIKE ? OR provider_response LIKE ? ORDER BY created_at DESC LIMIT 1`,
      [`%${candidate}%`, `%${candidate}%`],
    )
    if (match) return match
  }
  return null
}

export async function listBillingPayments(): Promise<PaymentRow[]> {
  return (await db()).all<PaymentRow>(`SELECT * FROM payment_sessions ORDER BY created_at DESC LIMIT 200`)
}
