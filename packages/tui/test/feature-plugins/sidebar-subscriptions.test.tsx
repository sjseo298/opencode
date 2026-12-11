/** @jsxImportSource @opentui/solid */
import { describe, expect, jest, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { SubscriptionQuota } from "@opencode/schema/subscription-quota"
import {
  SidebarSubscriptions,
  SidebarSubscriptionsView,
  createSubscriptionsState,
} from "../../src/feature-plugins/sidebar/subscriptions"

// Fixed clock for the pure view: every pacing/countdown projection is deterministic.
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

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

// Gemini weekly: 60% left, 3d to reset => under-pace (anti-waste marker must show);
// 5h bucket half consumed. Claude weekly untouched (fresh, no marker).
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

// 90% used with only 1d left in a 7d window => projected 105% => over-pace marker.
const overPaceAgy = {
  ok: true,
  groups: [
    {
      name: "GPT Models",
      buckets: [{ id: "gpt-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.1, resetAt: NOW + DAY }],
    },
  ],
  checkedAt: NOW,
}

const needsAuthAgy = { ok: false, needsAuth: true, groups: [], checkedAt: NOW, hint: "sign in" }

/** Flushes queued microtasks without sleeping (no timers involved in the load path). */
async function flush() {
  for (let i = 0; i < 25; i++) await Promise.resolve()
}

function makeContext(input: {
  tokenPlan?: () => Promise<unknown>
  usage?: () => Promise<unknown>
  copilot?: () => Promise<unknown>
  refresh?: (args: { sessionID: string }) => Promise<unknown>
  session?: (sessionID: string) => unknown
}): Context {
  return {
    theme,
    location: { directory: "/workspace" },
    data: {
      location: { default: () => ({ directory: "/workspace" }) },
      // Same structural read the real client data layer exposes: metadata lives on the
      // store entry, so a signal-driven get() exercises the component's reactive memo.
      session: { get: input.session ?? (() => undefined) },
    },
    client: {
      rpc: (def: { id: string }) =>
        def.id === "agy.usage"
          ? { usage: async () => (input.usage ? input.usage() : healthyAgy) }
          : def.id === "copilot.usage"
            ? { usage: async () => (input.copilot ? input.copilot() : undefined) }
            : def.id === "subscription.quota"
              ? {
                  refresh: async (args: { sessionID: string }) =>
                    input.refresh ? input.refresh(args) : { alibaba: healthyAlibaba, agy: healthyAgy },
                }
              : { tokenPlan: async () => (input.tokenPlan ? input.tokenPlan() : healthyAlibaba) },
    },
  } as unknown as Context
}

test("view renders both sources healthy with global/daily/weekly availability (fixed now)", async () => {
  const app = await testRender(
    () => <SidebarSubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: healthyAlibaba, agy: healthyAgy }} />,
    { width: 48, height: 14 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Subscriptions")
    expect(frame).toContain("Quota")
    expect(frame).toContain("Used")
    expect(frame).toContain("Sess")
    expect(frame).toContain("Spend/d")
    // Alibaba: unified % used, no session delta yet ("—"), daily spend budget, and reset countdown.
    expect(frame).toContain("Alibaba mo")
    expect(frame).toContain("10.00%")
    expect(frame).toContain("Alibaba resets in 20d 0h 0m")
    // agy: unified % used (40% used = 60% left; 50% used = 50% left), daily spend target & hint.
    expect(frame).toContain("Gemini wk")
    expect(frame).toContain("40.00%")
    expect(frame).toContain("≥20%/d !")
    expect(frame).toContain("! Gemini: spend ≥20%/d (3d 0h)")
    expect(frame).toContain("Gemini 5h")
    expect(frame).toContain("50.00%")
    expect(frame).toContain("Claude wk")
    expect(frame).toContain("14%/d")
  } finally {
    app.renderer.destroy()
  }
})

test("view shows today 0% and wk 0% when Alibaba is over-pace", async () => {
  const overPaceAlibaba = {
    ok: true,
    hasQuotaData: true,
    usedPercent: 91.92,
    remainingPercent: 8.08,
    resetAt: NOW + 12 * DAY + 36 * MINUTE,
    site: "intl",
    region: "ap-southeast",
    checkedAt: NOW,
  }
  const app = await testRender(
    () => <SidebarSubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: overPaceAlibaba }} />,
    { width: 48, height: 10 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Alibaba mo")
    expect(frame).toContain("91.92%")
    expect(frame).toContain("0%/d")
    expect(frame).toContain("Alibaba resets in 12d 0h 36m")
  } finally {
    app.renderer.destroy()
  }
})

test("view marks under-pace weekly buckets with the warning marker; over/exhausted with the error marker; fresh stays neutral", async () => {
  const under = await testRender(
    () => <SidebarSubscriptionsView theme={theme} loading={false} now={NOW} data={{ agy: healthyAgy }} />,
    { width: 48, height: 12 },
  )
  try {
    await under.renderOnce()
    const frame = under.captureCharFrame()
    // Gemini weekly is under-pace at 40% used with 3d remaining.
    expect(frame).toContain("≥20%/d !")
    expect(frame).toContain("! Gemini: spend ≥20%/d (3d 0h)")
    // Untouched (fresh) group carries no pace marker or hint.
    expect(frame).not.toContain("! Claude:")
  } finally {
    under.renderer.destroy()
  }

  const over = await testRender(
    () => <SidebarSubscriptionsView theme={theme} loading={false} now={NOW} data={{ agy: overPaceAgy }} />,
    { width: 48, height: 12 },
  )
  try {
    await over.renderOnce()
    const frame = over.captureCharFrame()
    expect(frame).toContain("GPT wk")
    expect(frame).toContain("10%/d ↑")
    expect(frame).toContain("↑ GPT: over pace (1d 0h)")
  } finally {
    over.renderer.destroy()
  }
})

test("agy error collapses to one line and leaves the alibaba line intact (and vice versa)", async () => {
  const agyDown = await testRender(
    () =>
      <SidebarSubscriptionsView
        theme={theme}
        loading={false}
        now={NOW}
        data={{ alibaba: healthyAlibaba, agyError: "command not found" }}
      />,
    { width: 44, height: 12 },
  )
  try {
    await agyDown.renderOnce()
    const frame = agyDown.captureCharFrame()
    expect(frame).toContain("agy: command not found")
    expect(frame).toContain("Alibaba mo")
    expect(frame).toContain("10.00%")
  } finally {
    agyDown.renderer.destroy()
  }

  const alibabaDown = await testRender(
    () =>
      <SidebarSubscriptionsView
        theme={theme}
        loading={false}
        now={NOW}
        data={{ alibabaError: "offline", agy: healthyAgy }}
      />,
    { width: 48, height: 12 },
  )
  try {
    await alibabaDown.renderOnce()
    const frame = alibabaDown.captureCharFrame()
    expect(frame).toContain("alibaba: offline")
    expect(frame).toContain("Gemini wk")
    expect(frame).toContain("≥20%/d !")
  } finally {
    alibabaDown.renderer.destroy()
  }
})

test("needsAuth renders a short sign-in line without blanking the other source", async () => {
  const app = await testRender(
    () => <SidebarSubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: healthyAlibaba, agy: needsAuthAgy }} />,
    { width: 48, height: 12 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("agy: sign in")
    expect(frame).toContain("Alibaba mo")
    expect(frame).toContain("10.00%")
  } finally {
    app.renderer.destroy()
  }
})

