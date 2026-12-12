import { describe, expect } from "bun:test"
import { AlibabaUsage, AlibabaUsageRpc } from "@opencode/schema/alibaba-usage"
import { AgyUsage, AgyUsageRpc } from "@opencode/schema/agy-usage"
import { CopilotUsage, CopilotUsageRpc } from "@opencode/schema/copilot-usage"
import { AGY_TERMINAL_TITLE, PersistentPty } from "@opencode/schema/persistent-pty"
import { Pty } from "@opencode/schema/pty"
import { Session } from "@opencode/schema/session"
import { SubscriptionQuota, SubscriptionQuotaRpc } from "@opencode/schema/subscription-quota"
import { Deferred, Effect, PubSub, Stream } from "effect"
import { Bus } from "../../../src/bus.js"
import { SubscriptionQuotaPlugin } from "../../../src/plugin/builtin/subscription-quota.js"
import { it } from "../../lib/effect.js"
import { host } from "../host.js"

const SESSION_ID = Session.ID.make("ses-quota-test")
const PARENT_ID = Session.ID.make("ses-quota-parent")

const tokenPlan = (usedPercent: number, checkedAt: number): AlibabaUsage.TokenPlan => ({
  ok: true,
  hasQuotaData: true,
  usedPercent,
  remainingPercent: 100 - usedPercent,
  checkedAt,
  region: "ap-southeast-1",
  site: "international",
})

// Window deadlines stay fixed across reads; a moving `resetAt` would legitimately read
// as a provider reset (span credited 0) per the SubscriptionQuota contract.
const WEEKLY_RESET = 400_000
const FIVE_HOUR_RESET = 50_000

const agyResult = (weeklyRemaining: number, fiveHourRemaining: number, checkedAt: number): AgyUsage.Result => ({
  ok: true,
  checkedAt,
  groups: [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remainingFraction: weeklyRemaining,
          resetAt: WEEKLY_RESET,
        },
        {
          id: "gemini-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: fiveHourRemaining,
          resetAt: FIVE_HOUR_RESET,
        },
      ],
    },
  ],
})

const ALIBABA_OFF = (checkedAt: number): AlibabaUsage.TokenPlan => ({
  ok: false,
  hasQuotaData: false,
  needsAuth: true,
  usedPercent: 0,
  remainingPercent: 100,
  checkedAt,
  error: "Alibaba Cloud console session is not connected.",
})

interface HarnessInput {
  readonly parentID?: Session.ID
  readonly initialMetadata?: Record<string, unknown>
  readonly alibaba?: Effect.Effect<AlibabaUsage.TokenPlan, unknown>
  readonly agy?: Effect.Effect<AgyUsage.Result, unknown>
  readonly copilot?: Effect.Effect<CopilotUsage.Result, unknown>
}

interface Harness {
  readonly metadata: () => Record<string, unknown>
  readonly updates: () => number
  readonly prompt: () => Effect.Effect<void>
  readonly idle: () => Effect.Effect<void>
  readonly refresh: (minIntervalMs?: number) => Effect.Effect<SubscriptionQuota.RefreshResult>
  readonly publishPty: (event: { readonly type: string; readonly data: unknown }) => Effect.Effect<void>
  readonly settle: () => Effect.Effect<void>
  readonly quota: () => SubscriptionQuota.Info | undefined
}

