import { expect, test } from "bun:test"
import {
  ALIBABA_AUTH_GATE_ANSWER_FIELD,
  ALIBABA_AUTH_GATE_FORM_KEY,
  buildAlibabaAuthGateFormMetadata,
  buildAlibabaLoginUrl,
  buildOAuthPortCommands,
  computeBudgetBreakdown,
  computeNightWindowInfo,
  computeSessionQuotaDelta,
  formatDiscountNameSuffix,
  formatFooterDiscountBadge,
  formatFooterQuota,
  formatSessionQuotaDelta,
  hasAlibabaTokenPlanModel,
  isAlibabaTokenPlanProvider,
  normalizeSessionQuota,
  parseCallbackOrigin,
  readAlibabaAuthGateFormMetadata,
  readObjectivesAlibabaAuthRequired,
  reconcileSessionQuota,
  resolveModelDiscount,
  stripDiscountNameSuffix,
  type DiscountedModel,
  type TokenPlan,
} from "../src/alibaba-usage.js"

// The night window is 14:00–00:00 UTC daily (22:00–08:00 UTC+8). isActive and the
// countdown are pure UTC math, so they are deterministic regardless of the host
// timezone; localStart/localEnd are timezone-dependent and intentionally not pinned.

test("inactive morning counts down positively to the next 14:00 UTC start", () => {
  // 06:20:47 in Bogotá (UTC-5) = 11:20:47 UTC, before today's 14:00 UTC start.
  const info = computeNightWindowInfo(Date.UTC(2026, 10, 23, 11, 20, 47))
  expect(info.isActive).toBe(false)
  expect(info.countdown.trim()).toBe("2h 39m")
})

test("inactive countdown is never negative across the pre-window span", () => {
  for (const hour of [0, 6, 11, 13]) {
    const info = computeNightWindowInfo(Date.UTC(2026, 10, 23, hour, 0, 0))
    expect(info.isActive).toBe(false)
    expect(info.countdown).not.toContain("-")
  }
  // One minute before the start still waits positively rather than wrapping negative.
  expect(computeNightWindowInfo(Date.UTC(2026, 10, 23, 13, 59, 0)).countdown.trim()).toBe("0h 1m")
})

test("active window counts down to its end, from 10h at start to 0h at the boundary", () => {
  const start = computeNightWindowInfo(Date.UTC(2026, 10, 23, 14, 0, 0))
  expect(start.isActive).toBe(true)
  expect(start.countdown.trim()).toBe("10h 0m left")

  const middle = computeNightWindowInfo(Date.UTC(2026, 10, 23, 16, 0, 0))
  expect(middle.isActive).toBe(true)
  expect(middle.countdown.trim()).toBe("8h 0m left")

  const nearEnd = computeNightWindowInfo(Date.UTC(2026, 10, 23, 23, 59, 0))
  expect(nearEnd.isActive).toBe(true)
  expect(nearEnd.countdown.trim()).toBe("0h 1m left")
})

test("window flips to inactive exactly at the 00:00 UTC end boundary", () => {
  const info = computeNightWindowInfo(Date.UTC(2026, 10, 24, 0, 0, 0))
  expect(info.isActive).toBe(false)
  expect(info.countdown.trim()).toBe("14h 0m")
})

test("identifies Alibaba Token Plan provider IDs", () => {
  expect(isAlibabaTokenPlanProvider("alibaba-token-plan")).toBe(true)
  expect(isAlibabaTokenPlanProvider("alibaba-token-plan-cn")).toBe(true)
  expect(isAlibabaTokenPlanProvider("openai")).toBe(false)
  expect(isAlibabaTokenPlanProvider(undefined)).toBe(false)
})

test("hasAlibabaTokenPlanModel returns true when active, plan, or execution model is Alibaba", () => {
  expect(hasAlibabaTokenPlanModel({ activeProviderID: "alibaba-token-plan" })).toBe(true)
  expect(hasAlibabaTokenPlanModel({ activeProviderID: "llamacpp", planProviderID: "alibaba-token-plan" })).toBe(true)
  expect(
    hasAlibabaTokenPlanModel({ activeProviderID: "llamacpp", executionProviderID: "alibaba-token-plan-cn" }),
  ).toBe(true)
  expect(
    hasAlibabaTokenPlanModel({
      activeProviderID: "llamacpp",
      planProviderID: "openai",
      executionProviderID: "anthropic",
    }),
  ).toBe(false)
})

