export * as CompactionHeuristic from "./compaction-heuristic.js"

import { Option, Schema } from "effect"
import fs from "node:fs"
import path from "node:path"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Global } from "@opencode/util/global"
import { UnifiedKV } from "./unified-kv.js"

export type ModelRefLike = { readonly providerID: string; readonly id: string }

const RESERVE_MIN = 16_384
const RESERVE_SHARE = 0.15
const DEGRADATION_RATIO = 0.75
const RECOVERY_PROBE_THRESHOLD = 0.8
const RECOVERY_STEP_MULTIPLIER = 1.25

const ObservationSchema = Schema.Struct({
  modelKey: Schema.String,
  configuredWindow: Schema.Number,
  observedEffectiveWindow: Schema.optional(Schema.Number),
  lastSucceededTokens: Schema.Number,
  lastSummaryTokens: Schema.Number,
  lastRejections: Schema.Number,
  degraded: Schema.Boolean,
  updatedAt: Schema.Number,
})

const StoreSchema = Schema.Record(Schema.String, ObservationSchema)

export type CompactionModelObservation = typeof ObservationSchema.Type

const decodeStore = Schema.decodeUnknownOption(Schema.fromJsonString(StoreSchema))

let cache: Record<string, CompactionModelObservation> | undefined
let configuredModelRef: ModelRefLike | undefined

export function setConfiguredCompactionModel(ref: ModelRefLike | undefined) {
  configuredModelRef = ref
}

export function getConfiguredCompactionModel(): ModelRefLike | undefined {
  return configuredModelRef
}

function storePath() {
  return path.join(Global.Path.state, "compaction-context-stats.json")
}

function loadStore(): Record<string, CompactionModelObservation> {
  if (cache) return cache
  const file = storePath()
  if (!fs.existsSync(file)) {
    cache = {}
    return cache
  }
  const raw = fs.readFileSync(file, "utf8")
  cache = Option.getOrUndefined(decodeStore(raw)) ?? {}
  return cache
}

function saveStore(next: Record<string, CompactionModelObservation>) {
  cache = next
  const file = storePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(next, null, 2))
}

export function modelKey(ref: ModelRefLike): string {
  return `${ref.providerID}/${ref.id}`
}

/** True when a dedicated compaction model is configured and differs from the session's active model. */
export function isDedicatedCompactionModel(
  configured: ModelRefLike | undefined,
  active: ModelRefLike,
): boolean {
  if (!configured) return false
  return configured.providerID !== active.providerID || configured.id !== active.id
}

export function getObservation(ref: ModelRefLike): CompactionModelObservation | undefined {
  return loadStore()[modelKey(ref)]
}

/**
 * Resolves the effective context window for a dedicated compaction model.
 * Uses the user-configured `compaction.context_window` (default 256k), capped by any lower
 * effective window previously observed by the runtime heuristic.
 */
export function resolveEffectiveCompactorWindow(
  configuredWindow: number | undefined,
  observation: CompactionModelObservation | undefined,
): number {
  const configured = configuredWindow ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW
  if (observation?.observedEffectiveWindow && observation.observedEffectiveWindow > 0) {
    return Math.min(configured, observation.observedEffectiveWindow)
  }
  return configured
}

/**
 * Computes the automatic compaction threshold when a dedicated compaction model is used.
 * Instead of reserving 15% of the executor's window (meant for same-model summarization),
 * uses a fixed reply margin on the executor and caps by the dedicated compactor's effective window.
 */
