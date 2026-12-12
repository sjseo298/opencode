import {
  AlibabaUsageRpc,
  isAlibabaTokenPlanProvider,
  readObjectivesAlibabaAuthRequired,
  type AlibabaUsage,
} from "@opencode/schema/alibaba-usage"
import { writeClipboard } from "@opencode/session-ui/copy"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { ProviderIcon } from "@opencode/ui/provider-icon"
import { TextInput } from "@opencode/ui/text-input"
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { usePlatform } from "@/runtime/platform/platform"
import { useServerSDK } from "@/runtime/server/client"
import { AlibabaOAuthPortCommands, resolveAlibabaCallbackOrigin } from "./oauth-port-commands"

export const DEFAULT_COMPACTION_HANDOFF_TIMEOUT_MS = 30 * 60_000

export { readObjectivesAlibabaAuthRequired }

type ConfigEntryLike = {
  readonly type: string
  readonly info?: {
    readonly objectives?: {
      readonly compaction_handoff_timeout_ms?: number
      readonly require_alibaba_auth_for_quota?: boolean
    }
  }
}

/** Reads `objectives.compaction_handoff_timeout_ms` from server config documents (default: 30 min). */
export function readObjectivesCompactionHandoffTimeoutMs(docs: readonly ConfigEntryLike[] | undefined): number {
  if (!docs) return DEFAULT_COMPACTION_HANDOFF_TIMEOUT_MS

  let value: number | undefined

  for (const entry of docs) {
    if (entry.type !== "document" || entry.info?.objectives === undefined) continue

    if (entry.info.objectives.compaction_handoff_timeout_ms !== undefined) {
      value = entry.info.objectives.compaction_handoff_timeout_ms
    }
  }

  return value !== undefined && Number.isFinite(value) && value >= 60_000
    ? Math.floor(value)
    : DEFAULT_COMPACTION_HANDOFF_TIMEOUT_MS
}