test("reconcileSessionQuota captures baseline, accumulates session delta, and re-anchors on cycle reset", () => {
  const plan = (usedPercent: number, checkedAt: number, resetAt = 2_000_000): TokenPlan => ({
    ok: true,
    hasQuotaData: true,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetAt,
    checkedAt,
  })

  const initial = reconcileSessionQuota(undefined, plan(12.0, 1_000))
  expect(initial).toEqual({
    baselinePercent: 12.0,
    baselineAt: 1_000,
    baselineResetAt: 2_000_000,
    currentPercent: 12.0,
    updatedAt: 1_000,
    resetAt: 2_000_000,
  })
  expect(computeSessionQuotaDelta(initial)).toBe(0)
  expect(formatSessionQuotaDelta(0)).toBe("+0%")
  expect(formatFooterQuota(initial)).toBe("quota 12.00% (+0%)")

  const updated = reconcileSessionQuota(initial, plan(12.45, 601_000))
  expect(updated.baselinePercent).toBe(12.0)
  expect(updated.baselineAt).toBe(1_000)
  expect(updated.currentPercent).toBe(12.45)
  expect(computeSessionQuotaDelta(updated)).toBeCloseTo(0.45, 6)
  expect(formatFooterQuota(updated)).toBe("quota 12.45% (+0.45%)")

  // Next billing cycle resets baseline cleanly
  const nextCycle = reconcileSessionQuota(updated, plan(0.15, 3_000_000, 5_000_000))
  expect(nextCycle.baselinePercent).toBe(0.15)
  expect(nextCycle.baselineResetAt).toBe(5_000_000)
  expect(computeSessionQuotaDelta(nextCycle)).toBe(0)

  // Rollover (lower percent without resetAt change) also re-anchors cleanly
  const rolled = reconcileSessionQuota(updated, plan(1.0, 700_000))
  expect(rolled.baselinePercent).toBe(1.0)
  expect(computeSessionQuotaDelta(rolled)).toBe(0)

  expect(normalizeSessionQuota(updated)).toEqual(updated)
  expect(normalizeSessionQuota({ invalid: true })).toBeUndefined()
})

test("buildOAuthPortCommands builds safe check/free commands for the callback port", () => {
  const cmds = buildOAuthPortCommands(54321)
  expect(cmds.port).toBe(54321)
  expect(cmds.unixCheck).toBe("lsof -nP -iTCP:54321 -sTCP:LISTEN")
  expect(cmds.unixFree).toBe('lsof -tiTCP:54321 -sTCP:LISTEN | while read -r pid; do kill -9 "$pid"; done')
  expect(cmds.windowsCheck).toContain("-LocalPort 54321")
  expect(cmds.windowsFree).toContain("-LocalPort 54321")
  expect(buildOAuthPortCommands(0).port).toBe(1)
  expect(buildOAuthPortCommands(99999).port).toBe(65535)
})

test("buildAlibabaLoginUrl formats default and custom notice host/port", () => {
  expect(buildAlibabaLoginUrl({ state: "abc123", noticePort: 49480 })).toBe(
    "https://modelstudio.console.alibabacloud.com/console-login?notice=127.0.0.1:49480?state=abc123",
  )
  expect(buildAlibabaLoginUrl({ state: "abc123", noticeHost: "192.168.1.20", noticePort: 49481 })).toBe(
    "https://modelstudio.console.alibabacloud.com/console-login?notice=192.168.1.20:49481?state=abc123",
  )
  expect(buildAlibabaLoginUrl({ state: "abc123", noticeHost: "bad host/path", noticePort: 70000 })).toBe(
    "https://modelstudio.console.alibabacloud.com/console-login?notice=127.0.0.1:65535?state=abc123",
  )
})

test("parseCallbackOrigin extracts host and port and normalizes localhost to 127.0.0.1", () => {
  expect(parseCallbackOrigin("http://127.0.0.1:49390")).toEqual({ host: "127.0.0.1", port: 49390 })
  expect(parseCallbackOrigin("http://localhost:49390/sessions")).toEqual({ host: "127.0.0.1", port: 49390 })
  expect(parseCallbackOrigin("https://opencode.internal")).toEqual({ host: "opencode.internal", port: 443 })
  expect(parseCallbackOrigin("http://192.168.1.20")).toEqual({ host: "192.168.1.20", port: 80 })
  expect(parseCallbackOrigin("ws://127.0.0.1:49390")).toBeUndefined()
  expect(parseCallbackOrigin("not-a-url")).toBeUndefined()
  expect(parseCallbackOrigin(undefined)).toBeUndefined()
})

