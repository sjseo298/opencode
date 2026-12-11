import { expect, test } from "bun:test"
import { summarizeGroup, type AgyUsage, type BucketPacing } from "@opencode/schema/agy-usage"
import { computeBudgetBreakdown, type AlibabaUsage } from "@opencode/schema/alibaba-usage"
import { SubscriptionQuota } from "@opencode/schema/subscription-quota"
import type { ConfigEntry } from "@opencode/client"
import {
  DEFAULT_POLL_MINUTES,
  fetchSubscriptions,
  firstLine,
  healthTone,
  paceTone,
  pollMinutesFromConfig,
  sessionQuotaBadges,
} from "./state"

const DAY = 86_400_000

// A fixed May 15 so the monthly cycle math (reset June 5: a 31-day May cycle) is deterministic.
const NOW = Date.parse("2026-05-15T12:00:00.000Z")

const RESET = Date.parse("2026-06-05T12:00:00.000Z")

function tokenPlan(overrides: Partial<AlibabaUsage.TokenPlan> = {}): AlibabaUsage.TokenPlan {
  return { ok: true, hasQuotaData: true, usedPercent: 20, remainingPercent: 80, resetAt: RESET, checkedAt: NOW, ...overrides }
}

function weeklyPacing(group: AgyUsage.Group): BucketPacing {
  const weekly = summarizeGroup(group, NOW).weekly

  if (!weekly) throw new Error("the fixture must carry a weekly bucket")

  return weekly.pacing
}

function group(buckets: Array<Partial<AgyUsage.Bucket> & { window: string }>): AgyUsage.Group {
  return {
    name: "Gemini Models",
    buckets: buckets.map((bucket, index) => ({
      id: `b${index}`,
      name: `Bucket ${index}`,
      remainingFraction: 1,
      ...bucket,
    })),
  }
}

function tracker(consumedPercent: number): SubscriptionQuota.Tracker {
  return {
    baselinePercent: 10,
    baselineAt: NOW,
    anchorPercent: 10,
    anchorAt: NOW,
    latestPercent: 10 + consumedPercent,
    latestAt: NOW,
    consumedPercent,
    open: false,
  }
}

test("a rejecting source keeps only its own error line and never blanks the other one", async () => {
  const plan = tokenPlan()

  const loaded = await fetchSubscriptions({
    tokenPlan: async () => plan,
    usage: async () => {
      throw new Error("agy usage failed\nwith detail")
    },
  })

  expect(loaded.alibaba).toBe(plan)
  expect(loaded.agy).toBeUndefined()
  expect(loaded.agyError).toBe("agy usage failed\nwith detail")
  expect(loaded.alibabaError).toBeUndefined()
})

test("both sources settle independently: alibaba rejects, agy data survives", async () => {
  const usage: AgyUsage.Result = { ok: true, groups: [group([{ window: "weekly", remainingFraction: 0.6, resetAt: NOW + 3 * DAY }])], checkedAt: NOW }

  const loaded = await fetchSubscriptions({
    tokenPlan: async () => {
      throw { message: "wire error" }
    },
    usage: async () => usage,
  })

  expect(loaded.alibabaError).toBe("wire error")
  expect(loaded.agy).toBe(usage)
  expect(loaded.alibaba).toBeUndefined()
})

test("the same refresh flag reaches both sources", async () => {
  const flags: boolean[] = []

  await fetchSubscriptions({
    refresh: true,
    tokenPlan: async (refresh) => {
      flags.push(refresh)

      return tokenPlan()
    },
    usage: async (refresh) => {
      flags.push(refresh)

      return { ok: true, groups: [], checkedAt: NOW }
    },
  })

  expect(flags).toEqual([true, true])
})

test("an under-pace weekly window reads as the warning marker with a required-daily figure", () => {
  // 40% used with 3 of 7 days left projects to 70% at reset: waste, so warn.
  const pacing = weeklyPacing(group([{ window: "weekly", remainingFraction: 0.6, resetAt: NOW + 3 * DAY }]))

  expect(pacing.pace).toBe("under-pace")
  expect(pacing.requiredDailyPercent).toBeCloseTo(20)
  expect(pacing.projectedWastePercent).toBeCloseTo(30)
  expect(pacing.health).toBe("healthy")
  expect(paceTone(pacing.pace)).toBe("warning")
  expect(healthTone(pacing.health)).toBe("success")
})

test("over-pace and exhaustion are danger markers, fresh, on-pace and unknown stay neutral", () => {
  // 90% used with 2 of 7 days left projects past 100%.
  const over = weeklyPacing(group([{ window: "weekly", remainingFraction: 0.1, resetAt: NOW + 2 * DAY }]))
  expect(over.pace).toBe("over-pace")
  expect(over.daysUntilExhaustion).toBeDefined()
  expect(paceTone(over.pace)).toBe("danger")

  // 70% used with 2 days left projects to 98%: it lands near full use, so it is on-pace.
  const on = weeklyPacing(group([{ window: "weekly", remainingFraction: 0.3, resetAt: NOW + 2 * DAY }]))
  expect(on.pace).toBe("on-pace")
  expect(paceTone(on.pace)).toBe("neutral")

  const fresh = weeklyPacing(group([{ window: "weekly", remainingFraction: 1, resetAt: NOW + 3 * DAY }]))
  expect(fresh.pace).toBe("fresh")
  expect(paceTone(fresh.pace)).toBe("neutral")

  const unknown = weeklyPacing(group([{ window: "weekly", remainingFraction: 0.5 }]))
  expect(unknown.pace).toBe("unknown")
  expect(paceTone(unknown.pace)).toBe("neutral")
})

