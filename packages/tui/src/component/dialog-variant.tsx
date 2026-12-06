import { createMemo } from "solid-js"
import { useLocal } from "../context/local"
import { useRoute } from "../context/route"
import { useData } from "../context/data"
import { useClient } from "../context/client"
import { isObjectivesExecutionPhase, readSessionRoleModels } from "@opencode/schema/objectives"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useNewDesigns } from "../config"
import type { ModelDialogMode } from "./dialog-model"

export function DialogVariant(props: { mode?: ModelDialogMode }) {
  const local = useLocal()
  const dialog = useDialog()
  const newDesigns = useNewDesigns()
  const route = useRoute()
  const data = useData()
  const client = useClient()
  const mode = () => props.mode

  const variantList = createMemo(() => {
    if (mode() === "plan") return local.model.plan.variant.list()
    if (mode() === "execution" || mode() === "both") return local.model.execution.variant.list()
    return local.model.variant.list()
  })

  const currentVariant = createMemo(() => {
    if (mode() === "plan") return local.model.plan.variant.current()
    if (mode() === "execution" || mode() === "both") return local.model.execution.variant.current()
    return local.model.variant.current()
  })

  function applyVariant(variant: string | undefined) {
    dialog.clear()
    if (mode() === "both") {
      local.model.plan.variant.set(variant)
      local.model.execution.variant.set(variant)
      local.model.variant.set(variant)
      const current = local.model.execution.current() ?? local.model.plan.current()
      if (route.data.type === "session" && current) {
        const sessionID = route.data.sessionID
        const session = data.session.get(sessionID)
        const nextRef = {
          providerID: current.providerID,
          id: current.modelID,
          ...(variant ? { variant } : {}),
        }
        void client.api.session
          .update({
            sessionID,
            metadata: { ...(session?.metadata ?? {}), planModel: nextRef, executionModel: nextRef },
          })
          .catch(() => undefined)
        void client.api.session.switchModel({ sessionID, model: nextRef }).catch(() => undefined)
      }
      return
    }

    if (mode() === "plan") {
      local.model.plan.variant.set(variant)
      const current = local.model.plan.current()
      if (route.data.type === "session" && current) {
        const sessionID = route.data.sessionID
        const session = data.session.get(sessionID)
        const nextPlan = {
          providerID: current.providerID,
          id: current.modelID,
          ...(variant ? { variant } : {}),
        }
        void client.api.session
          .update({ sessionID, metadata: { ...(session?.metadata ?? {}), planModel: nextPlan } })
          .catch(() => undefined)
        if (!isObjectivesExecutionPhase(session?.metadata)) {
          local.model.variant.set(variant)
          void client.api.session.switchModel({ sessionID, model: nextPlan }).catch(() => undefined)
        }
      }
      return
    }

    if (mode() === "execution") {
      local.model.execution.variant.set(variant)
      const current = local.model.execution.current()
      if (route.data.type === "session" && current) {
        const sessionID = route.data.sessionID
        const session = data.session.get(sessionID)
        const roles = readSessionRoleModels(session?.metadata)
        const nextExec = {
          providerID: current.providerID,
          id: current.modelID,
          ...(variant ? { variant } : {}),
        }
        void client.api.session
          .update({ sessionID, metadata: { ...(session?.metadata ?? {}), executionModel: nextExec } })
          .catch(() => undefined)
        const inExecution = isObjectivesExecutionPhase(session?.metadata)
        const distinctPlan =
          roles.planModel &&
          (roles.planModel.providerID !== current.providerID ||
            roles.planModel.id !== current.modelID ||
            (roles.planModel.variant ?? undefined) !== (variant ?? undefined))
        if (inExecution || !distinctPlan) {
          local.model.variant.set(variant)
          void client.api.session.switchModel({ sessionID, model: nextExec }).catch(() => undefined)
        }
        return
      }
      local.model.variant.set(variant)
      return
    }

    local.model.variant.set(variant)
  }

  const options = createMemo(() => [
    {
      value: "default",
      title: "Default",
      onSelect: () => applyVariant(undefined),
    },
    ...variantList()
      .filter((variant) => variant !== "default")
      .map((variant) => ({
        value: variant,
        title: variant,
        onSelect: () => applyVariant(variant),
      })),
  ])

  const title = createMemo(() => {
    if (mode() === "both") return "Select plan & execution thinking"
    if (mode() === "plan") return "Select plan thinking"
    if (mode() === "execution") return "Select execution thinking"
    return "Select variant"
  })

  return (
    <DialogSelect<string>
      options={options()}
      title={title()}
      renderFilter={!newDesigns()}
      current={currentVariant() ?? "default"}
      flat={true}
    />
  )
}