// Drives the plugin against a minimal fake host: hook callbacks are captured, the fake RPC
// client answers only the two known definitions with the test's readings, and `update`
// replaces the metadata object whole like the real session store.
function activate(input: HarnessInput) {
  return Effect.gen(function* () {
    const state = { metadata: { ...(input.initialMetadata ?? {}) }, updates: 0 }
    const hooks = new Map<string, (event: { sessionID: Session.ID }) => Effect.Effect<void>>()
    let refreshHandler: ((input: SubscriptionQuota.RefreshInput) => Effect.Effect<SubscriptionQuota.RefreshResult>) | undefined

    const sessionInfo = {
      id: SESSION_ID,
      ...(input.parentID ? { parentID: input.parentID } : {}),
      metadata: state.metadata,
    } as unknown as Session.Info

    const rpcClient = (definition: unknown) => {
      if (definition === AlibabaUsageRpc)
        return { tokenPlan: () => input.alibaba ?? Effect.fail(new Error("alibaba.usage not registered")) }
      if (definition === AgyUsageRpc)
        return { usage: () => input.agy ?? Effect.fail(new Error("agy.usage not registered")) }
      if (definition === CopilotUsageRpc)
        return { usage: () => input.copilot ?? Effect.fail(new Error("copilot.usage not registered")) }
      throw new Error(`unexpected rpc definition: ${String(definition)}`)
    }

    const session = {
      hook: (name: string, callback: (event: { sessionID: Session.ID }) => Effect.Effect<void>) =>
        Effect.sync(() => {
          hooks.set(name, callback)
          return { dispose: Effect.void }
        }),
      // Re-read like the store: the object handed back must reflect the latest metadata.
      get: () => Effect.succeed({ ...sessionInfo, metadata: state.metadata }),
      update: (next: { metadata: Record<string, unknown> }) =>
        Effect.sync(() => {
          state.metadata = next.metadata
          state.updates += 1
        }),
    } as never

    const pubsub = yield* PubSub.unbounded<{ readonly type: string; readonly data: unknown }>()
    const fakeBus = {
      subscribe: () => Stream.fromPubSub(pubsub),
    } as unknown as Bus.Interface

    yield* SubscriptionQuotaPlugin.Plugin.effect(
      host({
        rpc: Object.assign(rpcClient, {
          register: (
            definition: unknown,
            handlers: { refresh: (input: SubscriptionQuota.RefreshInput) => Effect.Effect<SubscriptionQuota.RefreshResult> },
          ) =>
            Effect.sync(() => {
              if (definition === SubscriptionQuotaRpc) refreshHandler = handlers.refresh
            }),
        }) as never,
        session,
      }),
    ).pipe(Effect.provideService(Bus.Service, fakeBus))

    const trigger = (name: string) =>
      Effect.gen(function* () {
        const hook = hooks.get(name)
        if (!hook) return yield* Effect.die(new Error(`session hook "${name}" was not registered`))
        yield* hook({ sessionID: SESSION_ID })
      })

    // fork-detached capture fibers need scheduler ticks before assertions.
    const settle = () =>
      Effect.gen(function* () {
        for (let i = 0; i < 64; i++) yield* Effect.yieldNow
      })

    return {
      metadata: () => state.metadata,
      updates: () => state.updates,
      prompt: () => trigger("prompt"),
      idle: () => trigger("experimental.idle"),
      refresh: (minIntervalMs?: number) =>
        refreshHandler
          ? refreshHandler({ sessionID: SESSION_ID, ...(minIntervalMs !== undefined ? { minIntervalMs } : {}) })
          : Effect.die(new Error("SubscriptionQuotaRpc.refresh was not registered")),
      publishPty: (event) => PubSub.publish(pubsub, event).pipe(Effect.asVoid),
      settle,
      quota: () => SubscriptionQuota.normalize(state.metadata.subscriptionQuota),
    } satisfies Harness
  })
}

