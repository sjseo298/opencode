export * as AgyUsage from "./agy-usage.js"

import { Option, Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

/** CLI invocation used by the Core builtin plugin and docs; single source of truth. */
export const AGY_USAGE_CMD = "agy usage --json"

/** Hint surfaced over the RPC result when the CLI reports an authentication problem. */
export const AGY_USAGE_AUTH_HINT = "Run `agy` and sign in to Antigravity, then retry."

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Nominal length of the Antigravity weekly quota window. */
export const WEEKLY_WINDOW_MS = 7 * DAY_MS
/** Nominal length of the Antigravity 5-hour smoothing window. */
export const FIVE_HOUR_WINDOW_MS = 5 * HOUR_MS

/**
 * Resolves a known `agy` quota window kind from the CLI's raw `window` string.
 * Unknown or future window kinds return `undefined` so callers can degrade gracefully.
 */
export function windowMs(window: string): number | undefined {
  const normalized = window.trim().toLowerCase()
  if (normalized === "weekly") return WEEKLY_WINDOW_MS
  if (normalized === "5h") return FIVE_HOUR_WINDOW_MS
  return undefined
}

/**
 * One rate-limit bucket inside a model group. `window` is the raw CLI string;
 * observed values are `"weekly"` and `"5h"`, but arbitrary future values pass through.
 */
export const BucketSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  window: Schema.String,
  /** CLI explanation of the bucket; omitted when quota is untouched. */
  description: optional(Schema.String),
  /** Fraction of the window quota still available, clamped to 0..1. */
  remainingFraction: Schema.Number,
  /** Epoch millis when the window resets. Absent when the CLI omits `reset_time` (untouched quota). */
  resetAt: optional(Schema.Number),
}).annotate({ identifier: "AgyUsage.Bucket" })

export type Bucket = typeof BucketSchema.Type

/** A model group sharing weekly and 5-hour limits (e.g. "Gemini Models"). */
export const GroupSchema = Schema.Struct({
  name: Schema.String,
  description: optional(Schema.String),
  buckets: Schema.Array(BucketSchema),
}).annotate({ identifier: "AgyUsage.Group" })

export type Group = typeof GroupSchema.Type

/** Normalized result of one `agy usage` check, served by `AgyUsageRpc.usage`. */
export const ResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  needsAuth: optional(Schema.Boolean),
  groups: Schema.Array(GroupSchema),
  /** CLI-level description of how the shared weekly/5h limits work. */
  description: optional(Schema.String),
  checkedAt: Schema.Number,
  error: optional(Schema.String),
  hint: optional(Schema.String),
}).annotate({ identifier: "AgyUsage.Result" })

export type Result = typeof ResultSchema.Type

const RawBucketSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  window: Schema.String,
  remaining_fraction: Schema.Number,
  description: optional(Schema.String),
  reset_time: optional(Schema.String),
})
type RawBucket = typeof RawBucketSchema.Type

const RawGroupSchema = Schema.Struct({
  name: Schema.String,
  description: optional(Schema.String),
  buckets: Schema.Array(RawBucketSchema),
})

const RawCommandSchema = Schema.Struct({
  name: optional(Schema.String),
  data: optional(
    Schema.Struct({
      description: optional(Schema.String),
      groups: optional(Schema.Array(RawGroupSchema)),
    }),
  ),
})

/** Raw stdout envelope of `agy usage --json`. Only fields relevant to quota are modeled. */
export const CliOutputSchema = Schema.Struct({
  status: Schema.String,
  response: optional(Schema.String),
  conversation_id: optional(Schema.String),
  command: optional(RawCommandSchema),
}).annotate({ identifier: "AgyUsage.CliOutput" })

export type CliOutput = typeof CliOutputSchema.Type

/** Auth-related CLI failures worth surfacing a re-login hint for. */
const AUTH_ERROR_PATTERN = /not\s+(?:logged|signed)\s+in|unauthori[sz]ed|authentication|login\s+required|credential/i

export type ParseResult =
  | { readonly ok: true; readonly groups: ReadonlyArray<Group>; readonly description?: string }
  | { readonly ok: false; readonly error: string; readonly needsAuth?: boolean }

const decodeJsonValueOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeCliOutputOption = Schema.decodeUnknownOption(CliOutputSchema)

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function toBucket(raw: RawBucket): Bucket {
  const resetAt = raw.reset_time ? Date.parse(raw.reset_time) : Number.NaN
  return {
    id: raw.id,
    name: raw.name,
    window: raw.window,
    ...(raw.description ? { description: raw.description } : {}),
    remainingFraction: clampFraction(raw.remaining_fraction),
    ...(Number.isFinite(resetAt) ? { resetAt } : {}),
  }
}

