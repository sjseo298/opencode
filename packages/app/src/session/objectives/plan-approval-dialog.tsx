import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { useNavigate } from "@solidjs/router"
import { Badge } from "@opencode/ui/badge"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import {
  isLocalModelProvider,
  normalizeConfiguredCompactionModel,
  ObjectivesHandoffRpc,
  readSessionRoleModels,
  sameModelRef,
} from "@opencode/schema/objectives"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useData, useServer } from "@/runtime/server/current"
import { showToast } from "@/shell/notifications/toast"
import { sessionHref } from "@/shell/routes/session"
import { useTabs } from "@/shell/tabs/tabs"
import { useWorkspaceLocation } from "@/workspaces/location"
import {
  ensureAlibabaAuthForModel,
  readObjectivesAlibabaAuthRequired,
  readObjectivesCompactionHandoffTimeoutMs,
} from "@/providers/alibaba/auth-gate"
import {
  normalizePrimaryObjectiveView,
  prepareRefinementMetadata,
  type PrimaryObjectiveView,
} from "./model"
import {
  createPlanApprovalState,
  selectPlanApprovalView,
  transitionPlanApproval,
  type PlanApprovalAction,
  type PlanApprovalCompactionModel,
  type PlanApprovalEffect,
  type PlanApprovalEvent,
  type PlanApprovalExecutionModel,
} from "./plan-approval-machine"

export type PlanApprovalOption = {
  readonly action: PlanApprovalAction
  readonly key: string
  readonly title: string
  readonly description: string
}

