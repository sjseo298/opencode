import { Plugin as OpenCodePlugin } from "@opencode/plugin"
import { DynamicContextRpc, type DynamicContextEntry } from "@opencode/schema/dynamic-context"
import { LocalModelGuard } from "../../session/local-model-guard.js"
import { getObjectivesConfig } from "./objectives-model.js"
import fs from "fs"
import path from "path"
import os from "os"

export type PropsResponse = {
  default_generation_settings?: {
    n_ctx?: unknown
    total_slots?: unknown
    max_subagents?: unknown
    kv_unified?: unknown
  }
  n_ctx?: unknown
  total_slots?: unknown
  parallel?: unknown
  max_subagents?: unknown
  kv_unified?: unknown
  model_path?: unknown
  model_alias?: unknown
}

export type ContextInfo = {
  limit?: number
  used?: number
  totalSlots?: number
  maxSubagents?: number
  kvUnified?: boolean
  modelPath?: string
  modelAlias?: string
}

function normalizeModelToken(raw: string): string {
  const base = raw.split(/[\\/]/).filter(Boolean).at(-1) ?? raw
  return base
    .replace(/\.gguf$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * Verifies that the model currently loaded on the local server (as reported by `/props` or `/status`)
 * matches the requested `modelID`. Prevents stamping an outgoing model's `n_ctx` onto an incoming
 * model during a proxy hot-swap (e.g. `llamacppselector`).
 * Returns `true` when the server omits model identity metadata (plain llama-server / legacy mocks).
 */
export function matchesReportedModel(
  requestedModelID: string,
  reported: Pick<ContextInfo, "modelPath" | "modelAlias">,
): boolean {
  const hasPath = typeof reported.modelPath === "string" && reported.modelPath.trim().length > 0
  const hasAlias = typeof reported.modelAlias === "string" && reported.modelAlias.trim().length > 0
  if (!hasPath && !hasAlias) return true

  const reqBase = normalizeModelToken(requestedModelID)
  if (!reqBase) return true

  if (hasPath) {
    const pathBase = normalizeModelToken(reported.modelPath!)
    if (pathBase && pathBase === reqBase) return true
  }

  if (hasAlias) {
    const aliasNorm = normalizeModelToken(reported.modelAlias!)
    if (
      aliasNorm.length >= 4 &&
      (aliasNorm === reqBase ||
        aliasNorm.endsWith(`-${reqBase}`) ||
        aliasNorm.includes(reqBase) ||
        reqBase.includes(aliasNorm))
    ) {
      return true
    }
  }

  return false
}

export type CacheEntry = {
  checkedAt: number
  nCtx?: number
  used?: number
  totalSlots?: number
  maxSubagents?: number
  kvUnified?: boolean
}

export function endpointUrl(base: unknown, endpoint: string): string | undefined {
  if (typeof base !== "string" || !base) return undefined
  try {
    const url = new URL(base)
    const parts = url.pathname.split("/").filter(Boolean)
    if (parts[parts.length - 1] === "v1") parts.pop()
    parts.push(endpoint)
    url.pathname = `/${parts.join("/")}`
    return url.toString()
  } catch {
    return undefined
  }
}

export function propsUrl(base: unknown): string | undefined {
  return endpointUrl(base, "props")
}

export function statusUrl(base: unknown): string | undefined {
  return endpointUrl(base, "status")
}

export function modelsUrl(base: unknown): string | undefined {
  if (typeof base !== "string" || !base) return undefined
  try {
    const url = new URL(base)
    const parts = url.pathname.split("/").filter(Boolean)
    if (parts[parts.length - 1] === "v1") {
      parts.push("models")
    } else {
      parts.push("v1", "models")
    }
    url.pathname = `/${parts.join("/")}`
    return url.toString()
  } catch {
    return undefined
  }
}

export type StatusResponse = {
  kv_ctx?: {
    total_tokens?: unknown
    used_tokens?: unknown
    parallel?: unknown
    max_subagents?: unknown
    kv_unified?: unknown
  }
  slots?: {
    total?: unknown
    total_slots?: unknown
    max_subagents?: unknown
    kv_unified?: unknown
    items?: Array<{
      total_tokens?: unknown
      used_tokens?: unknown
      context?: {
        total_tokens?: unknown
        used_tokens?: unknown
      }
    }>
  }
  model?: {
    context_effective?: unknown
    parallel?: unknown
    max_subagents?: unknown
    kv_unified?: unknown
    active_alias?: unknown
  }
  kv_unified?: unknown
}

export async function fetchContextInfo(baseURL: string, timeoutMs = 3_000): Promise<ContextInfo> {
  let limit: number | undefined
  let used: number | undefined
  let totalSlots: number | undefined
  let maxSubagents: number | undefined
  let kvUnified: boolean | undefined
  let modelPath: string | undefined
  let modelAlias: string | undefined

  const pUrl = propsUrl(baseURL)
  if (pUrl) {
    try {
      const res = await fetch(pUrl, { signal: AbortSignal.timeout(timeoutMs) })
      if (res.ok) {
        const body = (await res.json()) as PropsResponse
        if (typeof body.model_path === "string" && body.model_path.trim().length > 0) {
          modelPath = body.model_path.trim()
        }
        if (typeof body.model_alias === "string" && body.model_alias.trim().length > 0) {
          modelAlias = body.model_alias.trim()
        }
        const value = body.default_generation_settings?.n_ctx ?? body.n_ctx
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          limit = value
        }
        const rawSlots =
          body.total_slots ?? body.parallel ?? body.default_generation_settings?.total_slots
        if (typeof rawSlots === "number" && Number.isFinite(rawSlots) && rawSlots >= 1) {
          totalSlots = Math.floor(rawSlots)
        }
        const rawMaxSub =
          body.max_subagents ?? body.default_generation_settings?.max_subagents
        if (typeof rawMaxSub === "number" && Number.isFinite(rawMaxSub) && rawMaxSub >= 1) {
          maxSubagents = Math.floor(rawMaxSub)
        } else if (totalSlots !== undefined) {
          maxSubagents = Math.max(1, totalSlots - 1)
        }
        if (totalSlots === undefined && maxSubagents !== undefined) {
          totalSlots = maxSubagents + 1
        }
        const rawKvUnified = body.kv_unified ?? body.default_generation_settings?.kv_unified
        if (typeof rawKvUnified === "boolean") {
          kvUnified = rawKvUnified
        } else if (rawKvUnified === "true" || rawKvUnified === "false") {
          kvUnified = rawKvUnified === "true"
        }
      }
    } catch {
      // Fallback to /status
    }
  }

  const sUrl = statusUrl(baseURL)
  if (sUrl) {
    try {
      const res = await fetch(sUrl, { signal: AbortSignal.timeout(timeoutMs) })
      if (res.ok) {
        const body = (await res.json()) as StatusResponse
        const slotItem = body.slots?.items?.[0]
        const slotTotal = slotItem?.total_tokens ?? slotItem?.context?.total_tokens
        const slotUsed = slotItem?.used_tokens ?? slotItem?.context?.used_tokens
        const kvTotal = body.kv_ctx?.total_tokens
        const kvUsed = body.kv_ctx?.used_tokens
        const modelTokens = body.model?.context_effective

        if (limit === undefined) {
          limit =
            typeof slotTotal === "number" && Number.isFinite(slotTotal) && slotTotal > 0
              ? slotTotal
              : typeof kvTotal === "number" && Number.isFinite(kvTotal) && kvTotal > 0
                ? kvTotal
                : typeof modelTokens === "number" && Number.isFinite(modelTokens) && modelTokens > 0
                  ? modelTokens
                  : undefined
        }

        const rawUsed =
          typeof slotUsed === "number" && Number.isFinite(slotUsed) && slotUsed >= 0
            ? slotUsed
            : typeof kvUsed === "number" && Number.isFinite(kvUsed) && kvUsed >= 0
              ? kvUsed
              : undefined

        if (rawUsed !== undefined) {
          used = rawUsed
        }

        const statusSlots =
          body.model?.parallel ??
          body.slots?.total_slots ??
          body.slots?.total ??
          body.kv_ctx?.parallel ??
          (Array.isArray(body.slots?.items) && body.slots.items.length > 0 ? body.slots.items.length : undefined)
        if (totalSlots === undefined && typeof statusSlots === "number" && Number.isFinite(statusSlots) && statusSlots >= 1) {
          totalSlots = Math.floor(statusSlots)
        }

        const statusMaxSub =
          body.model?.max_subagents ??
          body.slots?.max_subagents ??
          body.kv_ctx?.max_subagents
        if (maxSubagents === undefined) {
          if (typeof statusMaxSub === "number" && Number.isFinite(statusMaxSub) && statusMaxSub >= 1) {
            maxSubagents = Math.floor(statusMaxSub)
          } else if (totalSlots !== undefined) {
            maxSubagents = Math.max(1, totalSlots - 1)
          }
        }
        if (totalSlots === undefined && maxSubagents !== undefined) {
          totalSlots = maxSubagents + 1
        }

        if (modelAlias === undefined && typeof body.model?.active_alias === "string" && body.model.active_alias.trim().length > 0) {
          modelAlias = body.model.active_alias.trim()
        }

        if (kvUnified === undefined) {
          const rawKvUnified =
            body.kv_unified ??
            body.model?.kv_unified ??
            body.slots?.kv_unified ??
            body.kv_ctx?.kv_unified
          if (typeof rawKvUnified === "boolean") {
            kvUnified = rawKvUnified
          } else if (rawKvUnified === "true" || rawKvUnified === "false") {
            kvUnified = rawKvUnified === "true"
          }
        }
      }
    } catch {
      // Ignore status fetch errors
    }
  }

  if (kvUnified === undefined) {
    const mUrl = modelsUrl(baseURL)
    if (mUrl) {
      try {
        const res = await fetch(mUrl, { signal: AbortSignal.timeout(timeoutMs) })
        if (res.ok) {
          const body = (await res.json()) as any
          const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
          for (const item of list) {
            const raw = item?.kv_unified ?? item?.default_generation_settings?.kv_unified
            if (typeof raw === "boolean") {
              kvUnified = raw
              break
            } else if (raw === "true" || raw === "false") {
              kvUnified = raw === "true"
              break
            }
          }
        }
      } catch {
        // Ignore models fetch errors
      }
    }
  }

  return { limit, used, totalSlots, maxSubagents, kvUnified, modelPath, modelAlias }
}

export async function fetchContextLimit(baseURL: string, timeoutMs = 3_000): Promise<number | undefined> {
  const info = await fetchContextInfo(baseURL, timeoutMs)
  return info.limit
}

export type DynamicContextData = {
  limit?: number
  manualOverride?: boolean
  used?: number
  totalSlots?: number
  maxSubagents?: number
  kvUnified?: boolean
  baseURL?: string
  timestamp: number
}

export type DynamicContextStore = {
  entries: Map<string, DynamicContextData>
  listeners: Set<() => void>
  latestTotalSlots?: number
  latestMaxSubagents?: number
  latestKvUnified?: boolean
  latestBaseURL?: string
  get(key: string): DynamicContextData | undefined
  getLimit(key: string): number | undefined
  isManualOverride?(key: string): boolean
  getUsed(key: string): number | undefined
  getTotalSlots(key?: string): number | undefined
  getMaxSubagents(key?: string): number | undefined
  getKvUnified(key?: string): boolean | undefined
  getBaseURL(key?: string): string | undefined
  set(
    key: string,
    data: {
      limit?: number
      manualOverride?: boolean
      used?: number
      totalSlots?: number
      maxSubagents?: number
      kvUnified?: boolean
      baseURL?: string
    },
  ): void
  subscribe(fn: () => void): () => void
}

export function getOrCreateDynamicContextStore(): DynamicContextStore {
  const g = globalThis as any
  if (!g.__OPENCODE_DYNAMIC_CONTEXT__) {
    g.__OPENCODE_DYNAMIC_CONTEXT__ = {
      entries: new Map<string, DynamicContextData>(),
      listeners: new Set<() => void>(),
      latestTotalSlots: undefined as number | undefined,
      latestMaxSubagents: undefined as number | undefined,
      latestKvUnified: undefined as boolean | undefined,
      latestBaseURL: undefined as string | undefined,
      get(key: string): DynamicContextData | undefined {
        return this.entries.get(key)
      },
      getLimit(key: string): number | undefined {
        const direct = this.entries.get(key)?.limit
        if (direct) return direct
        const slash = key.indexOf("/")
        if (slash !== -1) {
          const modelID = key.slice(slash + 1)
          for (const [k, v] of this.entries) {
            if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.limit) {
              return v.limit
            }
          }
        }
        return undefined
      },
      isManualOverride(key: string): boolean {
        const direct = this.entries.get(key)?.manualOverride
        if (direct) return true
        const slash = key.indexOf("/")
        if (slash !== -1) {
          const modelID = key.slice(slash + 1)
          for (const [k, v] of this.entries) {
            if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.manualOverride) {
              return true
            }
          }
        }
        return false
      },
      getUsed(key: string): number | undefined {
        const direct = this.entries.get(key)?.used
        if (direct) return direct
        const slash = key.indexOf("/")
        if (slash !== -1) {
          const modelID = key.slice(slash + 1)
          for (const [k, v] of this.entries) {
            if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.used) {
              return v.used
            }
          }
        }
        return undefined
      },
      getTotalSlots(key?: string): number | undefined {
        if (key) {
          const direct = this.entries.get(key)?.totalSlots
          if (direct) return direct
          const slash = key.indexOf("/")
          if (slash !== -1) {
            const modelID = key.slice(slash + 1)
            for (const [k, v] of this.entries) {
              if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.totalSlots) {
                return v.totalSlots
              }
            }
          }
        }
        return this.latestTotalSlots
      },
      getMaxSubagents(key?: string): number | undefined {
        if (key) {
          const direct = this.entries.get(key)?.maxSubagents
          if (direct) return direct
          const slash = key.indexOf("/")
          if (slash !== -1) {
            const modelID = key.slice(slash + 1)
            for (const [k, v] of this.entries) {
              if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.maxSubagents) {
                return v.maxSubagents
              }
            }
          }
        }
        return this.latestMaxSubagents
      },
      getKvUnified(key?: string): boolean | undefined {
        if (key) {
          const direct = this.entries.get(key)?.kvUnified
          if (direct !== undefined) return direct
          const slash = key.indexOf("/")
          if (slash !== -1) {
            const modelID = key.slice(slash + 1)
            for (const [k, v] of this.entries) {
              if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.kvUnified !== undefined) {
                return v.kvUnified
              }
            }
          }
        }
        if (this.latestKvUnified !== undefined) return this.latestKvUnified
        if (typeof g.__OPENCODE_KV_UNIFIED__ === "boolean") return g.__OPENCODE_KV_UNIFIED__
        return undefined
      },
      getBaseURL(key?: string): string | undefined {
        if (key) {
          const direct = this.entries.get(key)?.baseURL
          if (direct) return direct
          const slash = key.indexOf("/")
          if (slash !== -1) {
            const modelID = key.slice(slash + 1)
            for (const [k, v] of this.entries) {
              if ((k === modelID || k.endsWith("/" + modelID) || modelID.endsWith(k)) && v.baseURL) {
                return v.baseURL
              }
            }
          }
        }
        if (this.latestBaseURL) return this.latestBaseURL
        if (typeof g.__OPENCODE_LLAMACPP_BASE_URL__ === "string" && g.__OPENCODE_LLAMACPP_BASE_URL__) {
          return g.__OPENCODE_LLAMACPP_BASE_URL__
        }
        return undefined
      },
      set(
        key: string,
        data: {
          limit?: number
          manualOverride?: boolean
          used?: number
          totalSlots?: number
          maxSubagents?: number
          kvUnified?: boolean
          baseURL?: string
        },
      ) {
        const existing = this.entries.get(key)
        const keepManualLimit = existing?.manualOverride === true && data.manualOverride !== true
        const resolvedLimit = keepManualLimit ? existing?.limit : (data.limit ?? existing?.limit)
        const resolvedManual =
          data.manualOverride !== undefined ? data.manualOverride : (existing?.manualOverride ?? false)
        const resolvedSlots = data.totalSlots ?? existing?.totalSlots
        const resolvedMaxSub =
          data.maxSubagents ??
          (resolvedSlots !== undefined ? Math.max(1, resolvedSlots - 1) : existing?.maxSubagents)
        const resolvedKvUnified = data.kvUnified ?? existing?.kvUnified
        const resolvedBaseURL = data.baseURL ?? existing?.baseURL
        const updated: DynamicContextData = {
          limit: resolvedLimit,
          manualOverride: resolvedManual,
          used: data.used ?? existing?.used,
          totalSlots: resolvedSlots,
          maxSubagents: resolvedMaxSub,
          kvUnified: resolvedKvUnified,
          baseURL: resolvedBaseURL,
          timestamp: Date.now(),
        }
        if (resolvedSlots !== undefined) {
          this.latestTotalSlots = resolvedSlots
          g.__OPENCODE_TOTAL_SLOTS__ = resolvedSlots
        }
        if (resolvedMaxSub !== undefined) {
          this.latestMaxSubagents = resolvedMaxSub
          g.__OPENCODE_MAX_SUBAGENTS__ = resolvedMaxSub
        }
        if (resolvedKvUnified !== undefined) {
          this.latestKvUnified = resolvedKvUnified
          g.__OPENCODE_KV_UNIFIED__ = resolvedKvUnified
        }
        if (resolvedBaseURL !== undefined) {
          this.latestBaseURL = resolvedBaseURL
          g.__OPENCODE_LLAMACPP_BASE_URL__ = resolvedBaseURL
        }
        this.entries.set(key, updated)
        const slash = key.indexOf("/")
        if (slash !== -1) {
          this.entries.set(key.slice(slash + 1), updated)
        }
        for (const fn of this.listeners) {
          try {
            fn()
          } catch {}
        }
      },
      subscribe(fn: () => void) {
        this.listeners.add(fn)
        return () => this.listeners.delete(fn)
      },
    }
  }
  return g.__OPENCODE_DYNAMIC_CONTEXT__
}

