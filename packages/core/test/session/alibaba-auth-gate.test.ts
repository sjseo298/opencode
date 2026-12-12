import { expect, test } from "bun:test"
import { AlibabaUsage, AlibabaUsageRpc } from "@opencode/schema/alibaba-usage"
import { Effect } from "effect"
import type { Config } from "../../src/config.js"
import type { Form } from "../../src/form.js"
import { Permission } from "../../src/permission.js"
import type { Rpc } from "../../src/rpc.js"
import { AlibabaAuthGate } from "../../src/session/alibaba-auth-gate.js"
import { StepFailedError } from "../../src/session/error.js"
import { SessionSchema } from "../../src/session/schema.js"

const ROOT_ID = SessionSchema.ID.make("ses_root_001")
const CHILD_ID = SessionSchema.ID.make("ses_child_001")

function okPlan(usedPercent = 12.5): AlibabaUsage.TokenPlan {
  return {
    ok: true,
    hasQuotaData: true,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    checkedAt: 1_700_000_000_000,
  }
}

function unauthPlan(): AlibabaUsage.TokenPlan {
  return {
    ok: false,
    hasQuotaData: false,
    needsAuth: true,
    usedPercent: 0,
    remainingPercent: 100,
    checkedAt: 1_700_000_000_000,
    error: "Alibaba Cloud console session is not connected.",
  }
}

function makeHarness(opts: {
  configDocs?: ReadonlyArray<{ type: string; info?: { objectives?: { require_alibaba_auth_for_quota?: boolean } } }>
  tokenPlan?: (input: { refresh?: boolean }) => Effect.Effect<AlibabaUsage.TokenPlan, { type: string; message: string }>
  sessionQuota?: (input: { sessionID: string; refresh?: boolean; minIntervalMs?: number }) => void
  askResult?: Form.TerminalState
}) {
  const calls = {
    configList: 0,
    tokenPlan: [] as Array<{ refresh?: boolean }>,
    sessionQuota: [] as Array<{ sessionID: string; refresh?: boolean; minIntervalMs?: number }>,
    formsAsk: [] as Array<Form.CreateInput>,
  }

  const config: Pick<Config.Interface, "entries"> = {
    entries: () => {
      calls.configList += 1
      return Effect.succeed((opts.configDocs ?? []) as unknown as Awaited<ReturnType<Config.Interface["entries"]>> extends Effect.Effect<infer A, unknown, unknown> ? A : never)
    },
  }

  const forms: Pick<Form.Interface, "ask"> = {
    ask: (input) => {
      calls.formsAsk.push(input)
      return Effect.succeed(opts.askResult ?? { status: "cancelled", message: "cancelled" })
    },
  }

  const rpc: Pick<Rpc.Interface, "client"> = {
    client: ((definition: unknown) => {
      if (definition !== AlibabaUsageRpc) throw new Error("unexpected rpc definition")
      return {
        tokenPlan: (input: { refresh?: boolean }) => {
          calls.tokenPlan.push(input)
          return opts.tokenPlan ? opts.tokenPlan(input) : Effect.succeed(okPlan())
        },
        sessionQuota: (input: { sessionID: string; refresh?: boolean; minIntervalMs?: number }) => {
          calls.sessionQuota.push(input)
          opts.sessionQuota?.(input)
          return Effect.succeed({ ok: true })
        },
      }
    }) as unknown as Rpc.Interface["client"],
  }

  return { services: { config, forms, rpc }, calls }
}

test("skips non-Alibaba models with zero RPC or config overhead", async () => {
  const { services, calls } = makeHarness({})
  await Effect.runPromise(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "openai", id: "gpt-5" },
    }),
  )
  expect(calls.configList).toBe(0)
  expect(calls.tokenPlan).toHaveLength(0)
  expect(calls.formsAsk).toHaveLength(0)
})

test("honors objectives.require_alibaba_auth_for_quota=false opt-out", async () => {
  const { services, calls } = makeHarness({
    configDocs: [{ type: "document", info: { objectives: { require_alibaba_auth_for_quota: false } } }],
    tokenPlan: () => Effect.succeed(unauthPlan()),
  })
  await Effect.runPromise(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }),
  )
  expect(calls.tokenPlan).toHaveLength(0)
  expect(calls.formsAsk).toHaveLength(0)
})

test("passes cleanly when AlibabaUsageRpc is unavailable in minimal test hosts", async () => {
  const { services, calls } = makeHarness({
    tokenPlan: () => Effect.fail({ type: "rpc.unavailable", message: "RPC is unavailable: alibaba.usage" }),
  })
  await Effect.runPromise(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }),
  )
  expect(calls.formsAsk).toHaveLength(0)
})

