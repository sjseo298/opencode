import { expect, test } from "bun:test"
import { Schema } from "effect"
import {
  AGY_USAGE_AUTH_HINT,
  AgyUsageRpc,
  FIVE_HOUR_WINDOW_MS,
  ResultSchema,
  WEEKLY_WINDOW_MS,
  buildResult,
  computeBucketPacing,
  formatCountdown,
  parseCliJson,
  summarizeGroup,
  windowMs,
  type Bucket,
} from "../src/agy-usage.js"

// Captured verbatim from a live `agy usage --json` run (2026-12-10), trimmed to the
// envelope fields the contract models. Weekly 3p buckets at 100% omit reset_time/description.
const REAL_SAMPLE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t86%\t2026-12-13T16:25:57Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit, it will fully refresh in 3 days, 3 hours.",
              window: "weekly",
              remaining_fraction: 0.8585910201072693,
              reset_time: "2026-12-13T16:25:57Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit, it will fully refresh in 2 hours, 11 minutes.",
              window: "5h",
              remaining_fraction: 0.8758293390274048,
              reset_time: "2026-12-10T15:25:19Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
})

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const HOUR = 3_600_000
const DAY = 24 * HOUR

test("parses the real agy usage --json contract", () => {
  const parsed = parseCliJson(REAL_SAMPLE)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.description).toBe("Within each group, models share a weekly limit and a 5-hour limit.")
  expect(parsed.groups.map((group) => group.name)).toEqual(["Gemini Models", "Claude and GPT models"])

  const gemini = parsed.groups[0]!.buckets
  expect(gemini[0]!.id).toBe("gemini-weekly")
  expect(gemini[0]!.remainingFraction).toBeCloseTo(0.8585910201072693, 10)
  expect(gemini[0]!.resetAt).toBe(Date.parse("2026-12-13T16:25:57Z"))
  expect(gemini[1]!.resetAt).toBe(Date.parse("2026-12-10T15:25:19Z"))

  // Untouched 100% buckets omit reset_time and description entirely.
  const thirdParty = parsed.groups[1]!.buckets
  for (const bucket of thirdParty) {
    expect(bucket.remainingFraction).toBe(1)
    expect(bucket).not.toHaveProperty("resetAt")
    expect(bucket).not.toHaveProperty("description")
  }
})

test("fails cleanly on invalid JSON, unexpected shape, and empty groups", () => {
  const invalid = parseCliJson("not json {")
  expect(invalid.ok).toBe(false)
  if (invalid.ok) return
  expect(invalid.error).toContain("Invalid JSON")

  const shape = parseCliJson(JSON.stringify({ foo: 1 }))
  expect(shape.ok).toBe(false)
  if (shape.ok) return
  expect(shape.error).toContain("Unexpected JSON shape")

  const empty = parseCliJson(JSON.stringify({ status: "SUCCESS" }))
  expect(empty.ok).toBe(false)
  if (empty.ok) return
  expect(empty.error).toContain("No quota groups")
})

test("flags authentication failures and attaches the login hint via buildResult", () => {
  const parsed = parseCliJson(JSON.stringify({ status: "ERROR", response: "You are not logged in. Run agy login." }))
  expect(parsed.ok).toBe(false)
  if (parsed.ok) return
  expect(parsed.needsAuth).toBe(true)

  const result = buildResult(parsed, NOW)
  expect(result.ok).toBe(false)
  expect(result.needsAuth).toBe(true)
  expect(result.hint).toBe(AGY_USAGE_AUTH_HINT)
  expect(result.groups).toEqual([])
})

test("non-auth CLI errors keep needsAuth unset", () => {
  const parsed = parseCliJson(JSON.stringify({ status: "FAILURE", response: "daemon unreachable" }))
  expect(parsed.ok).toBe(false)
  if (parsed.ok) return
  expect(parsed).not.toHaveProperty("needsAuth")
  expect(buildResult(parsed, NOW)).not.toHaveProperty("hint")
})

test("clamps remaining_fraction and drops unparseable reset_time", () => {
  const parsed = parseCliJson(
    JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "G",
              buckets: [
                { id: "hi", name: "Hi", window: "weekly", remaining_fraction: 1.5 },
                { id: "lo", name: "Lo", window: "weekly", remaining_fraction: -2, reset_time: "soon" },
              ],
            },
          ],
        },
      },
    }),
  )
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const buckets = parsed.groups[0]!.buckets
  expect(buckets[0]!.remainingFraction).toBe(1)
  expect(buckets[1]!.remainingFraction).toBe(0)
  expect(buckets[1]).not.toHaveProperty("resetAt")
})

test("resolves known window kinds only", () => {
  expect(windowMs("weekly")).toBe(WEEKLY_WINDOW_MS)
  expect(windowMs(" 5H ")).toBe(FIVE_HOUR_WINDOW_MS)
  expect(windowMs("monthly")).toBeUndefined()
})

