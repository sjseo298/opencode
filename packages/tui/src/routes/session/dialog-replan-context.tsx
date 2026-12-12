import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import {
  ObjectivesHandoffRpc,
  readPendingReplanRequest,
  readSessionRoleModels,
  type PendingReplanRequestView,
  type ReplanContextMode,
} from "@opencode/schema/objectives"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { Keymap } from "../../context/keymap"
import { useLocation } from "../../context/location"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import {
  ensureAlibabaAuthForModel,
  readObjectivesAlibabaAuthRequired,
} from "../../component/dialog-alibaba-auth-gate"

type ReplanChoice = ReplanContextMode | "cancel"

export function DialogReplanContext(props: {
  sessionID: string
  request: PendingReplanRequestView
}) {
  const data = useData()
  const location = useLocation()
  const dialog = useDialog()
  const client = useClient()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  let detailsScroll: ScrollBoxRenderable | undefined

  const detailsHeight = createMemo(() => {
    const totalHeight = dimensions()?.height ?? 35
    return Math.max(4, Math.min(12, totalHeight - 20))
  })
  const [pending, setPending] = createSignal(false)
  const [pendingLabel, setPendingLabel] = createSignal("")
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
    if (!started) return pendingLabel()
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
    return pendingLabel() || "Preparando transición al modelo de planificación (espera hasta 30 min)…"
  })

  onMount(() => {
    dialog.setSize("large")
    dialog.setCentered(true)
  })
  onCleanup(() => {
    dialog.setSize("medium")
    dialog.setCentered(false)
  })

  // Auto-close if this pending replan request was already resolved or cancelled in another client.
  createEffect(() => {
    if (pending()) return
    const live = readPendingReplanRequest(data.session.get(props.sessionID)?.metadata)
    if (live?.id !== props.request.id) {
      dialog.clear()
    }
  })

  const [store, setStore] = createStore({
    activeIndex: 0,
  })

  const options: { action: ReplanChoice; key: string; title: string; description: string }[] = [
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

  const handleSelect = async (choice: ReplanChoice) => {
    if (pending()) return
    const rpc = client.api.rpc(ObjectivesHandoffRpc)
    const loc = data.session.get(props.sessionID)?.location ?? location.ref

    if (choice === "cancel") {
      setPending(true)
      try {
        await rpc.cancelReplan({ sessionID: props.sessionID }, { location: loc })
      } catch {
        // Best-effort cleanup
      } finally {
        setPending(false)
        dialog.clear()
      }
      return
    }

    const planProviderID = readSessionRoleModels(data.session.get(props.sessionID)?.metadata).planModel?.providerID
    const authed = await ensureAlibabaAuthForModel({
      client,
      dialog,
      location,
      providerID: planProviderID,
      requireAuth: readObjectivesAlibabaAuthRequired(data.location.config.list(loc)),
      sessionID: props.sessionID,
    })
    if (!authed) return

    setPending(true)
    setPendingLabel(
      choice === "compact"
        ? "Compactando contexto y entregando control al modelo de planificación…"
        : "Cambiando al modelo de planificación con todo el contexto actual…",
    )
    toast.show({
      message:
        choice === "compact"
          ? `Compactando contexto antes de pasar a ${props.request.planModelLabel ?? "modelo de planificación"}…`
          : `Pasando todo el contexto actual a ${props.request.planModelLabel ?? "modelo de planificación"}…`,
      variant: "info",
      duration: 8000,
    })

    try {
      const result = await rpc.confirmReplan(
        { sessionID: props.sessionID, contextMode: choice },
        { location: loc },
      )
      if (!result.ok) {
        setPending(false)
        setPendingLabel("")
        toast.show({
          message: result.error ?? "No se pudo completar la transición al modelo de planificación.",
          variant: "error",
          duration: 7000,
        })
        return
      }
      dialog.clear()
      toast.show({
        message: result.compacted
          ? "✅ Contexto compactado y control entregado al modelo de planificación."
          : "✅ Contexto completo compartido con el modelo de planificación.",
        variant: "success",
        duration: 4000,
      })
    } catch (err) {
      setPending(false)
      setPendingLabel("")
      toast.show({
        message: `Error al cambiar a planificación: ${errorMessage(err)}`,
        variant: "error",
        duration: 7000,
      })
    }
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      {
        bind: "up",
        title: "Previous option",
        group: "Dialog",
        run: () => setStore("activeIndex", Math.max(0, store.activeIndex - 1)),
      },
      {
        bind: "down",
        title: "Next option",
        group: "Dialog",
        run: () => setStore("activeIndex", Math.min(options.length - 1, store.activeIndex + 1)),
      },
      {
        bind: "pageup",
        title: "Scroll details up",
        group: "Dialog",
        run: () => detailsScroll?.scrollBy(-Math.max(2, Math.floor(detailsHeight() / 2))),
      },
      {
        bind: "pagedown",
        title: "Scroll details down",
        group: "Dialog",
        run: () => detailsScroll?.scrollBy(Math.max(2, Math.floor(detailsHeight() / 2))),
      },
      {
        bind: "1",
        title: "Compact context",
        group: "Dialog",
        run: () => void handleSelect("compact"),
      },
      {
        bind: "2",
        title: "Keep full context",
        group: "Dialog",
        run: () => void handleSelect("keep_full"),
      },
      {
        bind: "3",
        title: "Cancel",
        group: "Dialog",
        run: () => void handleSelect("cancel"),
      },
      {
        bind: "return",
        title: "Confirm selection",
        group: "Dialog",
        run: () => {
          const opt = options[store.activeIndex]
          if (opt) void handleSelect(opt.action)
        },
      },
      {
        bind: "escape",
        title: "Cancel",
        group: "Dialog",
        run: () => void handleSelect("cancel"),
      },
    ],
  }))

  return (
    <DialogLayout
      header={
        <DialogHeader
          title="Nuevo ciclo de planificación — Contexto de sesión"
          onClose={() => void handleSelect("cancel")}
        />
      }
    >
      <box flexDirection="column" gap={1} paddingLeft={2} paddingRight={2} paddingBottom={1}>
        <text fg={theme.text.base} wrapMode="word">
          Esta sesión ya tiene contexto activo y volverá al modelo de planificación
          <Show when={props.request.planModelLabel}>
            {" "}
            <span style={{ fg: theme.text.feedback.info.base }}>
              <b>({props.request.planModelLabel})</b>
            </span>
          </Show>
          . ¿Cómo deseas entregar el contexto actual?
        </text>

        {/* Scrollable details box so long reasons/requests never push options off-screen */}
        <box
          borderStyle="single"
          borderColor={theme.border.base}
          paddingLeft={1}
          paddingRight={1}
          height={detailsHeight()}
        >
          <scrollbox
            flexGrow={1}
            ref={(el: ScrollBoxRenderable) => {
              detailsScroll = el
            }}
          >
            <box flexDirection="column" gap={1}>
              <text fg={theme.text.muted} wrapMode="word">
                <b>Motivo:</b> {props.request.reason}
              </text>
              <text fg={theme.text.muted} wrapMode="word">
                <b>Solicitud:</b> {props.request.userRequest}
              </text>
            </box>
          </scrollbox>
        </box>

        <Show when={pending()}>
          <text fg={theme.text.feedback.info.base} wrapMode="word">
            <b>
              {spinnerFrames[spinnerIdx()]} {liveProgressStatus()} [{formatElapsed(elapsedSec())}]
            </b>
          </text>
        </Show>

        <Show when={!pending()}>
          <box flexDirection="column" gap={0}>
            <text fg={theme.text.muted}>
              <b>Selecciona una opción (↑/↓ o teclas 1/2/3, Enter para confirmar · PgUp/PgDn scroll):</b>
            </text>
            <For each={options}>
              {(opt, index) => {
                const isSelected = () => store.activeIndex === index()
                return (
                  <box
                    flexDirection="column"
                    gap={0}
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={isSelected() ? theme.background.action.primary.focused : undefined}
                  >
                    <text fg={isSelected() ? theme.text.action.primary.focused : theme.text.base}>
                      <b>
                        [{opt.key}] {opt.title}
                      </b>
                    </text>
                    <text
                      fg={isSelected() ? theme.text.action.primary.focused : theme.text.muted}
                      wrapMode="word"
                      paddingLeft={4}
                    >
                      {opt.description}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
        </Show>
      </box>
    </DialogLayout>
  )
}
