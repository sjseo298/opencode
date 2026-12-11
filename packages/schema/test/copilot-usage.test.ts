import { describe, expect, test } from "bun:test"
import { CopilotUsage, CopilotUsageRpc } from "../src/copilot-usage.js"
import { SubscriptionQuota } from "../src/subscription-quota.js"

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const DAY = 86_400_000

describe("CopilotUsage", () => {
  test("apiBase defaults to api.github.com and normalizes enterprise hosts", () => {
    expect(CopilotUsage.apiBase()).toBe("https://api.github.com")
    expect(CopilotUsage.apiBase("")).toBe("https://api.github.com")
    expect(CopilotUsage.apiBase("https://github.acme.corp/")).toBe("https://api.github.acme.corp")
    expect(CopilotUsage.apiBase("github.acme.corp")).toBe("https://api.github.acme.corp")
  })

  test("parses token-based billing (AI credits) from /copilot_internal/user", () => {
    const resetDate = new Date(NOW + 15 * DAY).toISOString()
    const result = CopilotUsage.parseUserResponse(
      {
        login: "octocat",
        copilot_plan: "pro_plus",
        token_based_billing: true,
        quota_reset_date_utc: resetDate,
        quota_snapshots: {
          premium_interactions: {
            entitlement: 300,
            credits_used: 120.5,
            quota_remaining: 179.5,
            percent_remaining: 59.8333,
            unlimited: false,
            overage_count: 0,
            overage_permitted: false,
          },
        },
      },
      NOW,
    )

    expect(result.ok).toBe(true)
    expect(result.login).toBe("octocat")
    expect(result.plan).toBe("pro_plus")
    expect(result.tokenBasedBilling).toBe(true)
    expect(result.quotaType).toBeUndefined()
    expect(result.resetAt).toBe(Date.parse(resetDate))
    expect(result.quota?.entitlement).toBe(300)
    expect(result.quota?.used).toBe(120.5)
    expect(result.quota?.remaining).toBe(179.5)
    expect(result.quota?.percentUsed).toBeCloseTo(40.1667, 3)
    expect(CopilotUsage.billingLabel(result)).toBe("AI credits")
    expect(CopilotUsage.formatCreditsSummary(result)).toBe("120.5 / 300 cr")
    expect(CopilotUsage.computeBudget(result, NOW)?.health).toBe("healthy")
  })

  test("falls back to chat quota when premium_interactions has zero entitlement", () => {
    const result = CopilotUsage.parseUserResponse(
      {
        login: "freeuser",
        access_type_sku: "free_limited_copilot",
        token_based_billing: false,
        quota_snapshots: {
          premium_interactions: { entitlement: 0, remaining: 0, unlimited: false },
          chat: { entitlement: 50, remaining: 35, unlimited: false },
        },
      },
      NOW,
    )

    expect(result.ok).toBe(true)
    expect(result.plan).toBe("free_limited_copilot")
    expect(result.quotaType).toBe("chat")
    expect(result.quota?.used).toBe(15)
    expect(result.quota?.remaining).toBe(35)
    expect(result.quota?.percentUsed).toBeCloseTo(30, 5)
    expect(CopilotUsage.billingLabel(result)).toBe("chat requests")
    expect(CopilotUsage.formatCreditsSummary(result)).toBe("15 / 50 req")
  })

  test("handles unlimited plans and skips budget/session tracking", () => {
    const result = CopilotUsage.parseUserResponse(
      {
        login: "entuser",
        copilot_plan: "enterprise",
        quota_snapshots: {
          premium_interactions: { entitlement: -1, unlimited: true },
        },
      },
      NOW,
    )

    expect(result.ok).toBe(true)
    expect(result.quota?.unlimited).toBe(true)
    expect(CopilotUsage.formatCreditsSummary(result)).toBe("unlimited")
    expect(CopilotUsage.computeBudget(result, NOW)).toBeUndefined()
    expect(SubscriptionQuota.fromCopilotResult(result)).toBeUndefined()
  })

  test("fails cleanly on invalid JSON or non-object payloads", () => {
    expect(CopilotUsage.parseUserResponse("{bad json", NOW).ok).toBe(false)
    expect(CopilotUsage.parseUserResponse(null, NOW).ok).toBe(false)
  })

  test("integrates with SubscriptionQuota capture and summarize", () => {
    const resetDate = new Date(NOW + 10 * DAY).toISOString()
    const first = CopilotUsage.parseUserResponse(
      {
        token_based_billing: true,
        quota_reset_date_utc: resetDate,
        quota_snapshots: {
          premium_interactions: { entitlement: 100, credits_used: 20, quota_remaining: 80, percent_remaining: 80 },
        },
      },
      NOW,
    )
    const second = CopilotUsage.parseUserResponse(
      {
        token_based_billing: true,
        quota_reset_date_utc: resetDate,
        quota_snapshots: {
          premium_interactions: { entitlement: 100, credits_used: 25, quota_remaining: 75, percent_remaining: 75 },
        },
      },
      NOW + 60_000,
    )

    const opened = SubscriptionQuota.capture({ existing: undefined, phase: "spanStart", copilot: first })
    const closed = SubscriptionQuota.capture({ existing: opened, phase: "spanEnd", copilot: second })
    const summary = SubscriptionQuota.summarize(closed)

    expect(summary?.copilot?.consumedPercent).toBe(5)
    expect(summary?.copilot ? SubscriptionQuota.formatDelta(summary.copilot) : undefined).toBe("+5.00%")
    expect(CopilotUsageRpc.id).toBe("copilot.usage")
  })
})
