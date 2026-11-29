import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Config } from "../src/config.js"
import { ConfigAlibaba } from "../src/config/alibaba.js"

describe("Config.Alibaba", () => {
  test("round-trips a valid section with both keys", () => {
    const input = { usage_poll_minutes: 15, footer_indicator: false } as const
    const decoded = Schema.decodeUnknownSync(ConfigAlibaba.Info)(input)
    expect(Schema.encodeSync(ConfigAlibaba.Info)(decoded)).toEqual(input)
  })

  test("accepts a section with only one key and omits the other", () => {
    const decoded = Schema.decodeUnknownSync(ConfigAlibaba.Info)({ footer_indicator: false })
    expect(Schema.encodeSync(ConfigAlibaba.Info)(decoded)).toEqual({ footer_indicator: false })
  })

  test("rejects zero or negative poll intervals", () => {
    for (const value of [0, -1, 1.5]) {
      expect(() => Schema.decodeUnknownSync(ConfigAlibaba.Info)({ usage_poll_minutes: value })).toThrow()
    }
  })

  test("rejects a non-boolean footer_indicator", () => {
    expect(() => Schema.decodeUnknownSync(ConfigAlibaba.Info)({ footer_indicator: "yes" })).toThrow()
  })

  test("decodes through the top-level Config.Info entrypoint", () => {
    const decoded = Schema.decodeUnknownSync(Config.Info)({ alibaba: { usage_poll_minutes: 5 } })
    expect(decoded.alibaba?.usage_poll_minutes).toBe(5)
    expect(decoded.alibaba?.footer_indicator).toBeUndefined()
    expect(Schema.encodeSync(Config.Info)(decoded)).toEqual({ alibaba: { usage_poll_minutes: 5 } })
  })
})

describe("Config.Alibaba.Patch", () => {
  test("round-trips null-able patch values", () => {
    const input = { usage_poll_minutes: 10, footer_indicator: null } as const
    const decoded = Schema.decodeUnknownSync(ConfigAlibaba.Patch)(input)
    expect(Schema.encodeSync(ConfigAlibaba.Patch)(decoded)).toEqual(input)
  })

  test("rejects an invalid patch value", () => {
    expect(() => Schema.decodeUnknownSync(ConfigAlibaba.Patch)({ usage_poll_minutes: 0 })).toThrow()
  })
})
