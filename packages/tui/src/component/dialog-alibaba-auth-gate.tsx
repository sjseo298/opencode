import {
  AlibabaUsageRpc,
  buildOAuthPortCommands,
  isAlibabaTokenPlanProvider,
  type AlibabaUsage,
} from "@opencode/schema/alibaba-usage"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useToast } from "../ui/toast"

type ConfigEntryLike = {
  readonly type: string
  readonly info?: {
    readonly objectives?: {
      readonly require_alibaba_auth_for_quota?: boolean
    }
  }
}

/** Reads `objectives.require_alibaba_auth_for_quota` from server config documents (default: `true`). */
export function readObjectivesAlibabaAuthRequired(docs: readonly ConfigEntryLike[] | undefined): boolean {
  if (!docs) return true
  let value: boolean | undefined
  for (const entry of docs) {
    if (entry.type !== "document" || entry.info?.objectives === undefined) continue
    if (entry.info.objectives.require_alibaba_auth_for_quota !== undefined) {
      value = entry.info.objectives.require_alibaba_auth_for_quota
    }
  }
  return value ?? true
}

export function DialogAlibabaAuthGate(props: {
  sessionID?: string
  reason?: string
  onAuthenticated?: () => void
  onCancel?: () => void
}) {
  const client = useClient()
  const clipboard = useClipboard()
  const location = useLocation()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const rpc = client.api.rpc(AlibabaUsageRpc)
  const callOpts = () => ({ location: location.ref })

  const [loginSession, setLoginSession] = createSignal<AlibabaUsage.LoginStart>()
  const [statusText, setStatusText] = createSignal("Iniciando sesión OAuth de Alibaba Cloud…")
  const [errorText, setErrorText] = createSignal<string>()

  let pollTimer: ReturnType<typeof setInterval> | undefined
  let resolved = false

  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  }

  const finishAuthenticated = async () => {
    if (resolved) return
    resolved = true
    stopPolling()
    setLoginSession(undefined)
    if (props.sessionID) {
      await rpc.sessionQuota({ sessionID: props.sessionID, refresh: true }, callOpts()).catch(() => undefined)
    }
    toast.show({ message: "✅ Alibaba Cloud conectado — continuando envío…", variant: "success" })
    dialog.clear()
    props.onAuthenticated?.()
  }

  const cancel = () => {
    if (resolved) return
    resolved = true
    stopPolling()
    const active = loginSession()
    if (active) void rpc.cancelLogin({ state: active.state }, callOpts()).catch(() => undefined)
    setLoginSession(undefined)
    dialog.clear()
    props.onCancel?.()
  }

  onCleanup(() => {
    stopPolling()
    const active = loginSession()
    if (active) void rpc.cancelLogin({ state: active.state }, callOpts()).catch(() => undefined)
    if (!resolved) {
      resolved = true
      props.onCancel?.()
    }
  })

  const beginLogin = async (openBrowser: boolean) => {
    stopPolling()
    setErrorText(undefined)
    setStatusText("Iniciando servidor de callback OAuth…")
    try {
      const started = await rpc.startLogin(
        { ...(client.url ? { callbackOrigin: client.url } : {}) },
        callOpts(),
      )
      setLoginSession(started)
      setStatusText("Esperando autenticación OAuth en el navegador…")

      if (openBrowser) {
        const { openUrl } = await import("@opencode/util/open")
        openUrl(started.url).catch(() => undefined)
      }

      pollTimer = setInterval(async () => {
        try {
          const status = await rpc.loginStatus({ state: started.state }, callOpts())
          if (status.status === "complete") {
            await finishAuthenticated()
          } else if (status.status === "expired" || status.status === "error") {
            stopPolling()
            setLoginSession(undefined)
            setErrorText(status.message ?? "La sesión OAuth expiró. Presiona [o] para reintentar.")
          }
        } catch {
          // keep polling
        }
      }, 1200)
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err))
    }
  }

  const openManualPaste = () => {
    const active = loginSession()
    if (!active) return
    const cmds = buildOAuthPortCommands(active.port)
    dialog.replace(() => (
      <DialogPrompt
        title="Completar OAuth de Alibaba"
        placeholder="Pega la URL de redirección (127.0.0.1) o el access_token…"
        description={() => (
          <text fg={theme.text.muted} wrapMode="word">
            Abre la URL en cualquier navegador (puerto local {cmds.port}), inicia sesión y pega aquí la URL final o el
            access_token.
          </text>
        )}
        onConfirm={(raw) => {
          const trimmed = raw.trim()
          if (!trimmed) return
          void rpc
            .completeLogin({ state: active.state, input: trimmed }, callOpts())
            .then(async (res) => {
              if (!res.ok) {
                toast.show({
                  message: res.message ?? "No se pudo completar el inicio de sesión OAuth.",
                  variant: "error",
                })
                return
              }
              await finishAuthenticated()
            })
            .catch((err) => {
              toast.show({
                message: err instanceof Error ? err.message : String(err),
                variant: "error",
              })
            })
        }}
        onCancel={cancel}
      />
    ))
  }

  onMount(() => {
    dialog.setSize("large")
    dialog.setCentered(true)
    void beginLogin(false)
  })
  onCleanup(() => {
    dialog.setSize("medium")
    dialog.setCentered(false)
  })

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      {
        bind: "o",
        title: "Abrir navegador",
        group: "Dialog",
        run: () => {
          const active = loginSession()
          if (active) {
            void import("@opencode/util/open").then(({ openUrl }) => openUrl(active.url).catch(() => undefined))
          } else {
            void beginLogin(true)
          }
        },
      },
      {
        bind: "c",
        title: "Copiar URL",
        group: "Dialog",
        run: () => {
          const active = loginSession()
          if (!active) return
          void clipboard.write(active.url).then(() =>
            toast.show({ message: "URL de OAuth copiada al portapapeles", variant: "info" }),
          )
        },
      },
      {
        bind: "m",
        title: "Pegar callback/token manual",
        group: "Dialog",
        run: () => void openManualPaste(),
      },
      {
        bind: "escape",
        title: "Cancelar envío",
        group: "Dialog",
        run: () => cancel(),
      },
    ],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title="Conexión OAuth de Alibaba requerida" onClose={cancel} />}
    >
      <box flexDirection="column" gap={1} paddingLeft={2} paddingRight={2} paddingBottom={1}>
        <text fg={theme.text.base} wrapMode="word">
          {props.reason ??
            "El envío al LLM fue interrumpido mecánicamente porque está activa la opción obligatoria de conexión con Alibaba para registrar el porcentaje de consumo de la sesión."}
        </text>

        <Show when={errorText()}>
          {(msg) => (
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              <b>Error:</b> {msg()}
            </text>
          )}
        </Show>

        <text fg={theme.text.feedback.info.base} wrapMode="word">
          <b>{statusText()}</b>
        </text>

        <Show when={loginSession()}>
          {(session) => (
            <box flexDirection="column" gap={0} paddingLeft={1}>
              <text fg={theme.text.muted} wrapMode="word">
                URL: {session().url}
              </text>
              <text fg={theme.text.muted} wrapMode="word">
                Puerto callback local: {session().port}
              </text>
              <Show when={session().callbackMode === "main-channel"}>
                <text fg={theme.text.feedback.success.base} wrapMode="word">
                  Canal OAuth activo sobre la conexión de OpenCode (127.0.0.1:{session().port})
                </text>
              </Show>
              <Show when={session().tunnelConfigured && session().callbackMode !== "main-channel"}>
                <text fg={theme.text.feedback.success.base} wrapMode="word">
                  Canal OAuth remoto listo: 127.0.0.1:{session().port} → {session().bindHost ?? "0.0.0.0"}:
                  {session().bindPort ?? session().port}
                </text>
              </Show>
              <Show when={(session().isRemote || session().isContainer) && !session().tunnelConfigured}>
                <text fg={theme.text.feedback.warning.base} wrapMode="word">
                  {session().isContainer ? "Devcontainer" : "Servidor remoto"} sin canal OAuth fijo (
                  {session().bindHost ?? "127.0.0.1"}:{session().bindPort ?? session().port}). Reenvía el puerto, usa
                  ?notice=IP:PUERTO o pega el token manualmente ([m]).
                </text>
              </Show>
            </box>
          )}
        </Show>

        <text fg={theme.text.muted} wrapMode="word">
          <b>Atajos:</b> [o] Abrir en navegador · [c] Copiar URL · [m] Pegar callback/token manual · [Esc] Cancelar
          envío
        </text>
      </box>
    </DialogLayout>
  )
}

/**
 * Reusable mechanical OAuth gate for TUI.
 * Call before sending any prompt or starting any handoff targeting an Alibaba Token Plan model.
 * Returns `true` when sending may proceed; returns `false` if the user cancels the OAuth dialog.
 */
export async function ensureAlibabaAuthForModel(input: {
  client: ReturnType<typeof useClient>
  dialog: ReturnType<typeof useDialog>
  location: ReturnType<typeof useLocation>
  providerID: string | undefined
  requireAuth: boolean
  sessionID?: string
  reason?: string
}): Promise<boolean> {
  if (!input.requireAuth) return true
  if (!isAlibabaTokenPlanProvider(input.providerID)) return true

  const rpc = input.client.api.rpc(AlibabaUsageRpc)
  try {
    const check = await rpc.tokenPlan({ refresh: false }, { location: input.location.ref })
    if (check.ok && !check.needsAuth) return true
  } catch {
    // Fall through to OAuth modal
  }

  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }

    input.dialog.replace(() => (
      <DialogAlibabaAuthGate
        sessionID={input.sessionID}
        reason={input.reason}
        onAuthenticated={() => finish(true)}
        onCancel={() => finish(false)}
      />
    ))
  })
}
