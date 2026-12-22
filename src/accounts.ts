import { createHash, randomBytes, randomUUID } from "crypto"
import { getDriver, type SqlDriver } from "./db-driver"
import { ensureSchema } from "./db"

export interface Plan {
  id: string
  name: string
  amountRwf: number
  durationDays: number
  description: string
  active?: boolean
}

export const DEFAULT_PLANS: Plan[] = [
  {
    id: "trial_3w",
    name: "Free trial",
    amountRwf: 0,
    durationDays: 21,
    description: "3 weeks free on your iCode account",
    active: true,
  },
  {
    id: "week_500",
    name: "Weekly",
    amountRwf: 500,
    durationDays: 7,
    description: "500 RWF per week",
    active: true,
  },
  {
    id: "month_2000",
    name: "Monthly",
    amountRwf: 2000,
    durationDays: 30,
    description: "2000 RWF per month",
    active: true,
  },
]

export let PLANS: Plan[] = [...DEFAULT_PLANS]

function normalizePlan(row: any): Plan | null {
  if (!row || typeof row !== "object") return null
  const id = String(row.id ?? "").trim()
  const name = String(row.name ?? "").trim()
  const amountRwf = Number(row.amountRwf ?? row.amount_rwf ?? 0)
  const durationDays = Number(row.durationDays ?? row.duration_days ?? 0)
  const description = String(row.description ?? "").trim()
  const active = row.active === undefined ? true : Boolean(row.active)
  if (!id || !name || !Number.isFinite(amountRwf) || amountRwf < 0 || !Number.isFinite(durationDays) || durationDays <= 0) return null
  return { id, name, amountRwf: Math.round(amountRwf), durationDays: Math.round(durationDays), description, active }
}

export async function listPlans(opts?: { includeInactive?: boolean }): Promise<Plan[]> {
  const d = await db()
  const rows = await d.all<any>(`SELECT value FROM app_settings WHERE key = 'plans' LIMIT 1`)
  const raw = rows[0]?.value
  let plans = [...DEFAULT_PLANS]
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        const cleaned = parsed.map(normalizePlan).filter((p): p is Plan => !!p)
        if (cleaned.length) plans = cleaned
      }
    } catch {}
  }
  PLANS = plans
  return opts?.includeInactive ? plans : plans.filter((p) => p.active !== false)
}

export async function getPlan(id: string): Promise<Plan | null> {
  const plans = await listPlans({ includeInactive: true })
  return plans.find((p) => p.id === id) ?? null
}

export async function savePlans(plans: Plan[]): Promise<Plan[]> {
  const cleaned = plans.map(normalizePlan).filter((p): p is Plan => !!p)
  if (!cleaned.length) throw new Error("At least one plan is required")
  const d = await db()
  const now = new Date().toISOString()
  await d.run(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('plans', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [JSON.stringify(cleaned), now],
  )
  PLANS = cleaned
  return cleaned
}

interface UserRow {
  id: string
  name: string
  username: string | null
  email: string
  phone: string
  password_hash: string
  blocked: number
  created_at: string
}

interface SessionRow {
  token_hash: string
  user_id: string
  created_at: string
  expires_at: string
  revoked: number
}

interface EntitlementRow {
  id: string
  user_id: string
  plan_id: string
  status: "active" | "expired" | "revoked"
  source: string
  payment_session_id: string | null
  starts_at: string
  expires_at: string
  updated_at: string
}

export interface PublicUser {
  id: string
  name: string
  username: string | null
  email: string
  phone: string
}

export interface PublicEntitlement {
  plan: Plan
  status: EntitlementRow["status"]
  active: boolean
  expiresAt: string
  daysLeft: number
  isTrial: boolean
  isPaid: boolean
  accessTier: "trial" | "paid" | "none"
  canUseModelFallback: boolean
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

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

function newToken(): string {
  return randomBytes(32).toString("hex")
}

function daysLeft(expiresAt: string): number {
  const ms = new Date(expiresAt).getTime() - Date.now()
  if (Number.isNaN(ms)) return 0
  return Math.max(0, Math.ceil(ms / 86_400_000))
}

function entitlementPolicy(active: boolean, plan: Plan | null) {
  const isTrial = active && !!plan && plan.amountRwf === 0
  const isPaid = active && !!plan && plan.amountRwf > 0
  return {
    isTrial,
    isPaid,
    accessTier: (isTrial ? "trial" : isPaid ? "paid" : "none") as "trial" | "paid" | "none",
    canUseModelFallback: isPaid,
  }
}

function publicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    email: row.email,
    phone: row.phone,
  }
}

