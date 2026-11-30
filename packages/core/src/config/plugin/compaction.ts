export * as ConfigCompactionPlugin from "./compaction.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import { SessionCompaction } from "../../session/compaction.js"
import { CompactionHeuristic } from "../../session/compaction-heuristic.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "opencode.config.compaction",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const compaction = yield* SessionCompaction.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, compaction.reload())
    yield* compaction.transform((editor) => {
      editor.configure({ model: undefined, context_window: undefined })
      let latestModel: Model.Ref | undefined
      for (const entry of loaded.entries) {
        if (entry.type !== "document" || !entry.info.compaction) continue
        const background =
          entry.info.compaction.background !== undefined
            ? entry.info.compaction.background
            : entry.info.compaction.precompute
        const modelRef =
          entry.info.compaction.model === undefined
            ? undefined
            : Model.Ref.make({
                id: entry.info.compaction.model.model,
                providerID: entry.info.compaction.model.providerID,
                ...(entry.info.compaction.model.variant === undefined
                  ? {}
                  : { variant: entry.info.compaction.model.variant }),
              })
        if (modelRef) latestModel = modelRef
        editor.configure({
          ...(entry.info.compaction.auto === undefined ? {} : { auto: entry.info.compaction.auto }),
          ...(modelRef === undefined ? {} : { model: modelRef }),
          ...(entry.info.compaction.context_window === undefined
            ? {}
            : { context_window: entry.info.compaction.context_window }),
          ...(background === undefined ? {} : { background }),
          ...(entry.info.compaction.buffer === undefined ? {} : { buffer: entry.info.compaction.buffer }),
          ...(entry.info.compaction.keep?.tokens === undefined ? {} : { keep: entry.info.compaction.keep.tokens }),
          ...(entry.info.compaction.precompute === undefined ? {} : { precompute: entry.info.compaction.precompute }),
          ...(entry.info.compaction.unified_kv === undefined ? {} : { unified_kv: entry.info.compaction.unified_kv }),
        })
      }
      CompactionHeuristic.setConfiguredCompactionModel(latestModel)
    })
  }),
})
