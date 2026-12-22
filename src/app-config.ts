import { getDriver, type SqlDriver } from "./db-driver"
import { ensureSchema } from "./db"
import { DEFAULT_PLANS, type Plan, listPlans, savePlans } from "./accounts"

type Json = any

export interface PaymentProviderConfig {
  besoft: {
    enabled: boolean
    apiBaseUrl: string
    apiKey: string
    apiSecret: string
    collectionMethod: string
    disbursementMethod: string
    receivingPhone: string
    timeoutMs: number
  }
  nardopay: {
    enabled: boolean
    apiUrl: string
    apiKey: string
    statusUrl: string
    timeoutMs: number
  }
  webhookSecret: string
}

export interface ModelEntry {
  id: string // provider/model
  label: string
  provider: "opencode" | "nvidia" | "openrouter" | "other"
  enabled: boolean
  requiresApiKey?: boolean
  apiKeyEnv?: string
  apiKey?: string // stored server-side only; never returned
  note?: string
}

export interface ModelPolicy {
  defaultModel: string
  fallbackOrder: string[] // model ids in order
  displayModels: string[] // model ids shown in app
  autoSwitchOnLimit: boolean
}

export interface AppConfig {
  plans: Plan[]
  payment: PaymentProviderConfig
  models: ModelEntry[]
  modelPolicy: ModelPolicy
}

const DEFAULT_PAYMENT: PaymentProviderConfig = {
  besoft: {
    enabled: true,
    apiBaseUrl: process.env.BESOFT_API_BASE_URL ?? "https://payment.besoft.info/api/v1",
    apiKey: process.env.BESOFT_API_KEY ?? "",
    apiSecret: process.env.BESOFT_API_SECRET ?? "",
    collectionMethod: process.env.BESOFT_MOMO_COLLECTION_METHOD ?? "mtn_momo_collection",
    disbursementMethod: process.env.BESOFT_MOMO_DISBURSEMENT_METHOD ?? "mtn_momo_disbursement",
    receivingPhone: process.env.BESOFT_RECEIVING_PHONE ?? "",
    timeoutMs: Number(process.env.BESOFT_TIMEOUT_MS ?? 20000),
  },
  nardopay: {
    enabled: true,
    apiUrl: process.env.NARDOPAY_API_URL ?? "https://mczqwqsvumfsneoknlep.supabase.co/functions/v1/create-payment-link-api",
    apiKey: process.env.NARDOPAY_API_KEY ?? "",
    statusUrl: process.env.NARDOPAY_STATUS_URL ?? "",
    timeoutMs: Number(process.env.NARDOPAY_TIMEOUT_MS ?? 20000),
  },
  webhookSecret: process.env.BILLING_WEBHOOK_SECRET ?? process.env.WEBHOOK_SECRET ?? "",
}

const DEFAULT_MODELS: ModelEntry[] = [
  { id: "opencode/big-pickle", label: "Big Pickle", provider: "opencode", enabled: true },
  { id: "nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", label: "Nemotron 3 Nano Omni", provider: "nvidia", enabled: true, requiresApiKey: true, apiKeyEnv: "NVIDIA_API_KEY", apiKey: process.env.NVIDIA_API_KEY ?? "" },
  { id: "opencode/gpt-5-nano", label: "GPT-5 Nano (free router)", provider: "opencode", enabled: true },
]

