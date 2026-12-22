import { getModelsConfig } from "./app-config"

export interface CatalogModel { id: string; label: string; provider: "opencode" | "nvidia" | "openrouter" | "other"; source: string }

async function fetchJson(url: string, headers: Record<string,string> = {}, timeoutMs = 15000): Promise<any> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  try { return JSON.parse(text) } catch { return null }
}

function norm(id: string, label?: string, provider?: CatalogModel["provider"]): CatalogModel | null {
  const clean = String(id || "").trim()
  if (!clean) return null
  const p = provider || (clean.startsWith("nvidia/") ? "nvidia" : clean.startsWith("openrouter/") ? "openrouter" : clean.startsWith("opencode/") ? "opencode" : "other")
  return { id: clean, label: String(label || clean).trim() || clean, provider: p, source: p }
}

export async function getModelCatalog(): Promise<{ ok: boolean; models: CatalogModel[]; errors: string[] }> {
  const out: CatalogModel[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  const add = (m: CatalogModel | null) => { if (!m || seen.has(m.id)) return; seen.add(m.id); out.push(m) }

  // Existing configured models first
  try {
    const cfg = await getModelsConfig()
    for (const m of cfg.models) add(norm(m.id, m.label, m.provider))
  } catch {}

  // OpenCode public models (models.dev)
  try {
    const data = await fetchJson("https://models.dev/api.json")
    if (data && typeof data === "object") {
      const op = (data as any).opencode
      const models = op?.models
      if (models && typeof models === "object") {
        for (const [k, v] of Object.entries(models as any)) {
          const rawId = String((v as any)?.id || k)
          const name = String((v as any)?.name || rawId)
          const id = rawId.includes("/") ? rawId : `opencode/${rawId}`
          add(norm(id, name, "opencode"))
        }
      }
    }
  } catch (e: any) { errors.push(`opencode catalog: ${e?.message || "failed"}`) }

  // OpenRouter public models
  try {
    const data = await fetchJson("https://openrouter.ai/api/v1/models")
    const list = Array.isArray(data?.data) ? data.data : []
    for (const m of list) {
      const id = String(m?.id || "")
      if (!id) continue
      add(norm(id.startsWith("openrouter/") ? id : `openrouter/${id}`, String(m?.name || id), "openrouter"))
    }
  } catch (e: any) { errors.push(`openrouter catalog: ${e?.message || "failed"}`) }

  // NVIDIA models (models.dev has nvidia too; also try NIM API if key configured)
  try {
    const data = await fetchJson("https://models.dev/api.json")
    const nv = (data as any)?.nvidia?.models
    if (nv && typeof nv === "object") {
      for (const [k, v] of Object.entries(nv as any)) {
        const rawId = String((v as any)?.id || k)
        const name = String((v as any)?.name || rawId)
        const id = rawId.includes("/") ? rawId : `nvidia/${rawId}`
        add(norm(id, name, "nvidia"))
      }
    }
  } catch {}

  try {
    const mcfg = await getModelsConfig()
    const nvidiaKey = (mcfg.models.find((m) => m.provider === "nvidia" && m.apiKey)?.apiKey) || process.env.NVIDIA_API_KEY || ""
    if (nvidiaKey) {
      const data = await fetchJson("https://integrate.api.nvidia.com/v1/models", { authorization: `Bearer ${nvidiaKey}` })
      const list = Array.isArray(data?.data) ? data.data : []
      for (const m of list) {
        const id = String(m?.id || "")
        if (!id) continue
        add(norm(id.startsWith("nvidia/") ? id : `nvidia/${id}`, String(m?.id || id), "nvidia"))
      }
    }
  } catch (e: any) { errors.push(`nvidia catalog: ${e?.message || "failed"}`) }

  // Ensure common defaults exist
  add(norm("opencode/big-pickle", "Big Pickle", "opencode"))
  add(norm("nvidia/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "Nemotron 3 Nano Omni 30B A3B Reasoning", "nvidia"))
  add(norm("opencode/gpt-5-nano", "GPT-5 Nano", "opencode"))

  out.sort((a, b) => (a.provider + " " + a.label).localeCompare(b.provider + " " + b.label))
  return { ok: true, models: out, errors }
}
