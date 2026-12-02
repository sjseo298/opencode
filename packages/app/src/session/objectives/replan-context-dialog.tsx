import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Badge } from "@opencode/ui/badge"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import {
  ObjectivesHandoffRpc,
  readPendingReplanRequest,
  readSessionRoleModels,
  type PendingReplanRequestView,
  type ReplanContextMode,
} from "@opencode/schema/objectives"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { showToast } from "@/shell/notifications/toast"
import { useWorkspaceLocation } from "@/workspaces/location"
import {
  ensureAlibabaAuthForModel,
  readObjectivesAlibabaAuthRequired,
  readObjectivesCompactionHandoffTimeoutMs,
} from "@/providers/alibaba/auth-gate"

type ReplanChoice = ReplanContextMode | "cancel"

const REPLAN_TIMEOUT_MS = 30 * 60_000

export function DialogReplanContext(props: {
  sessionID: string
  request: PendingReplanRequestView
}) {
  const data = useData()
  const serverSDK = useServerSDK()
  const location = useWorkspaceLocation()
  const dialog = useDialog()

  const [activeIndex, setActiveIndex] = createSignal(0)
  const [busyAction, setBusyAction] = createSignal<ReplanChoice | undefined>(undefined)
  const [busyStartedAt, setBusyStartedAt] = createSignal<number | undefined>(undefined)
  const [elapsedSec, setElapsedSec] = createSignal(0)
  const [errorText, setErrorText] = createSignal<string | undefined>(undefined)

  const formatElapsed = (sec: number) => {
    const m = Math.floor(sec / 60)
    const s = sec % 60

    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
  }

  createEffect(() => {
    const busy = Boolean(busyAction())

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
    const action = busyAction()
    const started = busyStartedAt()

    if (!action || !started) return undefined

    if (action === "keep_full") {
      return `Cambiando al modelo de planificación (${props.request.planModelLabel ?? "planModel"}) con contexto completo…`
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

        return `Compactación completada${modelLabel} — cambiando al modelo de planificación…`
      }
    }

    return "Preparando compactación y cambio al modelo de planificación (espera hasta 30 min)…"
  })

  let activeRun: { controller: AbortController; timer: ReturnType<typeof setTimeout> } | undefined

  // Auto-close if this pending replan request was already resolved or cancelled (e.g. in another tab).
  createEffect(() => {
    if (busyAction()) return

    const live = readPendingReplanRequest(data.session.get(props.sessionID)?.metadata)

    if (live?.id !== props.request.id) {
      dialog.close()
    }
  })

  onCleanup(() => {
    if (!activeRun) return
    clearTimeout(activeRun.timer)
    activeRun.controller.abort()
    activeRun = undefined
  })

  const options: readonly {
    readonly action: ReplanChoice
    readonly key: string
    readonly title: string
    readonly description: string
  }[] = [
    {
      action: "compact",
      key: "1",
      title: "Compactar contexto y pasar a Planificación (Recomendado)",
      description:
        "Resume el historial previo con el modelo de compactación para que la nueva planificación comience limpia, sin ruido de la ejecución anterior.",
    },
    {
      action: "keep_full",
      key: "2",
      title: "Compartir todo el contexto actual (sin compactar)",
      description:
        "Conserva íntegro todo el historial actual de la conversación y entrega el control directo al modelo de planificación con exploración permitida.",
    },
    {
      action: "cancel",
      key: "3",
      title: "Cancelar cambio a planificación",
      description: "Descarta esta solicitud de re-planificación y permanece en la conversación actual.",
    },
  ]

  const resolveDirectory = () => data.session.get(props.sessionID)?.location?.directory ?? location().directory

  const selectAction = async (choice: ReplanChoice) => {
    if (busyAction()) return
    setErrorText(undefined)
    setBusyAction(choice)

    const rpc = serverSDK.api.rpc(ObjectivesHandoffRpc)
    const directory = resolveDirectory()

    if (choice === "cancel") {
      try {
        await rpc.cancelReplan({ sessionID: props.sessionID }, { location: { directory } })
      } catch {
        // Best-effort cleanup
      } finally {
        setBusyAction(undefined)
        dialog.close()
      }

      return
    }

    const configDocs = data.location.config.list({ directory })
    const planProviderID = readSessionRoleModels(data.session.get(props.sessionID)?.metadata).planModel?.providerID

    const authed = await ensureAlibabaAuthForModel({
      sdk: serverSDK,
      dialog,
      providerID: planProviderID,
      requireAuth: readObjectivesAlibabaAuthRequired(configDocs),
      directory,
      sessionID: props.sessionID,
      restoreDialog: () =>
        dialog.show(() => (
          <DialogReplanContext
            sessionID={props.sessionID}
            request={props.request}
          />
        )),
    })

    if (!authed) {
      setBusyAction(undefined)

      return
    }

    const controller = new AbortController()
    const configuredTimeoutMs = readObjectivesCompactionHandoffTimeoutMs(configDocs) || REPLAN_TIMEOUT_MS
    const timeoutMs = choice === "keep_full" ? Math.min(configuredTimeoutMs, 120_000) : configuredTimeoutMs
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    activeRun = { controller, timer }

    showToast({
      variant: "default",
      title:
        choice === "compact"
          ? "Compactando contexto y cambiando a planificación…"
          : "Compartiendo todo el contexto con el modelo de planificación…",
      description: props.request.planModelLabel
        ? `Modelo de planificación destino: ${props.request.planModelLabel}`
        : undefined,
    })

    try {
      const result = await rpc.confirmReplan(
        { sessionID: props.sessionID, contextMode: choice },
        { location: { directory }, signal: controller.signal },
      )

      if (!result.ok) {
        const msg = result.error ?? "No se pudo completar la transición al modelo de planificación."
        setErrorText(msg)
        setBusyAction(undefined)
        showToast({ variant: "error", title: "Error al cambiar a planificación", description: msg })

        return
      }

      dialog.close()
      showToast({
        variant: "success",
        title: result.compacted
          ? "Contexto compactado — control entregado al planificador"
          : "Contexto completo compartido con el planificador",
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorText(msg)
      setBusyAction(undefined)
      showToast({ variant: "error", title: "Error al cambiar a planificación", description: msg })
    } finally {
      clearTimeout(timer)

      if (activeRun?.controller === controller) activeRun = undefined
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (busyAction()) return

    if (event.key === "ArrowUp") {
      event.preventDefault()
      setActiveIndex((prev) => (prev - 1 + options.length) % options.length)

      return
    }

    if (event.key === "ArrowDown") {
      event.preventDefault()
      setActiveIndex((prev) => (prev + 1) % options.length)

      return
    }

    if (event.key === "Enter" && !event.isComposing) {
      const opt = options[activeIndex()]

      if (!opt) return
      event.preventDefault()
      void selectAction(opt.action)

      return
    }

    if (event.key === "1" || event.key === "2" || event.key === "3") {
      const opt = options[Number(event.key) - 1]

      if (!opt) return
      event.preventDefault()
      void selectAction(opt.action)

      return
    }

    if (event.key === "Escape") {
      event.preventDefault()
      void selectAction("cancel")
    }
  }

  onMount(() => {
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitle>Nuevo ciclo de planificación — Contexto de sesión</DialogTitle>
      </DialogHeader>
      <DialogBody class="p-4 min-h-0">
        <div class="flex flex-col gap-3 min-h-0 flex-1 overflow-hidden">
          <div class="shrink-0 text-[13px] leading-[var(--line-height-base)] text-v2-text-text-base">
            Esta sesión ya tiene contexto activo y volverá al modelo de planificación
            <Show when={props.request.planModelLabel}>
              {" "}
              <Badge>{props.request.planModelLabel}</Badge>
            </Show>
            . ¿Deseas compactar el contexto actual para empezar sin ruido o compartirlo completo?
          </div>

          <MenuScroll
            data-slot="replan-context-scroll"
            class="flex-1 min-h-[80px] rounded-lg border border-v2-border-border-base bg-v2-background-bg-layer-01"
            viewportClass="p-3 flex flex-col gap-1.5 text-[12px] text-v2-text-text-muted"
          >
            <div class="whitespace-pre-wrap break-words" dir="auto">
              <strong class="text-v2-text-text-base">Motivo:</strong> {props.request.reason}
            </div>
            <div class="whitespace-pre-wrap break-words" dir="auto">
              <strong class="text-v2-text-text-base">Solicitud:</strong> {props.request.userRequest}
            </div>
          </MenuScroll>

          <Show when={liveProgressStatus()}>
            {(status) => (
              <div
                data-slot="replan-context-progress"
                role="status"
                aria-live="polite"
                class="shrink-0 flex items-center justify-between gap-3 rounded-lg border border-v2-border-border-strong bg-v2-background-bg-layer-02 px-3 py-2.5 text-[12px]"
              >
                <div class="flex items-center gap-2 min-w-0">
                  <Loader class="size-4 shrink-0" />
                  <span class="font-medium text-v2-text-text-base truncate">{status()}</span>
                </div>
                <Badge>{formatElapsed(elapsedSec())}</Badge>
              </div>
            )}
          </Show>

          <Show when={errorText()}>
            {(msg) => (
              <div class="shrink-0 rounded-md border border-v2-border-border-danger bg-v2-background-bg-danger-subtle px-3 py-2 text-[12px] text-v2-text-text-danger">
                {msg()}
              </div>
            )}
          </Show>

          <div role="listbox" class="flex flex-col gap-1.5 shrink-0">
            <For each={options}>
              {(opt, index) => {
                const selected = () => activeIndex() === index()
                const pending = () => busyAction() === opt.action

                return (
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected()}
                    aria-busy={pending() || undefined}
                    disabled={Boolean(busyAction())}
                    data-slot="replan-context-option"
                    data-action={opt.action}
                    class="flex w-full items-start justify-between gap-3 rounded-lg border p-3 text-start transition-colors"
                    classList={{
                      "border-v2-border-border-strong bg-v2-background-bg-layer-02": selected(),
                      "border-v2-border-border-base bg-v2-background-bg-base hover:bg-v2-background-bg-layer-01":
                        !selected(),
                    }}
                    onMouseEnter={() => !busyAction() && setActiveIndex(index())}
                    onClick={() => void selectAction(opt.action)}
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
        </div>
      </DialogBody>
    </Dialog>
  )
}