/**
 * Normalizes raw stdout from `agy usage --json` into typed groups. Total: never throws,
 * returning a tagged failure for invalid JSON, unexpected shapes, or non-`SUCCESS` status.
 */
export function parseCliJson(raw: string): ParseResult {
  const json = decodeJsonValueOption(raw)
  if (Option.isNone(json)) return { ok: false, error: `Invalid JSON from \`${AGY_USAGE_CMD}\`` }
  const output = decodeCliOutputOption(json.value)
  if (Option.isNone(output)) return { ok: false, error: `Unexpected JSON shape from \`${AGY_USAGE_CMD}\`` }
  const cli = output.value
  if (cli.status !== "SUCCESS") {
    const message = cli.response?.trim() || `agy usage reported status ${cli.status || "UNKNOWN"}`
    const needsAuth = AUTH_ERROR_PATTERN.test(message) || AUTH_ERROR_PATTERN.test(cli.status)
    return { ok: false, error: message, ...(needsAuth ? { needsAuth: true } : {}) }
  }
  const data = cli.command?.data
  const groups = data?.groups
  if (!groups || groups.length === 0) return { ok: false, error: `No quota groups in \`${AGY_USAGE_CMD}\` output` }
  return {
    ok: true,
    groups: groups.map((group) => ({
      name: group.name,
      ...(group.description ? { description: group.description } : {}),
      buckets: group.buckets.map(toBucket),
    })),
    ...(data?.description ? { description: data.description } : {}),
  }
}

/** Builds the wire `Result` for one parsed CLI reading; shared by the Core plugin and tests. */
export function buildResult(parsed: ParseResult, checkedAt: number): Result {
  if (parsed.ok) {
    return {
      ok: true,
      groups: parsed.groups,
      checkedAt,
      ...(parsed.description ? { description: parsed.description } : {}),
    }
  }
  return {
    ok: false,
    groups: [],
    checkedAt,
    error: parsed.error,
    ...(parsed.needsAuth ? { needsAuth: true, hint: AGY_USAGE_AUTH_HINT } : {}),
  }
}

/**
 * Pacing verdict for one bucket at a fixed moment:
 * - `exhausted`: no quota left in the window.
 * - `fresh`: quota is untouched (full).
 * - `unknown`: consumption exists but the reset deadline or window kind is not reported.
 * - `over-pace`: at the observed consumption rate the window drains before its reset, risking exhaustion.
 * - `on-pace`: projection leaves at most 10% unused at reset.
 * - `under-pace`: more than 10% of the window would be wasted at reset; raise daily/hourly consumption.
 */
export type AgyQuotaPace = "exhausted" | "fresh" | "unknown" | "under-pace" | "on-pace" | "over-pace"

/** Remaining-quota severity for badge coloring, independent of pace. */
export type AgyQuotaHealth = "critical" | "caution" | "healthy"

export interface BucketPacing {
  /** Nominal window length; undefined for unknown window kinds. */
  readonly windowLengthMs: number | undefined
  /** Whether the CLI reported a `reset_time` for this bucket. */
  readonly hasResetTime: boolean
  readonly elapsedMs: number
  readonly remainingMs: number
  /** Fraction of the window already elapsed, 0..1 (0 when the deadline is unknown). */
  readonly elapsedFraction: number
  readonly usedPercent: number
  readonly remainingPercent: number
  /** Average %/day that must be consumed from now to use the whole quota before reset. */
  readonly requiredDailyPercent: number
  /**
   * Practical %/day available to spend from now through reset, capped at `remainingPercent` when
   * less than a day remains, and falling back to `remainingPercent / windowDays` for fresh
   * untouched buckets that do not report a `reset_time` yet (e.g. 100% / 7 ≈ 14.3%/day).
   */
  readonly availableDailyPercent: number
  /** Same required rate expressed per hour; headline figure for 5-hour windows. */
  readonly requiredHourlyPercent: number
  /** Average %/day consumed so far in the window (floored at one hour of elapsed time). */
  readonly observedDailyPercent: number
  /** Linear projection of total usage at reset time; equals `usedPercent` without a deadline. */
  readonly projectedUsedPercent: number
  /** Quota left unused at reset if the observed pace holds, floored at 0. */
  readonly projectedWastePercent: number
  /** Days until full at the observed pace; undefined when nothing is being consumed. */
  readonly daysUntilExhaustion: number | undefined
  readonly willExhaustBeforeReset: boolean
  readonly pace: AgyQuotaPace
  /** Compact countdown like "3d 3h" / "2h 11m"; empty when no reset deadline is reported. */
  readonly resetsInLabel: string
  readonly health: AgyQuotaHealth
}

