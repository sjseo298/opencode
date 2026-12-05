import { describe, expect, test } from "bun:test"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/schema/provider"

const ref = (providerID: string, id: string, variant?: string) =>
  Model.Ref.make({
    providerID: Provider.ID.make(providerID),
    id: Model.ID.make(id),
    ...(variant ? { variant: Model.VariantID.make(variant) } : {}),
  })

const PLAN = ref("alibaba-token-plan", "qwen3.8-flash", "medium")
const EXEC = ref("llamacpp", "Qwen4-35B-A3B", "high")
const DEDICATED = ref("openai", "gpt-5")
const settings: SessionCompaction.Settings = { auto: true, keep: 2000, background: false }

describe("compaction role model fallback", () => {
  test("prefers the execution role over the active plan model when no compaction model is selected", () => {
    const target = SessionCompaction.resolveCompactionTargetRoles(
      { planModel: PLAN, executionModel: EXEC },
      settings,
      PLAN,
    )
    expect(target.model).toBeUndefined()
    expect(target.fallback).toMatchObject({ providerID: EXEC.providerID, id: EXEC.id, variant: EXEC.variant })
  })

  test("an explicit per-session compaction model beats the execution role", () => {
    const target = SessionCompaction.resolveCompactionTargetRoles(
      { planModel: PLAN, executionModel: EXEC, compactionModel: DEDICATED },
      settings,
      PLAN,
    )
    expect(target.model).toMatchObject(DEDICATED)
    expect(target.fallback).toBeUndefined()
  })

  test("a global compaction.model setting beats the execution role", () => {
    const target = SessionCompaction.resolveCompactionTargetRoles(
      { planModel: PLAN, executionModel: EXEC },
      { ...settings, model: DEDICATED, context_window: 128_000 },
      PLAN,
    )
    expect(target.model).toMatchObject(DEDICATED)
    expect(target.contextWindow).toBe(128_000)
    expect(target.fallback).toBeUndefined()
  })

  test('"auto" is not a model selection: it also falls back to the execution role', () => {
    const target = SessionCompaction.resolveCompactionTargetRoles(
      { planModel: PLAN, executionModel: EXEC, compactionModel: "auto" },
      { ...settings, model: DEDICATED },
      PLAN,
    )
    expect(target.model).toBeUndefined()
    expect(target.fallback).toMatchObject({ providerID: EXEC.providerID, id: EXEC.id })
  })

  test("without an execution role the active model keeps compacting (unchanged behavior)", () => {
    const target = SessionCompaction.resolveCompactionTargetRoles({ planModel: PLAN }, settings, PLAN)
    expect(target.model).toBeUndefined()
    expect(target.fallback).toBeUndefined()
  })

  test("the role fallback is a no-op when the active model already is the execution model", () => {
    const target = SessionCompaction.resolveCompactionTargetRoles(
      { planModel: PLAN, executionModel: EXEC },
      settings,
      EXEC,
    )
    expect(target.fallback).toBeUndefined()
  })

  test("compactionRoleFallback treats omitted and \"default\" variants as the same model", () => {
    const base = ref("llamacpp", "Qwen4-35B-A3B")
    expect(SessionCompaction.compactionRoleFallback({ executionModel: base }, ref(base.providerID, base.id, "default"))).toBeUndefined()
    const fallback = SessionCompaction.compactionRoleFallback({ executionModel: ref(base.providerID, base.id, "low") }, base)
    expect(fallback).toMatchObject({ providerID: base.providerID, id: base.id, variant: "low" })
  })
})
