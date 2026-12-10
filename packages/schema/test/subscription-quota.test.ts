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

test("inactive time between turns never contributes to the delta", () => {
  // Turn 1: 10 -> 14 (+4). Idle drift to 15 is not sampled inside any open span.
  // Turn 2: prompt at 15 re-anchors, idle at 17 credits only +2.
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(10, T0, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(14, T0 + HOUR, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanStart", alibaba: tokenPlan(15, T0 + 6 * HOUR, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(17, T0 + 7 * HOUR, cycleA) })!
  expect(info.alibaba!.consumedPercent).toBe(6)
  expect(info.alibaba!.baselinePercent).toBe(10)
  expect(info.alibaba!.open).toBe(false)
})

test("steer re-emitting spanStart keeps the earliest span anchor", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(20, T0, cycleA) })!
  // Mid-run steer reading: must not move the anchor or close the span.
  info = SubscriptionQuota.capture({ existing: info, phase: "spanStart", alibaba: tokenPlan(23, T0 + 5 * 60_000, cycleA) })!
  expect(info.alibaba).toMatchObject({ anchorPercent: 20, open: true, latestPercent: 23 })
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(26, T0 + 10 * 60_000, cycleA) })!
  expect(info.alibaba!.consumedPercent).toBe(6)
})

test("billing-cycle reset yields no negative delta and resumes crediting after re-anchor", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(90, T0, cycleA) })!
  // The month reset during the turn: usage rolled over to 3.
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(3, T0 + 2 * HOUR, cycleB) })!
  expect(info.alibaba!.consumedPercent).toBe(0)
  expect(info.alibaba!.anchorPercent).toBe(3)
  expect(info.alibaba!.anchorResetAt).toBe(cycleB)
  expect(info.alibaba!.latestPercent).toBe(3)

  // Next turn in the fresh cycle credits normally.
  info = SubscriptionQuota.capture({ existing: info, phase: "spanStart", alibaba: tokenPlan(3, T0 + 3 * HOUR, cycleB) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(6, T0 + 4 * HOUR, cycleB) })!
  expect(info.alibaba!.consumedPercent).toBe(3)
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
  // The 0% -> 5% drift happened while the session was idle (between close and the next
  // spanStart) so it is not credited; only the +10% active-turn rise counts.
  expect(info.agy!["Gemini Models"]!.weekly!.consumedPercent).toBeCloseTo(10, 6)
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

test("observeTracker ignores a duplicate spanEnd without an open span", () => {
  let info = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", alibaba: tokenPlan(10, T0, cycleA) })!
  info = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(14, T0 + HOUR, cycleA) })!
  const before = info.alibaba!
  const after = SubscriptionQuota.capture({ existing: info, phase: "spanEnd", alibaba: tokenPlan(30, T0 + 2 * HOUR, cycleA) })!.alibaba!
  expect(after.consumedPercent).toBe(before.consumedPercent)
  expect(after.latestPercent).toBe(30)
  expect(after.open).toBe(false)
})
