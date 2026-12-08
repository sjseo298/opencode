import { buildAlibabaLoginUrl, buildOAuthPortCommands, type AlibabaUsage } from "@opencode/schema/alibaba-usage"
import { writeClipboard } from "@opencode/session-ui/copy"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { Show, createMemo, createSignal } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"

export function resolveAlibabaCallbackOrigin(serverUrl?: string): string | undefined {
  const candidate = serverUrl?.trim()

  if (candidate) {
    const parsed = URL.parse(candidate)

    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) return parsed.origin
  }

  if (typeof window !== "undefined") {
    const parsed = URL.parse(window.location.origin)

    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) return parsed.origin
  }

  return undefined
}

function detectPlatformOs(): "unix" | "windows" {
  if (typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent)) return "windows"

  return "unix"
}

export function AlibabaOAuthPortCommands(props: {
  port: number
  state?: string
  bindHost?: string
  bindPort?: number
  isContainer?: boolean
  isRemote?: boolean
  tunnelConfigured?: boolean
  callbackMode?: AlibabaUsage.LoginCallbackMode
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const [os, setOs] = createSignal<"unix" | "windows">(detectPlatformOs())
  const [copiedKey, setCopiedKey] = createSignal<"check" | "free" | "customUrl">()
  const [customHost, setCustomHost] = createSignal("127.0.0.1")
  const [customPort, setCustomPort] = createSignal(String(props.port))

  const commands = createMemo(() => buildOAuthPortCommands(props.port))
  const checkCommand = () => (os() === "windows" ? commands().windowsCheck : commands().unixCheck)
  const freeCommand = () => (os() === "windows" ? commands().windowsFree : commands().unixFree)
  const isMainChannel = () => props.callbackMode === "main-channel"
  const isTunneled = () => Boolean(props.tunnelConfigured || isMainChannel())
  const showRemoteSection = () => Boolean(props.isRemote || props.isContainer || isTunneled())
  const showLocalPortCommands = () => !isTunneled()

  const customLoginUrl = createMemo(() => {
    if (!props.state) return undefined
    const parsedPort = Number(customPort().trim())
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : props.port

    return buildAlibabaLoginUrl({
      state: props.state,
      noticeHost: customHost().trim() || "127.0.0.1",
      noticePort: port,
    })
  })

  const copyCommand = async (key: "check" | "free" | "customUrl", text: string) => {
    const ok = await (
      platform.writeClipboardText ? platform.writeClipboardText(text).then(() => true) : writeClipboard(text)
    ).catch(() => false)

    if (ok) {
      setCopiedKey(key)
      setTimeout(() => {
        if (copiedKey() === key) setCopiedKey(undefined)
      }, 2000)
    }
  }

  return (
    <div class="flex flex-col gap-2 rounded-lg border border-border-base bg-surface-base p-3.5 text-12-regular">
      <Show when={showRemoteSection()}>
        <div
          class={
            isTunneled()
              ? "flex flex-col gap-1.5 rounded-md border border-v2-state-border-success/40 bg-v2-state-bg-success/10 p-2.5"
              : "flex flex-col gap-1.5 rounded-md border border-v2-state-border-warning/40 bg-v2-state-bg-warning/10 p-2.5"
          }
        >
          <div class="font-medium text-text-base">
            {isMainChannel()
              ? `Canal OAuth activo sobre la conexión de OpenCode (127.0.0.1:${props.port})`
              : isTunneled()
                ? `Canal OAuth remoto listo (127.0.0.1:${props.port} → ${props.bindHost ?? "0.0.0.0"}:${props.bindPort ?? props.port})`
                : `${props.isContainer ? "Devcontainer" : "Servidor remoto"} detectado sin canal OAuth fijo (${props.bindHost ?? "127.0.0.1"}:${props.bindPort ?? props.port})`}
          </div>
          <div class="text-text-muted">
            {isMainChannel()
              ? "Abre la URL en tu navegador: el callback llegará automáticamente al servidor usando el mismo canal/túnel SSH que ya tienes abierto."
              : isTunneled()
                ? "Abre la URL en el navegador de tu Mac: el callback llegará automáticamente al servidor remoto por el túnel SSH."
                : "El navegador de tu máquina local no podrá alcanzar 127.0.0.1 del servidor remoto sin túnel SSH. Puedes usar una URL modificada apuntando a otra IP/puerto tunelizado o pegar el token manualmente."}
          </div>

          <Show when={customLoginUrl()}>
            {(url) => (
              <div class="flex flex-col gap-1.5 pt-1">
                <span class="text-[11px] font-medium text-text-muted">
                  URL modificada (si tu túnel escucha en otra IP o puerto):
                </span>
                <div class="flex items-center gap-1.5">
                  <TextInput
                    class="flex-1"
                    value={customHost()}
                    onChange={setCustomHost}
                    placeholder="127.0.0.1"
                  />
                  <TextInput
                    class="w-24"
                    value={customPort()}
                    onChange={setCustomPort}
                    placeholder={String(props.port)}
                  />
                  <Button variant="outline" size="small" onClick={() => void copyCommand("customUrl", url())}>
                    {copiedKey() === "customUrl" ? language.t("dialog.alibabaUsage.copied") : "Copiar"}
                  </Button>
                  <Button variant="outline" size="small" onClick={() => platform.openExternal(url())}>
                    Abrir
                  </Button>
                </div>
                <div class="break-all select-all rounded bg-surface-raised-base px-2 py-1 font-mono text-[11px] text-text-muted">
                  {url()}
                </div>
              </div>
            )}
          </Show>
        </div>
      </Show>

      <Show when={showLocalPortCommands()}>
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium text-text-base">
            {language.t("dialog.alibabaUsage.portCheckTitle", { port: commands().port })}
          </span>
          <div class="flex items-center gap-1">
            <Button
              variant={os() === "unix" ? "contrast" : "outline"}
              size="small"
              onClick={() => setOs("unix")}
            >
              macOS / Linux
            </Button>
            <Button
              variant={os() === "windows" ? "contrast" : "outline"}
              size="small"
              onClick={() => setOs("windows")}
            >
              Windows
            </Button>
          </div>
        </div>

        <div class="text-text-muted">
          {language.t("dialog.alibabaUsage.portCheckHint", { port: commands().port })}
        </div>

        <div class="flex flex-col gap-1.5 pt-0.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-medium text-text-muted">
              {language.t("dialog.alibabaUsage.portCheckLabel")}
            </span>
            <Button variant="outline" size="small" onClick={() => void copyCommand("check", checkCommand())}>
              {copiedKey() === "check"
                ? language.t("dialog.alibabaUsage.copied")
                : language.t("dialog.alibabaUsage.copyCommand")}
            </Button>
          </div>
          <div class="break-all select-all rounded bg-surface-raised-base px-2.5 py-1.5 font-mono text-[11px] text-text-muted">
            {checkCommand()}
          </div>
        </div>

        <div class="flex flex-col gap-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-medium text-text-muted">
              {language.t("dialog.alibabaUsage.portFreeLabel")}
            </span>
            <Button variant="outline" size="small" onClick={() => void copyCommand("free", freeCommand())}>
              {copiedKey() === "free"
                ? language.t("dialog.alibabaUsage.copied")
                : language.t("dialog.alibabaUsage.copyCommand")}
            </Button>
          </div>
          <div class="break-all select-all rounded bg-surface-raised-base px-2.5 py-1.5 font-mono text-[11px] text-text-muted">
            {freeCommand()}
          </div>
        </div>
      </Show>
    </div>
  )
}