test("resolves Alibaba model discounts for picker names and footer badges", () => {
  const discounts: DiscountedModel[] = [
    { provider: "alibaba-token-plan", modelId: "qwen3.5-plus", percentOff: 30, nightOnly: false },
    { provider: "alibaba-token-plan", modelId: "qwen3-coder-plus", percentOff: 50, nightOnly: true },
  ]
  const dayUtc = Date.UTC(2026, 10, 23, 11, 0, 0) // outside 14:00-00:00 UTC night window
  const nightUtc = Date.UTC(2026, 10, 23, 18, 0, 0) // inside night window

  // Always-on discount shows in both name and footer
  expect(formatDiscountNameSuffix(resolveModelDiscount(discounts, "qwen3.5-plus", dayUtc))).toBe("(-30%)")
  expect(formatFooterDiscountBadge(discounts, "qwen3.5-plus", dayUtc)).toBe("-30%")

  // Night-only discount shows inactive suffix in picker during day, and nothing in footer during day
  expect(formatDiscountNameSuffix(resolveModelDiscount(discounts, "qwen3-coder-plus", dayUtc))).toBe(
    "(-50% night only)",
  )
  expect(formatFooterDiscountBadge(discounts, "qwen3-coder-plus", dayUtc)).toBeUndefined()

  // Night-only discount shows active in both name and footer during night window
  expect(formatDiscountNameSuffix(resolveModelDiscount(discounts, "qwen3-coder-plus", nightUtc))).toBe("(-50% night)")
  expect(formatFooterDiscountBadge(discounts, "qwen3-coder-plus", nightUtc)).toBe("-50% night")

  // Non-discounted model or disconnected list returns undefined (shows nothing)
  expect(formatDiscountNameSuffix(resolveModelDiscount(discounts, "qwen-max", nightUtc))).toBeUndefined()
  expect(formatFooterDiscountBadge(discounts, "qwen-max", nightUtc)).toBeUndefined()
  expect(formatFooterDiscountBadge([], "qwen3.5-plus", nightUtc)).toBeUndefined()

  // Strip suffix prevents duplication across catalog reloads
  expect(stripDiscountNameSuffix("Qwen 3.5 Plus (-30%)")).toBe("Qwen 3.5 Plus")
  expect(stripDiscountNameSuffix("Qwen3 Coder (-50% night only)")).toBe("Qwen3 Coder")
})

test("computeBudgetBreakdown reports 0 daily/weekly available when over-pace and positive headroom when under-pace", () => {
  const DAY_MS = 86_400_000
  const now = Date.UTC(2026, 11, 10, 12, 0, 0)
  const resetAt = now + 12 * DAY_MS

  // Over-pace: 91.92% used with 12d left in a 30d cycle => scheduled through today/week is already exceeded.
  const over = computeBudgetBreakdown(91.92, resetAt, now)
  expect(over.dailyPace).toBe("over-pace")
  expect(over.weeklyPace).toBe("over-pace")
  expect(over.dailyAvailablePercent).toBe(0)
  expect(over.weeklyAvailablePercent).toBe(0)
  expect(over.adjustedDailyPercent).toBeCloseTo(8.08 / over.cycle.remainingDays, 4)

  // Under-pace: 10% used with 20d left => positive daily and weekly availability remain.
  const under = computeBudgetBreakdown(10, now + 20 * DAY_MS, now)
  expect(under.dailyAvailablePercent).toBeGreaterThan(0)
  expect(under.weeklyAvailablePercent).toBeGreaterThan(under.dailyAvailablePercent)
  expect(under.dailyAvailablePercent).toBeLessThanOrEqual(under.remainingPercent)
})

test("buildAlibabaAuthGateFormMetadata and readAlibabaAuthGateFormMetadata round-trip cleanly", () => {
  const meta = buildAlibabaAuthGateFormMetadata({
    providerID: "alibaba-token-plan",
    modelID: "qwen3-coder-plus",
    reason: "Login required for quota accounting",
  })
  expect(meta[ALIBABA_AUTH_GATE_FORM_KEY]).toEqual({
    providerID: "alibaba-token-plan",
    modelID: "qwen3-coder-plus",
    reason: "Login required for quota accounting",
  })
  expect(ALIBABA_AUTH_GATE_ANSWER_FIELD).toBe("authenticated")
  expect(readAlibabaAuthGateFormMetadata(meta)).toEqual({
    providerID: "alibaba-token-plan",
    modelID: "qwen3-coder-plus",
    reason: "Login required for quota accounting",
  })
  expect(readAlibabaAuthGateFormMetadata(undefined)).toBeUndefined()
  expect(readAlibabaAuthGateFormMetadata({ other: true })).toBeUndefined()
  expect(readAlibabaAuthGateFormMetadata({ [ALIBABA_AUTH_GATE_FORM_KEY]: { modelID: 123 } })).toBeUndefined()
})

test("readObjectivesAlibabaAuthRequired defaults to true and honors last document entry", () => {
  expect(readObjectivesAlibabaAuthRequired(undefined)).toBe(true)
  expect(readObjectivesAlibabaAuthRequired([])).toBe(true)
  expect(
    readObjectivesAlibabaAuthRequired([
      { type: "document", info: { objectives: { require_alibaba_auth_for_quota: false } } },
    ]),
  ).toBe(false)
  expect(
    readObjectivesAlibabaAuthRequired([
      { type: "document", info: { objectives: { require_alibaba_auth_for_quota: false } } },
      { type: "error" },
      { type: "document", info: { objectives: { require_alibaba_auth_for_quota: true } } },
    ]),
  ).toBe(true)
})