export function calculateDedicatedCeiling(input: {
  execWindow: number
  compactorWindow: number
  buffer?: number | string
  otherTreeTokens?: number
}): number {
  const compactorCeiling = Math.max(RESERVE_MIN, input.compactorWindow - RESERVE_MIN)
  if (input.execWindow <= 0) return compactorCeiling

  const explicitBuffer =
    typeof input.buffer === "string"
      ? Math.round((input.execWindow * Number.parseFloat(input.buffer)) / 100)
      : input.buffer
  const execReserve =
    explicitBuffer !== undefined && explicitBuffer < input.execWindow
      ? explicitBuffer
      : input.execWindow >= 2 * RESERVE_MIN
        ? RESERVE_MIN
        : Math.floor(input.execWindow * RESERVE_SHARE)

  const execCeiling = UnifiedKV.calculateAdjustedCeiling(input.execWindow - execReserve, input.otherTreeTokens ?? 0)
  return Math.min(execCeiling, compactorCeiling)
}

/**
 * Records the observed context usage after a dedicated compaction completes.
 * Returns a user-facing warning message if the observed effective context dropped significantly
 * below the configured expectation (< 75%).
 */
export function recordObservation(input: {
  ref: ModelRefLike
  configuredWindow: number | undefined
  succeededInputTokens: number
  succeededOutputTokens: number
  rejections: number
  acceptedTarget?: number
  now?: number
}): { observation: CompactionModelObservation; warning?: string } {
  const key = modelKey(input.ref)
  const configured = input.configuredWindow ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW
  const store = { ...loadStore() }
  const prev = store[key]
  const totalSucceeded = Math.max(0, Math.round(input.succeededInputTokens + input.succeededOutputTokens))

  // Reset stale observations whenever the configured window changes.
  let observedEffectiveWindow = prev && prev.configuredWindow === configured ? prev.observedEffectiveWindow : undefined
  if (input.rejections > 0) {
    const inferred = Math.max(totalSucceeded, Math.round(input.acceptedTarget ?? 0))
    if (inferred > 0) {
      observedEffectiveWindow =
        observedEffectiveWindow !== undefined ? Math.min(observedEffectiveWindow, inferred) : inferred
    }
  } else if (observedEffectiveWindow !== undefined) {
    if (totalSucceeded > observedEffectiveWindow) {
      // The model successfully handled a larger context than previously capped; raise the heuristic ceiling.
      observedEffectiveWindow = totalSucceeded >= configured ? undefined : totalSucceeded
    } else if (totalSucceeded >= Math.floor(observedEffectiveWindow * RECOVERY_PROBE_THRESHOLD)) {
      // Because `resolveEffectiveCompactorWindow` caps future compactions to `observedEffectiveWindow`,
      // `totalSucceeded` cannot exceed the cap on its own. When a compaction succeeds cleanly with 0
      // rejections near the cap, step the ceiling back up toward `configured` so a one-off shrink
      // never traps the model below its real context window permanently.
      const stepped = Math.round(observedEffectiveWindow * RECOVERY_STEP_MULTIPLIER)
      observedEffectiveWindow = stepped >= configured ? undefined : stepped
    }
  }

  const degraded =
    observedEffectiveWindow !== undefined &&
    observedEffectiveWindow > 0 &&
    observedEffectiveWindow < Math.floor(configured * DEGRADATION_RATIO)

  const observation: CompactionModelObservation = {
    modelKey: key,
    configuredWindow: configured,
    ...(observedEffectiveWindow !== undefined ? { observedEffectiveWindow } : {}),
    lastSucceededTokens: totalSucceeded,
    lastSummaryTokens: Math.max(0, Math.round(input.succeededOutputTokens)),
    lastRejections: input.rejections,
    degraded,
    updatedAt: input.now ?? Date.now(),
  }

  store[key] = observation
  saveStore(store)

  // Only emit the warning when this compaction actually suffered rejections; never spam it on clean runs.
  const warning =
    input.rejections > 0 && degraded
      ? `⚠️ Compaction model warning (${key}): observed effective context (~${Math.round(observedEffectiveWindow! / 1000)}k tokens) is significantly below the configured ${Math.round(configured / 1000)}k context window. Consider lowering compaction.context_window or switching the compaction model.`
      : undefined

  return { observation, warning }
}

/** Test-only helper to clear the in-memory heuristic cache. */
export function resetCacheForTest() {
  cache = undefined
}
