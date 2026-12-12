import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import type { ModelInfo } from "@opencode/client"
import { useData } from "../../context/data"
import { useLocation } from "../../context/location"
import { useRoute } from "../../context/route"
import { useClient } from "../../context/client"
import { useTheme } from "../../context/theme"
import { useSessionTabs } from "../../context/session-tabs"
import { Keymap } from "../../context/keymap"
import {
  isLocalModelProvider,
  normalizeConfiguredCompactionModel,
  ObjectivesHandoffRpc,
  prepareObjectivesRefinementMetadata,
  readSessionRoleModels,
  sameModelRef,
  type ObjectivesContextMode,
} from "@opencode/schema/objectives"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import {
  ensureAlibabaAuthForModel,
  readObjectivesAlibabaAuthRequired,
} from "../../component/dialog-alibaba-auth-gate"

export type PlanApprovalAction =
  | "fresh_session"
  | "fresh_session_delete_previous"
  | "fresh_session_keep_previous"
  | "same_session"
  | "same_session_compact"
  | "same_session_keep_full"
  | "approve_only"
  | "back"
  | "refine_plan"
  | "revoke_approval"
  | "close"

type PlanApprovalStep = "main" | "same_session_context" | "fresh_session_origin"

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
  const [step, setStep] = createSignal<PlanApprovalStep>("main")
  const [pendingContextMode, setPendingContextMode] = createSignal<ObjectivesContextMode | undefined>(undefined)
  const [busyStartedAt, setBusyStartedAt] = createSignal<number | undefined>(undefined)
  const [elapsedSec, setElapsedSec] = createSignal(0)
  const [spinnerIdx, setSpinnerIdx] = createSignal(0)
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

  const formatElapsed = (sec: number) => {
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
  }

  createEffect(() => {
    if (!pending()) {
      setBusyStartedAt(undefined)
      setElapsedSec(0)
      return
    }
    const started = Date.now()
    setBusyStartedAt(started)
    setElapsedSec(0)
    const tick = setInterval(() => {
      setSpinnerIdx((i) => (i + 1) % spinnerFrames.length)
      setElapsedSec(Math.max(0, Math.floor((Date.now() - started) / 1000)))
    }, 250)
    onCleanup(() => clearInterval(tick))
  })

  const liveProgressStatus = createMemo(() => {
    const started = busyStartedAt()
    if (!started) return undefined
    if (pendingContextMode() === "keep_full") {
      return modelChanged()
        ? "Cambiando al modelo ejecutor sin compactar y entregando control…"
        : "Aprobando plan y continuando en esta sesión sin compactar…"
    }
    const messages = data.session.message.list(props.sessionID)
    const latestCompaction = messages.findLast((msg) => msg.type === "compaction")
    if (latestCompaction && latestCompaction.type === "compaction") {
      const createdAt = latestCompaction.time?.created ?? 0
      if (latestCompaction.status === "running") {
        return "Compactando contexto de la sesión…"
      }
      if (latestCompaction.status === "completed" && createdAt >= started - 2000) {
        const modelLabel = latestCompaction.model
          ? ` (${latestCompaction.model.providerID}/${latestCompaction.model.id})`
          : ""
        return `Compactación completada${modelLabel} — cargando modelo ejecutor y entregando control…`
      }
    }
    return "Preparando compactación y cambio al modelo ejecutor (espera hasta 30 min)…"
  })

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

  const openedAsPending = !isAlreadyApproved()

  // Auto-close if this pending approval dialog was resolved/approved in another client.
  createEffect(() => {
    if (!openedAsPending || pending()) return
    if (isAlreadyApproved()) {
      dialog.clear()
    }
  })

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
    return !sameModelRef(selected, current)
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

  // Compaction model selector: lets the user keep the configured compaction model or pick one before compacting.
  // -1 keeps configured (session override -> global compaction.model -> auto); 0 selects "auto"; 1..N pick from executorModels().
  const [compactionModelIndex, setCompactionModelIndex] = createSignal(-1)
  const configuredCompactionRef = createMemo<ExecutionModelChoice | "auto" | undefined>(() => {
    const fromSession = sessionRoles().compactionModel
    if (fromSession !== undefined) return fromSession
    const loc = data.session.get(props.sessionID)?.location ?? location.ref
    const entries = data.location.config.list(loc) ?? []
    const configured = entries
      .flatMap((entry) => (entry.type === "document" && entry.info.compaction?.model ? [entry.info.compaction.model] : []))
      .at(-1)
    return normalizeConfiguredCompactionModel(configured)
  })
  const selectedCompactionModel = createMemo<ExecutionModelChoice | "auto" | undefined>(() => {
    const idx = compactionModelIndex()
    if (idx < 0) return configuredCompactionRef()
    if (idx === 0) return "auto"
    const pick = executorModels()[Math.min(idx - 1, executorModels().length - 1)]
    if (!pick) return configuredCompactionRef()
    const configured = configuredCompactionRef()
    const sameBase =
      configured && configured !== "auto" && configured.providerID === pick.providerID && configured.id === pick.id
    return sameBase ? { ...pick, variant: configured.variant } : pick
  })
  const compactionModelChanged = createMemo(() => {
    if (compactionModelIndex() < 0) return false
    const selected = selectedCompactionModel()
    const configured = configuredCompactionRef()
    if (selected === "auto") return configured !== "auto"
    if (!selected) return false
    if (!configured || configured === "auto") return true
    return !sameModelRef(selected, configured)
  })
  const compactionModelLabel = createMemo(() => {
    const selected = selectedCompactionModel()
    const suffix = compactionModelChanged() ? " (nuevo)" : " (configurado)"
    if (!selected || selected === "auto") return `auto (modelo ejecutor)${suffix}`
    const base = `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`
    return `${base}${suffix}`
  })
  const cycleCompactionModel = (delta: number) => {
    const size = executorModels().length + 2
    if (size <= 2) return
    setCompactionModelIndex(((compactionModelIndex() + 1 + delta + size) % size) - 1)
  }

  let planScroll: ScrollBoxRenderable | undefined

  const planHeight = createMemo(() => {
    const totalHeight = dimensions()?.height ?? 35
    // Reserve ~21 rows for dialog header, borders, model selector, and the 3 action options
    return Math.max(6, Math.min(24, totalHeight - 21))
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

    if (step() === "fresh_session_origin") {
      return [
        {
          action: "fresh_session_delete_previous",
          key: "1",
          title: "🗑️ Iniciar sesión fresca y eliminar la anterior",
          description: "Crea la nueva sesión limpia de ejecución y elimina esta sesión de planeación sin dejar residuos.",
        },
        {
          action: "fresh_session_keep_previous",
          key: "2",
          title: "📂 Iniciar sesión fresca y conservar la anterior",
          description: "Crea la nueva sesión limpia de ejecución y deja esta sesión de planeación intacta en tu historial.",
        },
        {
          action: "back",
          key: "3",
          title: "↩️ Volver a las opciones del plan",
          description: "Regresa al menú principal de aprobación del plan.",
        },
      ]
    }

    if (step() === "same_session_context") {
      return [
        {
          action: "same_session_compact",
          key: "1",
          title: "🗜️ Compactar contexto y continuar en esta sesión (Por defecto)",
          description:
            "Compacta el historial previo antes de iniciar SO-1 para arrancar con contexto limpio en este mismo hilo.",
        },
        {
          action: "same_session_keep_full",
          key: "2",
          title: "▶️ Continuar en esta sesión sin compactar",
          description: "Conserva todo el historial actual sin compactar y arranca SO-1 directamente en este hilo.",
        },
        {
          action: "back",
          key: "3",
          title: "↩️ Volver a las opciones del plan",
          description: "Regresa al menú principal de aprobación del plan.",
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
        action: "approve_only",
        key: "3",
        title: "✅ Aprobar sin Lanzar Agente (Ejecución Externa / MCP)",
        description:
          "Marca el plan como aprobado sin iniciar el agente de OpenCode. Permite que un agente externo (MCP) actualice y cierre el plan, o retomar manualmente cuando quieras.",
      },
      {
        action: "refine_plan",
        key: "4",
        title: "✏️ Solicitar Ajustes / Refinar el Plan",
        description: "Cierra el diálogo para escribir correcciones al agente en modo borrador.",
      },
    ]
  })

  const handleSelect = async (choice: PlanApprovalAction) => {
    if (pending()) return

    if (choice === "fresh_session") {
      setStep("fresh_session_origin")
      setStore("activeIndex", 0)
      return
    }

    if (choice === "same_session") {
      setStep("same_session_context")
      setStore("activeIndex", 0)
      return
    }

    if (choice === "back") {
      const prevStep = step()
      setStep("main")
      setStore("activeIndex", prevStep === "fresh_session_origin" ? 0 : 1)
      return
    }

    setPending(true)

    if (choice === "close") {
      dialog.clear()
      const rpc = client.api.rpc(ObjectivesHandoffRpc)
      const loc = data.session.get(props.sessionID)?.location ?? location.ref
      void rpc
        .approveAndHandoff({ sessionID: props.sessionID, mode: "approve_only" }, { location: loc })
        .then((result) => {
          if (result.ok && result.notifiedAgy?.notified) {
            toast.show({
              message: "✅ Aviso enviado automáticamente a Antigravity (terminal activa).",
              variant: "success",
              duration: 5000,
            })
          }
        })
        .catch(() => undefined)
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

    if (choice === "approve_only") {
      try {
        const rpc = client.api.rpc(ObjectivesHandoffRpc)
        const loc = data.session.get(props.sessionID)?.location ?? location.ref
        const selected = selectedModelRef()
        const switchingModel = Boolean(selected && modelChanged())
        const result = await rpc.approveAndHandoff(
          {
            sessionID: props.sessionID,
            mode: "approve_only",
            ...(selected && switchingModel
              ? {
                  executionModel: {
                    providerID: selected.providerID,
                    id: selected.id,
                    ...(selected.variant ? { variant: selected.variant } : {}),
                  },
                }
              : {}),
          },
          { location: loc },
        )
        if (!result.ok) {
          setPending(false)
          toast.show({
            message: result.error ?? "No se pudo aprobar el plan.",
            variant: "error",
            duration: 6000,
          })
          return
        }
        dialog.clear()
        toast.show({
          message: result.notifiedAgy?.notified
            ? "✅ Plan aprobado — aviso enviado automáticamente a Antigravity (terminal activa)."
            : "✅ Plan aprobado sin lanzar agente. Listo para ejecución externa (MCP) o para continuar manualmente.",
          variant: "success",
          duration: 5000,
        })
      } catch (err) {
        setPending(false)
        toast.show({ message: errorMessage(err), variant: "error", duration: 6000 })
      }
      return
    }

    if (
      choice === "same_session_compact" ||
      choice === "same_session_keep_full" ||
      choice === "fresh_session_delete_previous" ||
      choice === "fresh_session_keep_previous"
    ) {
      const mode =
        choice === "fresh_session_delete_previous" || choice === "fresh_session_keep_previous"
          ? "fresh_session"
          : "same_session"
      const deletePrevious = choice === "fresh_session_delete_previous"
      const contextMode: ObjectivesContextMode | undefined =
        choice === "same_session_compact"
          ? "compact"
          : choice === "same_session_keep_full"
            ? "keep_full"
            : undefined
      const loc = data.session.get(props.sessionID)?.location ?? location.ref
      const targetProviderID = selectedModelRef()?.providerID ?? currentModelRef()?.providerID
      const authed = await ensureAlibabaAuthForModel({
        client,
        dialog,
        location,
        providerID: targetProviderID,
        requireAuth: readObjectivesAlibabaAuthRequired(data.location.config.list(loc)),
        sessionID: props.sessionID,
      })
      if (!authed) {
        setPending(false)
        setPendingContextMode(undefined)
        return
      }
      setPendingContextMode(contextMode)
      setPending(true)
      const selected = selectedModelRef()
      const switchingModel = Boolean(selected && modelChanged())
      const executionModelRef =
        selected && switchingModel
          ? `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`
          : undefined
      if (switchingModel) {
        const localNotice =
          contextMode === "keep_full"
            ? " (sin compactar…)"
            : isLocalModelProvider(selected?.providerID) || isLocalModelProvider(currentModelRef()?.providerID)
              ? " (esperando compactación y carga segura del modelo local…)"
              : " (esperando compactación previa…)"
        toast.show({
          message: `Aprobando plan y preparando cambio a ${executionModelRef}${localNotice}`,
          variant: "info",
          duration: 8000,
        })
      }

      try {
        const rpc = client.api.rpc(ObjectivesHandoffRpc)
        const loc = data.session.get(props.sessionID)?.location ?? location.ref
        const chosenCompaction = compactionModelChanged() ? selectedCompactionModel() : undefined
        const result = await rpc.approveAndHandoff(
          {
            sessionID: props.sessionID,
            mode,
            ...(contextMode ? { contextMode } : {}),
            ...(selected && switchingModel
              ? {
                  executionModel: {
                    providerID: selected.providerID,
                    id: selected.id,
                    ...(selected.variant ? { variant: selected.variant } : {}),
                  },
                }
              : {}),
            ...(chosenCompaction !== undefined
              ? {
                  compactionModel:
                    chosenCompaction === "auto"
                      ? ("auto" as const)
                      : {
                          providerID: chosenCompaction.providerID,
                          id: chosenCompaction.id,
                          ...(chosenCompaction.variant ? { variant: chosenCompaction.variant } : {}),
                        },
                }
              : {}),
          },
          { location: loc },
        )

        if (!result.ok) {
          setPending(false)
          setPendingContextMode(undefined)
          toast.show({
            message: result.error ?? "No se pudo completar la compactación y traspaso del plan.",
            variant: "error",
            duration: 7000,
          })
          return
        }

        if (mode === "fresh_session" && result.targetSessionID) {
          const oldSessionID = props.sessionID
          const targetID = result.targetSessionID
          dialog.clear()
          route.navigate({
            sessionID: targetID,
            type: "session",
          })
          if (deletePrevious) {
            try {
              if (sessionTabs.enabled()) {
                sessionTabs.close(oldSessionID)
              }
              await client.api.session.remove({ sessionID: oldSessionID })
            } catch (err) {
              console.error("Failed to remove old exploration session:", err)
            }
          }
          toast.show({
            message: deletePrevious
              ? result.compacted
                ? "🚀 Compactación completada y sesión fresca iniciada (sesión previa eliminada)."
                : "🚀 Sesión fresca iniciada (sesión previa eliminada sin residuos)."
              : result.compacted
                ? "🚀 Compactación completada y sesión fresca iniciada (sesión previa conservada)."
                : "🚀 Sesión fresca iniciada (sesión previa conservada).",
            variant: "success",
            duration: 5000,
          })
          return
        }

        dialog.clear()
        toast.show({
          message: executionModelRef
            ? result.compacted
              ? `Compactación completada. Ejecutando en esta sesión con ${executionModelRef}.`
              : `Plan aprobado (sin compactar). Ejecutando en esta sesión con ${executionModelRef}.`
            : result.compacted
              ? "Compactación completada. Ejecutando en la sesión actual."
              : "Plan aprobado (sin compactar). Ejecutando en la sesión actual.",
          variant: "success",
          duration: 5000,
        })
      } catch (err) {
        setPending(false)
        setPendingContextMode(undefined)
        toast.show({ message: errorMessage(err), variant: "error", duration: 7000 })
      }
      return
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
        bind: "[",
        title: "Previous compaction model",
        group: "Dialog",
        run: () => {
          if (!isAlreadyApproved()) cycleCompactionModel(-1)
        },
      },
      {
        bind: "]",
        title: "Next compaction model",
        group: "Dialog",
        run: () => {
          if (!isAlreadyApproved()) cycleCompactionModel(1)
        },
      },
      {
        bind: "pageup",
        title: "Scroll plan up",
        group: "Dialog",
        run: () => planScroll?.scrollBy(-Math.max(3, Math.floor(planHeight() / 2))),
      },
      {
        bind: "pagedown",
        title: "Scroll plan down",
        group: "Dialog",
        run: () => planScroll?.scrollBy(Math.max(3, Math.floor(planHeight() / 2))),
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
        bind: "4",
        title: "Select option 4",
        group: "Dialog",
        run: () => {
          const opt = options()[3]
          if (opt) handleSelect(opt.action)
        },
      },
      {
        bind: "escape",
        title: "Cancel / Close",
        group: "Dialog",
        run: () => {
          if (!pending() && step() !== "main") {
            const prevStep = step()
            setStep("main")
            setStore("activeIndex", prevStep === "fresh_session_origin" ? 0 : 1)
            return
          }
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
          <scrollbox
            flexGrow={1}
            ref={(el: ScrollBoxRenderable) => {
              planScroll = el
            }}
          >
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
          <Show when={pending() && liveProgressStatus()}>
            {(status) => (
              <box paddingLeft={1} paddingRight={1} paddingBottom={1}>
                <text fg={theme.text.feedback.info.base} wrapMode="word">
                  <b>
                    {spinnerFrames[spinnerIdx()]} {status()} [{formatElapsed(elapsedSec())}]
                  </b>
                </text>
              </box>
            )}
          </Show>
          <text fg={theme.text.muted}>
            <b>
              {step() === "same_session_context"
                ? "Continuar en esta sesión — ¿compactar contexto? (↑/↓ o teclas 1/2/3, Enter para confirmar, Esc para volver):"
                : step() === "fresh_session_origin"
                  ? "Sesión fresca — ¿qué hacer con la sesión anterior? (↑/↓ o teclas 1/2/3, Enter para confirmar, Esc para volver):"
                  : "Selecciona una opción (↑/↓ o teclas 1/2/3, Enter para confirmar):"}
            </b>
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
              <text fg={theme.text.muted}>
                <b>🗜️ Modelo de compactación ([/] para cambiar):</b>{" "}
                <span style={{ fg: compactionModelChanged() ? theme.text.feedback.warning.base : theme.text.base }}>
                  {compactionModelLabel()}
                </span>
                <span style={{ fg: theme.text.muted }}> — mantén el configurado o elige otro para compactar</span>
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