function isoPlusDays(days: number, from = new Date()): string {
  return new Date(from.getTime() + days * 86_400_000).toISOString()
}

async function findUserById(id: string): Promise<UserRow | null> {
  return (await db()).get<UserRow>(`SELECT * FROM users_v2 WHERE id = ?`, [id])
}

async function findUserByEmailOrUsername(value: string): Promise<UserRow | null> {
  const normalized = value.trim().toLowerCase()
  const d = await db()
  return (
    (await d.get<UserRow>(`SELECT * FROM users_v2 WHERE lower(email) = ?`, [normalized])) ??
    (await d.get<UserRow>(`SELECT * FROM users_v2 WHERE lower(username) = ?`, [normalized]))
  )
}

async function createSession(userId: string): Promise<string> {
  const token = newToken()
  const now = new Date()
  const expires = new Date(now.getTime() + 30 * 86_400_000).toISOString()
  await (await db()).run(
    `INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, revoked) VALUES (?, ?, ?, ?, 0)`,
    [hashToken(token), userId, now.toISOString(), expires],
  )
  return token
}

export async function registerDevice(
  userId: string,
  device: { machine_id?: string; hardware_id?: string; platform?: string; arch?: string; version?: string },
): Promise<void> {
  if (!device.machine_id) return
  const now = new Date().toISOString()
  const d = await db()
  await d.run(
    `INSERT INTO account_devices (user_id, machine_id, hardware_id, platform, arch, version, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, machine_id) DO UPDATE SET
       hardware_id = excluded.hardware_id,
       platform = excluded.platform,
       arch = excluded.arch,
       version = excluded.version,
       last_seen_at = excluded.last_seen_at`,
    [
      userId,
      device.machine_id,
      device.hardware_id ?? null,
      device.platform ?? null,
      device.arch ?? null,
      device.version ?? null,
      now,
      now,
    ],
  )
}

export async function getEntitlementForUser(userId: string): Promise<PublicEntitlement | null> {
  const d = await db()
  let row = await d.get<EntitlementRow>(`SELECT * FROM entitlements WHERE user_id = ?`, [userId])
  if (!row) {
    // New accounts start with an inactive trial placeholder. The user chooses
    // the free trial or a paid plan from inside the desktop app.
    const nowIso = new Date().toISOString()
    await d.run(
      `INSERT INTO entitlements (id, user_id, plan_id, status, source, payment_session_id, starts_at, expires_at, updated_at)
       VALUES (?, ?, 'trial_3w', 'expired', 'signup', NULL, ?, ?, ?)`,
      [randomUUID(), userId, nowIso, nowIso, nowIso],
    )
    row = await d.get<EntitlementRow>(`SELECT * FROM entitlements WHERE user_id = ?`, [userId])
  }
  if (!row) return null

  const plan = await getPlan(row.plan_id)
  if (!plan) return null
  const active = row.status === "active" && new Date(row.expires_at).getTime() > Date.now()
  if (row.status === "active" && !active) {
    await d.run(`UPDATE entitlements SET status = 'expired', updated_at = ? WHERE id = ?`, [new Date().toISOString(), row.id])
    row.status = "expired"
  }
  return {
    plan,
    status: row.status,
    active,
    expiresAt: row.expires_at,
    daysLeft: daysLeft(row.expires_at),
    ...entitlementPolicy(active, plan),
  }
}

