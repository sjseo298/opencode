import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SubscriptionQuota } from "../src/subscription-quota.js"
import type { AlibabaUsage } from "../src/alibaba-usage.js"
import type { AgyUsage } from "../src/agy-usage.js"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0)

function tokenPlan(usedPercent: number, checkedAt: number, resetAt?: number): AlibabaUsage.TokenPlan {
  return {
    ok: true,
    hasQuotaData: true,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    checkedAt,
    ...(resetAt !== undefined ? { resetAt } : {}),
  }
}

function agyResult(groups: ReadonlyArray<AgyUsage.Group>, checkedAt: number): AgyUsage.Result {
  return { ok: true, groups, checkedAt }
}

function bucket(id: string, window: string, remainingFraction: number, resetAt?: number): AgyUsage.Bucket {
  return { id, name: `${window} limit`, window, remainingFraction, ...(resetAt !== undefined ? { resetAt } : {}) }
}

const cycleA = T0 + 20 * DAY
const cycleB = T0 + 50 * DAY

test("normalize accepts the versioned shape and rejects legacy or malformed values", () => {
  const valid: SubscriptionQuota.Info = {
    version: 1,
    updatedAt: T0,
    alibaba: {
      baselinePercent: 10,
      baselineAt: T0,
      anchorPercent: 10,
      anchorAt: T0,
      latestPercent: 10,
      latestAt: T0,
      consumedPercent: 0,
      open: false,
    },
  }
  expect(SubscriptionQuota.normalize(valid)).toEqual(valid)
  // Legacy alibabaQuota-shaped objects (no version) and wrong versions are ignored.
  expect(
    SubscriptionQuota.normalize({ baselinePercent: 1, baselineAt: 1, currentPercent: 2, updatedAt: 1 }),
  ).toBeUndefined()
  expect(SubscriptionQuota.normalize({ ...valid, version: 2 })).toBeUndefined()
  expect(SubscriptionQuota.normalize(undefined)).toBeUndefined()
})

test("schema encodes without undefined optional keys", () => {
  const encoded = Schema.encodeSync(SubscriptionQuota.InfoSchema)({
    version: 1,
    updatedAt: T0,
    alibaba: undefined,
  })
  expect(encoded).toEqual({ version: 1, updatedAt: T0 })
})

test("capture returns undefined when no provider produced a usable reading", () => {
  const failed = { ok: false, hasQuotaData: false, usedPercent: 0, remainingPercent: 0, checkedAt: T0 }
  const agy = { ok: false, groups: [], checkedAt: T0, error: "agy not installed" }
  expect(SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: failed, agy })).toBeUndefined()
})

test("span start then end credits the active-turn delta and re-anchors on close", () => {
  const opened = SubscriptionQuota.capture({
    existing: undefined,
    phase: "spanStart",
    alibaba: tokenPlan(10, T0, cycleA),
  })!
  expect(opened.alibaba).toMatchObject({ baselinePercent: 10, anchorPercent: 10, latestPercent: 10, open: true })

  const closed = SubscriptionQuota.capture({ existing: opened, phase: "spanEnd", alibaba: tokenPlan(14, T0 + HOUR, cycleA) })!
  expect(closed.alibaba).toMatchObject({
    baselinePercent: 10,
    anchorPercent: 14,
    latestPercent: 14,
    consumedPercent: 4,
    open: false,
  })
  expect(closed.updatedAt).toBe(T0 + HOUR)
})

test("positive usage between turns (provider lag or terminal agy) is accumulated rather than dropped", () => {
  // Turn 1: 10 -> 14 (+4). Between-turn lag or terminal agy rise to 15 (+1) is preserved.
  // Turn 2: 15 -> 17 (+2), total +7.
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(10, T0, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(14, T0 + HOUR, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanStart", alibaba: tokenPlan(15, T0 + 6 * HOUR, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(17, T0 + 7 * HOUR, cycleA) })!
  expect(info.alibaba!.consumedPercent).toBe(7)
  expect(info.alibaba!.baselinePercent).toBe(10)
  expect(info.alibaba!.open).toBe(false)
})

test("steer re-emitting spanStart credits interim consumption without double counting on spanEnd", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(20, T0, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanStart", alibaba: tokenPlan(23, T0 + 5 * 60_000, cycleA) })!
  expect(info.alibaba).toMatchObject({ anchorPercent: 23, open: true, latestPercent: 23, consumedPercent: 3 })
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(26, T0 + 10 * 60_000, cycleA) })!
  expect(info.alibaba!.consumedPercent).toBe(6)
})

