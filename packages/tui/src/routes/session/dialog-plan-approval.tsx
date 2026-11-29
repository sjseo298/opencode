import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useTerminalDimensions } from "@opentui/solid"
import type { ModelInfo } from "@opencode/client"
import { useData } from "../../context/data"
import { useLocation } from "../../context/location"
import { useRoute } from "../../context/route"
import { useClient } from "../../context/client"
import { useTheme } from "../../context/theme"
import { useSessionTabs } from "../../context/session-tabs"
import { Keymap } from "../../context/keymap"
import {
  buildExecutionHandoffPrompt,
  extractLatestCompactionSummary,
  formatTreeSummary,
  isLocalModelProvider,
  prepareObjectivesRefinementMetadata,
  readSessionRoleModels,
} from "@opencode/schema/objectives"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"

export type PlanApprovalAction = "fresh_session" | "same_session" | "refine_plan" | "revoke_approval" | "close"

type ExecutionModelChoice = { providerID: string; id: string; variant?: string }

export function DialogPlanApproval(props: {
  sessionID: string
  po?: any
  onRefine?: () => void
}) {
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const client = useClient()
  const route = useRoute()
  const toast = useToast()
  const sessionTabs = useSessionTabs()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const [pending, setPending] = createSignal(false)

  onMount(() => {
    dialog.setSize("xlarge")
    dialog.setCentered(true)
  })
  onCleanup(() => {
    dialog.setSize("medium")
    dialog.setCentered(false)
  })

  const [store, setStore] = createStore({
    activeIndex: 0,
  })

  const po = createMemo(() => {
    if (props.po) return props.po
    const session = data.session.get(props.sessionID)
    return session?.metadata?.objectives
  })

  const isAlreadyApproved = createMemo(() =>
    Boolean(po()?.approvedByUser && po()?.status !== "presented_awaiting_confirmation")
  )

  const contextMetrics = createMemo(() => po()?.contextMetrics)

  // Execution model selector: the model that authored the plan is not forced to execute it.
  // Defaults to the session's configured executionModel (if set), otherwise the active session model.
  const [modelIndex, setModelIndex] = createSignal(-1)
  const executorModels = createMemo(() =>
    (data.location.model.list(location.ref) ?? [])
      .filter((model: ModelInfo) => model.status !== "deprecated")
      .map((model: ModelInfo) => ({ providerID: model.providerID, id: model.id })),
  )
  const sessionRoles = createMemo(() => readSessionRoleModels(data.session.get(props.sessionID)?.metadata))
  const currentModelRef = createMemo<ExecutionModelChoice | undefined>(() => {
    const session = data.session.get(props.sessionID)
    return session?.model
      ? { providerID: session.model.providerID, id: session.model.id, variant: session.model.variant }
      : undefined
  })
  const defaultExecutionRef = createMemo<ExecutionModelChoice | undefined>(
    () => sessionRoles().executionModel ?? currentModelRef(),
  )
  const selectedModelRef = createMemo<ExecutionModelChoice | undefined>(() => {
    const fallback = defaultExecutionRef()
    if (modelIndex() < 0) return fallback
    const pick = executorModels()[Math.min(modelIndex(), executorModels().length - 1)]
    if (!pick) return fallback
    const sameBase = fallback && fallback.providerID === pick.providerID && fallback.id === pick.id
    return sameBase ? { ...pick, variant: fallback?.variant } : pick
  })
  const modelChanged = createMemo(() => {
    const selected = selectedModelRef()
    const current = currentModelRef()
    if (!selected || !current) return false
    return (
      selected.providerID !== current.providerID ||
      selected.id !== current.id ||
      (selected.variant ?? undefined) !== (current.variant ?? undefined)
    )
  })
  const executorLabel = createMemo(() => {
    const selected = selectedModelRef()
    if (!selected) return "modelo actual"
    const base = `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`
    return modelChanged() ? `${base} (ejecutor)` : `${base} (actual)`
  })
  const cycleModel = (delta: number) => {
    const size = executorModels().length + 1
    if (size <= 1) return
    setModelIndex(((modelIndex() + 1 + delta + size) % size) - 1)
  }

  const planHeight = createMemo(() => {
    const totalHeight = dimensions()?.height ?? 35
    // Expand height significantly for comfortable reading on larger screens
    return Math.max(14, Math.min(36, totalHeight - 13))
  })

  const options = createMemo<{ action: PlanApprovalAction; key: string; title: string; description: string }[]>(() => {
    if (isAlreadyApproved()) {
      return [
        {
          action: "revoke_approval",
          key: "1",
          title: "🛑 Invalidar Aprobación / Pausar Plan",
          description: "Congela el plan y detiene la ejecución inmediatamente para hacer ajustes o frenar al agente.",
        },
        {
          action: "refine_plan",
          key: "2",
          title: "✏️ Solicitar Ajustes / Refinar el Plan",
          description: "Pasa el plan a modo borrador para enviar correcciones al agente sin ejecutar código.",
        },
        {
          action: "close",
          key: "3",
          title: "↩️ Cerrar Diálogo y Seguir Ejecutando",
          description: "Cierra esta ventana y permite que la ejecución continúe.",
        },
      ]
    }

    const cm = contextMetrics()
    const isRecommended = Boolean(cm?.recommendFreshSession)

    return [
      {
        action: "fresh_session",
        key: "1",
        title: isRecommended
          ? "🚀 Aprobar e Iniciar en Sesión Fresca (Recomendada)"
          : "🚀 Aprobar e Iniciar en Sesión Fresca",
        description: `Inicia una sesión limpia 100% independiente (mismo directorio, sin parent, modelo: ${executorLabel()}) con 100% de tokens libres.`,
      },
      {
        action: "same_session",
        key: "2",
        title: "▶️ Aprobar y Continuar en Esta Misma Sesión",
        description: "Descongela la ejecución en este hilo y arranca SO-1.",
      },
      {
        action: "refine_plan",
        key: "3",
        title: "✏️ Solicitar Ajustes / Refinar el Plan",
        description: "Cierra el diálogo para escribir correcciones al agente en modo borrador.",
      },
    ]
  })

  const handleSelect = async (choice: PlanApprovalAction) => {
    if (pending()) return
    setPending(true)

    const currentPo = po()

    if (choice === "close") {
      dialog.clear()
      return
    }

    if (choice === "revoke_approval") {
      dialog.clear()
      await client.api.session
        .prompt({
          sessionID: props.sessionID,
          text: "invalidar aprobacion",
          metadata: { planRevocation: true },
        })
        .catch((err) => {
          toast.show({ message: errorMessage(err), variant: "error", duration: 5000 })
        })
      toast.show({ message: "🛑 Aprobación invalidada. Ejecución detenida.", variant: "warning", duration: 4000 })
      return
    }

    if (choice === "refine_plan") {
      try {
        const session = data.session.get(props.sessionID)

        // SAFETY: prepareObjectivesRefinementMetadata produces JSON-serializable SessionMetadata compatible with session.update.
        const metadata = prepareObjectivesRefinementMetadata(session?.metadata) as NonNullable<
          Parameters<typeof client.api.session.update>[0]["metadata"]
        >

        await client.api.session.update({
          sessionID: props.sessionID,
          metadata,
        })
        dialog.clear()
        props.onRefine?.()
        toast.show({
          message: "✏️ Modo refinamiento activo. Escribe tus ajustes al plan.",
          variant: "info",
          duration: 4000,
        })
      } catch (err) {
        setPending(false)
        toast.show({ message: errorMessage(err), variant: "error", duration: 5000 })
      }
      return
    }

    const compactBeforeHandoff = async (sessionID: string): Promise<string | undefined> => {
      toast.show({
        message: "Compactando contexto con el modelo de compactación antes de cambiar al ejecutor…",
        variant: "info",
        duration: 4000,
      })
      try {
        await client.api.session.compact({ sessionID, delivery: "steer" })
        await client.api.experimental.session.wait({ sessionID })
        await data.session.sync(sessionID).catch(() => undefined)
        const messages = data.session.message.list(sessionID)
        return extractLatestCompactionSummary(messages)
      } catch (err) {
        toast.show({
          message: `No se pudo compactar antes del cambio de modelo: ${errorMessage(err)}`,
          variant: "warning",
          duration: 5000,
        })
        return undefined
      }
    }

    if (choice === "same_session") {
      dialog.clear()
      const selected = selectedModelRef()
      const switchingModel = Boolean(selected && modelChanged())
      const executionModelRef =
        selected && switchingModel
          ? `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`
          : undefined
      const compactionSummary = switchingModel ? await compactBeforeHandoff(props.sessionID) : undefined
      if (selected && switchingModel) {
        if (isLocalModelProvider(selected.providerID) || isLocalModelProvider(currentModelRef()?.providerID)) {
          toast.show({
            message: `Esperando descarga y carga segura del modelo local (${selected.providerID}/${selected.id})…`,
            variant: "info",
            duration: 6000,
          })
        }
        await client.api.session
          .switchModel({ sessionID: props.sessionID, model: { providerID: selected.providerID, id: selected.id, ...(selected.variant ? { variant: selected.variant } : {}) } as Parameters<typeof client.api.session.switchModel>[0]["model"] })
          .catch((err) => {
            toast.show({ message: errorMessage(err), variant: "error", duration: 5000 })
          })
      }
      await client.api.session
        .prompt({
          sessionID: props.sessionID,
          text: buildExecutionHandoffPrompt({
            mode: "same_session",
            compactionSummary,
            executionModelLabel: executionModelRef,
          }),
          metadata: { planApproval: true, ...(executionModelRef ? { planExecutionModel: executionModelRef } : {}) },
        })
        .catch((err) => {
          toast.show({ message: errorMessage(err), variant: "error", duration: 5000 })
        })
      toast.show({
        message: executionModelRef
          ? `Plan aprobado. Ejecutando en esta sesión con ${executionModelRef}.`
          : "Plan aprobado. Ejecutando en la sesión actual.",
        variant: "success",
        duration: 4000,
      })
      return
    }

    if (choice === "fresh_session") {
      try {
        const session = data.session.get(props.sessionID)
        const location = session?.location ?? data.location.default()
        const selected = selectedModelRef() ?? session?.model
        const switchingModel = Boolean(selected && modelChanged())
        const executionModelLabel = selected
          ? `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`
          : undefined
        const compactionSummary = switchingModel ? await compactBeforeHandoff(props.sessionID) : undefined
        const clonedTree = currentPo ? JSON.parse(JSON.stringify(currentPo)) : {}
        clonedTree.status = "exploring"
        clonedTree.approvedByUser = true
        clonedTree.originSessionID = props.sessionID
        if (selected) {
          clonedTree.executionModel = {
            providerID: selected.providerID,
            id: selected.id,
            ...(selected.variant ? { variant: selected.variant } : {}),
          }
        }
        if (clonedTree.phase) {
          clonedTree.phase.paused = false
          clonedTree.phase.reason = "Transferred to fresh session"
        }

        // 1. Create completely independent top-level fresh session in the EXACT SAME environment/directory
        const created = await client.api.session.create({
          title: currentPo?.title ? `[Ejecución] ${currentPo.title}` : "Sesión de Ejecución",
          parentID: undefined, // Standalone top-level session (no parent hierarchy)
          location: { directory: location.directory }, // Same working directory/environment
          agent: session?.agent,
          model: selected as unknown as NonNullable<NonNullable<Parameters<typeof client.api.session.create>[0]>["model"]>,
          metadata: {
            objectives: clonedTree, // Tree migrated immediately in database and event stream!
            ...(sessionRoles().planModel
              ? {
                  planModel: {
                    providerID: sessionRoles().planModel!.providerID,
                    id: sessionRoles().planModel!.id,
                    ...(sessionRoles().planModel!.variant ? { variant: sessionRoles().planModel!.variant } : {}),
                  },
                }
              : {}),
            ...(selected
              ? {
                  executionModel: {
                    providerID: selected.providerID,
                    id: selected.id,
                    ...(selected.variant ? { variant: selected.variant } : {}),
                  },
                }
              : {}),
          },
        })

        const treeSummary = formatTreeSummary(clonedTree)
        const initialPrompt = buildExecutionHandoffPrompt({
          mode: "fresh_session",
          compactionSummary,
          treeSummary,
          executionModelLabel,
        })

        // 2. Submit prompt cleanly to the new session inbox so it starts running immediately
        await client.api.session.prompt({
          sessionID: created.id,
          text: initialPrompt,
        })

        // 3. Clear dialog and navigate cleanly to the new session (NO dirty prompt in composer)
        const oldSessionID = props.sessionID
        dialog.clear()
        route.navigate({
          sessionID: created.id,
          type: "session",
        })

        // 4. Close the old tab in TUI and permanently delete the exploration session (zero residue)
        try {
          if (sessionTabs.enabled()) {
            sessionTabs.close(oldSessionID)
          }
          await client.api.session.remove({ sessionID: oldSessionID })
        } catch (err) {
          console.error("Failed to remove old exploration session:", err)
        }

        toast.show({
          message: "🚀 Sesión fresca iniciada (sesión previa eliminada sin residuos)",
          variant: "success",
          duration: 4000,
        })
      } catch (err) {
        setPending(false)
        toast.show({ message: errorMessage(err), variant: "error", duration: 5000 })
      }
    }
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      {
        bind: "return",
        title: "Confirm selection",
        group: "Dialog",
        run: () => {
          const opt = options()[store.activeIndex]
          if (opt) handleSelect(opt.action)
        },
      },
      {
        bind: "up",
        title: "Previous option",
        group: "Dialog",
        run: () => {
          setStore("activeIndex", Math.max(0, store.activeIndex - 1))
        },
      },
      {
        bind: "down",
        title: "Next option",
        group: "Dialog",
        run: () => {
          setStore("activeIndex", Math.min(options().length - 1, store.activeIndex + 1))
        },
      },
      {
        bind: "left",
        title: "Previous executor model",
        group: "Dialog",
        run: () => cycleModel(-1),
      },
      {
        bind: "right",
        title: "Next executor model",
        group: "Dialog",
        run: () => cycleModel(1),
      },
      {
        bind: "1",
        title: "Select option 1",
        group: "Dialog",
        run: () => {
          const opt = options()[0]
          if (opt) handleSelect(opt.action)
        },
      },
      {
        bind: "2",
        title: "Select option 2",
        group: "Dialog",
        run: () => {
          const opt = options()[1]
          if (opt) handleSelect(opt.action)
        },
      },
      {
        bind: "3",
        title: "Select option 3",
        group: "Dialog",
        run: () => {
          const opt = options()[2]
          if (opt) handleSelect(opt.action)
        },
      },
      {
        bind: "escape",
        title: "Cancel / Close",
        group: "Dialog",
        run: () => {
          dialog.clear()
        },
      },
    ],
  }))

  const p = po()
  const cm = contextMetrics()

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={isAlreadyApproved() ? "📋 Plan de Trabajo - Ejecución Activa" : "📋 Plan de Trabajo - Aprobación Requerida"}
          onClose={() => {
            dialog.clear()
          }}
        />
      }
    >
      <box flexDirection="column" gap={1}>
        {/* Scrollable Plan Content (bounded height, scrolls smoothly with up/down) */}
        <box
          borderStyle="single"
          borderColor={theme.border.base}
          paddingLeft={1}
          paddingRight={1}
          height={planHeight()}
        >
          <scrollbox flexGrow={1}>
            <box flexDirection="column" gap={1}>
              <box flexDirection="column" gap={0}>
                <text fg={theme.text.feedback.warning.base}>
                  <b>🎯 Objetivo Primario:</b> <span style={{ fg: theme.text.base }}>{p?.title}</span>
                </text>
                <Show when={p?.definitionOfDone}>
                  <text fg={theme.text.muted} wrapMode="word">
                    <b>DoD:</b> {p.definitionOfDone}
                  </text>
                </Show>
              </box>

              {/* List of Secondary Objectives */}
              <Show when={(p?.secondaries ?? []).length > 0}>
                <box flexDirection="column" gap={0}>
                  <text fg={theme.text.muted}>
                    <b>Tareas Secundarias ({p.secondaries.length}):</b>
                  </text>
                  <For each={p.secondaries}>
                    {(so: any) => (
                      <box flexDirection="column" gap={0} paddingLeft={1}>
                        <text fg={theme.text.base} wrapMode="word">
                          <span style={{ fg: theme.text.feedback.info.base }}><b>{so.id}:</b></span> {so.title}
                        </text>
                        <Show when={so.rationale}>
                          <text fg={theme.text.muted} wrapMode="word" paddingLeft={1}>
                            <i>↳ {so.rationale}</i>
                          </text>
                        </Show>
                      </box>
                    )}
                  </For>
                </box>
              </Show>

              {/* Findings */}
              <Show when={(p?.findings ?? []).length > 0}>
                <box flexDirection="column" gap={0}>
                  <text fg={theme.text.muted}>
                    <b>Hallazgos del reconocimiento ({p.findings.length}):</b>
                  </text>
                  <For each={p.findings}>
                    {(f: any) => (
                      <box flexDirection="column" gap={0} paddingLeft={1}>
                        <text fg={theme.text.base} wrapMode="word">
                          <span style={{ fg: theme.text.feedback.info.base }}><b>{f.id}:</b></span> {f.title}
                        </text>
                        <Show when={f.result}>
                          <text fg={theme.text.muted} wrapMode="word" paddingLeft={1}>
                            <i>↳ {f.result}</i>
                          </text>
                        </Show>
                      </box>
                    )}
                  </For>
                </box>
              </Show>

              {/* Context Diagnostics */}
              <Show when={cm}>
                <box flexDirection="column" gap={0}>
                  <text
                    fg={
                      cm?.recommendFreshSession
                        ? theme.text.feedback.warning.base
                        : theme.text.feedback.success.base
                    }
                  >
                    <b>Diagnóstico de contexto:</b>{" "}
                    {typeof cm?.tokensUsed === "number" ? cm.tokensUsed.toLocaleString() : "—"} tokens usados
                    {typeof cm?.percentUsed === "number" ? ` (${cm.percentUsed}% ventana)` : ""}.
                    {cm?.recommendFreshSession
                      ? " ⚠️ Se recomienda iniciar en Sesión Fresca."
                      : " ✅ Margen suficiente en sesión actual."}
                  </text>
                </box>
              </Show>
            </box>
          </scrollbox>
        </box>

        {/* Options Selection Area - ALWAYS VISIBLE AT THE BOTTOM */}
        <box flexDirection="column" gap={0}>
          <text fg={theme.text.muted}>
            <b>Selecciona una opción (↑/↓ o teclas 1/2/3, Enter para confirmar):</b>
          </text>
          <Show when={!isAlreadyApproved() && executorModels().length > 0}>
            <box flexDirection="column" gap={0} paddingLeft={1}>
              <text fg={theme.text.muted}>
                <b>🧠 Modelo ejecutor del plan (←/→ para cambiar):</b>{" "}
                <span style={{ fg: modelChanged() ? theme.text.feedback.warning.base : theme.text.base }}>
                  {executorLabel()}
                </span>
                <span style={{ fg: theme.text.muted }}> — quien planifica no está obligado a ejecutar</span>
              </text>
            </box>
          </Show>
          <For each={options()}>
            {(opt, index) => {
              const isSelected = () => store.activeIndex === index()
              return (
                <box
                  flexDirection="column"
                  gap={0}
                  paddingLeft={1}
                  paddingRight={1}
                  paddingTop={0}
                  paddingBottom={0}
                  backgroundColor={isSelected() ? theme.background.action.primary.focused : undefined}
                >
                  <text fg={isSelected() ? theme.text.action.primary.focused : theme.text.base}>
                    <b>[{opt.key}] {opt.title}</b>
                  </text>
                  <text fg={isSelected() ? theme.text.action.primary.focused : theme.text.muted} wrapMode="word" paddingLeft={4}>
                    {opt.description}
                  </text>
                </box>
              )
            }}
          </For>
        </box>
      </box>
    </DialogLayout>
  )
}
