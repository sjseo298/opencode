/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { SubscriptionsView, loadSubscriptions } from "../../src/feature-plugins/subscriptions"

// Fixed clock so every pacing/countdown projection is deterministic (no sleeps, Date.now unused).
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const DAY = 86_400_000
const HOUR = 3_600_000

const theme = {
  text: {
    base: RGBA.fromInts(200, 200, 200),
    muted: RGBA.fromInts(120, 120, 120),
    feedback: {
      error: { base: RGBA.fromInts(220, 60, 60) },
      warning: { base: RGBA.fromInts(220, 180, 40) },
      success: { base: RGBA.fromInts(60, 200, 120) },
    },
  },
}

const healthyAlibaba = {
  ok: true,
  hasQuotaData: true,
  usedPercent: 10,
  remainingPercent: 90,
  resetAt: NOW + 20 * DAY,
  site: "intl",
  region: "ap-southeast",
  checkedAt: NOW,
}

// Gemini: 40% used of weekly with 3d to reset => under-pace (~30% wasted, 20%/day required,
// 10%/day observed). 5h bucket half consumed, 2h to reset. Claude: untouched weekly (fresh, 100%).
const healthyAgy = {
  ok: true,
  groups: [
    {
      name: "Gemini Models",
      buckets: [
        { id: "gem-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.6, resetAt: NOW + 3 * DAY },
        { id: "gem-5h", name: "Rolling 5h", window: "5h", remainingFraction: 0.5, resetAt: NOW + 2 * HOUR },
      ],
    },
    {
      name: "Claude Models",
      buckets: [{ id: "cla-weekly", name: "Weekly", window: "weekly", remainingFraction: 1 }],
    },
  ],
  checkedAt: NOW,
}

const needsAuthAgy = {
  ok: false,
  needsAuth: true,
  groups: [],
  checkedAt: NOW,
  hint: "Run `agy` and sign in to Antigravity, then retry.",
}

const errorAgy = {
  ok: false,
  groups: [],
  checkedAt: NOW,
  error: "agy usage reported status UNKNOWN",
}

test("subscriptions view renders both sections healthy with agy anti-waste guidance", async () => {
  const app = await testRender(
    () => <SubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: healthyAlibaba, agy: healthyAgy }} />,
    { width: 120, height: 30 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()

    // Alibaba monthly section comes from AlibabaUsage.computeBudgetBreakdown unchanged.
    expect(frame).toContain("Alibaba Token Plan")
    expect(frame).toContain("10.00% used")
    expect(frame).toContain("90.00% left")
    expect(frame).toContain("HEALTHY")
    expect(frame).toContain("Available today:")
    expect(frame).toContain("IN BUDGET")
    expect(frame).toContain("Resets in")

    // Antigravity section headlines the weekly bucket with daily target + anti-waste guidance.
    expect(frame).toContain("Antigravity")
    expect(frame).toContain("Gemini Models")
    expect(frame).toContain("Weekly: 60% left · day ~20%/d · 40% used · resets in 3d 0h")
    expect(frame).toContain("UNDER PACE")
    expect(frame).toContain("spend ≥ 20%/day")
    expect(frame).toContain("observed 10%/day")
    expect(frame).toContain("~30% wasted")
    // 5h smoothing state is shown alongside.
    expect(frame).toContain("5h: 50% left · 2h 0m")

    // Untouched third-party group renders neutrally at 100% with daily budget.
    expect(frame).toContain("Claude Models")
    expect(frame).toContain("Weekly: 100% left · day ~14%/d")
    expect(frame).toContain("FRESH")
  } finally {
    app.renderer.destroy()
  }
})

test("subscriptions view shows agy needsAuth hint without blanking the alibaba section", async () => {
  const app = await testRender(
    () => <SubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: healthyAlibaba, agy: needsAuthAgy }} />,
    { width: 120, height: 30 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()

    expect(frame).toContain("Antigravity needs authentication")
    expect(frame).toContain("sign in to Antigravity")
    // The healthy Alibaba section survives independently of the agy auth failure.
    expect(frame).toContain("Alibaba Token Plan")
    expect(frame).toContain("10.00% used")
  } finally {
    app.renderer.destroy()
  }
})

test("subscriptions view shows agy error line without blanking the alibaba section", async () => {
  const app = await testRender(
    () => <SubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: healthyAlibaba, agy: errorAgy }} />,
    { width: 120, height: 30 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()

    expect(frame).toContain("agy usage reported status UNKNOWN")
    // A hard agy error must not surface the auth hint.
    expect(frame).not.toContain("sign in to Antigravity")
    expect(frame).toContain("Antigravity")
    expect(frame).toContain("90.00% left")
  } finally {
    app.renderer.destroy()
  }
})

test("subscriptions view renders a loading state", async () => {
  const app = await testRender(() => <SubscriptionsView theme={theme} loading={true} now={NOW} />, { width: 120, height: 30 })
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Loading subscriptions")
  } finally {
    app.renderer.destroy()
  }
})

test("loadSubscriptions fetches concurrently and isolates a rejected section", async () => {
  let tokenCalls = 0
  let usageCalls = 0
  const both = await loadSubscriptions({
    refresh: true,
    tokenPlan: async (refresh) => {
      tokenCalls += 1
      return { ...healthyAlibaba, ...(refresh ? {} : {}) }
    },
    usage: async () => {
      usageCalls += 1
      return healthyAgy
    },
  })
  expect(tokenCalls).toBe(1)
  expect(usageCalls).toBe(1)
  expect(both.alibaba?.ok).toBe(true)
  expect(both.agy?.groups.length).toBe(2)

  const agyRejects = await loadSubscriptions({
    tokenPlan: async () => healthyAlibaba,
    usage: async () => {
      throw new Error("agy process crashed")
    },
  })
  expect(agyRejects.alibaba?.ok).toBe(true)
  expect(agyRejects.agy).toBeUndefined()
  expect(agyRejects.agyError).toBe("agy process crashed")
  expect(agyRejects.alibabaError).toBeUndefined()
})

test("subscriptions view renders GitHub Copilot credits, percent used, and monthly reset", async () => {
  const copilot = {
    ok: true,
    login: "octocat",
    plan: "pro_plus",
    tokenBasedBilling: true,
    resetAt: NOW + 15 * DAY,
    checkedAt: NOW,
    quota: {
      entitlement: 300,
      used: 90,
      remaining: 210,
      percentUsed: 30,
      percentRemaining: 70,
      unlimited: false,
      overage: 0,
      overagePermitted: false,
    },
  }
  const app = await testRender(
    () => (
      <SubscriptionsView
        theme={theme}
        loading={false}
        now={NOW}
        data={{ alibaba: healthyAlibaba, agy: healthyAgy, copilot }}
      />
    ),
    { width: 120, height: 42 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("GitHub Copilot")
    expect(frame).toContain("30.00% used")
    expect(frame).toContain("90 / 300 cr")
    expect(frame).toContain("AI credits")
    expect(frame).toContain("pro_plus")
  } finally {
    app.renderer.destroy()
  }
})