test("billing-cycle reset credits post-reset consumption and resumes crediting normally", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(90, T0, cycleA) })!
  // The month reset during the turn: usage rolled over from 90 -> 0 -> 3.
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(3, T0 + 2 * HOUR, cycleB) })!
  expect(info.alibaba!.consumedPercent).toBe(3)
  expect(info.alibaba!.anchorPercent).toBe(3)
  expect(info.alibaba!.anchorResetAt).toBe(cycleB)
  expect(info.alibaba!.latestPercent).toBe(3)

  // Next turn in the fresh cycle credits normally (3 -> 6 = +3, total 6).
  info = SubscriptionQuota.capture({ existing: info, phase: "spanStart", alibaba: tokenPlan(3, T0 + 3 * HOUR, cycleB) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(6, T0 + 4 * HOUR, cycleB) })!
  expect(info.alibaba!.consumedPercent).toBe(6)
})

test("moved reset deadline alone is treated as a reset even without a visible drop", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(50, T0, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(55, T0 + HOUR, cycleB) })!
  expect(info.alibaba!.consumedPercent).toBe(0)
  expect(info.alibaba!.anchorResetAt).toBe(cycleB)
})

test("after a full reset that hides reset_time, the next touched reading still credits", () => {
  // agy weekly bucket: 30% used with a deadline, then fully reset (untouched buckets omit
  // reset_time), then touched again in the new window with a new deadline.
  let info = SubscriptionQuota.capture({
    existing: undefined,
    phase: "spanStart",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.7, cycleA)] }], T0),
  })!
  info = SubscriptionQuota.capture({
    existing: info,
    phase: "spanEnd",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 1)] }], T0 + HOUR),
  })!
  expect(info.agy!["Gemini Models"]!.weekly!.consumedPercent).toBe(0)
  expect(info.agy!["Gemini Models"]!.weekly!.anchorResetAt).toBeUndefined()

  info = SubscriptionQuota.capture({
    existing: info,
    phase: "spanStart",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.95, cycleB)] }], T0 + 2 * HOUR),
  })!
  info = SubscriptionQuota.capture({
    existing: info,
    phase: "spanEnd",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.85, cycleB)] }], T0 + 3 * HOUR),
  })!
  // Both the 0% -> 5% rise and the 5% -> 15% turn rise are credited (+15%).
  expect(info.agy!["Gemini Models"]!.weekly!.consumedPercent).toBeCloseTo(15, 6)
})

test("agy capture tracks weekly and 5h windows per group and ignores unknown windows", () => {
  const info = SubscriptionQuota.capture({
    existing: undefined,
    phase: "spanStart",
    agy: agyResult(
      [
        { name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.8586, cycleA), bucket("g-5h", "5h", 0.8758, T0 + 2 * HOUR)] },
        { name: "Claude and GPT models", buckets: [bucket("3p-w", "weekly", 1), bucket("3p-x", "monthly", 0.5)] },
      ],
      T0,
    ),
  })!
  const gemini = info.agy!["Gemini Models"]!
  expect(gemini.weekly!.baselinePercent).toBeCloseTo(14.14, 2)
  expect(gemini.weekly!.open).toBe(true)
  expect(gemini.fiveHour!.baselinePercent).toBeCloseTo(12.42, 2)
  expect(gemini.fiveHour!.open).toBe(true)
  const thirdParty = info.agy!["Claude and GPT models"]!
  // Untouched weekly at 100% remaining reads as 0 used; the unknown "monthly" window is not tracked.
  expect(thirdParty.weekly).toMatchObject({ baselinePercent: 0 })
  expect(thirdParty.fiveHour).toBeUndefined()
})

test("failed agy results leave stored group trackers untouched", () => {
  const base = SubscriptionQuota.capture({
    existing: undefined,
    phase: "spanStart",
    alibaba: tokenPlan(10, T0, cycleA),
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 0.9, cycleA)] }], T0),
  })!
  const agySnapshot = base.agy!["Gemini Models"]!
  const next = SubscriptionQuota.capture({
    existing: base,
    phase: "spanEnd",
    alibaba: tokenPlan(12, T0 + HOUR, cycleA),
    agy: { ok: false, groups: [], checkedAt: T0 + HOUR, error: "not logged in", needsAuth: true },
  })!
  expect(next.agy!["Gemini Models"]).toEqual(agySnapshot)
  expect(next.alibaba).toMatchObject({ consumedPercent: 2, open: false })
})

test("summarize clamps display delta to 0..100 while keeping raw accumulation", () => {
  const raw: SubscriptionQuota.Info = {
    version: 1,
    updatedAt: T0,
    alibaba: {
      baselinePercent: 0,
      baselineAt: T0,
      anchorPercent: 20,
      anchorAt: T0,
      latestPercent: 120,
      latestAt: T0,
      consumedPercent: 120,
      open: false,
    },
  }
  const summary = SubscriptionQuota.summarize(raw)!
  expect(summary.alibaba).toMatchObject({ consumedPercent: 120, displayConsumedPercent: 100, open: false })
  expect(summary.alibaba!.updatedAt).toBe(T0)
  expect(summary.groups).toEqual([])
  expect(SubscriptionQuota.summarize(undefined)).toBeUndefined()
})