test("the healthy monthly budget keeps the shared health vocabulary and a fresh countdown", () => {
  const breakdown = computeBudgetBreakdown(tokenPlan().usedPercent, RESET, NOW)

  expect(breakdown.health).toBe("healthy")
  expect(healthTone(breakdown.health)).toBe("success")
  expect(breakdown.cycle.countdownLabel).toBe("21d 0h 0m")
})

test("the configured poll minutes keeps the last document that sets it and floors the value", () => {
  const entries = [
    { type: "document" as const, info: {} },
    { type: "document" as const, info: { alibaba: { usage_poll_minutes: 12.7 } } },
    { type: "document" as const, info: { alibaba: { usage_poll_minutes: 3 } } },
  ] satisfies readonly ConfigEntry[]

  expect(pollMinutesFromConfig(entries)).toBe(3)
})

test("an unusable or absent poll minutes falls back to the default", () => {
  expect(pollMinutesFromConfig([])).toBe(DEFAULT_POLL_MINUTES)
  expect(pollMinutesFromConfig([{ type: "document" as const, info: { alibaba: { usage_poll_minutes: 0.5 } } }])).toBe(
    DEFAULT_POLL_MINUTES,
  )
  expect(pollMinutesFromConfig([{ type: "document" as const, info: { alibaba: { usage_poll_minutes: Number.NaN } } }])).toBe(
    DEFAULT_POLL_MINUTES,
  )
})

test("a multiline wire error collapses to its first line, empty ones to nothing", () => {
  expect(firstLine("boom\nsecond line")).toBe("boom")
  expect(firstLine("  spaced out  \nrest")).toBe("spaced out")
  expect(firstLine("")).toBeUndefined()
  expect(firstLine(" \nsecond")).toBeUndefined()
})

test("session deltas render as badge texts beside alibaba and both agy windows, matching the TUI strings", () => {
  const info: SubscriptionQuota.Info = {
    version: SubscriptionQuota.VERSION,
    updatedAt: NOW,
    alibaba: tracker(0.45),
    agy: { "Gemini Models": { weekly: tracker(12), fiveHour: tracker(3) } },
  }

  const badges = sessionQuotaBadges({ subscriptionQuota: info })

  expect(badges?.alibaba).toBe("+0.45%")
  expect(badges?.groups).toEqual([{ name: "Gemini Models", weekly: "+12.00%", fiveHour: "+3.00%" }])

  // Parity: the TUI sidebar prints `SubscriptionQuota.formatDelta` directly, so identical inputs must
  // yield byte-identical strings on both surfaces.
  const summary = SubscriptionQuota.summarize(info)
  const tracked = summary?.groups.find((entry) => entry.name === "Gemini Models")
  expect(badges?.alibaba).toBe(summary?.alibaba ? SubscriptionQuota.formatDelta(summary.alibaba) : undefined)
  expect(tracked?.weekly ? SubscriptionQuota.formatDelta(tracked.weekly) : undefined).toBe("+12.00%")
  expect(tracked?.fiveHour ? SubscriptionQuota.formatDelta(tracked.fiveHour) : undefined).toBe("+3.00%")
})

test("absent or legacy metadata yields no badges and never throws", () => {
  expect(sessionQuotaBadges(undefined)).toBeUndefined()
  expect(sessionQuotaBadges({})).toBeUndefined()
  // A pre-version persisted shape: the contract's normalize rejects it, so the panel stays silent.
  expect(sessionQuotaBadges({ subscriptionQuota: { alibaba: tracker(0.45), updatedAt: NOW } })).toBeUndefined()
})

test("a versioned info without trackers renders nothing new", () => {
  expect(sessionQuotaBadges({ subscriptionQuota: { version: SubscriptionQuota.VERSION, updatedAt: NOW } })).toEqual({
    groups: [],
  })
})

test("consumption past a provider reset clamps to +100%", () => {
  const badges = sessionQuotaBadges({
    subscriptionQuota: {
      version: SubscriptionQuota.VERSION,
      updatedAt: NOW,
      alibaba: tracker(150),
      agy: { "Gemini Models": { weekly: tracker(120) } },
    },
  })

  expect(badges?.alibaba).toBe("+100%")
  expect(badges?.groups).toEqual([{ name: "Gemini Models", weekly: "+100%" }])
})

test("copilot session delta and fetchSubscriptions isolation work alongside alibaba and agy", async () => {
  const badges = sessionQuotaBadges({
    subscriptionQuota: {
      version: SubscriptionQuota.VERSION,
      updatedAt: NOW,
      copilot: tracker(2.5),
    },
  })

  expect(badges?.copilot).toBe("+2.50%")

  const loaded = await fetchSubscriptions({
    refresh: true,
    tokenPlan: async () => tokenPlan(),
    usage: async () => ({ ok: true, groups: [], checkedAt: NOW }),
    copilot: async () => {
      throw new Error("copilot offline")
    },
  })

  expect(loaded.alibaba?.ok).toBe(true)
  expect(loaded.agy?.ok).toBe(true)
  expect(loaded.copilot).toBeUndefined()
  expect(loaded.copilotError).toBe("copilot offline")
})