import { createMemo } from "solid-js"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { isObjectivesExecutionPhase, readSessionRoleModels } from "@opencode/schema/objectives"
import { useLocal } from "../context/local"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { DialogModel } from "./dialog-model"
import { DialogCompactionModel } from "./dialog-config"

type RoleChoice = "both" | "plan" | "execution" | "compaction"

export function DialogModelRoles() {
  const local = useLocal()
  const data = useData()
  const location = useLocation()
  const route = useRoute()
  const dialog = useDialog()

  const sessionID = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))

  const sessionRoles = createMemo(() => {
    const sid = sessionID()
    return sid ? readSessionRoleModels(data.session.get(sid)?.metadata) : undefined
  })

  const inExecution = createMemo(() => {
    const sid = sessionID()
    if (!sid) return false
    return isObjectivesExecutionPhase(data.session.get(sid)?.metadata)
  })

  const isCompacting = createMemo(() => {
    const sid = sessionID()
    if (!sid) return false
    const latest = data.session.message.list(sid).findLast((msg) => msg.type === "compaction")
    return Boolean(latest && latest.type === "compaction" && latest.status === "running")
  })

  const activeRole = createMemo<RoleChoice>(() => {
    if (isCompacting()) return "compaction"
    if (inExecution()) return "execution"
    return "plan"
  })

  const formatRef = (providerID: string, modelID: string, variant?: string) => {
    const model = (data.location.model.list(location.ref) ?? []).find(
      (item) => item.providerID === providerID && item.id === modelID,
    )
    const providerName =
      (data.location.provider.list(location.ref) ?? []).find((item) => item.id === providerID)?.name ?? providerID
    const name = model?.name || modelID
    return `${providerName} / ${name}${variant ? ` (${variant})` : ""}`
  }

  const compactionLabel = createMemo(() => {
    const sessionCompaction = sessionRoles()?.compactionModel
    if (sessionCompaction === "auto") return "Auto (execution model)"
    if (sessionCompaction) {
      return formatRef(sessionCompaction.providerID, sessionCompaction.id, sessionCompaction.variant)
    }

    const entries = data.location.config.list(location.ref) ?? []
    const configured = entries
      .flatMap((entry) => {
        if (entry.type !== "document" || !entry.info.compaction?.model) return []
        const m = entry.info.compaction.model
        return typeof m === "string" ? [m] : [`${m.providerID}/${m.model}${m.variant ? `#${m.variant}` : ""}`]
      })
      .at(-1)
    if (!configured) return "Auto (execution model)"
    const [base, variant] = configured.split("#")
    const slash = base.indexOf("/")
    if (slash <= 0) return configured
    return formatRef(base.slice(0, slash), base.slice(slash + 1), variant)
  })

  const compactionContextLabel = createMemo(() => {
    const sessionCompaction = sessionRoles()?.compactionModel
    const isOverride = sessionCompaction !== undefined
    const scope = isOverride ? "Session" : "Global"
    if (sessionCompaction === "auto") return scope

    const entries = data.location.config.list(location.ref) ?? []
    const hasModel =
      Boolean(sessionCompaction) || entries.some((entry) => entry.type === "document" && Boolean(entry.info.compaction?.model))
    if (!hasModel) return scope

    const ctx =
      sessionRoles()?.compactionContextWindow ??
      entries
        .flatMap((entry) => {
          if (entry.type !== "document" || entry.info.compaction?.context_window === undefined) return []
          return [entry.info.compaction.context_window]
        })
        .at(-1) ??
      ConfigCompaction.DEFAULT_CONTEXT_WINDOW
    const short = ctx >= 1_048_576 && ctx % 1_048_576 === 0 ? `${ctx / 1_048_576}M` : `${Math.round(ctx / 1_024)}k`
    return `${short} ctx · ${scope}`
  })

  const options = createMemo(() => {
    const plan = local.model.plan.parsed()
    const planVariant = local.model.plan.variant.current()
    const planDesc = `${plan.provider ? `${plan.provider} / ` : ""}${plan.model}${planVariant ? ` (${planVariant})` : ""}`

    const exec = local.model.execution.parsed()
    const execVariant = local.model.execution.variant.current()
    const execDesc = `${exec.provider ? `${exec.provider} / ` : ""}${exec.model}${execVariant ? ` (${execVariant})` : ""}`

    return [
      {
        value: "both" as RoleChoice,
        title: "Plan + Execution (Both)",
        description: planDesc === execDesc ? planDesc : `${planDesc} · ${execDesc}`,
        footer: "Set same model for both",
        onSelect: () => dialog.replace(() => <DialogModel mode="both" />),
      },
      {
        value: "plan" as RoleChoice,
        title: activeRole() === "plan" ? "● Plan" : "Plan",
        description: planDesc,
        footer: activeRole() === "plan" ? "Active now" : "Planning phase",
        onSelect: () => dialog.replace(() => <DialogModel mode="plan" />),
      },
      {
        value: "execution" as RoleChoice,
        title: activeRole() === "execution" ? "● Execution" : "Execution",
        description: execDesc,
        footer: activeRole() === "execution" ? "Active now" : "Execution phase",
        onSelect: () => dialog.replace(() => <DialogModel mode="execution" />),
      },
      {
        value: "compaction" as RoleChoice,
        title: activeRole() === "compaction" ? "● Compaction" : "Compaction",
        description: compactionLabel(),
        footer: activeRole() === "compaction" ? "Active now" : compactionContextLabel(),
        onSelect: () => dialog.replace(() => <DialogCompactionModel sessionID={sessionID()} />),
      },
    ]
  })

  return (
    <DialogSelect<RoleChoice>
      title="Models by role"
      options={options()}
      current={activeRole()}
      renderFilter={false}
      flat={true}
    />
  )
}