test("container stays visible while loading and with both error lines when both sources fail", async () => {
  // Deferred rpc promises keep the loading placeholder observable: testRender
  // flushes microtasks, so an eagerly resolved fake would already be loaded.
  let settleAlibaba!: (error: Error) => void
  let settleAgy!: (error: Error) => void
  const app = await testRender(
    () =>
      <SidebarSubscriptions
        context={makeContext({
          tokenPlan: () => new Promise((_, reject) => { settleAlibaba = reject }),
          usage: () => new Promise((_, reject) => { settleAgy = reject }),
        })}
        sessionID="sidebar-ses"
      />,
    { width: 44, height: 12 },
  )
  try {
    await app.renderOnce()
    // While the first load is in flight the section is already visible with a placeholder.
    const loadingFrame = app.captureCharFrame()
    expect(loadingFrame).toContain("Subscriptions")
    expect(loadingFrame).toContain("Loading")
    settleAlibaba(new Error("alibaba rpc down"))
    settleAgy(new Error("agy rpc down"))
    await flush()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Subscriptions")
    expect(frame).toContain("alibaba: alibaba rpc down")
    expect(frame).toContain("agy: agy rpc down")
  } finally {
    app.renderer.destroy()
  }
})

test("container loads through the real rpc wiring and renders both sources", async () => {
  const base = Date.now()
  const alibaba = { ...healthyAlibaba, resetAt: base + 20 * DAY + 30 * MINUTE, checkedAt: base }
  const agy = {
    ok: true,
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { id: "gem-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.6, resetAt: base + 3 * DAY },
          { id: "gem-5h", name: "Rolling 5h", window: "5h", remainingFraction: 0.5, resetAt: base + 2 * HOUR },
        ],
      },
    ],
    checkedAt: base,
  }
  const app = await testRender(
    () => <SidebarSubscriptions context={makeContext({ tokenPlan: async () => alibaba, usage: async () => agy })} sessionID="sidebar-ses" />,
    { width: 48, height: 12 },
  )
  try {
    await app.renderOnce()
    await flush()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Subscriptions")
    expect(frame).toContain("Alibaba mo")
    expect(frame).toContain("10.00%")
    expect(frame).toContain("20d 0h")
    expect(frame).toContain("Gemini wk")
    expect(frame).toContain("40.00%")
    expect(frame).toContain("Gemini 5h")
    expect(frame).toContain("50.00%")
  } finally {
    app.renderer.destroy()
  }
})