export function DialogAlibabaAuthGate(props: {
  directory?: string
  sessionID?: string
  reason?: string
  onAuthenticated?: () => void
  onCancel?: () => void
}) {
  const sdk = useServerSDK()
  const dialog = useDialog()
  const platform = usePlatform()
  const rpc = () => sdk.api.rpc(AlibabaUsageRpc)
  const callOpts = () => (props.directory ? { location: { directory: props.directory } } : undefined)

  const [loginSession, setLoginSession] = createSignal<AlibabaUsage.LoginStart>()
  const [starting, setStarting] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)
  const [manualInput, setManualInput] = createSignal("")
  const [copiedUrl, setCopiedUrl] = createSignal(false)
  const [error, setError] = createSignal<string>()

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
      await rpc()
        .sessionQuota({ sessionID: props.sessionID, refresh: true }, callOpts())
        .catch(() => undefined)
    }

    dialog.close()
    props.onAuthenticated?.()
  }

  const cancel = () => {
    if (resolved) return
    resolved = true
    stopPolling()
    const active = loginSession()

    if (active) void rpc().cancelLogin({ state: active.state }, callOpts()).catch(() => undefined)
    setLoginSession(undefined)
    dialog.close()
    props.onCancel?.()
  }

  onCleanup(() => {
    stopPolling()
    const active = loginSession()

    if (active) void rpc().cancelLogin({ state: active.state }, callOpts()).catch(() => undefined)

    if (!resolved) {
      resolved = true
      props.onCancel?.()
    }
  })

  const beginLogin = async (openBrowser: boolean) => {
    stopPolling()
    setStarting(true)
    setError(undefined)
    setCopiedUrl(false)

    try {
      const started = await rpc().startLogin(
        { callbackOrigin: resolveAlibabaCallbackOrigin(sdk.url) },
        callOpts(),
      )

      setLoginSession(started)

      if (openBrowser) platform.openExternal(started.url)

      pollTimer = setInterval(async () => {
        try {
          const status = await rpc().loginStatus({ state: started.state }, callOpts())

          if (status.status === "complete") {
            await finishAuthenticated()
          } else if (status.status === "expired" || status.status === "error") {
            stopPolling()
            setLoginSession(undefined)
            setError(status.message ?? "La sesión de inicio OAuth expiró. Intenta de nuevo.")
          }
        } catch {
          // continue polling
        }
      }, 1200)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(false)
    }
  }

  const copyUrl = async (url: string) => {
    const ok = await (
      platform.writeClipboardText ? platform.writeClipboardText(url).then(() => true) : writeClipboard(url)
    ).catch(() => false)

    if (ok) {
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
    }
  }

  const submitManual = async () => {
    const active = loginSession()
    const raw = manualInput().trim()

    if (!active || !raw) return
    setSubmitting(true)
    setError(undefined)

    try {
      const result = await rpc().completeLogin({ state: active.state, input: raw }, callOpts())

      if (!result.ok) {
        setError(result.message ?? "No se pudo completar el inicio de sesión OAuth.")

        return
      }

      await finishAuthenticated()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  onMount(() => {
    void beginLogin(true)
  })

  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitle>
          <span class="flex items-center gap-2">
            <ProviderIcon id="alibaba-token-plan" class="size-4" />
            <span>Conexión OAuth de Alibaba requerida</span>
          </span>
        </DialogTitle>
      </DialogHeader>
      <DialogBody class="p-4">
        <div class="flex flex-col gap-4">
          <div class="text-[13px] leading-[var(--line-height-base)] text-v2-text-text-base">
            {props.reason ??
              "El envío al LLM fue interrumpido mecánicamente porque está activa la opción obligatoria de autenticación con Alibaba para registrar el porcentaje de consumo de la sesión. Inicia sesión con OAuth para continuar automáticamente."}
          </div>

          <Show when={error()}>
            {(msg) => (
              <div class="rounded-md border border-v2-border-border-danger bg-v2-background-bg-danger-subtle px-3 py-2 text-[12px] text-v2-text-text-danger">
                {msg()}
              </div>
            )}
          </Show>

          <Show
            when={loginSession()}
            fallback={
              <div class="flex items-center gap-2 text-[12px] text-v2-text-text-muted">
                <Loader class="size-4" />
                <span>Iniciando sesión OAuth de Alibaba Cloud…</span>
              </div>
            }
          >
            {(session) => (
              <div class="flex flex-col gap-3 rounded-lg border border-v2-border-border-base bg-v2-background-bg-layer-01 p-3">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                  <div class="flex items-center gap-2 text-[12px] text-v2-text-text-base">
                    <Loader class="size-3.5" />
                    <span>Esperando autenticación OAuth en el navegador…</span>
                  </div>
                  <div class="flex items-center gap-2">
                    <Button variant="submit" size="small" onClick={() => platform.openExternal(session().url)}>
                      Abrir en navegador
                    </Button>
                    <Button variant="outline" size="small" onClick={() => void copyUrl(session().url)}>
                      {copiedUrl() ? "URL copiada" : "Copiar URL"}
                    </Button>
                  </div>
                </div>

                <AlibabaOAuthPortCommands
                  port={session().port}
                  state={session().state}
                  bindHost={session().bindHost}
                  bindPort={session().bindPort}
                  isContainer={session().isContainer}
                  isRemote={session().isRemote}
                  tunnelConfigured={session().tunnelConfigured}
                  callbackMode={session().callbackMode}
                />

                <div class="flex flex-col gap-1.5">
                  <div class="text-[12px] text-v2-text-text-muted">
                    Si el navegador está en otra máquina o no redirige automáticamente, pega la URL de redirección
                    (`127.0.0.1`) o el `access_token`:
                  </div>
                  <div class="flex items-center gap-2">
                    <TextInput
                      value={manualInput()}
                      onInput={(e) => setManualInput(e.currentTarget.value)}
                      placeholder="http://127.0.0.1:.../?access_token=..."
                      class="flex-1"
                    />
                    <Button
                      variant="submit"
                      size="small"
                      disabled={submitting() || !manualInput().trim()}
                      onClick={() => void submitManual()}
                    >
                      {submitting() ? "Verificando…" : "Completar"}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </Show>

          <div class="flex items-center justify-between gap-2 pt-1">
            <Button variant="ghost" size="small" disabled={starting()} onClick={() => void beginLogin(true)}>
              Reintentar OAuth
            </Button>
            <Button variant="outline" size="small" onClick={cancel}>
              Cancelar envío
            </Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}

export function openAlibabaAuthGateDialog(input: {
  dialog: ReturnType<typeof useDialog>
  directory?: string
  sessionID?: string
  reason?: string
  onAuthenticated?: () => void
  onCancel?: () => void
}) {
  input.dialog.show(() => (
    <DialogAlibabaAuthGate
      directory={input.directory}
      sessionID={input.sessionID}
      reason={input.reason}
      onAuthenticated={input.onAuthenticated}
      onCancel={input.onCancel}
    />
  ))
}

/**
 * Reusable mechanical OAuth gate for Web/Desktop.
 * Call before sending any prompt or starting any handoff targeting an Alibaba Token Plan model.
 * Returns `true` when sending may proceed (either auth is not required, provider is not Alibaba,
 * Alibaba OAuth is already active, or the user completes OAuth in the modal); returns `false` if
 * the user cancels the OAuth dialog.
 */
export async function ensureAlibabaAuthForModel(input: {
  sdk: ReturnType<typeof useServerSDK>
  dialog: ReturnType<typeof useDialog>
  providerID: string | undefined
  requireAuth: boolean
  directory?: string
  sessionID?: string
  reason?: string
  /** Optional callback to re-open a parent modal replaced by the OAuth gate (receives whether auth succeeded). */
  restoreDialog?: (authenticated: boolean) => void
}): Promise<boolean> {
  if (!input.requireAuth) return true

  if (!isAlibabaTokenPlanProvider(input.providerID)) return true

  const rpc = input.sdk.api.rpc(AlibabaUsageRpc)
  const opts = input.directory ? { location: { directory: input.directory } } : undefined

  try {
    const check = await rpc.tokenPlan({ refresh: false }, opts)

    if (check.ok && !check.needsAuth) return true
  } catch {
    // Fall through to OAuth dialog on check failure
  }

  return new Promise<boolean>((resolve) => {
    let settled = false

    const finish = (ok: boolean) => {
      if (settled) return
      settled = true

      if (input.restoreDialog) {
        const restore = input.restoreDialog
        queueMicrotask(() => restore(ok))
        // The parent dialog was unmounted when the OAuth gate replaced it; restore it live
        // (passing `ok` so it can automatically continue execution when authenticated).
        resolve(false)

        return
      }

      resolve(ok)
    }

    openAlibabaAuthGateDialog({
      dialog: input.dialog,
      directory: input.directory,
      sessionID: input.sessionID,
      reason: input.reason,
      onAuthenticated: () => finish(true),
      onCancel: () => finish(false),
    })
  })
}