test("weekly bucket burning faster than schedule is over-pace and exhausts before reset", () => {
  const pacing = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 0.5, resetAt: NOW + 3.5 * DAY }, NOW)
  expect(pacing.usedPercent).toBeCloseTo(50, 6)
  expect(pacing.elapsedFraction).toBeCloseTo(0.5, 6)
  expect(pacing.observedDailyPercent).toBeCloseTo(50 / 3.5, 6)
  expect(pacing.projectedUsedPercent).toBeGreaterThanOrEqual(100)
  expect(pacing.pace).toBe("over-pace")
  expect(pacing.willExhaustBeforeReset).toBe(true)
  expect(pacing.daysUntilExhaustion).toBeCloseTo(3.5, 6)
  expect(pacing.requiredDailyPercent).toBeCloseTo(50 / 3.5, 6)
  expect(pacing.health).toBe("healthy")
})

test("weekly bucket under consumption projects quota wasted at reset", () => {
  const pacing = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 0.8, resetAt: NOW + 5 * DAY }, NOW)
  expect(pacing.observedDailyPercent).toBeCloseTo(10, 6)
  expect(pacing.projectedUsedPercent).toBeCloseTo(70, 6)
  expect(pacing.projectedWastePercent).toBeCloseTo(30, 6)
  expect(pacing.pace).toBe("under-pace")
  expect(pacing.willExhaustBeforeReset).toBe(false)
  expect(pacing.daysUntilExhaustion).toBeCloseTo(8, 6)
  expect(pacing.requiredDailyPercent).toBeCloseTo(16, 6)
})

test("weekly bucket within the 10% tolerance is on-pace", () => {
  const pacing = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 0.48, resetAt: NOW + 3 * DAY }, NOW)
  expect(pacing.projectedUsedPercent).toBeCloseTo(91, 6)
  expect(pacing.pace).toBe("on-pace")
  expect(pacing.daysUntilExhaustion).toBeCloseTo(48 / 13, 6)
  expect(pacing.willExhaustBeforeReset).toBe(false)
})

test("5-hour window rates headline per hour", () => {
  const pacing = computeBucketPacing({ id: "h", name: "Five hour", window: "5h", remainingFraction: 0.6, resetAt: NOW + 2 * HOUR }, NOW)
  expect(pacing.windowLengthMs).toBe(FIVE_HOUR_WINDOW_MS)
  expect(pacing.elapsedFraction).toBeCloseTo(3 / 5, 6)
  expect(pacing.observedDailyPercent).toBeCloseTo(320, 6)
  expect(pacing.projectedUsedPercent).toBeCloseTo(40 + 320 * (2 / 24), 4)
  expect(pacing.requiredHourlyPercent).toBeCloseTo(30, 6)
  expect(pacing.requiredDailyPercent).toBeCloseTo(720, 6)
  expect(pacing.pace).toBe("under-pace")
  expect(pacing.resetsInLabel).toBe("2h 0m")
})

test("untouched bucket without reset_time is fresh with inert rate fields", () => {
  const pacing = computeBucketPacing({ id: "f", name: "Weekly", window: "weekly", remainingFraction: 1 }, NOW)
  expect(pacing.pace).toBe("fresh")
  expect(pacing.hasResetTime).toBe(false)
  expect(pacing.elapsedMs).toBe(0)
  expect(pacing.observedDailyPercent).toBe(0)
  expect(pacing.projectedUsedPercent).toBe(0)
  expect(pacing.daysUntilExhaustion).toBeUndefined()
  expect(pacing.requiredDailyPercent).toBe(0)
  expect(pacing.requiredHourlyPercent).toBe(0)
  expect(pacing.resetsInLabel).toBe("")
})

test("empty bucket is exhausted and critical", () => {
  const pacing = computeBucketPacing({ id: "e", name: "Weekly", window: "weekly", remainingFraction: 0, resetAt: NOW + 2 * HOUR }, NOW)
  expect(pacing.pace).toBe("exhausted")
  expect(pacing.health).toBe("critical")
  expect(pacing.daysUntilExhaustion).toBe(0)
  expect(pacing.willExhaustBeforeReset).toBe(true)
})

test("low remaining flips health to caution then critical", () => {
  const caution: Bucket = { id: "c", name: "Weekly", window: "weekly", remainingFraction: 0.25, resetAt: NOW + DAY }
  expect(computeBucketPacing(caution, NOW).health).toBe("caution")
  const critical: Bucket = { id: "c", name: "Weekly", window: "weekly", remainingFraction: 0.08, resetAt: NOW + DAY }
  expect(computeBucketPacing(critical, NOW).health).toBe("critical")
})