export async function grantEntitlement(
  userId: string,
  planId: string,
  source: "signup" | "payment" | "admin",
  paymentSessionId?: string,
): Promise<PublicEntitlement> {
  const plan = await getPlan(planId)
  if (!plan) throw new Error("Unknown plan")

  const d = await db()
  const existing = await d.get<EntitlementRow>(`SELECT * FROM entitlements WHERE user_id = ?`, [userId])
  const now = Date.now()
  const base = existing && new Date(existing.expires_at).getTime() > now ? new Date(existing.expires_at) : new Date(now)
  const expiresAt = isoPlusDays(plan.durationDays, base)
  const nowIso = new Date(now).toISOString()

  if (existing) {
    await d.run(
      `UPDATE entitlements SET plan_id = ?, status = 'active', source = ?, payment_session_id = ?, starts_at = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
      [plan.id, source, paymentSessionId ?? null, nowIso, expiresAt, nowIso, existing.id],
    )
  } else {
    await d.run(
      `INSERT INTO entitlements (id, user_id, plan_id, status, source, payment_session_id, starts_at, expires_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      [randomUUID(), userId, plan.id, source, paymentSessionId ?? null, nowIso, expiresAt, nowIso],
    )
  }
  return (await getEntitlementForUser(userId))!
}

export interface AuthResult {
  ok: boolean
  token?: string
  user?: PublicUser
  entitlement?: PublicEntitlement
  error?: string
}

export async function signup(input: {
  name: string
  username?: string
  email: string
  phone: string
  password: string
  machine_id?: string
  hardware_id?: string
  platform?: string
  arch?: string
  version?: string
}): Promise<AuthResult> {
  const name = String(input.name ?? "").trim()
  const username = input.username ? String(input.username).trim().replace(/^@/, "") : null
  const email = String(input.email ?? "").trim().toLowerCase()
  const phone = String(input.phone ?? "").trim()
  const password = String(input.password ?? "")

  if (name.length < 2 || name.length > 120) return { ok: false, error: "Enter your full name." }
  if (email.length > 190 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Enter a valid email address." }
  if (phone.replace(/\D/g, "").length < 9) return { ok: false, error: "Enter a valid phone number." }
  if (password.length < 8) return { ok: false, error: "Password must be at least 8 characters." }
  if (username && !/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    return { ok: false, error: "Username must be 3–32 letters, numbers, dots, dashes or underscores." }
  }

  const d = await db()
  if (await d.get<{ id: string }>(`SELECT id FROM users_v2 WHERE lower(email) = ?`, [email])) {
    return { ok: false, error: "An account with that email already exists. Sign in instead." }
  }
  if (username && (await d.get<{ id: string }>(`SELECT id FROM users_v2 WHERE lower(username) = ?`, [username.toLowerCase()]))) {
    return { ok: false, error: "That username is already taken." }
  }

  const id = randomUUID()
  const passwordHash = await Bun.password.hash(password)
  try {
    await d.run(
      `INSERT INTO users_v2 (id, name, username, email, phone, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, name, username, email, phone, passwordHash, new Date().toISOString()],
    )
  } catch (e) {
    return { ok: false, error: "Could not create that account. The email or username may already be in use." }
  }

  await registerDevice(id, input)
  const token = await createSession(id)
  const user = await findUserById(id)
  return {
    ok: true,
    token,
    user: publicUser(user!),
    entitlement: (await getEntitlementForUser(id))!,
  }
}

export async function login(input: {
  emailOrUsername: string
  password: string
  machine_id?: string
  hardware_id?: string
  platform?: string
  arch?: string
  version?: string
}): Promise<AuthResult> {
  const identifier = String(input.emailOrUsername ?? "").trim()
  const password = String(input.password ?? "")
  if (!identifier || !password) return { ok: false, error: "Enter your email/username and password." }

  const user = await findUserByEmailOrUsername(identifier)
  if (!user || user.blocked) return { ok: false, error: "Email/username or password is incorrect." }
  if (!(await Bun.password.verify(password, user.password_hash))) {
    return { ok: false, error: "Email/username or password is incorrect." }
  }

  await registerDevice(user.id, input)
  const token = await createSession(user.id)
  return {
    ok: true,
    token,
    user: publicUser(user),
    entitlement: (await getEntitlementForUser(user.id))!,
  }
}

export async function userFromToken(token: string | null): Promise<UserRow | null> {
  if (!token) return null
  const d = await db()
  const session = await d.get<SessionRow>(`SELECT * FROM auth_sessions WHERE token_hash = ?`, [hashToken(token)])
  if (!session || session.revoked || new Date(session.expires_at).getTime() < Date.now()) return null
  return findUserById(session.user_id)
}

export async function logout(token: string | null): Promise<{ ok: boolean }> {
  if (!token) return { ok: true }
  await (await db()).run(`UPDATE auth_sessions SET revoked = 1 WHERE token_hash = ?`, [hashToken(token)])
  return { ok: true }
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") ?? ""
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() ?? null
}

export { publicUser as toPublicUser }

export async function authState(request: Request): Promise<{ user: UserRow; entitlement: PublicEntitlement } | null> {
  const user = await userFromToken(bearerToken(request))
  if (!user || user.blocked) return null
  const entitlement = await getEntitlementForUser(user.id)
  if (!entitlement) return null
  return { user, entitlement }
}