const DEFAULT_MODEL_POLICY: ModelPolicy = {
  defaultModel: "opencode/big-pickle",
  fallbackOrder: ["opencode/big-pickle", "nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "opencode/gpt-5-nano"],
  displayModels: ["opencode/big-pickle", "nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "opencode/gpt-5-nano"],
  autoSwitchOnLimit: true,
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

async function getSetting<T>(key: string): Promise<T | null> {
  const d = await db()
  const row = await d.get<{ value: string }>(`SELECT value FROM app_settings WHERE key = ?`, [key])
  if (!row?.value) return null
  try { return JSON.parse(row.value) as T } catch { return null }
}

async function setSetting(key: string, value: unknown): Promise<void> {
  const d = await db()
  const now = new Date().toISOString()
  await d.run(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, JSON.stringify(value), now],
  )
}

function merge<T extends Record<string, any>>(defaults: T, stored: Partial<T> | null): T {
  if (!stored || typeof stored !== "object") return defaults
  const out: any = { ...defaults }
  for (const k of Object.keys(defaults)) {
    const dv = (defaults as any)[k]
    const sv = (stored as any)[k]
    if (dv && typeof dv === "object" && !Array.isArray(dv)) out[k] = merge(dv, sv && typeof sv === "object" ? sv : {})
    else if (sv !== undefined) out[k] = sv
  }
  // preserve unknown keys from stored? no
  return out
}

export async function getPaymentConfig(): Promise<PaymentProviderConfig> {
  const stored = await getSetting<Partial<PaymentProviderConfig>>("payment_config")
  const merged = merge(DEFAULT_PAYMENT, stored)
  // env fallback if stored empty strings (allows Render env to work before admin config)
  merged.besoft.apiBaseUrl = merged.besoft.apiBaseUrl || DEFAULT_PAYMENT.besoft.apiBaseUrl
  merged.besoft.apiKey = merged.besoft.apiKey || DEFAULT_PAYMENT.besoft.apiKey
  merged.besoft.apiSecret = merged.besoft.apiSecret || DEFAULT_PAYMENT.besoft.apiSecret
  merged.besoft.collectionMethod = merged.besoft.collectionMethod || DEFAULT_PAYMENT.besoft.collectionMethod
  merged.besoft.disbursementMethod = merged.besoft.disbursementMethod || DEFAULT_PAYMENT.besoft.disbursementMethod
  merged.besoft.receivingPhone = merged.besoft.receivingPhone || DEFAULT_PAYMENT.besoft.receivingPhone
  merged.besoft.timeoutMs = Number(merged.besoft.timeoutMs) || DEFAULT_PAYMENT.besoft.timeoutMs
  merged.nardopay.apiUrl = merged.nardopay.apiUrl || DEFAULT_PAYMENT.nardopay.apiUrl
  merged.nardopay.apiKey = merged.nardopay.apiKey || DEFAULT_PAYMENT.nardopay.apiKey
  merged.nardopay.statusUrl = merged.nardopay.statusUrl || DEFAULT_PAYMENT.nardopay.statusUrl
  merged.nardopay.timeoutMs = Number(merged.nardopay.timeoutMs) || DEFAULT_PAYMENT.nardopay.timeoutMs
  merged.webhookSecret = merged.webhookSecret || DEFAULT_PAYMENT.webhookSecret
  return merged
}

function maskSecret(v: string): { configured: boolean; preview: string } {
  const s = String(v ?? "").trim()
  if (!s) return { configured: false, preview: "" }
  if (s.length <= 8) return { configured: true, preview: "••••" }
  return { configured: true, preview: `${s.slice(0, 4)}••••${s.slice(-4)}` }
}

export async function getPaymentConfigForAdmin() {
  const c = await getPaymentConfig()
  return {
    besoft: {
      enabled: c.besoft.enabled !== false,
      apiBaseUrl: c.besoft.apiBaseUrl,
      apiKey: maskSecret(c.besoft.apiKey),
      apiSecret: maskSecret(c.besoft.apiSecret),
      collectionMethod: c.besoft.collectionMethod,
      disbursementMethod: c.besoft.disbursementMethod,
      receivingPhone: c.besoft.receivingPhone,
      timeoutMs: c.besoft.timeoutMs,
    },
    nardopay: {
      enabled: c.nardopay.enabled !== false,
      apiUrl: c.nardopay.apiUrl,
      apiKey: maskSecret(c.nardopay.apiKey),
      statusUrl: c.nardopay.statusUrl,
      timeoutMs: c.nardopay.timeoutMs,
    },
    webhookSecret: maskSecret(c.webhookSecret),
  }
}

export async function savePaymentConfig(input: any): Promise<void> {
  const current = await getPaymentConfig()
  const next: PaymentProviderConfig = {
    besoft: {
      enabled: input?.besoft?.enabled ?? current.besoft.enabled,
      apiBaseUrl: String(input?.besoft?.apiBaseUrl ?? current.besoft.apiBaseUrl).trim(),
      apiKey: input?.besoft?.apiKey === undefined || input?.besoft?.apiKey === "__UNCHANGED__" ? current.besoft.apiKey : String(input?.besoft?.apiKey ?? "").trim(),
      apiSecret: input?.besoft?.apiSecret === undefined || input?.besoft?.apiSecret === "__UNCHANGED__" ? current.besoft.apiSecret : String(input?.besoft?.apiSecret ?? "").trim(),
      collectionMethod: String(input?.besoft?.collectionMethod ?? current.besoft.collectionMethod).trim(),
      disbursementMethod: String(input?.besoft?.disbursementMethod ?? current.besoft.disbursementMethod).trim(),
      receivingPhone: String(input?.besoft?.receivingPhone ?? current.besoft.receivingPhone).replace(/\D+/g, ""),
      timeoutMs: Math.max(5000, Math.min(120000, Number(input?.besoft?.timeoutMs ?? current.besoft.timeoutMs) || 20000)),
    },
    nardopay: {
      enabled: input?.nardopay?.enabled ?? current.nardopay.enabled,
      apiUrl: String(input?.nardopay?.apiUrl ?? current.nardopay.apiUrl).trim(),
      apiKey: input?.nardopay?.apiKey === undefined || input?.nardopay?.apiKey === "__UNCHANGED__" ? current.nardopay.apiKey : String(input?.nardopay?.apiKey ?? "").trim(),
      statusUrl: String(input?.nardopay?.statusUrl ?? current.nardopay.statusUrl).trim(),
      timeoutMs: Math.max(5000, Math.min(120000, Number(input?.nardopay?.timeoutMs ?? current.nardopay.timeoutMs) || 20000)),
    },
    webhookSecret: input?.webhookSecret === undefined || input?.webhookSecret === "__UNCHANGED__" ? current.webhookSecret : String(input?.webhookSecret ?? "").trim(),
  }
  await setSetting("payment_config", next)
}

function normalizeModel(m: any): ModelEntry | null {
  if (!m || typeof m !== "object") return null
  const id = String(m.id ?? "").trim()
  if (!id) return null
  return {
    id,
    label: String(m.label ?? id).trim() || id,
    provider: (["opencode", "nvidia", "openrouter", "other"].includes(m.provider) ? m.provider : "other") as ModelEntry["provider"],
    enabled: m.enabled !== false,
    requiresApiKey: !!m.requiresApiKey,
    apiKeyEnv: String(m.apiKeyEnv ?? "").trim() || undefined,
    apiKey: String(m.apiKey ?? "").trim() || undefined,
    note: String(m.note ?? "").trim() || undefined,
  }
}

export async function getModelsConfig(): Promise<{ models: ModelEntry[]; policy: ModelPolicy }> {
  const stored = await getSetting<{ models?: any[]; policy?: Partial<ModelPolicy> }>("models_config")
  let models = Array.isArray(stored?.models) ? stored!.models.map(normalizeModel).filter((m): m is ModelEntry => !!m) : []
  if (!models.length) models = [...DEFAULT_MODELS]
  // merge env keys for known models if missing
  models = models.map((m) => {
    if (m.id.startsWith("nvidia/") && !m.apiKey) return { ...m, apiKey: process.env.NVIDIA_API_KEY ?? "", requiresApiKey: true, apiKeyEnv: m.apiKeyEnv || "NVIDIA_API_KEY" }
    return m
  })
  const p = stored?.policy ?? {}
  const ids = new Set(models.map((m: ModelEntry) => m.id))
  const fallbackOrder = Array.isArray(p.fallbackOrder) ? p.fallbackOrder.filter((id) => typeof id === "string" && ids.has(id)) : DEFAULT_MODEL_POLICY.fallbackOrder.filter((id) => ids.has(id))
  const displayModels = Array.isArray(p.displayModels) ? p.displayModels.filter((id) => typeof id === "string" && ids.has(id)) : DEFAULT_MODEL_POLICY.displayModels.filter((id) => ids.has(id))
  const defaultModel = typeof p.defaultModel === "string" && ids.has(p.defaultModel) ? p.defaultModel : (fallbackOrder[0] ?? models[0]?.id ?? DEFAULT_MODEL_POLICY.defaultModel)
  const policy: ModelPolicy = {
    defaultModel,
    fallbackOrder: fallbackOrder.length ? fallbackOrder : models.filter((m: ModelEntry) => m.enabled).map((m: ModelEntry) => m.id),
    displayModels: displayModels.length ? displayModels : models.filter((m: ModelEntry) => m.enabled).map((m: ModelEntry) => m.id),
    autoSwitchOnLimit: p.autoSwitchOnLimit !== false,
  }
  return { models, policy }
}

export async function saveModelsConfig(input: any): Promise<{ models: ModelEntry[]; policy: ModelPolicy }> {
  const current = await getModelsConfig()
  const modelsIn = Array.isArray(input?.models) ? input.models : current.models
  const models = modelsIn.map((m: any) => {
    const normalized = normalizeModel(m)
    if (!normalized) return null
    const prev = current.models.find((x) => x.id === normalized.id)
    if (normalized.apiKey === "__UNCHANGED__" || normalized.apiKey === undefined) normalized.apiKey = prev?.apiKey ?? ""
    // allow setting by raw key only when explicitly provided and not masked sentinel
    if (m.apiKey === "" || m.apiKey === null) normalized.apiKey = ""
    return normalized
  }).filter((m: ModelEntry | null): m is ModelEntry => !!m)
  if (!models.length) throw new Error("At least one model is required")
  const ids = new Set(models.map((m: ModelEntry) => m.id))
  const policyIn = input?.policy ?? {}
  const policy: ModelPolicy = {
    defaultModel: typeof policyIn.defaultModel === "string" && ids.has(policyIn.defaultModel) ? policyIn.defaultModel : (models[0].id),
    fallbackOrder: Array.isArray(policyIn.fallbackOrder) ? policyIn.fallbackOrder.filter((id: any) => typeof id === "string" && ids.has(id)) : models.filter((m: ModelEntry) => m.enabled).map((m: ModelEntry) => m.id),
    displayModels: Array.isArray(policyIn.displayModels) ? policyIn.displayModels.filter((id: any) => typeof id === "string" && ids.has(id)) : models.filter((m: ModelEntry) => m.enabled).map((m: ModelEntry) => m.id),
    autoSwitchOnLimit: policyIn.autoSwitchOnLimit !== false,
  }
  if (!policy.fallbackOrder.length) policy.fallbackOrder = [policy.defaultModel]
  if (!policy.displayModels.length) policy.displayModels = [policy.defaultModel]
  await setSetting("models_config", { models, policy })
  return { models, policy }
}

export async function getModelsConfigForAdmin() {
  const { models, policy } = await getModelsConfig()
  return {
    models: models.map((m) => ({
      ...m,
      apiKey: maskSecret(m.apiKey ?? ""),
      hasApiKey: !!String(m.apiKey ?? "").trim(),
    })),
    policy,
  }
}

export async function getPublicAppConfig() {
  const plans = await listPlans()
  const payment = await getPaymentConfig()
  const { models, policy } = await getModelsConfig()
  return {
    ok: true,
    plans,
    paymentMethods: {
      momo: payment.besoft.enabled !== false && Boolean(payment.besoft.apiKey && payment.besoft.apiSecret),
      cards: payment.nardopay.enabled !== false && Boolean(payment.nardopay.apiKey),
    },
    models: models
      .filter((m: ModelEntry) => m.enabled)
      .map((m: ModelEntry) => ({ id: m.id, label: m.label, provider: m.provider, requiresApiKey: !!m.requiresApiKey })),
    modelPolicy: policy,
    // For desktop runtime use (no secrets except provider model keys? no - do NOT expose model api keys publicly)
    // Desktop should request /v1/app-config with auth if needed; but keys must not leak. We'll expose only policy + non-secret model metadata.
    updatedAt: new Date().toISOString(),
  }
}

export async function getDesktopRuntimeConfig() {
  // Authenticated desktop config. Still no provider secrets exposed by default.
  // NVIDIA key should be supplied by env/local key file on device per existing policy; server controls model list/fallback only.
  const plans = await listPlans()
  const payment = await getPaymentConfig()
  const { models, policy } = await getModelsConfig()
  return {
    ok: true,
    plans,
    paymentMethods: {
      momo: payment.besoft.enabled !== false && Boolean(payment.besoft.apiKey && payment.besoft.apiSecret),
      cards: payment.nardopay.enabled !== false && Boolean(payment.nardopay.apiKey),
    },
    models: models.filter((m: ModelEntry) => m.enabled).map((m: ModelEntry) => ({ id: m.id, label: m.label, provider: m.provider, requiresApiKey: !!m.requiresApiKey })),
    modelPolicy: policy,
  }
}

export async function getAdminPaymentsSummary() {
  const d = await db()
  const rows = await d.all<any>(`
    SELECT ps.*, u.name as user_name, u.email as user_email, u.phone as user_phone
    FROM payment_sessions ps
    LEFT JOIN users_v2 u ON u.id = ps.user_id
    ORDER BY ps.created_at DESC
    LIMIT 500
  `)
  const succeeded = rows.filter((r: any) => r.status === "SUCCEEDED")
  const paidUsersMap = new Map<string, any>()
  for (const r of succeeded) {
    const prev = paidUsersMap.get(r.user_id)
    const amount = Number(r.amount_rwf || 0)
    if (!prev) {
      paidUsersMap.set(r.user_id, {
        userId: r.user_id,
        name: r.user_name || "",
        email: r.user_email || "",
        phone: r.user_phone || "",
        totalPaidRwf: amount,
        paymentsCount: 1,
        lastPaidAt: r.completed_at || r.updated_at || r.created_at,
        lastPlanId: r.plan_id,
      })
    } else {
      prev.totalPaidRwf += amount
      prev.paymentsCount += 1
      if (String(r.completed_at || r.updated_at || r.created_at) > String(prev.lastPaidAt)) {
        prev.lastPaidAt = r.completed_at || r.updated_at || r.created_at
        prev.lastPlanId = r.plan_id
      }
    }
  }
  const paidUsers = Array.from(paidUsersMap.values()).sort((a, b) => String(b.lastPaidAt).localeCompare(String(a.lastPaidAt)))
  const totalIncomeRwf = succeeded.reduce((sum: number, r: any) => sum + Number(r.amount_rwf || 0), 0)
  return {
    totalIncomeRwf,
    successfulPayments: succeeded.length,
    failedPayments: rows.filter((r: any) => r.status === "FAILED").length,
    pendingPayments: rows.filter((r: any) => r.status === "PENDING" || r.status === "PROCESSING").length,
    paidUsersCount: paidUsers.length,
    paidUsers,
    payments: rows,
  }
}