test("60s tick polls at the alibaba.usage_poll_minutes cadence and stops on dispose", async () => {
  jest.useFakeTimers()
  let alibabaCalls = 0
  let agyCalls = 0
  try {
    const context = makeContext({
      tokenPlan: async () => {
        alibabaCalls += 1
        return healthyAlibaba
      },
      usage: async () => {
        agyCalls += 1
        return healthyAgy
      },
    })
    const root = createRoot((dispose) => ({ dispose, state: createSubscriptionsState(context) }))
    await flush()
    // Initial load on mount: exactly one call per source.
    expect(alibabaCalls).toBe(1)
    expect(agyCalls).toBe(1)

    // No config in the mock context => default 10-minute cadence (footer.tsx parity).
    jest.advanceTimersByTime(9 * 60_000)
    await flush()
    expect(alibabaCalls).toBe(1)
    expect(agyCalls).toBe(1)

    jest.advanceTimersByTime(1 * 60_000)
    await flush()
    expect(alibabaCalls).toBe(2)
    expect(agyCalls).toBe(2)

    root.dispose()
    // After teardown no timer survives to leak further RPC calls or renders.
    jest.advanceTimersByTime(60 * 60_000)
    await flush()
    expect(alibabaCalls).toBe(2)
    expect(agyCalls).toBe(2)
  } finally {
    jest.useRealTimers()
  }
})
// ---- per-session delta badges driven by session.metadata.subscriptionQuota ----

// Minimal valid v1 tracker fixture; the display values come from the contract's
// summarize/formatDelta, never from re-derived math in the view.
const tracker = (consumedPercent: number, open = false) => ({
  baselinePercent: 0,
  baselineAt: NOW,
  anchorPercent: 0,
  anchorAt: NOW,
  latestPercent: Math.min(100, consumedPercent),
  latestAt: NOW,
  consumedPercent,
  open,
})

const quotaInfo = (input: {
  alibaba?: number
  groups?: Record<string, { weekly?: number; fiveHour?: number }>
}): SubscriptionQuota.Info => ({
  version: SubscriptionQuota.VERSION,
  updatedAt: NOW,
  ...(input.alibaba !== undefined ? { alibaba: tracker(input.alibaba) } : {}),
  ...(input.groups
    ? {
        agy: Object.fromEntries(
          Object.entries(input.groups).map(([name, windows]) => [
            name,
            {
              ...(windows.weekly !== undefined ? { weekly: tracker(windows.weekly) } : {}),
              ...(windows.fiveHour !== undefined ? { fiveHour: tracker(windows.fiveHour) } : {}),
            },
          ]),
        ),
      }
    : {}),
})

