export * as LocalModelGuard from "./local-model-guard.js"

import { isLocalModelProvider, LOCAL_MODEL_SWITCH_DEFAULTS } from "@opencode/schema/objectives"

export interface LocalModelGuardOptions {
  readonly providerID: string
  readonly modelID: string
  readonly baseURL?: string
  readonly switchDelayMs?: number
  readonly readyTimeoutMs?: number
  /** Injectable clock/sleep/fetch hooks for deterministic unit tests. */
  readonly sleep?: (ms: number) => Promise<void>
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>
  readonly now?: () => number
}

export interface LocalModelGuardResult {
  readonly guarded: boolean
  readonly switched: boolean
  readonly waitedMs: number
  readonly probeStatus: "skipped" | "ready" | "timeout" | "no-endpoint"
  readonly endpointKey?: string
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Layer 4: strict per-endpoint serialization (mutex) + last-loaded model tracker.
const endpointLocks = new Map<string, Promise<void>>()
const lastModelByEndpoint = new Map<string, string>()

/** Normalizes a local provider / baseURL into a stable per-server lock key. */
export function resolveLocalEndpointKey(providerID: string, baseURL?: string): string {
  if (baseURL) {
    try {
      const parsed = new URL(baseURL)
      return parsed.origin.toLowerCase()
    } catch {
      // Fall back to provider-based key if baseURL is not a valid URL
    }
  }
  return `provider:${providerID.trim().toLowerCase()}`
}

async function withEndpointLock<T>(endpointKey: string, task: () => Promise<T>): Promise<T> {
  const previous = endpointLocks.get(endpointKey) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  endpointLocks.set(endpointKey, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (endpointLocks.get(endpointKey) === tail) {
      endpointLocks.delete(endpointKey)
    }
  }
}

function buildProbeUrls(baseURL: string): string[] {
  try {
    const origin = new URL(baseURL).origin
    return [`${origin}/health`, `${origin}/props`]
  } catch {
    return []
  }
}

async function isHealthResponseReady(response: Response): Promise<"ready" | "loading" | "not-found"> {
  if (response.status === 404 || response.status === 405) return "not-found"
  if (response.status === 503) return "loading"
  if (!response.ok) return "loading"
  try {
    const contentType = response.headers.get("content-type") ?? ""
    if (contentType.includes("application/json")) {
      const body = (await response.json()) as { status?: unknown } | null
      if (body && typeof body.status === "string") {
        const status = body.status.toLowerCase()
        if (status.includes("loading") || status === "starting" || status === "initializing") {
          return "loading"
        }
      }
    }
  } catch {
    // Non-JSON 200 OK still counts as ready
  }
  return "ready"
}

async function waitForLocalEndpointReady(input: {
  baseURL: string
  timeoutMs: number
  sleep: (ms: number) => Promise<void>
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>
  now: () => number
}): Promise<"ready" | "timeout" | "no-endpoint"> {
  const urls = buildProbeUrls(input.baseURL)
  if (urls.length === 0) return "no-endpoint"
  if (input.timeoutMs <= 0) return "ready"

  const deadline = input.now() + input.timeoutMs
  let backoffMs = 500
  let urlIndex = 0

  while (input.now() < deadline) {
    const probeUrl = urls[urlIndex] ?? urls[0]
    try {
      const controller = new AbortController()
      const perProbeMs = Math.min(3_000, Math.max(250, deadline - input.now()))
      const timer = setTimeout(() => controller.abort(), perProbeMs)
      try {
        const res = await input.fetchFn(probeUrl, { method: "GET", signal: controller.signal })
        const verdict = await isHealthResponseReady(res)
        if (verdict === "ready") return "ready"
        if (verdict === "not-found" && urlIndex + 1 < urls.length) {
          urlIndex += 1
          continue
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // Server may be restarting or still loading weights; retry until deadline
    }

    const remaining = deadline - input.now()
    if (remaining <= 0) break
    await input.sleep(Math.min(backoffMs, remaining))
    backoffMs = Math.min(1_500, backoffMs + 250)
  }

  return "timeout"
}

/**
 * 4-layer OOM protection guard for local model transitions (Plan ↔ Compaction ↔ Execution ↔ Subagent):
 * 1. Local provider detection: 0 ms bypass for cloud providers.
 * 2. Configurable VRAM/RAM release cooldown (`switchDelayMs`) when switching between distinct local models.
 * 3. Active `/health` → `/props` readiness polling (`readyTimeoutMs`) to avoid 503 Loading Model errors.
 * 4. Strict per-endpoint mutex preventing concurrent local model swaps across sessions/subagents.
 */
export async function guardLocalModelTransition(options: LocalModelGuardOptions): Promise<LocalModelGuardResult> {
  // Layer 1: zero overhead for non-local (cloud) models
  if (!isLocalModelProvider(options.providerID, options.baseURL)) {
    return { guarded: false, switched: false, waitedMs: 0, probeStatus: "skipped" }
  }

  const endpointKey = resolveLocalEndpointKey(options.providerID, options.baseURL)
  const incomingModelKey = `${options.providerID}/${options.modelID}`
  const sleep = options.sleep ?? defaultSleep
  const fetchFn = options.fetchFn ?? fetch
  const now = options.now ?? Date.now
  const switchDelayMs = Math.max(0, options.switchDelayMs ?? LOCAL_MODEL_SWITCH_DEFAULTS.switchDelayMs)
  const readyTimeoutMs = Math.max(0, options.readyTimeoutMs ?? LOCAL_MODEL_SWITCH_DEFAULTS.readyTimeoutMs)

  // Layer 4: serialize all transitions targeting the same local inference server
  return withEndpointLock(endpointKey, async () => {
    const previousModel = lastModelByEndpoint.get(endpointKey)
    if (!previousModel) {
      lastModelByEndpoint.set(endpointKey, incomingModelKey)
      return { guarded: true, switched: false, waitedMs: 0, probeStatus: "skipped", endpointKey }
    }

    if (previousModel === incomingModelKey) {
      return { guarded: true, switched: false, waitedMs: 0, probeStatus: "skipped", endpointKey }
    }

    const startedAt = now()

    // Layer 2: cooldown delay so the previous local GGUF finishes releasing VRAM / unified RAM
    if (switchDelayMs > 0) {
      await sleep(switchDelayMs)
    }

    // Layer 3: active /health -> /props readiness polling while the new model loads
    const probeStatus = options.baseURL
      ? await waitForLocalEndpointReady({
          baseURL: options.baseURL,
          timeoutMs: readyTimeoutMs,
          sleep,
          fetchFn,
          now,
        })
      : "no-endpoint"

    lastModelByEndpoint.set(endpointKey, incomingModelKey)

    return {
      guarded: true,
      switched: true,
      waitedMs: Math.max(0, now() - startedAt),
      probeStatus,
      endpointKey,
    }
  })
}

/** Resets in-memory endpoint state (used by unit tests). */
export function resetLocalModelGuard() {
  endpointLocks.clear()
  lastModelByEndpoint.clear()
}
