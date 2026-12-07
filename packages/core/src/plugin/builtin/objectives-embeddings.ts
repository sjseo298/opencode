// Enabled by default via local llamacpp Smart Proxy (http://127.0.0.1:29999/v1/embeddings,
// backed by its isolated CPU-only embedding sidecar) with automatic fallback to LM Studio
// (http://127.0.0.1:1234) or any OpenAI-compatible embeddings endpoint.
// Opt-out via OPENCODE_OBJECTIVES_EMBEDDINGS=false (or explicit opts.enabled = false).
// Falls back seamlessly to the default lexical scorer if no embeddings endpoint is reachable.

import type { Finding, FindingScorer } from "./objectives-model.js"
import { getObjectivesConfig, setFindingScorer } from "./objectives-model.js"

export interface LmStudioEmbeddingsConfig {
  baseUrl?: string
  model?: string
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 2500

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/v1\/?$/i, "").replace(/\/+$/, "")
}

/**
 * Resolves the primary local embeddings origin, prioritizing llamacpp's Smart Proxy
 * (`:29999`, CPU-only isolated sidecar on `:29997`) over legacy LM Studio (`:1234`):
 * 1. Explicit config.baseUrl
 * 2. OPENCODE_OBJECTIVES_EMBEDDINGS_URL
 * 3. OPENCODE_LLAMACPP_BASE_URL / LLM_PROXY_URL / OPENCODE_PROVIDER_LLAMACPP_ORIGIN
 * 4. http://127.0.0.1:${LLM_PROXY_PORT || 29999}
 */
export function resolveLlamaCppEmbeddingsOrigin(explicitUrl?: string): string {
  const candidate =
    explicitUrl ||
    process.env.OPENCODE_OBJECTIVES_EMBEDDINGS_URL ||
    process.env.OPENCODE_LLAMACPP_BASE_URL ||
    process.env.LLM_PROXY_URL ||
    process.env.OPENCODE_PROVIDER_LLAMACPP_ORIGIN ||
    `http://127.0.0.1:${process.env.LLM_PROXY_PORT || "29999"}`
  return normalizeOrigin(candidate)
}

/**
 * Resolves the embeddings origin (llamacpp proxy first; falls back to LM Studio env vars when
 * explicitly set or during multi-origin discovery). Kept under `resolveLmStudioOrigin` for
 * backwards compatibility with existing callers/tests.
 */
export function resolveLmStudioOrigin(explicitUrl?: string): string {
  if (explicitUrl) return normalizeOrigin(explicitUrl)
  if (process.env.OPENCODE_OBJECTIVES_EMBEDDINGS_URL) return normalizeOrigin(process.env.OPENCODE_OBJECTIVES_EMBEDDINGS_URL)
  if (process.env.OPENCODE_LLAMACPP_BASE_URL) return normalizeOrigin(process.env.OPENCODE_LLAMACPP_BASE_URL)
  if (process.env.LLM_PROXY_URL) return normalizeOrigin(process.env.LLM_PROXY_URL)
  if (process.env.OPENCODE_PROVIDER_LLAMACPP_ORIGIN) return normalizeOrigin(process.env.OPENCODE_PROVIDER_LLAMACPP_ORIGIN)
  const lmsExplicit =
    process.env.LMSTUDIO_BASE_URL ||
    process.env.LMSTUDIO_URL ||
    process.env.OPENCODE_LMSTUDIO_URL ||
    process.env.OPENCODE_PROVIDER_LMSTUDIO_ORIGIN
  if (lmsExplicit) return normalizeOrigin(lmsExplicit)
  return `http://127.0.0.1:${process.env.LLM_PROXY_PORT || "29999"}`
}

function resolveCandidateOrigins(explicitUrl?: string): string[] {
  if (explicitUrl) return [normalizeOrigin(explicitUrl)]
  const primary = resolveLlamaCppEmbeddingsOrigin()
  const fallback = normalizeOrigin(
    process.env.LMSTUDIO_BASE_URL ||
      process.env.LMSTUDIO_URL ||
      process.env.OPENCODE_LMSTUDIO_URL ||
      process.env.OPENCODE_PROVIDER_LMSTUDIO_ORIGIN ||
      "http://127.0.0.1:1234",
  )
  return primary === fallback ? [primary] : [primary, fallback]
}