export function DialogPlanApproval(props: {
  sessionID: string
  po?: PrimaryObjectiveView
  onRefine?: () => void
  resumeAction?: {
    readonly action: PlanApprovalAction
    readonly model?: PlanApprovalExecutionModel
    readonly compactionModel?: PlanApprovalCompactionModel
  }
}) {
  const data = useData()
  const server = useServer()
  const serverSDK = useServerSDK()
  const location = useWorkspaceLocation()
  const navigate = useNavigate()
  const tabs = useTabs()
  const dialog = useDialog()
  const language = useLanguage()

  const [machine, setMachine] = createSignal(createPlanApprovalState())
  const [busyStartedAt, setBusyStartedAt] = createSignal<number | undefined>(undefined)
  const [elapsedSec, setElapsedSec] = createSignal(0)

  const formatElapsed = (sec: number) => {
    const m = Math.floor(sec / 60)
    const s = sec % 60

    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
  }

  createEffect(() => {
    const busy = selectPlanApprovalView(machine()).busy

    if (!busy) {
      setBusyStartedAt(undefined)
      setElapsedSec(0)

      return
    }

    const started = Date.now()
    setBusyStartedAt(started)
    setElapsedSec(0)

    const id = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - started) / 1000)))
    }, 1000)

    onCleanup(() => clearInterval(id))
  })

  const liveProgressStatus = createMemo(() => {
    const started = busyStartedAt()

    if (!started) return undefined

    if (selectPlanApprovalView(machine()).pendingContextMode === "keep_full") {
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

  const runs = new Map<
    number,
    { controller: AbortController; timer: ReturnType<typeof setTimeout> }
  >()

  const sessionInfo = createMemo(() => data.session.get(props.sessionID))

  const po = createMemo(() => {
    const live = normalizePrimaryObjectiveView(sessionInfo()?.metadata)

    return live ?? props.po
  })

  const isAlreadyApproved = createMemo(() =>
    Boolean(po()?.approvedByUser && po()?.status !== "presented_awaiting_confirmation"),
  )

  // Execution-model selector: the model that authored the plan is not forced to execute it.
  // -1 keeps the current session model; arrows cycle through the available chat models.
  const [modelIndex, setModelIndex] = createSignal(-1)

  const executorModels = createMemo(() =>
    (data.location.model.list(location().ref) ?? [])
      .filter((model) => model.status !== "deprecated")
      .map((model) => ({ providerID: model.providerID, id: model.id })),
  )

  const sessionRoles = createMemo(() => readSessionRoleModels(sessionInfo()?.metadata))

  const currentModelRef = createMemo<PlanApprovalExecutionModel | undefined>(() => {
    const model = sessionInfo()?.model

    return model ? { providerID: model.providerID, id: model.id, variant: model.variant } : undefined
  })

  const defaultExecutionRef = createMemo<PlanApprovalExecutionModel | undefined>(
    () => sessionRoles().executionModel ?? currentModelRef(),
  )

  const selectedModelRef = createMemo<PlanApprovalExecutionModel | undefined>(() => {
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

    if (!selected) return language.t("dialog.planApproval.defaultModel")

    const base = `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`

    return modelChanged() ? base : `${base} (${language.t("dialog.planApproval.executionModel.current")})`
  })

  const cycleModel = (delta: number) => {
    const size = executorModels().length + 1

    if (size <= 1) return

    setModelIndex(((modelIndex() + 1 + delta + size) % size) - 1)
  }

  // Compaction-model selector: lets the user keep the configured compaction model or pick one before compacting.
  // -1 keeps the currently configured compaction model (session override -> global compaction.model -> auto);
  // 0 explicitly selects "auto" (execution-model role fallback, active model only if unset); 1..N select from executorModels().
  const [compactionModelIndex, setCompactionModelIndex] = createSignal(-1)

  const configuredCompactionRef = createMemo<PlanApprovalCompactionModel | undefined>(() => {
    const fromSession = sessionRoles().compactionModel

    if (fromSession !== undefined) return fromSession

    const directory = sessionInfo()?.location.directory ?? location().directory
    const entries = data.location.config.list({ directory }) ?? []

    const configured = entries
      .flatMap((entry) => (entry.type === "document" && entry.info.compaction?.model ? [entry.info.compaction.model] : []))
      .at(-1)

    return normalizeConfiguredCompactionModel(configured)
  })

  const selectedCompactionModel = createMemo<PlanApprovalCompactionModel | undefined>(() => {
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

    const suffix = compactionModelChanged()
      ? ""
      : ` (${language.t("dialog.planApproval.compactionModel.configured")})`

    if (!selected || selected === "auto") {
      return `${language.t("dialog.planApproval.compactionModel.auto")}${suffix}`
    }

    const base = `${selected.providerID}/${selected.id}${selected.variant ? `#${selected.variant}` : ""}`

    return `${base}${suffix}`
  })

  const cycleCompactionModel = (delta: number) => {
    // States: -1 (keep configured), 0 ("auto"), 1..N (available models)
    const size = executorModels().length + 2

    if (size <= 2) return

    setCompactionModelIndex(((compactionModelIndex() + 1 + delta + size) % size) - 1)
  }

  const options = createMemo<readonly PlanApprovalOption[]>(() => {
    if (isAlreadyApproved()) {
      return [
        {
          action: "revoke_approval",
          key: "1",
          title: language.t("dialog.planApproval.option.revokeApproval.title"),
          description: language.t("dialog.planApproval.option.revokeApproval.description"),
        },
        {
          action: "refine_plan",
          key: "2",
          title: language.t("dialog.planApproval.option.refinePlan.title"),
          description: language.t("dialog.planApproval.option.refinePlan.description"),
        },
        {
          action: "close",
          key: "3",
          title: language.t("dialog.planApproval.option.close.title"),
          description: language.t("dialog.planApproval.option.close.description"),
        },
      ]
    }

    if (selectPlanApprovalView(machine()).step === "fresh_session_origin") {
      return [
        {
          action: "fresh_session_delete_previous",
          key: "1",
          title: language.t("dialog.planApproval.option.freshSessionDelete.title"),
          description: language.t("dialog.planApproval.option.freshSessionDelete.description"),
        },
        {
          action: "fresh_session_keep_previous",
          key: "2",
          title: language.t("dialog.planApproval.option.freshSessionKeep.title"),
          description: language.t("dialog.planApproval.option.freshSessionKeep.description"),
        },
        {
          action: "back",
          key: "3",
          title: language.t("dialog.planApproval.option.back.title"),
          description: language.t("dialog.planApproval.option.back.description"),
        },
      ]
    }

    if (selectPlanApprovalView(machine()).step === "same_session_context") {
      return [
        {
          action: "same_session_compact",
          key: "1",
          title: language.t("dialog.planApproval.option.sameSessionCompact.title"),
          description: language.t("dialog.planApproval.option.sameSessionCompact.description"),
        },
        {
          action: "same_session_keep_full",
          key: "2",
          title: language.t("dialog.planApproval.option.sameSessionKeepFull.title"),
          description: language.t("dialog.planApproval.option.sameSessionKeepFull.description"),
        },
        {
          action: "back",
          key: "3",
          title: language.t("dialog.planApproval.option.back.title"),
          description: language.t("dialog.planApproval.option.back.description"),
        },
      ]
    }

    const recommended = Boolean(po()?.contextMetrics?.recommendFreshSession)

    return [
      {
        action: "fresh_session",
        key: "1",
        title: recommended
          ? language.t("dialog.planApproval.option.freshSession.recommended")
          : language.t("dialog.planApproval.option.freshSession.title"),
        description: language.t("dialog.planApproval.option.freshSession.description", {
          model: executorLabel(),
        }),
      },
      {
        action: "same_session",
        key: "2",
        title: language.t("dialog.planApproval.option.sameSession.title"),
        description: language.t("dialog.planApproval.option.sameSession.description"),
      },
      {
        action: "approve_only",
        key: "3",
        title: language.t("dialog.planApproval.option.approveOnly.title"),
        description: language.t("dialog.planApproval.option.approveOnly.description"),
      },
      {
        action: "refine_plan",
        key: "4",
        title: language.t("dialog.planApproval.option.refinePlan.title"),
        description: language.t("dialog.planApproval.option.refinePlan.description"),
      },
    ]
  })

  const settle = (attempt: number) => {
    const entry = runs.get(attempt)

    if (!entry) return
    runs.delete(attempt)
    clearTimeout(entry.timer)

    return entry
  }

  const dispatch = (event: PlanApprovalEvent) => {
    const next = transitionPlanApproval(machine(), event)

    if (next.state !== machine()) setMachine(next.state)
    next.effects.forEach((effect) =>
      Promise.try(() => run(effect)).catch((cause: unknown) => console.error("[plan-approval]", cause)),
    )
  }

  onMount(() => {
    const resume = props.resumeAction

    if (!resume) return
    dispatch({
      type: "action.selected",
      action: resume.action,
      sessionID: props.sessionID,
      model: resume.model,
      compactionModel: resume.compactionModel,
    })
  })

  const run = async (effect: PlanApprovalEffect) => {
    if (effect.type === "cancel") {
      settle(effect.attempt)?.controller.abort()

      return
    }

    if (effect.type === "close.notify_agy") {
      const rpc = serverSDK.api.rpc(ObjectivesHandoffRpc)
      const directory = sessionInfo()?.location.directory ?? location().directory
      void rpc
        .approveAndHandoff({ sessionID: effect.sessionID, mode: "approve_only" }, { location: { directory } })
        .then((result) => {
          if (result.ok && result.notifiedAgy?.notified === true) {
            showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedOnlyNotifiedAgy") })
          }
        })
        .catch(() => undefined)

      return
    }

    if (effect.type === "dialog.close") {
      dialog.close()

      if (effect.refine) props.onRefine?.()

      return
    }

    if (effect.type === "toast.show") {
      if (effect.kind === "fresh") {
        showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedFresh") })

        return
      }

      if (effect.kind === "fresh_kept") {
        showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedFreshKept") })

        return
      }

      if (effect.kind === "same_compacted") {
        showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedSameCompacted") })

        return
      }

      if (effect.kind === "same") {
        showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedSame") })

        return
      }

      if (effect.kind === "approve_only_notified_agy") {
        showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedOnlyNotifiedAgy") })

        return
      }

      if (effect.kind === "approve_only") {
        showToast({ variant: "success", title: language.t("dialog.planApproval.toast.approvedOnly") })

        return
      }

      if (effect.kind === "refine") {
        showToast({ variant: "default", title: language.t("dialog.planApproval.toast.refining") })

        return
      }

      showToast({ variant: "default", title: language.t("dialog.planApproval.toast.revoked") })

      return
    }

    if (effect.type === "toast.error") {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: effect.message,
      })

      return
    }

    if (effect.type === "fresh.open") {
      settle(effect.attempt)
      const created = effect.newSession
      const oldSessionID = effect.oldSessionID

      data.session.remember(created)
      tabs.addSessionTab({
        server: server.key,
        sessionId: created.id,
      })
      navigate(sessionHref(server.key, created.id))

      if (effect.deletePrevious) {
        tabs.removeSessionTab({
          server: server.key,
          sessionId: oldSessionID,
        })
        void serverSDK.api.session.remove({ sessionID: oldSessionID }).catch((err) => {
          console.error("Failed to remove old exploration session:", err)
        })
      }

      return
    }

    const controller = new AbortController()
    const runDirectory = sessionInfo()?.location.directory ?? location().directory

    const configuredTimeoutMs = readObjectivesCompactionHandoffTimeoutMs(
      data.location.config.list({ directory: runDirectory }),
    )

    const effectiveTimeoutMs =
      effect.type === "same.run" && effect.contextMode === "keep_full"
        ? Math.min(Math.max(effect.timeoutMs, configuredTimeoutMs), 120_000)
        : effect.type === "same.run" || effect.type === "fresh.run"
          ? Math.max(effect.timeoutMs, configuredTimeoutMs)
          : effect.timeoutMs

    runs.set(effect.attempt, {
      controller,
      timer: setTimeout(() => dispatch({ type: "action.timed-out", attempt: effect.attempt }), effectiveTimeoutMs),
    })

    if (effect.type === "same.run") {
      if (effect.model) {
        const localNotice =
          effect.contextMode === "keep_full"
            ? "Cambiando al modelo ejecutor sin compactar…"
            : isLocalModelProvider(effect.model.providerID) || isLocalModelProvider(currentModelRef()?.providerID)
              ? "Esperando compactación y carga segura del modelo local…"
              : "Esperando compactación previa al cambio de modelo…"

        showToast({
          title: localNotice,
          description: `${effect.model.providerID}/${effect.model.id}`,
          variant: "default",
        })
      }

      const rpc = serverSDK.api.rpc(ObjectivesHandoffRpc)
      const directory = sessionInfo()?.location.directory ?? location().directory

      const payload: Parameters<typeof rpc.approveAndHandoff>[0] = {
        sessionID: effect.sessionID,
        mode: "same_session",
        contextMode: effect.contextMode,
        executionModel: effect.model
          ? {
              providerID: effect.model.providerID,
              id: effect.model.id,
              variant: effect.model.variant,
            }
          : undefined,
        compactionModel:
          effect.compactionModel === undefined
            ? undefined
            : effect.compactionModel === "auto"
              ? "auto"
              : {
                  providerID: effect.compactionModel.providerID,
                  id: effect.compactionModel.id,
                  variant: effect.compactionModel.variant,
                },
      }

      await rpc
        .approveAndHandoff(payload, { location: { directory }, signal: controller.signal })
        .then(
          (result) => {
            settle(effect.attempt)

            if (!result.ok) {
              dispatch({
                type: "action.failed",
                attempt: effect.attempt,
                message: result.error ?? "No se pudo completar la compactación y traspaso del plan.",
              })

              return
            }

            dispatch({ type: "same.succeeded", attempt: effect.attempt, compacted: result.compacted })
          },
          (cause: unknown) => {
            settle(effect.attempt)
            dispatch({
              type: "action.failed",
              attempt: effect.attempt,
              message: cause instanceof Error ? cause.message : String(cause),
            })
          },
        )

      return
    }

    if (effect.type === "approve_only.run") {
      const rpc = serverSDK.api.rpc(ObjectivesHandoffRpc)
      const directory = sessionInfo()?.location.directory ?? location().directory

      const payload: Parameters<typeof rpc.approveAndHandoff>[0] = {
        sessionID: effect.sessionID,
        mode: "approve_only",
        executionModel: effect.model
          ? {
              providerID: effect.model.providerID,
              id: effect.model.id,
              variant: effect.model.variant,
            }
          : undefined,
      }

      await rpc
        .approveAndHandoff(payload, { location: { directory }, signal: controller.signal })
        .then(
          (result) => {
            settle(effect.attempt)

            if (!result.ok) {
              dispatch({
                type: "action.failed",
                attempt: effect.attempt,
                message: result.error ?? "No se pudo aprobar el plan.",
              })

              return
            }

            dispatch({
              type: "approve_only.succeeded",
              attempt: effect.attempt,
              notifiedAgy: result.notifiedAgy?.notified === true,
            })
          },
          (cause: unknown) => {
            settle(effect.attempt)
            dispatch({
              type: "action.failed",
              attempt: effect.attempt,
              message: cause instanceof Error ? cause.message : String(cause),
            })
          },
        )

      return
    }

    if (effect.type === "revoke.run") {
      await serverSDK.api.session
        .prompt(
          {
            sessionID: effect.sessionID,
            text: "invalidar aprobacion",
            metadata: { planRevocation: true },
          },
          { signal: controller.signal },
        )
        .then(
          () => {
            settle(effect.attempt)
            dispatch({ type: "revoke.succeeded", attempt: effect.attempt })
          },
          (cause: unknown) => {
            settle(effect.attempt)
            dispatch({
              type: "action.failed",
              attempt: effect.attempt,
              message: cause instanceof Error ? cause.message : String(cause),
            })
          },
        )

      return
    }

    if (effect.type === "refine.run") {
      await serverSDK.api.session
        .update(
          {
            sessionID: effect.sessionID,
            metadata: prepareRefinementMetadata(sessionInfo()?.metadata),
          },
          { signal: controller.signal },
        )
        .then(
          () => {
            settle(effect.attempt)
            dispatch({ type: "refine.succeeded", attempt: effect.attempt })
          },
          (cause: unknown) => {
            settle(effect.attempt)
            dispatch({
              type: "action.failed",
              attempt: effect.attempt,
              message: cause instanceof Error ? cause.message : String(cause),
            })
          },
        )

      return
    }

    // fresh.run: Atomic server-side compaction barrier + fresh session creation + handoff prompt.
    try {
      const info = sessionInfo()
      const directory = info?.location.directory ?? location().directory

      if (effect.model) {
        const localNotice =
          isLocalModelProvider(effect.model.providerID) || isLocalModelProvider(currentModelRef()?.providerID)
            ? "Esperando compactación y carga segura del modelo local…"
            : "Esperando compactación previa al cambio de modelo…"

        showToast({
          title: localNotice,
          description: `${effect.model.providerID}/${effect.model.id}`,
          variant: "default",
        })
      }

      const rpc = serverSDK.api.rpc(ObjectivesHandoffRpc)

      const payload: Parameters<typeof rpc.approveAndHandoff>[0] = {
        sessionID: effect.sessionID,
        mode: "fresh_session",
        executionModel: effect.model
          ? {
              providerID: effect.model.providerID,
              id: effect.model.id,
              variant: effect.model.variant,
            }
          : undefined,
        compactionModel:
          effect.compactionModel === undefined
            ? undefined
            : effect.compactionModel === "auto"
              ? "auto"
              : {
                  providerID: effect.compactionModel.providerID,
                  id: effect.compactionModel.id,
                  variant: effect.compactionModel.variant,
                },
      }

      const result = await rpc.approveAndHandoff(payload, { location: { directory }, signal: controller.signal })

      if (!result.ok || !result.targetSessionID) {
        settle(effect.attempt)
        dispatch({
          type: "action.failed",
          attempt: effect.attempt,
          message: result.error ?? "No se pudo completar la compactación y traspaso a nueva sesión.",
        })

        return
      }

      const created = await serverSDK.api.session.get(
        { sessionID: result.targetSessionID },
        { signal: controller.signal },
      )

      settle(effect.attempt)
      dispatch({
        type: "fresh.succeeded",
        attempt: effect.attempt,
        oldSessionID: effect.sessionID,
        newSession: created,
        deletePrevious: effect.deletePrevious,
      })
    } catch (cause: unknown) {
      settle(effect.attempt)
      dispatch({
        type: "action.failed",
        attempt: effect.attempt,
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }

  const openedAsPending = !isAlreadyApproved()

  // Auto-close if this pending approval dialog was resolved/approved in another tab or client.
  createEffect(() => {
    if (!openedAsPending || view().busy) return

    if (isAlreadyApproved()) {
      dispatch({ type: "disposed" })
      dialog.close()
    }
  })

  createEffect(
    on(
      () => props.sessionID,
      () => dispatch({ type: "session.changed" }),
      { defer: true },
    ),
  )

  createEffect(() => {
    if (dialog.closing) dispatch({ type: "disposed" })
  })

  onCleanup(() => dispatch({ type: "disposed" }))

  const view = createMemo(() => selectPlanApprovalView(machine()))

  const choosePromptKey = createMemo(() => {
    const current = view().step

    if (current === "same_session_context") return "dialog.planApproval.chooseSameSessionContext" as const

    if (current === "fresh_session_origin") return "dialog.planApproval.chooseFreshSessionOrigin" as const

    return "dialog.planApproval.chooseAction" as const
  })

  const selectAction = (action: PlanApprovalAction) => {
    if (
      action === "same_session_compact" ||
      action === "same_session_keep_full" ||
      action === "fresh_session_delete_previous" ||
      action === "fresh_session_keep_previous"
    ) {
      const directory = sessionInfo()?.location.directory ?? location().directory
      const targetProviderID = selectedModelRef()?.providerID ?? currentModelRef()?.providerID
      const requireAuth = readObjectivesAlibabaAuthRequired(data.location.config.list({ directory }))
      const pendingModel = modelChanged() ? selectedModelRef() : undefined
      const pendingCompactionModel = compactionModelChanged() ? selectedCompactionModel() : undefined

      void ensureAlibabaAuthForModel({
        sdk: serverSDK,
        dialog,
        providerID: targetProviderID,
        requireAuth,
        directory,
        sessionID: props.sessionID,
        restoreDialog: (authenticated) =>
          dialog.show(() => (
            <DialogPlanApproval
              sessionID={props.sessionID}
              po={po()}
              onRefine={props.onRefine}
              resumeAction={
                authenticated
                  ? {
                      action,
                      model: pendingModel,
                      compactionModel: pendingCompactionModel,
                    }
                  : undefined
              }
            />
          )),
      }).then((authed) => {
        if (!authed) return
        dispatch({
          type: "action.selected",
          action,
          sessionID: props.sessionID,
          model: pendingModel,
          compactionModel: pendingCompactionModel,
        })
      })

      return
    }

    dispatch({
      type: "action.selected",
      action,
      sessionID: props.sessionID,
      model: modelChanged() ? selectedModelRef() : undefined,
      compactionModel: compactionModelChanged() ? selectedCompactionModel() : undefined,
    })
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (view().busy) return
    const list = options()

    if (event.key === "ArrowUp") {
      event.preventDefault()
      dispatch({ type: "index.moved", delta: -1, count: list.length })

      return
    }

    if (event.key === "ArrowDown") {
      event.preventDefault()
      dispatch({ type: "index.moved", delta: 1, count: list.length })

      return
    }

    if (!isAlreadyApproved() && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault()
      cycleModel(event.key === "ArrowLeft" ? -1 : 1)

      return
    }

    if (!isAlreadyApproved() && (event.key === "[" || event.key === "]")) {
      event.preventDefault()
      cycleCompactionModel(event.key === "[" ? -1 : 1)

      return
    }

    if (event.key === "Enter" && !event.isComposing) {
      const opt = list[view().activeIndex]

      if (!opt) return
      event.preventDefault()
      selectAction(opt.action)

      return
    }

    if (event.key === "Escape" && view().step !== "main") {
      event.preventDefault()
      event.stopPropagation()
      dispatch({ type: "action.selected", action: "back", sessionID: props.sessionID })

      return
    }

    if (event.key === "1" || event.key === "2" || event.key === "3" || event.key === "4") {
      const idx = Number(event.key) - 1
      const opt = list[idx]

      if (!opt) return
      event.preventDefault()
      dispatch({ type: "index.changed", index: idx, count: list.length })
      selectAction(opt.action)
    }
  }

  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitle>
          {isAlreadyApproved()
            ? language.t("dialog.planApproval.title.active")
            : language.t("dialog.planApproval.title.pending")}
        </DialogTitle>
      </DialogHeader>
      <DialogBody class="p-0 min-h-0">
        <div
          class="flex flex-col gap-3 px-5 pb-4 pt-2 min-h-0 flex-1 overflow-hidden outline-none"
          tabIndex={-1}
          onKeyDown={onKeyDown}
        >
        <Show when={po()}>
          {(currentPo) => (
            <>
              <MenuScroll
                data-slot="plan-approval-scroll"
                class="flex-1 min-h-[100px] rounded-lg border border-v2-border-border-base bg-v2-background-bg-layer-01"
                viewportClass="p-3.5 flex flex-col gap-3.5"
              >
                {/* Primary Objective & DoD */}
                <div class="flex flex-col gap-1.5">
                  <div class="flex items-center gap-2">
                    <span class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-state-fg-warning">
                      {language.t("dialog.planApproval.primaryObjective")}
                    </span>
                  </div>
                  <div class="text-[14px] font-medium leading-[var(--line-height-base)] text-v2-text-text-base" dir="auto">
                    {currentPo().title}
                  </div>
                  <Show when={currentPo().definitionOfDone}>
                    <div class="text-[12px] leading-[var(--line-height-base)] text-v2-text-text-muted" dir="auto">
                      <span class="font-medium text-v2-text-text-base">{`${language.t("dialog.planApproval.dod")}: `}</span>
                      {currentPo().definitionOfDone}
                    </div>
                  </Show>
                </div>

                {/* Secondary Objectives */}
                <Show when={currentPo().secondaries.length > 0}>
                  <div class="flex flex-col gap-2 border-t border-v2-border-border-base pt-3">
                    <div class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t("dialog.planApproval.secondaries", {
                        count: String(currentPo().secondaries.length),
                      })}
                    </div>
                    <div class="flex flex-col gap-2">
                      <For each={currentPo().secondaries}>
                        {(so) => (
                          <div class="flex flex-col gap-0.5 rounded-md border border-v2-border-border-base bg-v2-background-bg-base p-2.5">
                            <div class="flex items-center gap-1.5 flex-wrap">
                              <span class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-muted">
                                {so.id}
                              </span>
                              <Show when={so.delegation}>
                                {(del) => <Badge>{del().mode}</Badge>}
                              </Show>
                              <span
                                class="text-[13px] font-medium leading-[var(--line-height-base)] text-v2-text-text-base"
                                dir="auto"
                              >
                                {so.title}
                              </span>
                            </div>
                            <Show when={so.rationale}>
                              <div
                                class="text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted"
                                dir="auto"
                              >
                                {`↳ ${so.rationale}`}
                              </div>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>

                {/* Findings */}
                <Show when={currentPo().findings && currentPo().findings!.length > 0}>
                  <div class="flex flex-col gap-2 border-t border-v2-border-border-base pt-3">
                    <div class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t("dialog.planApproval.findings", {
                        count: String(currentPo().findings!.length),
                      })}
                    </div>
                    <div class="flex flex-col gap-1.5">
                      <For each={currentPo().findings ?? []}>
                        {(finding) => (
                          <div class="flex flex-col gap-0.5 rounded-md border border-v2-border-border-base bg-v2-background-bg-base p-2">
                            <div class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-base" dir="auto">
                              <span class="text-v2-text-text-muted">{`${finding.id}: `}</span>
                              {finding.title}
                            </div>
                            <Show when={finding.result}>
                              <div
                                class="text-[11px] leading-[var(--line-height-compact)] text-v2-text-text-muted"
                                dir="auto"
                              >
                                {`↳ ${finding.result}`}
                              </div>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>

                {/* Context Diagnostics */}
                <Show when={currentPo().contextMetrics}>
                  {(cm) => (
                    <div class="flex items-center gap-1.5 flex-wrap rounded-md border border-v2-border-border-base bg-v2-background-bg-base px-3 py-2 text-[12px] leading-[var(--line-height-compact)]">
                      <span class="font-medium text-v2-text-text-base">
                        {language.t("dialog.planApproval.contextDiagnostics")}
                      </span>
                      <span class="text-v2-text-text-muted">
                        {language.t("dialog.planApproval.tokensUsed", {
                          tokens: cm().tokensUsed !== undefined ? cm().tokensUsed!.toLocaleString() : "—",
                        })}
                      </span>
                      <Show when={cm().percentUsed !== undefined}>
                        <span class="text-v2-text-text-muted">
                          {language.t("dialog.planApproval.percentUsed", {
                            percent: String(cm().percentUsed),
                          })}
                        </span>
                      </Show>
                      <span
                        class={
                          cm().recommendFreshSession
                            ? "font-medium text-v2-state-fg-warning"
                            : "font-medium text-v2-state-fg-success"
                        }
                      >
                        {cm().recommendFreshSession
                          ? language.t("dialog.planApproval.recommendFresh")
                          : language.t("dialog.planApproval.sufficientHeadroom")}
                      </span>
                    </div>
                  )}
                </Show>
              </MenuScroll>

              {/* Options Selection Area — always visible at the bottom */}
              <div class="flex flex-col gap-2 shrink-0">
                <Show when={view().busy && liveProgressStatus()}>
                  {(status) => (
                    <div
                      data-slot="plan-approval-progress"
                      role="status"
                      aria-live="polite"
                      class="flex items-center justify-between gap-3 rounded-lg border border-v2-border-border-strong bg-v2-background-bg-layer-02 px-3 py-2.5 text-[12px]"
                    >
                      <div class="flex items-center gap-2 min-w-0">
                        <Loader class="size-4 shrink-0" />
                        <span class="font-medium text-v2-text-text-base truncate">{status()}</span>
                      </div>
                      <Badge>{formatElapsed(elapsedSec())}</Badge>
                    </div>
                  )}
                </Show>
                <div class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-muted">
                  {language.t(choosePromptKey())}
                </div>
                <div role="listbox" class="flex flex-col gap-1.5">
                  <For each={options()}>
                    {(opt, index) => {
                      const selected = () => view().activeIndex === index()
                      const pending = () => view().pendingAction === opt.action

                      return (
                        <button
                          type="button"
                          role="option"
                          aria-selected={selected()}
                          aria-busy={pending() || undefined}
                          disabled={view().busy}
                          data-slot="plan-approval-option"
                          data-action={opt.action}
                          class="flex w-full items-start justify-between gap-3 rounded-lg border p-3 text-start transition-colors"
                          classList={{
                            "border-v2-border-border-strong bg-v2-background-bg-layer-02": selected(),
                            "border-v2-border-border-base bg-v2-background-bg-base hover:bg-v2-background-bg-layer-01":
                              !selected(),
                          }}
                          onMouseEnter={() =>
                            !view().busy && dispatch({ type: "index.changed", index: index(), count: options().length })
                          }
                          onClick={() => selectAction(opt.action)}
                        >
                          <div class="flex flex-col gap-0.5 min-w-0 flex-1">
                            <div class="flex items-center gap-2">
                              <Badge>{opt.key}</Badge>
                              <span class="text-[13px] font-medium leading-[var(--line-height-base)] text-v2-text-text-base">
                                {opt.title}
                              </span>
                            </div>
                            <div class="ps-7 text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted">
                              {opt.description}
                            </div>
                          </div>
                          <Show when={pending()}>
                            <Loader class="size-4 shrink-0 mt-0.5" />
                          </Show>
                        </button>
                      )
                    }}
                  </For>
                </div>
                <Show when={!isAlreadyApproved() && executorModels().length > 0}>
                  <div
                    data-slot="plan-approval-execution-model"
                    class="flex items-center gap-2 rounded-md border border-v2-border-border-base bg-v2-background-bg-base px-3 py-2 flex-wrap"
                  >
                    <div class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t("dialog.planApproval.executionModel.label")}
                    </div>
                    <div class="flex items-center gap-1">
                      <button
                        type="button"
                        aria-label={language.t("dialog.planApproval.executionModel.previous")}
                        disabled={view().busy}
                        class="rounded-md border border-v2-border-border-base px-2 text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-base hover:bg-v2-background-bg-layer-01"
                        onClick={() => cycleModel(-1)}
                      >
                        ‹
                      </button>
                      <span class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-base" dir="auto">
                        {executorLabel()}
                      </span>
                      <button
                        type="button"
                        aria-label={language.t("dialog.planApproval.executionModel.next")}
                        disabled={view().busy}
                        class="rounded-md border border-v2-border-border-base px-2 text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-base hover:bg-v2-background-bg-layer-01"
                        onClick={() => cycleModel(1)}
                      >
                        ›
                      </button>
                    </div>
                    <div class="text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t("dialog.planApproval.executionModel.hint")}
                    </div>
                  </div>
                  <div
                    data-slot="plan-approval-compaction-model"
                    class="flex items-center gap-2 rounded-md border border-v2-border-border-base bg-v2-background-bg-base px-3 py-2 flex-wrap"
                  >
                    <div class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t("dialog.planApproval.compactionModel.label")}
                    </div>
                    <div class="flex items-center gap-1">
                      <button
                        type="button"
                        aria-label={language.t("dialog.planApproval.compactionModel.previous")}
                        disabled={view().busy}
                        class="rounded-md border border-v2-border-border-base px-2 text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-base hover:bg-v2-background-bg-layer-01"
                        onClick={() => cycleCompactionModel(-1)}
                      >
                        ‹
                      </button>
                      <span class="text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-text-text-base" dir="auto">
                        {compactionModelLabel()}
                      </span>
                      <button
                        type="button"
                        aria-label={language.t("dialog.planApproval.compactionModel.next")}
                        disabled={view().busy}
                        class="rounded-md border border-v2-border-border-base px-2 text-[13px] leading-[var(--line-height-compact)] text-v2-text-text-base hover:bg-v2-background-bg-layer-01"
                        onClick={() => cycleCompactionModel(1)}
                      >
                        ›
                      </button>
                    </div>
                    <div class="text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t("dialog.planApproval.compactionModel.hint")}
                    </div>
                  </div>
                </Show>
              </div>
            </>
          )}
        </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
