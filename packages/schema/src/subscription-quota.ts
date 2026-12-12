export * as SubscriptionQuota from "./subscription-quota.js"

import { Option, Schema } from "effect"
import { AlibabaUsage } from "./alibaba-usage.js"
import { AgyUsage } from "./agy-usage.js"
import { CopilotUsage } from "./copilot-usage.js"
import { Rpc } from "./rpc.js"
import { NonNegativeInt, optional } from "./schema.js"

/** Current shape version of `session.metadata.subscriptionQuota`. */
export const VERSION = 1

/** Key under which the unified per-session quota state is persisted in `session.metadata`. */
export const METADATA_KEY = "subscriptionQuota"

/**
 * One normalized quota reading taken from an `AlibabaUsage.TokenPlan` result or a single
 * Antigravity bucket. `usedPercent` is always the provider-side cumulative usage of the
 * current quota cycle (0..100), so a monthly/window reset surfaces as a drop toward 0.
 */
export const ReadingSchema = Schema.Struct({
  usedPercent: Schema.Number,
  checkedAt: Schema.Number,
  resetAt: optional(Schema.Number),
}).annotate({ identifier: "SubscriptionQuota.Reading" })

export type Reading = typeof ReadingSchema.Type

/** Boundary or trigger that produced a capture. */
export type CapturePhase = "spanStart" | "spanEnd" | "refresh"

/**
 * Pure per-entity quota tracker. Accumulates every positive usage delta observed for the
 * session across turns, provider reporting lag, terminal `agy` runs, and manual refreshes:
 * - `baselinePercent`/`baselineAt`: first reading captured for this session (never re-anchored).
 * - `anchorPercent`/`anchorAt`: high-water mark within the current quota cycle already
 *   accounted for in `consumedPercent` (prevents backend jitter/dips from double-counting).
 * - `consumedPercent`: cumulative consumption credited for this session. It may exceed 100
 *   when the provider cycle reset during a long session; views clamp it for display.
 * - `latestPercent`/`latestAt`: most recent reading, for global-state display.
 * - `open`: true while a session turn is in flight (`spanStart` -> `spanEnd`); `refresh`
 *   preserves it.
 * A cycle reset is recognized only when `resetAt` shifts beyond jitter tolerance (or an
 * active bucket drops all the way to 0% used with `resetAt` cleared). On a real reset,
 * `reading.usedPercent` is credited as post-reset consumption if it dropped below the prior
 * anchor (0 when untouched or when the deadline moved without a drop). Same-cycle dips
 * credit 0 and preserve the high-water `anchorPercent`.
 */
export const TrackerSchema = Schema.Struct({
  baselinePercent: Schema.Number,
  baselineAt: Schema.Number,
  anchorPercent: Schema.Number,
  anchorAt: Schema.Number,
  anchorResetAt: optional(Schema.Number),
  latestPercent: Schema.Number,
  latestAt: Schema.Number,
  consumedPercent: Schema.Number,
  open: Schema.Boolean,
  resetAt: optional(Schema.Number),
}).annotate({ identifier: "SubscriptionQuota.Tracker" })

export type Tracker = typeof TrackerSchema.Type

/** Antigravity trackers for the two known window kinds of one model group. */
export const GroupTrackersSchema = Schema.Struct({
  weekly: optional(TrackerSchema),
  fiveHour: optional(TrackerSchema),
}).annotate({ identifier: "SubscriptionQuota.GroupTrackers" })

export type GroupTrackers = typeof GroupTrackersSchema.Type

/** Durable multi-subscription per-session quota state stored under `session.metadata.subscriptionQuota`. */
export const InfoSchema = Schema.Struct({
  version: Schema.Literal(VERSION),
  updatedAt: Schema.Number,
  alibaba: optional(TrackerSchema),
  agy: optional(Schema.Record(Schema.String, GroupTrackersSchema)),
  copilot: optional(TrackerSchema),
}).annotate({ identifier: "SubscriptionQuota.Info" })

export type Info = typeof InfoSchema.Type

const decodeInfoOption = Schema.decodeUnknownOption(InfoSchema)

/** Safely decodes a persisted `session.metadata.subscriptionQuota` value; unknown shapes yield undefined. */
export function normalize(raw: unknown): Info | undefined {
  return Option.getOrUndefined(decodeInfoOption(raw))
}

/** Converts a Token Plan RPC result into a trackable reading, or undefined when unusable. */
export function fromTokenPlan(plan: AlibabaUsage.TokenPlan): Reading | undefined {
  if (!plan.ok || !plan.hasQuotaData) return undefined
  return {
    usedPercent: clampPercent(plan.usedPercent),
    checkedAt: plan.checkedAt,
    ...(plan.resetAt !== undefined ? { resetAt: plan.resetAt } : {}),
  }
}

export type AgyWindowKind = "weekly" | "fiveHour"

/** Maps the raw agy window string to a tracked kind; unknown windows are not tracked. */
export function agyWindowKind(window: string): AgyWindowKind | undefined {
  const normalized = window.trim().toLowerCase()
  if (normalized === "weekly") return "weekly"
  if (normalized === "5h") return "fiveHour"
  return undefined
}