test("captures initial session quota baseline synchronously when already authenticated", async () => {
  const { services, calls } = makeHarness({
    tokenPlan: () => Effect.succeed(okPlan(22.4)),
  })
  await Effect.runPromise(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }),
  )
  expect(calls.formsAsk).toHaveLength(0)
  expect(calls.sessionQuota).toEqual([{ sessionID: ROOT_ID, refresh: false, minIntervalMs: 60_000 }])
})

test("blocks unauthenticated interactive session with Form.Service, verifies login, captures baseline, and resumes", async () => {
  let authed = false
  const { services, calls } = makeHarness({
    tokenPlan: (input) => {
      if (input.refresh) authed = true
      return Effect.succeed(authed ? okPlan(15.0) : unauthPlan())
    },
    askResult: {
      status: "answered",
      answer: { [AlibabaUsage.ALIBABA_AUTH_GATE_ANSWER_FIELD]: true },
    },
  })

  await Effect.runPromise(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }),
  )

  expect(calls.formsAsk).toHaveLength(1)
  const form = calls.formsAsk[0]
  expect(form.sessionID).toBe(ROOT_ID)
  expect(AlibabaUsage.readAlibabaAuthGateFormMetadata(form.metadata)).toMatchObject({
    providerID: "alibaba-token-plan",
    modelID: "qwen3-coder-plus",
  })
  expect(form.metadata?.autoApproveAnswer).toBeUndefined()
  expect(calls.tokenPlan).toEqual([{ refresh: false }, { refresh: true }])
  expect(calls.sessionQuota).toEqual([{ sessionID: ROOT_ID, refresh: true }])
})

test("routes subagent auth gate form and baseline capture to the root parent session", async () => {
  let authed = false
  const { services, calls } = makeHarness({
    tokenPlan: (input) => {
      if (input.refresh) authed = true
      return Effect.succeed(authed ? okPlan(15.0) : unauthPlan())
    },
    askResult: {
      status: "answered",
      answer: { [AlibabaUsage.ALIBABA_AUTH_GATE_ANSWER_FIELD]: true },
    },
  })

  await Effect.runPromise(
    AlibabaAuthGate.enforce(services, {
      session: { id: CHILD_ID, parentID: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan-cn", id: "qwen3.5-plus" },
    }),
  )

  expect(calls.formsAsk[0]?.sessionID).toBe(ROOT_ID)
  expect(calls.sessionQuota).toEqual([{ sessionID: ROOT_ID, refresh: true }])
})

test("aborts step cleanly when user cancels the OAuth gate form", async () => {
  const { services, calls } = makeHarness({
    tokenPlan: () => Effect.succeed(unauthPlan()),
    askResult: { status: "cancelled", message: "User cancelled" },
  })

  const exit = await Effect.runPromiseExit(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }),
  )
  expect(exit._tag).toBe("Failure")
  if (exit._tag === "Failure") {
    const err = exit.cause.reasons.find((r) => r._tag === "Fail")?.error
    expect(err).toBeInstanceOf(StepFailedError)
    expect((err as StepFailedError).error.type).toBe("aborted")
  }
  expect(calls.sessionQuota).toHaveLength(0)
})

test("rejects bypass when form is answered true but OAuth verification still reports needsAuth", async () => {
  const { services, calls } = makeHarness({
    tokenPlan: () => Effect.succeed(unauthPlan()),
    askResult: {
      status: "answered",
      answer: { [AlibabaUsage.ALIBABA_AUTH_GATE_ANSWER_FIELD]: true },
    },
  })

  const exit = await Effect.runPromiseExit(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }),
  )
  expect(exit._tag).toBe("Failure")
  expect(calls.tokenPlan).toEqual([{ refresh: false }, { refresh: true }])
  expect(calls.sessionQuota).toHaveLength(0)
})

test("fails immediately without opening a form in unattended mode", async () => {
  const { services, calls } = makeHarness({
    tokenPlan: () => Effect.succeed(unauthPlan()),
  })

  const exit = await Effect.runPromiseExit(
    AlibabaAuthGate.enforce(services, {
      session: { id: ROOT_ID, metadata: undefined },
      model: { providerID: "alibaba-token-plan", id: "qwen3-coder-plus" },
    }).pipe(Effect.provideService(Permission.Unattended, [])),
  )
  expect(exit._tag).toBe("Failure")
  expect(calls.formsAsk).toHaveLength(0)
})
