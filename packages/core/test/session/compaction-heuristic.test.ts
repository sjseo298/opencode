import { describe, expect, test } from "bun:test"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { CompactionHeuristic } from "../../src/session/compaction-heuristic.js"

describe("CompactionHeuristic", () => {
  test("detects dedicated compaction model only when different from active model", () => {
    expect(
      CompactionHeuristic.isDedicatedCompactionModel(undefined, { providerID: "openai", id: "gpt-5" }),
    ).toBe(false)
    expect(
      CompactionHeuristic.isDedicatedCompactionModel(
        { providerID: "openai", id: "gpt-5" },
        { providerID: "openai", id: "gpt-5" },
      ),
    ).toBe(false)
    expect(
      CompactionHeuristic.isDedicatedCompactionModel(
        { providerID: "alibaba", id: "qwen-plus" },
        { providerID: "llamacpp", id: "qwen3-coder" },
      ),
    ).toBe(true)
  })

  test("defaults compactor context window to 256k and caps by observed effective window", () => {
    expect(CompactionHeuristic.resolveEffectiveCompactorWindow(undefined, undefined)).toBe(
      ConfigCompaction.DEFAULT_CONTEXT_WINDOW,
    )
    expect(CompactionHeuristic.resolveEffectiveCompactorWindow(131_072, undefined)).toBe(131_072)
    expect(
      CompactionHeuristic.resolveEffectiveCompactorWindow(262_144, {
        modelKey: "test/small",
        configuredWindow: 262_144,
        observedEffectiveWindow: 96_000,
        lastSucceededTokens: 90_000,
        lastSummaryTokens: 2_000,
        lastRejections: 2,
        degraded: true,
        updatedAt: Date.now(),
      }),
    ).toBe(96_000)
  })

  test("calculates dedicated ceiling using fixed executor reply margin and compactor cap", () => {
    // Executor 1M, compactor 256k -> capped by compactor (256k - 16k = 245,760)
    expect(
      CompactionHeuristic.calculateDedicatedCeiling({
        execWindow: 1_048_576,
        compactorWindow: 262_144,
      }),
    ).toBe(262_144 - 16_384)

    // Executor 128k, compactor 256k -> executor minus fixed 16k (not 15% = 19.6k)
    expect(
      CompactionHeuristic.calculateDedicatedCeiling({
        execWindow: 131_072,
        compactorWindow: 262_144,
      }),
    ).toBe(131_072 - 16_384)
  })

  test("records observation and warns when observed context drops below 75% of configured", () => {
    CompactionHeuristic.resetCacheForTest()
    const ref = { providerID: "test-heuristic", id: `compactor-${Date.now()}` }

    // First run with shrink rejections -> observed effective window drops to 120k vs 256k configured (< 75%)
    const degraded = CompactionHeuristic.recordObservation({
      ref,
      configuredWindow: 262_144,
      succeededInputTokens: 115_000,
      succeededOutputTokens: 5_000,
      rejections: 2,
      acceptedTarget: 118_000,
    })
    expect(degraded.observation.degraded).toBe(true)
    expect(degraded.observation.observedEffectiveWindow).toBe(120_000)
    expect(degraded.warning).toBeDefined()

    // Subsequent run succeeds at 220k with no rejections -> raises observed ceiling and clears warning
    const recovered = CompactionHeuristic.recordObservation({
      ref,
      configuredWindow: 262_144,
      succeededInputTokens: 215_000,
      succeededOutputTokens: 5_000,
      rejections: 0,
    })
    expect(recovered.observation.degraded).toBe(false)
    expect(recovered.observation.observedEffectiveWindow).toBe(220_000)
    expect(recovered.warning).toBeUndefined()
  })
})
