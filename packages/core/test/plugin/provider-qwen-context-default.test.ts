import { describe, expect } from "bun:test"
import { Document, Info } from "@opencode/schema/config"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { QwenContextDefaultPlugin } from "@opencode/core/plugin/provider/qwen-context-default"
import { Provider } from "@opencode/core/provider"
import { Effect, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const decode = Schema.decodeUnknownSync(Info)

const providerID = Provider.ID.make("qwencloud")

// `deepseek-r1-distill-qwen` keeps its own window: only the model-name segment matches, and the family does not.
const inventory = [
  ["qwen3.8-flash", "qwen", { context: 1_000_000, input: 983_000, output: 65_536 }],
  ["qwen3-8b", "qwen", { context: 131_072, output: 32_768 }],
  ["qwen/qwen3-coder-plus", undefined, { context: 1_048_576, output: 65_536 }],
  ["deepseek-r1-distill-qwen-14b", "deepseek-r", { context: 1_000_000, output: 32_768 }],
] as const

const addProvider = Effect.fn("setup")(function* () {
  const catalog = yield* Provider.Service
  yield* catalog.transform((editor) => {
    editor.add({
      info: { ...Provider.Info.empty(providerID), name: "QwenCloud" },
      models: inventory.map(([id, family, limit]) => ({
        ...Model.Info.default(providerID, Model.ID.make(id)),
        ...(family === undefined ? {} : { family: Model.Family.make(family) }),
        limit: { ...limit },
      })),
    })
  })
  const plugin = yield* Plugin.Service
  yield* QwenContextDefaultPlugin.effect(yield* PluginHost.make(plugin, "test"))
})

const limit = Effect.fn("limit")(function* (id: string) {
  const models = yield* Model.Service
  return (yield* models.get(providerID, Model.ID.make(id)))?.limit
})

describe("QwenContextDefaultPlugin", () => {
  it.effect("defaults Qwen chat windows to 256k across the family and the model name", () =>
    Effect.gen(function* () {
      yield* addProvider()

      expect(yield* limit("qwen3.8-flash")).toEqual({ context: 256_000, input: 256_000, output: 65_536 })
      expect(yield* limit("qwen/qwen3-coder-plus")).toEqual({ context: 256_000, output: 65_536 })
    }),
  )

  it.effect("keeps catalog limits at or below 256k and leaves non-Qwen models alone", () =>
    Effect.gen(function* () {
      yield* addProvider()

      expect(yield* limit("qwen3-8b")).toEqual({ context: 131_072, output: 32_768 })
      expect(yield* limit("deepseek-r1-distill-qwen-14b")).toEqual({ context: 1_000_000, output: 32_768 })
    }),
  )

  it.effect("lets an explicit config limit raise the window back above the default", () =>
    Effect.gen(function* () {
      yield* addProvider()
      expect((yield* limit("qwen3.8-flash"))?.context).toBe(256_000)

      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(
        Effect.provide(
          Config.testLayer([
            new Document({
              type: "document",
              info: decode({
                providers: { qwencloud: { models: { "qwen3.8-flash": { limit: { context: 1_000_000 } } } } },
              }),
            }),
          ]),
        ),
      )

      // The config plugin folds after provider transforms, so the user's window (and its input cap) win again.
      expect(yield* limit("qwen3.8-flash")).toEqual({ context: 1_000_000, input: 256_000, output: 65_536 })
      expect(yield* limit("qwen3-8b")).toEqual({ context: 131_072, output: 32_768 })
    }),
  )
})
