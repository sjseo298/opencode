import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import {
  ObjectivesHandoffRpc,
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
  const [pending, setPending] = createSignal(false)
  const [pendingLabel, setPendingLabel] = createSignal("")

  onMount(() => {
    dialog.setSize("large")
    dialog.setCentered(true)
  })
  onCleanup(() => {
    dialog.setSize("medium")
    dialog.setCentered(false)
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

        <box flexDirection="column" gap={0} paddingLeft={1}>
          <text fg={theme.text.muted} wrapMode="word">
            <b>Motivo:</b> {props.request.reason}
          </text>
          <text fg={theme.text.muted} wrapMode="word">
            <b>Solicitud:</b> {props.request.userRequest}
          </text>
        </box>

        <Show when={pending()}>
          <text fg={theme.text.feedback.info.base}>
            <b>⏳ {pendingLabel()}</b>
          </text>
        </Show>

        <Show when={!pending()}>
          <box flexDirection="column" gap={0}>
            <text fg={theme.text.muted}>
              <b>Selecciona una opción (↑/↓ o teclas 1/2/3, Enter para confirmar):</b>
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