test("formatDelta reuses the shared percent formatting", () => {
  const tracker: SubscriptionQuota.Tracker = {
    baselinePercent: 0,
    baselineAt: T0,
    anchorPercent: 0,
    anchorAt: T0,
    latestPercent: 5,
    latestAt: T0,
    consumedPercent: 0.45,
    open: false,
  }
  expect(SubscriptionQuota.formatDelta(tracker)).toBe("+0.45%")
  const zero = { ...tracker, consumedPercent: 0 }
  expect(SubscriptionQuota.formatDelta(zero)).toBe("+0%")
  const summary = SubscriptionQuota.summarize({ version: 1, updatedAt: T0, alibaba: { ...tracker, consumedPercent: 250 } })!
  expect(SubscriptionQuota.formatDelta(summary.alibaba!)).toBe("+100%")
})

test("manual refresh phase credits consumption while preserving open state and stays idempotent", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(10, T0, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(14, T0 + HOUR, cycleA) })!
  // Idle manual refresh picks up delayed or terminal consumption (+6%) and keeps open: false.
  info = SubscriptionQuota.capture({ existing: info, phase: "refresh", alibaba: tokenPlan(20, T0 + 2 * HOUR, cycleA) })!
  expect(info.alibaba).toMatchObject({ consumedPercent: 10, latestPercent: 20, anchorPercent: 20, open: false })
  // Repeated refresh with same reading is idempotent (+0%).
  const repeated = SubscriptionQuota.capture({ existing: info, phase: "refresh", alibaba: tokenPlan(20, T0 + 2 * HOUR + 5_000, cycleA) })!
  expect(repeated.alibaba!.consumedPercent).toBe(10)
  // Refresh during an active turn keeps open: true and avoids double-counting at spanEnd.
  let active = SubscriptionQuota.capture({ existing: repeated, phase: "spanStart", alibaba: tokenPlan(20, T0 + 3 * HOUR, cycleA) })!
  active = SubscriptionQuota.capture({ existing: active, phase: "refresh", alibaba: tokenPlan(22, T0 + 3 * HOUR + 10_000, cycleA) })!
  expect(active.alibaba).toMatchObject({ consumedPercent: 12, open: true })
  active = SubscriptionQuota.capture({ existing: active, phase: "spanEnd", alibaba: tokenPlan(25, T0 + 4 * HOUR, cycleA) })!
  expect(active.alibaba).toMatchObject({ consumedPercent: 15, open: false })
})

test("same-cycle usage dips and backend jitter do not trigger false resets or double-count", () => {
  // Reproduces real agy readings where remaining_fraction fluctuates slightly upward
  // (usedPercent dips from 28.65% to 27.78%) within the exact same weekly resetAt.
  let info = SubscriptionQuota.capture({
    existing: undefined,
    phase: "spanStart",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 1 - 0.2865, cycleA)] }], T0),
  })!
  // Dip within the same cycle must credit 0 (never +27.78%) and keep the high-water anchor.
  info = SubscriptionQuota.capture({
    existing: info,
    phase: "refresh",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 1 - 0.2778, cycleA)] }], T0 + 60_000),
  })!
  expect(info.agy!["Gemini Models"]!.weekly!.consumedPercent).toBe(0)
  expect(info.agy!["Gemini Models"]!.weekly!.anchorPercent).toBeCloseTo(28.65, 6)
  expect(info.agy!["Gemini Models"]!.weekly!.latestPercent).toBeCloseTo(27.78, 6)

  // Rebounding back to the prior high-water mark with minor resetAt jitter (2s) still credits 0.
  info = SubscriptionQuota.capture({
    existing: info,
    phase: "refresh",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 1 - 0.2865, cycleA + 2_000)] }], T0 + 120_000),
  })!
  expect(info.agy!["Gemini Models"]!.weekly!.consumedPercent).toBe(0)

  // Only genuine consumption above the high-water mark (28.65% -> 29.50%) is credited (+0.85%).
  info = SubscriptionQuota.capture({
    existing: info,
    phase: "spanEnd",
    agy: agyResult([{ name: "Gemini Models", buckets: [bucket("g-w", "weekly", 1 - 0.295, cycleA)] }], T0 + 180_000),
  })!
  expect(info.agy!["Gemini Models"]!.weekly!.consumedPercent).toBeCloseTo(0.85, 6)
  expect(info.agy!["Gemini Models"]!.weekly!.anchorPercent).toBeCloseTo(29.5, 6)
})

test("RefreshInputSchema accepts optional minIntervalMs", () => {
  const decode = Schema.decodeUnknownSync(SubscriptionQuota.RefreshInputSchema)
  expect(decode({ sessionID: "ses_1" })).toEqual({ sessionID: "ses_1" })
  expect(decode({ sessionID: "ses_1", minIntervalMs: 60_000 })).toEqual({
    sessionID: "ses_1",
    minIntervalMs: 60_000,
  })
  expect(() => decode({ sessionID: "ses_1", minIntervalMs: -1 })).toThrow()
})
