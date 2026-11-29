import { describe, expect, test } from "bun:test"
import { ConfigNormalize } from "@opencode/core/config/normalize"
import { Info } from "@opencode/schema/config"
import { Schema } from "effect"

function normalized(input: unknown) {
  const result = ConfigNormalize.normalize(input)
  expect(result.type).toBe("normalized")
  if (result.type !== "normalized") throw new Error("expected normalized config")
  return result
}

describe("alibaba config normalization", () => {
  test("encodes a valid alibaba section", () => {
    const result = normalized({ alibaba: { usage_poll_minutes: 15, footer_indicator: false } })
    expect(result.encoded.alibaba).toEqual({ usage_poll_minutes: 15, footer_indicator: false })
    expect(result.diagnostics).toEqual([])
  })

  test("maps camelCase aliases to snake_case keys", () => {
    const result = normalized({ alibaba: { usagePollMinutes: 20, footerIndicator: false } })
    expect(result.encoded.alibaba).toEqual({ usage_poll_minutes: 20, footer_indicator: false })
    expect(result.diagnostics).toEqual([])
  })

  test("prefers the snake_case value when both spellings are present", () => {
    const result = normalized({ alibaba: { usage_poll_minutes: 10, usagePollMinutes: 40 } })
    expect(result.encoded.alibaba).toEqual({ usage_poll_minutes: 10 })
    expect(result.diagnostics).toEqual([])
  })

  test("keeps only declared keys and drops the rest silently", () => {
    const result = normalized({ alibaba: { usage_poll_minutes: 5, unknown_key: 1 } })
    expect(result.encoded.alibaba).toEqual({ usage_poll_minutes: 5 })
    expect(result.diagnostics).toEqual([])
  })

  test("reports an invalid poll interval and omits the section when nothing valid remains", () => {
    const result = normalized({ alibaba: { usage_poll_minutes: 0 } })
    expect(result.encoded.alibaba).toBeUndefined()
    expect(result.diagnostics).toEqual([{ kind: "invalid", path: ["alibaba", "usage_poll_minutes"], message: "skipped malformed recognized value" }])
  })

  test("keeps an empty alibaba section for JSON round-trip stability", () => {
    const result = normalized({ alibaba: {} })
    expect(result.encoded.alibaba).toEqual({})
    expect(result.diagnostics).toEqual([])
  })

  test("reports a non-object alibaba section", () => {
    const result = normalized({ alibaba: "nope" })
    expect(result.encoded.alibaba).toBeUndefined()
    expect(result.diagnostics).toEqual([{ kind: "invalid", path: ["alibaba"], message: "skipped malformed recognized value" }])
  })

  test("round-trips through the top-level Info schema", () => {
    const result = normalized({ alibaba: { usage_poll_minutes: 7, footer_indicator: true } })
    const decoded = Schema.decodeUnknownSync(Info, { errors: "all", onExcessProperty: "ignore" })(result.encoded)
    expect(decoded.alibaba?.usage_poll_minutes).toBe(7)
    expect(decoded.alibaba?.footer_indicator).toBe(true)
  })
})