describe("sidebar per-session quota deltas", () => {
  test("view shows the session delta on the alibaba line and next to each tracked agy window", async () => {
    const app = await testRender(
      () => (
        <SidebarSubscriptionsView
          theme={theme}
          loading={false}
          now={NOW}
          data={{ alibaba: healthyAlibaba, agy: healthyAgy }}
          sessionQuota={quotaInfo({ alibaba: 0.45, groups: { "Gemini Models": { weekly: 12, fiveHour: 3 } } })}
        />
      ),
      { width: 56, height: 14 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Alibaba mo")
      expect(frame).toContain("+0.45%")
      expect(frame).toContain("Gemini wk")
      expect(frame).toContain("+12.00%")
      expect(frame).toContain("Gemini 5h")
      expect(frame).toContain("+3.00%")
      // Groups without a session tracker render "—" in the Sess column.
      expect(frame).toContain("Claude wk")
      expect(frame).not.toContain("Claude wk      0%  +")
    } finally {
      app.renderer.destroy()
    }
  })

  test("view without session metadata renders exactly the global-only lines", async () => {
    const app = await testRender(
      () => (
        <SidebarSubscriptionsView theme={theme} loading={false} now={NOW} data={{ alibaba: healthyAlibaba, agy: healthyAgy }} />
      ),
      { width: 56, height: 14 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("+0")
      // Without session metadata, the Sess column shows "—" across rows.
      expect(frame).toContain("Gemini wk")
      expect(frame).toContain("40.00%")
      expect(frame).toContain("≥20%/d !")
    } finally {
      app.renderer.destroy()
    }
  })

  test("missing or invalid (legacy, versionless) metadata normalizes away without crashing", async () => {
    const normalized = SubscriptionQuota.normalize({ alibaba: tracker(5), updatedAt: NOW })
    expect(normalized).toBeUndefined()
    const app = await testRender(
      () => (
        <SidebarSubscriptionsView
          theme={theme}
          loading={false}
          now={NOW}
          data={{ alibaba: healthyAlibaba, agy: healthyAgy }}
          sessionQuota={normalized}
        />
      ),
      { width: 56, height: 14 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Subscriptions")
      expect(frame).not.toContain("+5")
    } finally {
      app.renderer.destroy()
    }
  })

  test("consumedPercent above 100 renders the contract-clamped +100%", async () => {
    const app = await testRender(
      () => (
        <SidebarSubscriptionsView
          theme={theme}
          loading={false}
          now={NOW}
          data={{ alibaba: healthyAlibaba, agy: healthyAgy }}
          sessionQuota={quotaInfo({ alibaba: 140, groups: { "Gemini Models": { weekly: 250 } } })}
        />
      ),
      { width: 56, height: 14 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("+100%")
      expect(frame).not.toContain("+140")
      expect(frame).not.toContain("+250")
    } finally {
      app.renderer.destroy()
    }
  })

  test("badges update when the session store metadata changes (reactive read)", async () => {
    const [sessionEntry, setSessionEntry] = createSignal<{ metadata?: Record<string, unknown> } | undefined>(undefined)
    const app = await testRender(
      () => <SidebarSubscriptions context={makeContext({ session: () => sessionEntry() })} sessionID="live-ses" />,
      { width: 56, height: 14 },
    )
    try {
      await app.renderOnce()
      await flush()
      await app.renderOnce()
      expect(app.captureCharFrame()).not.toContain("+0.45%")

      setSessionEntry({ metadata: { subscriptionQuota: quotaInfo({ alibaba: 0.45, groups: { "Gemini Models": { fiveHour: 3 } } }) } })
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("+0.45%")
      expect(frame).toContain("+3.00%")
    } finally {
      app.renderer.destroy()
    }
  })

  test("clicking Subscriptions triggers manual SubscriptionQuotaRpc.refresh for the active session", async () => {
    const refreshedSessions: string[] = []
    const updatedAlibaba = { ...healthyAlibaba, usedPercent: 18.5, remainingPercent: 81.5 }
    const app = await testRender(
      () => (
        <SidebarSubscriptions
          context={makeContext({
            refresh: async (args) => {
              refreshedSessions.push(args.sessionID)
              return { alibaba: updatedAlibaba, agy: healthyAgy }
            },
          })}
          sessionID="click-ses"
        />
      ),
      { width: 56, height: 14 },
    )
    try {
      await app.renderOnce()
      await flush()
      await app.renderOnce()
      expect(app.captureCharFrame()).toContain("10.00%")

      await app.mockMouse.click(1, 0)
      await flush()
      await app.renderOnce()
      expect(refreshedSessions).toEqual(["click-ses"])
      expect(app.captureCharFrame()).toContain("18.50%")
    } finally {
      app.renderer.destroy()
    }
  })
})