describe("subscription quota builtin capture", () => {
  it.effect("persists the alibaba tracker and one agy tracker per window across a prompt/idle pair", () =>
    Effect.gen(function* () {
      let phase = 0
      const h = yield* activate({
        alibaba: Effect.suspend(() => Effect.succeed(phase === 0 ? tokenPlan(20, 1_000) : tokenPlan(23, 2_000))),
        agy: Effect.suspend(() => Effect.succeed(phase === 0 ? agyResult(0.9, 0.75, 1_000) : agyResult(0.85, 0.7, 2_000))),
      })

      yield* h.prompt()
      yield* h.settle()
      const opened = h.quota()
      expect(opened?.alibaba?.open).toBe(true)
      expect(opened?.agy?.["Gemini Models"]?.weekly?.open).toBe(true)

      phase = 1
      yield* h.idle()
      yield* h.settle()

      const info = h.quota()
      expect(info?.version).toBe(SubscriptionQuota.VERSION)
      expect(info?.updatedAt).toBe(2_000)
      expect(info?.alibaba).toBeDefined()
      expect(info?.alibaba?.baselinePercent).toBe(20)
      expect(info?.alibaba?.latestPercent).toBe(23)
      expect(info?.alibaba?.consumedPercent).toBe(3)
      expect(info?.alibaba?.open).toBe(false)

      const weekly = info?.agy?.["Gemini Models"]?.weekly
      expect(weekly?.baselinePercent).toBe(10)
      expect(weekly?.latestPercent).toBe(15)
      expect(weekly?.consumedPercent).toBe(5)
      expect(weekly?.open).toBe(false)

      const fiveHour = info?.agy?.["Gemini Models"]?.fiveHour
      expect(fiveHour?.baselinePercent).toBe(25)
      expect(fiveHour?.latestPercent).toBe(30)
      expect(fiveHour?.consumedPercent).toBe(5)
      // The 5h deadline follows the latest reading at the span close.
      expect(info?.agy?.["Gemini Models"]?.fiveHour?.resetAt).toBe(FIVE_HOUR_RESET)
    }),
  )

  it.effect("does not write metadata for a subagent session", () =>
    Effect.gen(function* () {
      let reads = 0
      const h = yield* activate({
        parentID: PARENT_ID,
        alibaba: Effect.suspend(() => {
          reads += 1
          return Effect.succeed(tokenPlan(20, 1_000))
        }),
        agy: Effect.suspend(() => Effect.succeed(agyResult(0.9, 0.8, 1_000))),
      })

      yield* h.prompt()
      yield* h.settle()
      yield* h.idle()
      yield* h.settle()

      expect(h.updates()).toBe(0)
      expect(reads).toBe(0)
      expect(h.metadata().subscriptionQuota).toBeUndefined()
    }),
  )

  it.effect("persists alibaba when the agy read fails and never rejects the hook", () =>
    Effect.gen(function* () {
      const h = yield* activate({
        alibaba: Effect.suspend(() => Effect.succeed(tokenPlan(30, 1_000))),
        agy: Effect.fail(new Error("agy cli spawn failed")),
      })

      yield* h.prompt()
      yield* h.settle()

      expect(h.updates()).toBe(1)
      const info = h.quota()
      expect(info?.alibaba?.baselinePercent).toBe(30)
      expect(info?.agy).toBeUndefined()
    }),
  )

  it.effect("writes nothing when no provider yields a usable reading", () =>
    Effect.gen(function* () {
      const h = yield* activate({
        // One rejects outright, the other answers with a total-failure result.
        alibaba: Effect.suspend(() => Effect.succeed(ALIBABA_OFF(1_000))),
        agy: Effect.fail(new Error("agy.usage not registered")),
      })

      yield* h.prompt()
      yield* h.settle()
      yield* h.idle()
      yield* h.settle()

      expect(h.updates()).toBe(0)
      expect(h.metadata().subscriptionQuota).toBeUndefined()
    }),
  )

  it.effect("preserves pre-existing metadata keys when writing", () =>
    Effect.gen(function* () {
      const alibabaQuota = { version: 1, updatedAt: 900, currentPercent: 12 }
      const objectives = { primary: "keep me" }
      const h = yield* activate({
        initialMetadata: { alibabaQuota, objectives },
        alibaba: Effect.suspend(() => Effect.succeed(tokenPlan(12, 1_000))),
        agy: Effect.suspend(() => Effect.succeed(agyResult(0.8, 0.6, 1_000))),
      })

      yield* h.prompt()
      yield* h.settle()

      expect(h.metadata().alibabaQuota).toEqual(alibabaQuota)
      expect(h.metadata().objectives).toEqual(objectives)
      expect(h.quota()).toBeDefined()
    }),
  )

  it.effect("serializes concurrent captures of the same session without losing a delta", () =>
    Effect.gen(function* () {
      // Each RPC read blocks on its own gate: the idle capture may only reach its read
      // after the prompt capture already wrote, so its read-modify-write sees the open span.
      const gates = yield* Effect.forEach([0, 1], () => Deferred.make<AlibabaUsage.TokenPlan>())
      let reads = 0
      const h = yield* activate({
        alibaba: Effect.suspend(() => {
          const gate = gates[reads]!
          reads += 1
          return Deferred.await(gate)
        }),
        agy: Effect.fail(new Error("agy down")),
      })

      yield* h.prompt()
      yield* h.settle()
      expect(reads).toBe(1)

      yield* h.idle()
      yield* h.settle()
      // Still one read: the idle capture is queued behind the keyed mutex, not racing ahead.
      expect(reads).toBe(1)
      expect(h.updates()).toBe(0)

      yield* Deferred.succeed(gates[0]!, tokenPlan(40, 1_000))
      yield* h.settle()
      expect(reads).toBe(2)

      yield* Deferred.succeed(gates[1]!, tokenPlan(46, 2_000))
      yield* h.settle()

      expect(h.updates()).toBe(2)
      const info = h.quota()
      // Both spans applied in order: 40 anchors the open span, then the close credits 6.
      expect(info?.alibaba?.anchorPercent).toBe(46)
      expect(info?.alibaba?.consumedPercent).toBe(6)
      expect(info?.alibaba?.open).toBe(false)
    }),
  )

  it.effect("SubscriptionQuotaRpc.refresh recalculates idle agy/alibaba deltas and returns fresh snapshots", () =>
    Effect.gen(function* () {
      let step = 0
      const h = yield* activate({
        alibaba: Effect.suspend(() =>
          Effect.succeed(step === 0 ? tokenPlan(20, 1_000) : step === 1 ? tokenPlan(22, 2_000) : tokenPlan(23.5, 3_000)),
        ),
        agy: Effect.suspend(() =>
          Effect.succeed(
            step === 0 ? agyResult(0.9, 0.8, 1_000) : step === 1 ? agyResult(0.88, 0.78, 2_000) : agyResult(0.85, 0.72, 3_000),
          ),
        ),
      })

      yield* h.prompt()
      yield* h.settle()
      step = 1
      yield* h.idle()
      yield* h.settle()
      expect(h.quota()?.alibaba?.consumedPercent).toBe(2)
      expect(h.quota()?.agy?.["Gemini Models"]?.weekly?.consumedPercent).toBeCloseTo(2, 6)

      // While OpenCode is idle, agy runs in /terminalAgy and Alibaba gateway reports delayed usage.
      step = 2
      const refreshed = yield* h.refresh()
      expect(refreshed.alibaba?.usedPercent).toBe(23.5)
      expect(refreshed.agy?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.85)
      expect(refreshed.quota?.alibaba?.consumedPercent).toBeCloseTo(3.5, 6)
      expect(refreshed.quota?.agy?.["Gemini Models"]?.weekly?.consumedPercent).toBeCloseTo(5, 6)
      expect(refreshed.quota?.agy?.["Gemini Models"]?.fiveHour?.consumedPercent).toBeCloseTo(8, 6)
      expect(h.quota()?.alibaba?.open).toBe(false)
    }),
  )

  const makePtyInfo = (overrides?: Partial<PersistentPty.Info>): PersistentPty.Info =>
    ({
      id: Pty.ID.make("pty_persistent_agy_1"),
      title: AGY_TERMINAL_TITLE,
      command: "/bin/zsh",
      args: [],
      cwd: "/tmp",
      status: "running",
      pid: 12345,
      sessionID: SESSION_ID,
      userTitle: null,
      foregroundProcess: null,
      size: { cols: 80, rows: 24 },
      output: { head: 0, tail: 0 },
      ...overrides,
    }) as PersistentPty.Info

  it.effect("captures agy baseline on PersistentPty.Added for /terminalAgy and final delta on Removed without any prompt", () =>
    Effect.gen(function* () {
      let step = 0
      const h = yield* activate({
        agy: Effect.suspend(() =>
          Effect.succeed(step === 0 ? agyResult(0.8, 0.7, 1_000) : agyResult(0.75, 0.6, 2_000)),
        ),
      })

      const terminal = makePtyInfo()
      yield* h.publishPty({ type: PersistentPty.Added.type, data: { sessionID: SESSION_ID, terminal } })
      yield* h.settle()

      // Baseline is captured immediately at /terminalAgy launch with 0% consumed and open: false.
      expect(h.quota()?.agy?.["Gemini Models"]?.weekly).toMatchObject({
        baselinePercent: 20,
        consumedPercent: 0,
        open: false,
      })
      expect(h.quota()?.agy?.["Gemini Models"]?.fiveHour).toMatchObject({
        baselinePercent: 30,
        consumedPercent: 0,
        open: false,
      })

      // Closing the /terminalAgy PTY captures the final consumption delta.
      step = 1
      yield* h.publishPty({
        type: PersistentPty.Removed.type,
        data: { sessionID: SESSION_ID, ptyID: terminal.id },
      })
      yield* h.settle()

      expect(h.quota()?.agy?.["Gemini Models"]?.weekly?.consumedPercent).toBeCloseTo(5, 6)
      expect(h.quota()?.agy?.["Gemini Models"]?.fiveHour?.consumedPercent).toBeCloseTo(10, 6)
    }),
  )

  it.effect("ignores regular terminals on Added and captures baseline if renamed to Antigravity via Updated", () =>
    Effect.gen(function* () {
      const h = yield* activate({
        agy: Effect.succeed(agyResult(0.9, 0.85, 1_000)),
      })

      const regular = makePtyInfo({ id: Pty.ID.make("pty_persistent_regular"), title: "Terminal 1" })
      yield* h.publishPty({ type: PersistentPty.Added.type, data: { sessionID: SESSION_ID, terminal: regular } })
      yield* h.settle()
      expect(h.updates()).toBe(0)
      expect(h.quota()).toBeUndefined()

      yield* h.publishPty({
        type: PersistentPty.Updated.type,
        data: { sessionID: SESSION_ID, terminal: { ...regular, userTitle: AGY_TERMINAL_TITLE } },
      })
      yield* h.settle()
      expect(h.updates()).toBe(1)
      expect(h.quota()?.agy?.["Gemini Models"]?.weekly?.baselinePercent).toBeCloseTo(10, 6)
    }),
  )

  it.effect("does not capture baseline on PersistentPty.Added for subagent sessions", () =>
    Effect.gen(function* () {
      const h = yield* activate({
        parentID: PARENT_ID,
        agy: Effect.succeed(agyResult(0.9, 0.85, 1_000)),
      })

      yield* h.publishPty({ type: PersistentPty.Added.type, data: { sessionID: SESSION_ID, terminal: makePtyInfo() } })
      yield* h.settle()
      expect(h.updates()).toBe(0)
      expect(h.quota()).toBeUndefined()
    }),
  )

  it.effect("refresh with minIntervalMs always captures missing agy baseline, then throttles until elapsed", () =>
    Effect.gen(function* () {
      let calls = 0
      const now = Date.now()
      const h = yield* activate({
        agy: Effect.suspend(() => {
          calls += 1
          return Effect.succeed(calls === 1 ? agyResult(0.8, 0.7, now) : agyResult(0.75, 0.65, now + 5_000))
        }),
      })

      // No baseline yet -> captures immediately despite large minIntervalMs.
      const first = yield* h.refresh(60_000)
      expect(calls).toBe(1)
      expect(first.quota?.agy?.["Gemini Models"]?.weekly?.baselinePercent).toBeCloseTo(20, 6)

      // Within minIntervalMs -> returns cached quota without invoking provider RPCs.
      const throttled = yield* h.refresh(60_000)
      expect(calls).toBe(1)
      expect(throttled.quota?.agy?.["Gemini Models"]?.weekly?.consumedPercent).toBe(0)

      // Manual refresh (no minIntervalMs) bypasses throttle and records the new delta.
      const manual = yield* h.refresh()
      expect(calls).toBe(2)
      expect(manual.quota?.agy?.["Gemini Models"]?.weekly?.consumedPercent).toBeCloseTo(5, 6)
    }),
  )
})