export const Plugin = OpenCodePlugin.define({
  id: "llamacpp-context",
  async setup(ctx) {
    const disabled =
      (process.env.OPENCODE_LLAMACPP_CONTEXT ?? process.env.OPENCODE_LLMACPP_CONTEXT ?? "").trim().toLowerCase() === "off"
    if (disabled) return

    const providersList =
      Array.isArray(ctx.options?.providers)
        ? (ctx.options.providers as string[])
        : (process.env.OPENCODE_LLAMACPP_CONTEXT_PROVIDERS ?? "llamacpp,mlx,splash,esca,lmstudio")
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
    const targetProviders = new Set(providersList)

    const ttlMs = typeof ctx.options?.ttl_ms === "number" ? ctx.options.ttl_ms : 3_000
    const timeoutMs = typeof ctx.options?.timeout_ms === "number" ? ctx.options.timeout_ms : 3_000
    const autoApply = typeof ctx.options?.auto_apply === "boolean" ? ctx.options.auto_apply : true

    const dynamicStore = getOrCreateDynamicContextStore()
    const dynamicContexts = new Map<string, number>()
    const cache = new Map<string, CacheEntry>()
    const providerBaseUrls = new Map<string, string>()

    // Seed provider base URLs from files and env config
    const seedFromConfigObject = (obj: any) => {
      if (!obj || typeof obj !== "object") return
      const all = { ...(obj.providers ?? {}), ...(obj.provider ?? {}) }
      for (const [pId, pCfg] of Object.entries(all) as [string, any][]) {
        const bUrl = pCfg?.settings?.baseURL ?? pCfg?.options?.baseURL
        if (typeof bUrl === "string" && bUrl) {
          providerBaseUrls.set(pId, bUrl)
          if (targetProviders.has(pId)) {
            dynamicStore.latestBaseURL = bUrl
            ;(globalThis as any).__OPENCODE_LLAMACPP_BASE_URL__ = bUrl
          }
        }
      }
    }

    try {
      const configStr = process.env.OPENCODE_CONFIG_CONTENT
      if (configStr) seedFromConfigObject(JSON.parse(configStr))
    } catch {}

    const home = os.homedir?.() ?? process.env.HOME ?? ""
    const candidateFiles = [
      process.env.OPENCODE_CONFIG,
      home ? path.join(home, ".config/opencode/opencode.jsonc") : "",
      home ? path.join(home, ".config/opencode/opencode.json") : "",
      path.join(process.cwd(), "opencode.jsonc"),
      path.join(process.cwd(), "opencode.json"),
      path.join(process.cwd(), ".opencode/opencode.jsonc"),
      path.join(process.cwd(), ".opencode/opencode.json"),
    ].filter(Boolean) as string[]

    for (const f of candidateFiles) {
      try {
        if (fs.existsSync(f)) {
          const raw = fs.readFileSync(f, "utf-8")
          const stripped = raw.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")
          seedFromConfigObject(JSON.parse(stripped))
        }
      } catch {}
    }

    await ctx.model.transform((editor) => {
      for (const providerID of targetProviders) {
        const record = editor.provider.get(providerID)
        const baseURL =
          record?.provider.settings?.baseURL ??
          (record?.provider as any)?.options?.baseURL ??
          (record as any)?.settings?.baseURL
        if (typeof baseURL === "string") {
          providerBaseUrls.set(providerID, baseURL)
          dynamicStore.latestBaseURL = baseURL
          ;(globalThis as any).__OPENCODE_LLAMACPP_BASE_URL__ = baseURL
        }
      }

      const allOverrides = new Map<string, number>(dynamicContexts)
      for (const [k, v] of dynamicStore.entries) {
        if (k.includes("/") && typeof v?.limit === "number" && v.limit > 0) {
          allOverrides.set(k, v.limit)
        }
      }

      for (const [key, nCtx] of allOverrides) {
        const firstSlash = key.indexOf("/")
        if (firstSlash === -1) continue
        const providerID = key.slice(0, firstSlash)
        const modelID = key.slice(firstSlash + 1)
        if (!providerID || !modelID) continue

        const applyDraftLimit = (draft: { limit: { context: number; input?: number; output: number } }) => {
          draft.limit.context = nCtx
          if (typeof draft.limit.input === "number" && draft.limit.input > nCtx) {
            draft.limit.input = nCtx
          }
        }

        const model = editor.get(providerID, modelID)
        if (model) {
          editor.update(providerID, modelID, applyDraftLimit)
        }
        if (typeof editor.list === "function") {
          for (const m of editor.list(providerID)) {
            const mid = String(m.id)
            if (mid === modelID || mid.endsWith(modelID) || modelID.endsWith(mid)) {
              editor.update(providerID, m.id as any, applyDraftLimit)
            }
          }
        }
      }
    })

    async function checkModelContext(input: {
      providerID?: string
      modelID?: string
      baseURL?: string
      force?: boolean
      sessionID?: string
    }): Promise<{
      updated: boolean
      nCtx?: number
      previous?: number
      totalSlots?: number
      maxSubagents?: number
      error?: boolean
    }> {
      let pID = input.providerID
      let mID = input.modelID

      if ((!pID || !mID) && input.sessionID) {
        const session = await ctx.session.get({ sessionID: input.sessionID }).catch(() => undefined)
        if (session?.model) {
          pID = session.model.providerID
          mID = session.model.id
        }
      }

      if (!pID || !mID || !targetProviders.has(pID)) return { updated: false }
      const key = `${pID}/${mID}`
      const now = Date.now()
      const cached = cache.get(key)
      if (!input.force && cached && now - cached.checkedAt < ttlMs) {
        return {
          updated: false,
          nCtx: cached.nCtx,
          totalSlots: cached.totalSlots,
          maxSubagents: cached.maxSubagents,
        }
      }

      const baseURL =
        input.baseURL ??
        providerBaseUrls.get(pID) ??
        process.env.OPENCODE_LLAMACPP_BASE_URL ??
        (pID === "lmstudio" ? "http://127.0.0.1:1234" : "http://127.0.0.1:8080")

      const detected = await fetchContextInfo(baseURL, timeoutMs)
      if (!matchesReportedModel(mID, detected)) {
        return { updated: false }
      }
      const effectiveLimit =
        !input.force && dynamicStore.isManualOverride?.(key)
          ? (dynamicStore.getLimit(key) ?? detected.limit)
          : detected.limit

      cache.set(key, {
        checkedAt: now,
        nCtx: effectiveLimit,
        used: detected.used,
        totalSlots: detected.totalSlots,
        maxSubagents: detected.maxSubagents,
        kvUnified: detected.kvUnified,
      })

      if (
        effectiveLimit !== undefined ||
        detected.used !== undefined ||
        detected.totalSlots !== undefined ||
        detected.maxSubagents !== undefined ||
        detected.kvUnified !== undefined
      ) {
        dynamicStore.set(key, {
          ...detected,
          limit: effectiveLimit,
          ...(input.force && detected.limit !== undefined ? { manualOverride: false } : {}),
          baseURL,
        })
      }

      if (effectiveLimit === undefined) {
        return { updated: false, error: true }
      }

      const previous = dynamicContexts.get(key)
      if (previous === effectiveLimit) {
        return {
          updated: false,
          nCtx: effectiveLimit,
          previous,
          totalSlots: detected.totalSlots,
          maxSubagents: detected.maxSubagents,
        }
      }

      if (autoApply || input.force) {
        dynamicContexts.set(key, effectiveLimit)
        await ctx.model.reload()
        return {
          updated: true,
          nCtx: effectiveLimit,
          previous,
          totalSlots: detected.totalSlots,
          maxSubagents: detected.maxSubagents,
        }
      }

      return {
        updated: false,
        nCtx: effectiveLimit,
        previous,
        totalSlots: detected.totalSlots,
        maxSubagents: detected.maxSubagents,
      }
    }

    // Check upon user prompt
    await ctx.session.hook("prompt", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
      if (!session?.model) return
      await checkModelContext({
        providerID: session.model.providerID,
        modelID: session.model.id,
        sessionID: event.sessionID,
      })
    })

    // Check before model request
    await ctx.session.hook("model.request", async (req) => {
      if (req.baseURL) {
        providerBaseUrls.set(req.model.providerID, req.baseURL)
      }
      const cfg = getObjectivesConfig(req.sessionID)
      await LocalModelGuard.guardLocalModelTransition({
        providerID: req.model.providerID,
        modelID: req.model.id,
        baseURL: req.baseURL ?? providerBaseUrls.get(req.model.providerID),
        switchDelayMs: cfg.localModelSwitchDelayMs,
        readyTimeoutMs: cfg.localModelReadyTimeoutMs,
      })
      await checkModelContext({
        providerID: req.model.providerID,
        modelID: req.model.id,
        baseURL: req.baseURL,
        sessionID: req.sessionID,
      })
    })

    // Check on multi-step generate / context assembly
    await ctx.session.hook("generate", async (event) => {
      if (event.sessionID) {
        await checkModelContext({ sessionID: event.sessionID })
      }
    })

    await ctx.session.hook("context", async (event) => {
      if (event.sessionID) {
        await checkModelContext({ sessionID: event.sessionID })
      }
    })

    // Check after each tool call as the agent works through tasks
    if (typeof ctx.tool?.hook === "function") {
      await ctx.tool.hook("execute.after", async (event) => {
        if (event.sessionID) {
          await checkModelContext({ sessionID: event.sessionID })
        }
      })
    }

    const handleRefresh = async (invocation: { sessionID: string }) => {
      const session = await ctx.session.get({ sessionID: invocation.sessionID }).catch(() => undefined)
      if (!session?.model) {
        await ctx.session
          .synthetic({
            sessionID: invocation.sessionID,
            text: "⚠ No model is currently selected for this session.",
            resume: false,
          })
          .catch(() => undefined)
        return
      }

      const result = await checkModelContext({
        providerID: session.model.providerID,
        modelID: session.model.id,
        force: true,
        sessionID: invocation.sessionID,
      })

      if (result.error) {
        const baseURL = providerBaseUrls.get(session.model.providerID) ?? "http://127.0.0.1:8080"
        await ctx.session
          .synthetic({
            sessionID: invocation.sessionID,
            text: `⚠ Failed to connect to llama.cpp /props at ${propsUrl(baseURL) ?? baseURL}. Is the server running?`,
            resume: false,
          })
          .catch(() => undefined)
        return
      }

      const slotsSuffix =
        result.totalSlots !== undefined && result.maxSubagents !== undefined
          ? ` (${result.totalSlots} slots · max ${result.maxSubagents} subagent${result.maxSubagents === 1 ? "" : "s"})`
          : ""

      if (result.updated && result.nCtx !== undefined) {
        const fromText = result.previous ? ` from ${result.previous.toLocaleString()}` : ""
        await ctx.session
          .synthetic({
            sessionID: invocation.sessionID,
            text: `✓ Context limit updated${fromText} to ${result.nCtx.toLocaleString()} tokens${slotsSuffix} for ${session.model.id}.`,
            resume: false,
          })
          .catch(() => undefined)
        return
      }

      if (result.nCtx !== undefined) {
        await ctx.session
          .synthetic({
            sessionID: invocation.sessionID,
            text: `ℹ Context limit is already up-to-date (${result.nCtx.toLocaleString()} tokens${slotsSuffix}) for ${session.model.id}.`,
            resume: false,
          })
          .catch(() => undefined)
        return
      }
    }

    const parseTokenLimitArg = (val: string): number | undefined => {
      const clean = val.trim().toLowerCase()
      if (!clean) return undefined
      if (clean.endsWith("k")) {
        const num = Number.parseFloat(clean.slice(0, -1))
        return Number.isFinite(num) && num > 0 ? Math.round(num * 1_000) : undefined
      }
      if (clean.endsWith("m")) {
        const num = Number.parseFloat(clean.slice(0, -1))
        return Number.isFinite(num) && num > 0 ? Math.round(num * 1_000_000) : undefined
      }
      const num = Number.parseInt(clean.replace(/[,._]/g, ""), 10)
      return Number.isFinite(num) && num > 0 ? num : undefined
    }

    const applyManualContextLimit = async (targetKey: string, parsedLimit: number) => {
      dynamicStore.set(targetKey, { limit: parsedLimit, manualOverride: true })
      dynamicContexts.set(targetKey, parsedLimit)
      const existingCache = cache.get(targetKey)
      if (existingCache) {
        cache.set(targetKey, { ...existingCache, nCtx: parsedLimit, checkedAt: Date.now() })
      }
      await ctx.model.reload()
    }

    const handleSetContextLimit = async (invocation: { sessionID: string; prompt?: { text?: string } }) => {
      const rawText = (invocation.prompt?.text ?? "").trim()
      const parts = rawText ? rawText.split(/\s+/) : []
      const session = await ctx.session.get({ sessionID: invocation.sessionID }).catch(() => undefined)
      const activeKey = session?.model ? `${session.model.providerID}/${session.model.id}` : undefined

      let targetKey: string | undefined
      let parsedLimit: number | undefined

      if (parts.length === 1) {
        parsedLimit = parseTokenLimitArg(parts[0] ?? "")
        targetKey = activeKey
      } else if (parts.length >= 2) {
        targetKey = parts[0]
        parsedLimit = parseTokenLimitArg(parts[1] ?? "")
      }

      if (!targetKey || !parsedLimit) return

      await applyManualContextLimit(targetKey, parsedLimit)
    }

    await (ctx as { rpc?: { register?: (def: unknown, handlers: unknown) => Promise<unknown> | unknown } }).rpc?.register?.(
      DynamicContextRpc,
      {
        async getSnapshot() {
          const entries: Record<string, DynamicContextEntry> = {}
          for (const [k, v] of dynamicStore.entries) {
            if (!k.includes("/")) continue
            entries[k] = {
              ...(v.limit !== undefined ? { limit: v.limit } : {}),
              ...(v.used !== undefined ? { used: v.used } : {}),
              ...(v.totalSlots !== undefined ? { totalSlots: v.totalSlots } : {}),
              ...(v.maxSubagents !== undefined ? { maxSubagents: v.maxSubagents } : {}),
            }
          }
          return { entries }
        },
        async setLimit({ modelKey, limit }: { modelKey: string; limit: number }) {
          if (modelKey && Number.isFinite(limit) && limit > 0) {
            await applyManualContextLimit(modelKey, Math.round(limit))
          }
          return { modelKey, limit }
        },
        async refresh({ providerID, modelID }: { providerID?: string; modelID?: string }) {
          const fallbackProvider = [...targetProviders][0] ?? "llamacpp"
          return checkModelContext({
            providerID: providerID ?? fallbackProvider,
            modelID: modelID ?? "default",
            force: true,
          })
        },
      },
    )

    await ctx.command.transform((editor) => {
      editor.add({
        name: "context",
        description: "Refresh dynamic model context from llama.cpp /props",
        execute: handleRefresh,
      })
      editor.add({
        name: "refresh-context",
        description: "Refresh dynamic model context from llama.cpp /props",
        execute: handleRefresh,
      })
      editor.add({
        name: "setContextLimit",
        description: "Override the context window token limit for the active or selected model",
        execute: handleSetContextLimit,
      })
      editor.add({
        name: "setcontextlimit",
        description: "Override the context window token limit for the active or selected model",
        execute: handleSetContextLimit,
      })
    })
  },
})

export default Plugin