/**
 * Pure, deterministic pacing for one bucket. `agy` reports only the current remaining
 * fraction and the reset instant, so window progress is derived backwards from the
 * nominal window length (`weekly` = 7d, `5h` = 5h) and consumption is projected linearly
 * from the observed average pace — the same methodology Alibaba's monthly budget uses.
 */
export function computeBucketPacing(bucket: Bucket, now = Date.now()): BucketPacing {
  const remainingFraction = clampFraction(bucket.remainingFraction)
  const remainingPercent = remainingFraction * 100
  const usedPercent = 100 - remainingPercent
  const length = windowMs(bucket.window)
  const hasResetTime = bucket.resetAt !== undefined
  const remainingMs = hasResetTime ? Math.max(0, bucket.resetAt - now) : 0
  const elapsedMs = length !== undefined && hasResetTime ? Math.min(length, Math.max(0, length - remainingMs)) : 0
  const elapsedFraction = length ? Math.min(1, elapsedMs / length) : 0

  // Rate fields need both a reported deadline and a known window length to be meaningful;
  // otherwise keep them inert (0). The elapsed denominator is floored at one hour so a
  // just-started window cannot divide by ~0 and explode the pace projection (same guard as
  // the Alibaba monthly budget).
  const elapsedDays = hasResetTime && length !== undefined ? Math.max(1 / 24, elapsedMs / DAY_MS) : 0
  const observedDailyPercent = elapsedDays > 0 ? usedPercent / elapsedDays : 0
  const projectedUsedPercent = elapsedDays > 0 ? usedPercent + observedDailyPercent * (remainingMs / DAY_MS) : usedPercent
  const daysUntilExhaustion = observedDailyPercent > 0 ? remainingPercent / observedDailyPercent : undefined
  const requiredActive = hasResetTime && remainingMs > 0
  const requiredDailyPercent = requiredActive ? remainingPercent / (remainingMs / DAY_MS) : 0
  const requiredHourlyPercent = requiredActive ? remainingPercent / (remainingMs / HOUR_MS) : 0
  const availableDailyPercent =
    remainingFraction <= 0
      ? 0
      : requiredActive
        ? remainingPercent / Math.max(1, remainingMs / DAY_MS)
        : !hasResetTime && length !== undefined
          ? remainingPercent / Math.max(1, length / DAY_MS)
          : 0

  const pace: AgyQuotaPace =
    remainingFraction <= 0
      ? "exhausted"
      : remainingFraction >= 0.999
        ? "fresh"
        : !hasResetTime || length === undefined
          ? "unknown"
          : projectedUsedPercent >= 100
            ? "over-pace"
            : projectedUsedPercent >= 90
              ? "on-pace"
              : "under-pace"
  const health: AgyQuotaHealth = remainingPercent <= 10 ? "critical" : remainingPercent <= 30 ? "caution" : "healthy"

  return {
    windowLengthMs: length,
    hasResetTime,
    elapsedMs,
    remainingMs,
    elapsedFraction,
    usedPercent,
    remainingPercent,
    requiredDailyPercent,
    availableDailyPercent,
    requiredHourlyPercent,
    observedDailyPercent,
    projectedUsedPercent,
    projectedWastePercent: Math.max(0, 100 - projectedUsedPercent),
    daysUntilExhaustion,
    willExhaustBeforeReset: hasResetTime && projectedUsedPercent >= 100,
    pace,
    resetsInLabel: hasResetTime ? formatCountdown(remainingMs) : "",
    health,
  }
}

/** Compact countdown: "3d 3h", "2h 11m", "11m", or "reset due" at/past the deadline. */
export function formatCountdown(ms: number): string {
  if (ms <= 0) return "reset due"
  const totalMinutes = Math.floor(ms / MINUTE_MS)
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor(totalMinutes / 60) % 24
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

export interface BucketSummary {
  readonly bucket: Bucket
  readonly pacing: BucketPacing
}

export interface GroupSummary {
  readonly weekly: BucketSummary | undefined
  readonly fiveHour: BucketSummary | undefined
}

/**
 * Splits a group's buckets by known window kind so views can headline the weekly quota
 * and show the 5-hour smoothing state side by side.
 */
export function summarizeGroup(group: Group, now = Date.now()): GroupSummary {
  return { weekly: bucketForWindow(group, "weekly", now), fiveHour: bucketForWindow(group, "5h", now) }
}

function bucketForWindow(group: Group, window: string, now: number): BucketSummary | undefined {
  const bucket = group.buckets.find((item) => item.window.trim().toLowerCase() === window)
  if (!bucket) return undefined
  return { bucket, pacing: computeBucketPacing(bucket, now) }
}

export const AgyUsageRpc = Rpc.define({
  id: "agy.usage",
  methods: {
    usage: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ refresh: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(ResultSchema),
    },
  },
  events: {},
})