/** Converts one agy bucket into a reading; untouched fresh buckets (100% remaining) read as 0% used. */
export function fromAgyBucket(bucket: AgyUsage.Bucket, checkedAt: number): Reading | undefined {
  if (!agyWindowKind(bucket.window)) return undefined
  return {
    usedPercent: clampPercent(100 - clampFraction(bucket.remainingFraction) * 100),
    checkedAt,
    ...(bucket.resetAt !== undefined ? { resetAt: bucket.resetAt } : {}),
  }
}

/**
 * Derives readings from an Antigravity RPC result. Failure results (auth missing, CLI
 * missing, unparsable output) produce no readings so stored trackers are left untouched.
 */
export function fromAgyResult(result: AgyUsage.Result): Array<{ group: string; window: AgyWindowKind; reading: Reading }> {
  if (!result.ok) return []
  return result.groups.flatMap((group) =>
    group.buckets.flatMap((bucket) => {
      const window = agyWindowKind(bucket.window)
      const reading = fromAgyBucket(bucket, result.checkedAt)
      if (!window || !reading) return []
      return [{ group: group.name, window, reading }]
    }),
  )
}

/** Converts a GitHub Copilot RPC result into a trackable reading, or undefined when unusable/unlimited. */
export function fromCopilotResult(result: CopilotUsage.Result): Reading | undefined {
  if (!result.ok || !result.quota || result.quota.unlimited) return undefined
  return {
    usedPercent: clampPercent(result.quota.percentUsed),
    checkedAt: result.checkedAt,
    ...(result.resetAt !== undefined ? { resetAt: result.resetAt } : {}),
  }
}

/** Ignore small provider clock/rounding jitter in `resetAt` when detecting a new cycle. */
const RESET_AT_TOLERANCE_MS = 60_000

/**
 * Advances one tracker with a fresh reading. Pure function; session identity and storage
 * concerns live in the caller (the Core capture plugin).
 */
export function observeTracker(existing: Tracker | undefined, reading: Reading, phase: CapturePhase): Tracker {
  if (!existing) return freshTracker(reading, phase)

  const reset = resetDetected(existing, reading)
  const delta = reset
    ? reading.usedPercent < existing.anchorPercent
      ? reading.usedPercent
      : 0
    : Math.max(0, reading.usedPercent - existing.anchorPercent)
  const anchorPercent = reset ? reading.usedPercent : Math.max(existing.anchorPercent, reading.usedPercent)
  const anchorResetAt = reset ? reading.resetAt : (reading.resetAt ?? existing.anchorResetAt)
  const open = phase === "refresh" ? existing.open : phase === "spanStart"
  // Re-anchoring clears stale deadlines on a real reset so a subsequent touched reading
  // after an untouched agy reset (which omits reset_time) is not mistaken for a second reset.
  const { anchorResetAt: _stale, ...rebased } = withLatest(existing, reading)
  return {
    ...rebased,
    open,
    consumedPercent: existing.consumedPercent + delta,
    anchorPercent,
    anchorAt: reading.checkedAt,
    ...(anchorResetAt !== undefined ? { anchorResetAt } : {}),
  }
}

function freshTracker(reading: Reading, phase: CapturePhase): Tracker {
  return {
    baselinePercent: reading.usedPercent,
    baselineAt: reading.checkedAt,
    anchorPercent: reading.usedPercent,
    anchorAt: reading.checkedAt,
    latestPercent: reading.usedPercent,
    latestAt: reading.checkedAt,
    consumedPercent: 0,
    open: phase === "spanStart",
    ...(reading.resetAt !== undefined ? { anchorResetAt: reading.resetAt, resetAt: reading.resetAt } : {}),
  }
}

function resetDetected(tracker: Tracker, reading: Reading): boolean {
  if (tracker.anchorResetAt !== undefined && reading.resetAt !== undefined) {
    return Math.abs(reading.resetAt - tracker.anchorResetAt) > RESET_AT_TOLERANCE_MS
  }
  if (tracker.anchorResetAt !== undefined && reading.resetAt === undefined) {
    return reading.usedPercent === 0
  }
  return tracker.anchorPercent > 0 && reading.usedPercent === 0
}

function withLatest(tracker: Tracker, reading: Reading): Tracker {
  const resetAt = reading.resetAt ?? tracker.resetAt
  return {
    ...tracker,
    latestPercent: reading.usedPercent,
    latestAt: reading.checkedAt,
    ...(resetAt !== undefined ? { resetAt } : {}),
  }
}

export interface CaptureInput {
  existing: Info | undefined
  phase: CapturePhase
  alibaba?: AlibabaUsage.TokenPlan
  agy?: AgyUsage.Result
  copilot?: CopilotUsage.Result
}

