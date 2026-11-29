import { buildOAuthPortCommands } from "@opencode/schema/alibaba-usage"
import { writeClipboard } from "@opencode/session-ui/copy"
import { Button } from "@opencode/ui/button"
import { createMemo, createSignal } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"

function detectPlatformOs(): "unix" | "windows" {
  if (typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent)) return "windows"

  return "unix"
}

export function AlibabaOAuthPortCommands(props: { port: number }) {
  const language = useLanguage()
  const platform = usePlatform()
  const [os, setOs] = createSignal<"unix" | "windows">(detectPlatformOs())
  const [copiedKey, setCopiedKey] = createSignal<"check" | "free">()

  const commands = createMemo(() => buildOAuthPortCommands(props.port))
  const checkCommand = () => (os() === "windows" ? commands().windowsCheck : commands().unixCheck)
  const freeCommand = () => (os() === "windows" ? commands().windowsFree : commands().unixFree)

  const copyCommand = async (key: "check" | "free", text: string) => {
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
    </div>
  )
}
