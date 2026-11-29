import { createSignal } from "solid-js"
import { Option, Schema } from "effect"
import { isObjectivesExecutionPhase, readSessionRoleModels } from "@opencode/schema/objectives"
import type { ModelSelection } from "@/providers/models/selection"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"

const STORAGE_KEY = "opencode.roleModels.plan"

const StoredPlanModelSchema = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
})

const decodeStoredPlan = Schema.decodeUnknownOption(Schema.fromJsonString(StoredPlanModelSchema))

function loadStoredPlanModel() {
  if (typeof globalThis.localStorage === "undefined") return undefined

  const raw = globalThis.localStorage.getItem(STORAGE_KEY)

  if (!raw) return undefined

  return Option.getOrUndefined(decodeStoredPlan(raw))
}

const [planModelDefault, setPlanModelDefaultSignal] = createSignal(loadStoredPlanModel())

export function toSessionModelMetadata(ref: { providerID: string; id: string; variant?: string }) {
  const entries: Array<[string, string]> = [
    ["providerID", ref.providerID],
    ["id", ref.id],
  ]

  if (ref.variant) entries.push(["variant", ref.variant])

  return Object.fromEntries(entries)
}

export function getPlanModelDefault() {
  return planModelDefault()
}

export function setPlanModelDefault(next: { providerID: string; modelID: string } | undefined) {
  setPlanModelDefaultSignal(next)

  if (typeof globalThis.localStorage === "undefined") return

  if (!next) {
    globalThis.localStorage.removeItem(STORAGE_KEY)

    return
  }

  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({ providerID: next.providerID, modelID: next.modelID }))
}

export function createRoleModelSelection(input: {
  role: "plan" | "execution"
  base: ModelSelection
  sessionID?: () => string | undefined
}): ModelSelection {
  const data = useData()
  const sdk = useServerSDK()

  const findInList = (providerID: string, modelID: string) =>
    input.base.list().find((item) => item.provider.id === providerID && item.id === modelID)

  const resolveCurrent = () => {
    const sid = input.sessionID?.()
    const session = sid ? data.session.get(sid) : undefined
    const roles = readSessionRoleModels(session?.metadata)

    if (input.role === "plan") {
      if (roles.planModel) {
        const match = findInList(roles.planModel.providerID, roles.planModel.id)

        if (match) return match
      }

      const fallback = planModelDefault()

      if (fallback) {
        const match = findInList(fallback.providerID, fallback.modelID)

        if (match) return match
      }

      return input.base.current()
    }

    if (roles.executionModel) {
      const match = findInList(roles.executionModel.providerID, roles.executionModel.id)

      if (match) return match
    }

    return input.base.current()
  }

  return {
    ...input.base,
    current: resolveCurrent,
    standard: resolveCurrent,
    key: () => {
      const cur = resolveCurrent()

      return cur ? { providerID: cur.provider.id, modelID: cur.id } : input.base.key()
    },
    set: (next, options) => {
      if (!next) {
        if (input.role === "plan") {
          setPlanModelDefault(undefined)

          return
        }

        input.base.set(next, options)

        return
      }

      const sid = input.sessionID?.()
      const session = sid ? data.session.get(sid) : undefined

      if (input.role === "plan") {
        setPlanModelDefault({ providerID: next.providerID, modelID: next.modelID })

        if (sid) {
          const nextMeta = {
            ...(session?.metadata ?? {}),
            planModel: { providerID: next.providerID, id: next.modelID },
          }

          void sdk.api.session.update({ sessionID: sid, metadata: nextMeta }).catch(() => undefined)

          if (!isObjectivesExecutionPhase(session?.metadata)) {
            input.base.set(next, options)
            void sdk.api.session
              .switchModel({ sessionID: sid, model: { providerID: next.providerID, id: next.modelID } })
              .catch(() => undefined)
          }
        }

        return
      }

      if (sid) {
        const roles = readSessionRoleModels(session?.metadata)

        const nextMeta = {
          ...(session?.metadata ?? {}),
          executionModel: { providerID: next.providerID, id: next.modelID },
        }

        void sdk.api.session.update({ sessionID: sid, metadata: nextMeta }).catch(() => undefined)

        const inExecution = isObjectivesExecutionPhase(session?.metadata)

        const distinctPlan =
          roles.planModel &&
          (!roles.executionModel ||
            roles.planModel.providerID !== roles.executionModel.providerID ||
            roles.planModel.id !== roles.executionModel.id)

        if (!inExecution && distinctPlan) return
      }

      input.base.set(next, options)
    },
  }
}