// In-memory LRU-like cache of computed embeddings to avoid re-calling LM Studio for the same finding
const embeddingCache = new Map<string, number[]>()
const MAX_CACHE_SIZE = 500

function cacheKey(text: string): string {
  // Simple fast hash-like prefix
  return `${text.length}:${text.slice(0, 100)}`
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (denom === 0) return 0
  const sim = dot / denom
  // Clamp between 0 and 1
  return Math.max(0, Math.min(1, Math.round(sim * 1000) / 1000))
}

/**
 * Discovers available embedding models dynamically from llamacpp Smart Proxy (`/v1/models`)
 * or LM Studio (`/v1/models` and `/api/v1/models`).
 * Prioritizes ultra-lightweight embedding models (0.6b, nomic, mini) to keep latency minimal.
 */
export async function discoverLmStudioEmbeddingModel(baseUrl?: string): Promise<string | undefined> {
  const origin = resolveLmStudioOrigin(baseUrl)
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    // 1. Standard OpenAI-compatible /v1/models (llamacpp Smart Proxy & LM Studio)
    const res = await fetch(`${origin}/v1/models`, { signal: controller.signal })
    clearTimeout(timer)
    if (res.ok) {
      const json = (await res.json()) as any
      const data = Array.isArray(json?.data) ? json.data : []
      const embeddingModels = data.filter(
        (m: any) =>
          typeof m?.id === "string" &&
          (m.engine === "embedding" ||
            (Array.isArray(m.output_modalities) && m.output_modalities.includes("embedding")) ||
            (Array.isArray(m.capabilities) && m.capabilities.includes("embeddings")) ||
            /embed/i.test(m.id)),
      )
      if (embeddingModels.length > 0) {
        const light = embeddingModels.find((m: any) => /0\.6b|nomic|mini|small/i.test(m.id))
        return light?.id || embeddingModels[0].id
      }
    }
  } catch {
    // continue to LM Studio native fallback
  }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    // 2. Fallback to LM Studio native /api/v1/models endpoint
    const res = await fetch(`${origin}/api/v1/models`, { signal: controller.signal })
    clearTimeout(timer)
    if (res.ok) {
      const json = (await res.json()) as any
      const models = Array.isArray(json?.models) ? json.models : []
      const embeddingModels = models.filter((m: any) => m.type === "embedding" && m.key)
      if (embeddingModels.length > 0) {
        const light = embeddingModels.find((m: any) => /0\.6b|nomic|mini|small/i.test(m.key))
        return light?.key || embeddingModels[0].key
      }
    }
  } catch {
    // unreachable
  }
  return undefined
}

