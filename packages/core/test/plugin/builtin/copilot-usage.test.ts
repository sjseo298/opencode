import { describe, expect } from "bun:test"
import { CopilotUsage } from "@opencode/schema/copilot-usage"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import {
  CACHE_TTL_MS,
  createUsageCache,
  fetchCopilotUsage,
  type FetchOutcome,
} from "../../../src/plugin/builtin/copilot-usage.js"
import { it } from "../../lib/effect.js"

const SAMPLE_BODY = {
  login: "octocat",
  copilot_plan: "pro_plus",
  token_based_billing: true,
  quota_reset_date_utc: "2027-01-01T00:00:00Z",
  quota_snapshots: {
    premium_interactions: {
      entitlement: 300,
      credits_used: 60,
      quota_remaining: 240,
      percent_remaining: 80,
      unlimited: false,
      overage_count: 0,
      overage_permitted: false,
    },
  },
}

describe("copilot usage plugin fetch", () => {
  it.effect("maps a successful /copilot_internal/user payload into a typed Result", () =>
    Effect.gen(function* () {
      const result = yield* fetchCopilotUsage(Effect.succeed<FetchOutcome>({ _tag: "ok", body: SAMPLE_BODY }))
      expect(result.ok).toBe(true)
      expect(result.login).toBe("octocat")
      expect(result.quota?.used).toBe(60)
      expect(result.quota?.percentUsed).toBe(20)
    }),
  )

  it.effect("maps missing_auth and 401/403 responses to needsAuth with the login hint", () =>
    Effect.gen(function* () {
      const missing = yield* fetchCopilotUsage(
        Effect.succeed<FetchOutcome>({ _tag: "missing_auth", message: "GitHub Copilot is not connected." }),
      )
      expect(missing.ok).toBe(false)
      expect(missing.needsAuth).toBe(true)
      expect(missing.hint).toBe(CopilotUsage.COPILOT_USAGE_AUTH_HINT)

      const unauth = yield* fetchCopilotUsage(Effect.succeed<FetchOutcome>({ _tag: "http", status: 401 }))
      expect(unauth.ok).toBe(false)
      expect(unauth.needsAuth).toBe(true)
      expect(unauth.error).toContain("401")
    }),
  )

  it.effect("maps 5xx, timeout, and transport errors to non-auth failures", () =>
    Effect.gen(function* () {
      const serverErr = yield* fetchCopilotUsage(Effect.succeed<FetchOutcome>({ _tag: "http", status: 503 }))
      expect(serverErr.ok).toBe(false)
      expect(serverErr.needsAuth).toBeUndefined()

      const timedOut = yield* fetchCopilotUsage(Effect.succeed<FetchOutcome>({ _tag: "timeout" }))
      expect(timedOut.ok).toBe(false)
      expect(timedOut.error).toContain("timed out")

      const netErr = yield* fetchCopilotUsage(Effect.succeed<FetchOutcome>({ _tag: "error", message: "ECONNRESET" }))
      expect(netErr.ok).toBe(false)
      expect(netErr.error).toBe("ECONNRESET")
    }),
  )
})

describe("copilot usage plugin cache", () => {
  it.effect("serves one snapshot until TTL expires and bypasses on refresh: true", () =>
    Effect.gen(function* () {
      let calls = 0
      const cache = createUsageCache(
        Effect.sync((): FetchOutcome => {
          calls += 1
          return { _tag: "ok", body: SAMPLE_BODY }
        }),
      )

      const first = yield* cache.load(false)
      const second = yield* cache.load(false)
      expect(calls).toBe(1)
      expect(second.checkedAt).toBe(first.checkedAt)

      yield* cache.load(true)
      expect(calls).toBe(2)

      yield* TestClock.adjust(CACHE_TTL_MS + 1)
      yield* cache.load(false)
      expect(calls).toBe(3)
    }),
  )
})