/**
 * Produces the next durable `subscriptionQuota` value from the RPC readings collected at a
 * span boundary. Returns undefined when no usable reading arrived (all providers failed),
 * so the caller never writes nor bumps metadata without new facts. Entities without a
 * fresh reading keep their stored tracker untouched.
 */
export function capture(input: CaptureInput): Info | undefined {
  const alibabaReading = input.alibaba ? fromTokenPlan(input.alibaba) : undefined
  const agyReadings = input.agy ? fromAgyResult(input.agy) : []
  const copilotReading = input.copilot ? fromCopilotResult(input.copilot) : undefined
  if (!alibabaReading && agyReadings.length === 0 && !copilotReading) return undefined

  const current = input.existing
  let alibaba = current?.alibaba
  if (alibabaReading) alibaba = observeTracker(alibaba, alibabaReading, input.phase)

  let copilot = current?.copilot
  if (copilotReading) copilot = observeTracker(copilot, copilotReading, input.phase)

  const agy = { ...current?.agy }
  for (const entry of agyReadings) {
    const group = agy[entry.group] ?? {}
    agy[entry.group] = { ...group, [entry.window]: observeTracker(group[entry.window], entry.reading, input.phase) }
  }

  const updatedAt = Math.max(
    current?.updatedAt ?? 0,
    alibabaReading?.checkedAt ?? 0,
    copilotReading?.checkedAt ?? 0,
    ...agyReadings.map((entry) => entry.reading.checkedAt),
  )
  return {
    version: VERSION,
    updatedAt,
    ...(alibaba ? { alibaba } : {}),
    ...(Object.keys(agy).length > 0 ? { agy } : {}),
    ...(copilot ? { copilot } : {}),
  }
}

/** Clamped, display-ready view of one tracker. */
export interface TrackerSummary {
  readonly baselinePercent: number
  readonly latestPercent: number
  /** Raw cumulative consumption credited during active spans; may exceed 100 across provider resets. */
  readonly consumedPercent: number
  /** `consumedPercent` clamped to 0..100 for progress rendering. */
  readonly displayConsumedPercent: number
  readonly open: boolean
  readonly updatedAt: number
  readonly resetAt?: number
}

export interface GroupSummary {
  readonly name: string
  readonly weekly?: TrackerSummary
  readonly fiveHour?: TrackerSummary
}

export interface Summary {
  readonly alibaba?: TrackerSummary
  readonly copilot?: TrackerSummary
  readonly groups: ReadonlyArray<GroupSummary>
}

/** Builds the UI-ready view of a session's quota state; undefined when nothing is tracked. */
export function summarize(info: Info | undefined): Summary | undefined {
  if (!info) return undefined
  const groups: GroupSummary[] = Object.entries(info.agy ?? {}).map(([name, trackers]) => ({
    name,
    ...(trackers.weekly ? { weekly: summarizeTracker(trackers.weekly) } : {}),
    ...(trackers.fiveHour ? { fiveHour: summarizeTracker(trackers.fiveHour) } : {}),
  }))
  return {
    ...(info.alibaba ? { alibaba: summarizeTracker(info.alibaba) } : {}),
    ...(info.copilot ? { copilot: summarizeTracker(info.copilot) } : {}),
    groups,
  }
}

function summarizeTracker(tracker: Tracker): TrackerSummary {
  return {
    baselinePercent: tracker.baselinePercent,
    latestPercent: tracker.latestPercent,
    consumedPercent: tracker.consumedPercent,
    displayConsumedPercent: clampPercent(tracker.consumedPercent),
    open: tracker.open,
    updatedAt: tracker.latestAt,
    ...(tracker.resetAt !== undefined ? { resetAt: tracker.resetAt } : {}),
  }
}

/** Formats the session-consumed delta with a leading `+`, e.g. `+0%`, `+<0.01%`, `+0.45%`. */
export function formatDelta(tracker: Tracker | TrackerSummary): string {
  const percent = "displayConsumedPercent" in tracker ? tracker.displayConsumedPercent : clampPercent(tracker.consumedPercent)
  return `+${AlibabaUsage.formatQuotaPercent(percent)}`
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value))
}

export const RefreshInputSchema = Schema.Struct({
  sessionID: Schema.String,
  minIntervalMs: optional(NonNegativeInt),
}).annotate({ identifier: "SubscriptionQuota.RefreshInput" })

export type RefreshInput = typeof RefreshInputSchema.Type

export const RefreshResultSchema = Schema.Struct({
  alibaba: optional(AlibabaUsage.TokenPlanSchema),
  agy: optional(AgyUsage.ResultSchema),
  copilot: optional(CopilotUsage.ResultSchema),
  quota: optional(InfoSchema),
}).annotate({ identifier: "SubscriptionQuota.RefreshResult" })

export type RefreshResult = typeof RefreshResultSchema.Type

export const SubscriptionQuotaRpc = Rpc.define({
  id: "subscription.quota",
  methods: {
    refresh: {
      input: Schema.toStandardSchemaV1(RefreshInputSchema),
      output: Schema.toStandardSchemaV1(RefreshResultSchema),
    },
  },
  events: {},
})