export async function fetchEmbedding(
  text: string,
  config: LmStudioEmbeddingsConfig = {},
): Promise<number[] | undefined> {
  const clean = text.trim()
  if (!clean) return undefined

  const key = cacheKey(clean)
  const cached = embeddingCache.get(key)
  if (cached) return cached

  const origin = resolveLmStudioOrigin(config.baseUrl)
  let model = config.model || process.env.OPENCODE_OBJECTIVES_EMBEDDINGS_MODEL
  if (!model) {
    model = (await discoverLmStudioEmbeddingModel(origin)) || "text-embedding-nomic-embed-text-v1.5"
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    const res = await fetch(`${origin}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: clean }),
      signal: controller.signal,
    })
    clearTimeout(timer)

    if (!res.ok) return undefined
    const json = (await res.json()) as any
    const vec = json?.data?.[0]?.embedding
    if (Array.isArray(vec) && vec.length > 0) {
      if (embeddingCache.size >= MAX_CACHE_SIZE) {
        const firstKey = embeddingCache.keys().next().value
        if (firstKey) embeddingCache.delete(firstKey)
      }
      embeddingCache.set(key, vec)
      return vec
    }
  } catch {
    // LM Studio unreachable or timeout: return undefined so caller falls back
    return undefined
  }
  return undefined
}

export function createLmStudioFindingScorer(config: LmStudioEmbeddingsConfig = {}): FindingScorer {
  // Synchronous FindingScorer adapter with background pre-fetch:
  // Returns cosine similarity when embeddings are cached, or falls back dynamically.
  return {
    score(query: string, finding: Finding): number {
      const findingText = [finding.title, finding.result, finding.nextAction].join(" ").trim()
      const queryKey = cacheKey(query)
      const findingKey = cacheKey(findingText)

      const qVec = embeddingCache.get(queryKey)
      const fVec = embeddingCache.get(findingKey)

      if (qVec && fVec) {
        return cosineSimilarity(qVec, fVec)
      }

      // Pre-fetch asynchronously for subsequent queries/scoring passes
      if (!qVec) void fetchEmbedding(query, config)
      if (!fVec) void fetchEmbedding(findingText, config)

      // Fallback: default lexical coverage until embeddings resolve
      return -1 // signal to use default
    },
  }
}

/**
 * Pre-computes and caches embeddings for an array of findings in background.
 * Called automatically during session hydration so subsequent searches are instant.
 */
export async function warmUpFindingsEmbeddings(
  findings: Finding[],
  config: LmStudioEmbeddingsConfig = {},
): Promise<number> {
  if (!findings || findings.length === 0) return 0
  const origin = await resolveAvailableEmbeddingsOrigin(config.baseUrl)
  if (!origin) return 0

  let warmed = 0
  for (const f of findings) {
    if (f.lifecycle === "SUBSUMED") continue
    const text = [f.title, f.result, f.nextAction].join(" ").trim()
    const key = cacheKey(text)
    if (!embeddingCache.has(key)) {
      const vec = await fetchEmbedding(text, { ...config, baseUrl: origin })
      if (vec) warmed += 1
    }
  }
  return warmed
}

async function resolveAvailableEmbeddingsOrigin(explicitUrl?: string): Promise<string | undefined> {
  for (const candidate of resolveCandidateOrigins(explicitUrl)) {
    const model = await discoverLmStudioEmbeddingModel(candidate)
    if (model) return candidate
  }
  return undefined
}

export async function isLmStudioAvailable(baseUrl?: string): Promise<boolean> {
  const origin = resolveLmStudioOrigin(baseUrl)
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    const res = await fetch(`${origin}/v1/models`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return false
    const json = (await res.json()) as any
    return Array.isArray(json?.data) && json.data.length > 0
  } catch {
    return false
  }
}

/**
 * Enables semantic embeddings for Finding search-before-write, preferring llamacpp's
 * Smart Proxy (`:29999/v1/embeddings`) with automatic fallback to LM Studio (`:1234`).
 * If no embeddings endpoint is reachable or disabled by env, keeps the default lexical scorer.
 */
export async function autoConfigureEmbeddingsScorer(opts?: { enabled?: boolean; baseUrl?: string }): Promise<boolean> {
  const disabled =
    opts?.enabled === false ||
    !getObjectivesConfig().embeddingsEnabled ||
    process.env.OPENCODE_OBJECTIVES_EMBEDDINGS === "false" ||
    process.env.OPENCODE_OBJECTIVES_EMBEDDINGS === "0"
  if (disabled) {
    setFindingScorer(undefined)
    return false
  }

  const origin = await resolveAvailableEmbeddingsOrigin(opts?.baseUrl)
  if (!origin) {
    setFindingScorer(undefined)
    return false
  }

  const baseScorer = createLmStudioFindingScorer({ baseUrl: origin })
  // Composite scorer: if embeddings are available in cache use them, otherwise use lexical
  const { defaultFindingScore } = await import("./objectives-model.js")
  setFindingScorer({
    score(query, finding) {
      const embScore = baseScorer.score(query, finding)
      if (embScore >= 0) return embScore
      // fallback lexical
      return defaultFindingScore(query, finding)
    },
  })
  return true
}
