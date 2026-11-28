import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import type { PluginInternal } from "../internal.js"

// Qwen models are listed with windows up to 1M, but the default stays at 256k. A larger window applies only
// when the user changes it: the explicit config override (`providers.<id>.models.<id>.limit.context`) is
// folded after this transform, so it wins over the default, as does a live dynamic context limit.
const defaultContext = 256_000

export const QwenContextDefaultPlugin = define({
  id: "opencode.provider.qwen-context-default",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.model.transform((models) => {
      for (const model of models.list()) {
        if ((model.type ?? "chat") !== "chat" || !isQwen(model.family, model.modelID ?? model.id)) continue
        models.update(model.providerID, model.id, (draft) => {
          if (draft.limit.context <= defaultContext) return
          draft.limit = {
            ...draft.limit,
            context: defaultContext,
            ...(draft.limit.input === undefined
              ? {}
              : { input: Math.min(draft.limit.input, defaultContext) }),
          }
        })
      }
    })
  }),
} satisfies PluginInternal.InternalPlugin)

// The family (`qwen`, `qwen-coder`, ...) covers the catalog; without one, only the model-name segment starts
// with `qwen`, so distill mixes like `deepseek-r1-distill-qwen-14b` keep their own reported windows.
function isQwen(family: string | undefined, apiID: string) {
  if (family?.toLowerCase().startsWith("qwen")) return true
  const name = apiID.slice(apiID.lastIndexOf("/") + 1).toLowerCase()
  return name.startsWith("qwen")
}