test("elapsed denominator is floored so a just-started window cannot divide by zero", () => {
  const pacing = computeBucketPacing({ id: "s", name: "Weekly", window: "weekly", remainingFraction: 0.95, resetAt: NOW + 7 * DAY }, NOW)
  expect(pacing.elapsedMs).toBe(0)
  expect(pacing.observedDailyPercent).toBe(120)
  expect(pacing.pace).toBe("over-pace")
  expect(pacing.willExhaustBeforeReset).toBe(true)
})

test("past reset deadline reports reset due with the full window elapsed", () => {
  const pacing = computeBucketPacing({ id: "p", name: "Weekly", window: "weekly", remainingFraction: 0.5, resetAt: NOW - 1000 }, NOW)
  expect(pacing.remainingMs).toBe(0)
  expect(pacing.elapsedFraction).toBe(1)
  expect(pacing.projectedUsedPercent).toBeCloseTo(50, 6)
  expect(pacing.pace).toBe("under-pace")
  expect(pacing.requiredDailyPercent).toBe(0)
  expect(pacing.resetsInLabel).toBe("reset due")
})

test("unknown window kinds stay inert even with a reset time", () => {
  const pacing = computeBucketPacing({ id: "u", name: "Monthly", window: "monthly", remainingFraction: 0.9, resetAt: NOW + 20 * DAY }, NOW)
  expect(pacing.windowLengthMs).toBeUndefined()
  expect(pacing.pace).toBe("unknown")
  expect(pacing.elapsedFraction).toBe(0)
  expect(pacing.observedDailyPercent).toBe(0)
  expect(pacing.projectedUsedPercent).toBe(10)
  expect(pacing.willExhaustBeforeReset).toBe(false)
  expect(pacing.requiredDailyPercent).toBeCloseTo(4.5, 6)
  expect(pacing.resetsInLabel).toBe("20d 0h")
})

test("summarizeGroup splits weekly and 5h buckets for the unified views", () => {
  const parsed = parseCliJson(REAL_SAMPLE)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const gemini = summarizeGroup(parsed.groups[0]!, NOW)
  expect(gemini.weekly?.bucket.id).toBe("gemini-weekly")
  expect(gemini.fiveHour?.bucket.id).toBe("gemini-5h")
  expect(gemini.weekly?.pacing.usedPercent).toBeCloseTo(14.14089798927307, 6)

  const thirdParty = summarizeGroup(parsed.groups[1]!, NOW)
  expect(thirdParty.weekly?.pacing.pace).toBe("fresh")
  expect(thirdParty.fiveHour?.pacing.pace).toBe("fresh")
})

test("formatCountdown renders d/h/m tiers and the due boundary", () => {
  expect(formatCountdown(3 * DAY + 3 * HOUR + 20 * 60_000)).toBe("3d 3h")
  expect(formatCountdown(2 * HOUR + 11 * 60_000)).toBe("2h 11m")
  expect(formatCountdown(11 * 60_000 + 59_000)).toBe("11m")
  expect(formatCountdown(0)).toBe("reset due")
  expect(formatCountdown(-5_000)).toBe("reset due")
})

test("result wire encoding omits absent optional keys", () => {
  const parsed = parseCliJson(REAL_SAMPLE)
  const encoded = Schema.encodeSync(ResultSchema)(buildResult(parsed, NOW))
  expect(encoded.ok).toBe(true)
  expect(encoded).not.toHaveProperty("error")
  expect(encoded).not.toHaveProperty("needsAuth")
  expect(encoded.groups[1]!.buckets[0]).not.toHaveProperty("resetAt")
})

test("exposes the agy.usage RPC contract", () => {
  expect(AgyUsageRpc.id).toBe("agy.usage")
  expect(Object.keys(AgyUsageRpc.methods)).toEqual(["usage"])
})

test("availableDailyPercent provides daily spend budget for active, <1d remaining, fresh, and exhausted buckets", () => {
  // Active weekly with 3d left and 60% remaining => 20%/day.
  const active = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 0.6, resetAt: NOW + 3 * DAY }, NOW)
  expect(active.availableDailyPercent).toBeCloseTo(20, 6)

  // Less than 1d left (12h) with 30% remaining => capped at remaining 30%, never 60%/day.
  const finalDay = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 0.3, resetAt: NOW + 12 * HOUR }, NOW)
  expect(finalDay.availableDailyPercent).toBeCloseTo(30, 6)

  // Fresh untouched weekly without reset_time => 100% / 7 ≈ 14.2857%/day.
  const fresh = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 1 }, NOW)
  expect(fresh.availableDailyPercent).toBeCloseTo(100 / 7, 6)

  // Exhausted => 0%/day.
  const empty = computeBucketPacing({ id: "w", name: "Weekly", window: "weekly", remainingFraction: 0, resetAt: NOW + 2 * DAY }, NOW)
  expect(empty.availableDailyPercent).toBe(0)
})
