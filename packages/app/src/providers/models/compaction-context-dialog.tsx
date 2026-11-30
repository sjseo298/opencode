import { createMemo, createSignal, For, Show } from "solid-js"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogTitle } from "@opencode/ui/dialog"
import { TextInput } from "@opencode/ui/text-input"
import { useLanguage } from "@/runtime/i18n/language"

const MIN_CONTEXT_WINDOW = 8_192

const PRESETS = [
  { label: "64k", tokens: 65_536 },
  { label: "128k", tokens: 131_072 },
  { label: "256k (default)", tokens: ConfigCompaction.DEFAULT_CONTEXT_WINDOW },
  { label: "512k", tokens: 524_288 },
  { label: "1M", tokens: 1_048_576 },
] as const

export function parseContextWindowInput(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase().replaceAll(",", "").replaceAll("_", "")

  if (!trimmed) return undefined

  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(trimmed)

  if (!match) return undefined

  const base = Number.parseFloat(match[1])

  if (!Number.isFinite(base) || base <= 0) return undefined

  const unit = match[2]
  const multiplier = unit === "m" ? 1_048_576 : 1
  const scaled = unit === "k" ? base * 1_024 : base * multiplier
  const tokens = Math.round(scaled)

  if (tokens < MIN_CONTEXT_WINDOW) return undefined

  return tokens
}

export function formatContextWindowShort(tokens: number): string {
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`

  if (tokens >= 1_024 && tokens % 1_024 === 0) return `${tokens / 1_024}k`

  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`

  return `${tokens}`
}

export function DialogCompactionContextWindow(props: {
  modelLabel: string
  initialTokens?: number
  onConfirm: (tokens: number) => void
  onCancel?: () => void
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const initial = props.initialTokens ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW
  const [value, setValue] = createSignal(String(initial))

  const parsed = createMemo(() => parseContextWindowInput(value()))

  const submit = (event?: Event) => {
    event?.preventDefault()
    const tokens = parsed()

    if (!tokens) return

    props.onConfirm(tokens)
    dialog.close()
  }

  const cancel = () => {
    props.onCancel?.()
    dialog.close()
  }

  return (
    <Dialog size="normal">
      <DialogTitle>{language.t("dialog.compactionContext.title")}</DialogTitle>
      <DialogBody>
        <form class="flex flex-col gap-3" onSubmit={submit}>
          <p class="text-13-regular text-v2-text-text-faint">
            {language.t("dialog.compactionContext.description", { model: props.modelLabel })}
          </p>

          <div class="flex flex-col gap-1.5">
            <label class="text-12-medium text-v2-text-text-strong" for="compaction-context-window-input">
              {language.t("dialog.compactionContext.label")}
            </label>
            <TextInput
              id="compaction-context-window-input"
              autofocus
              value={value()}
              placeholder={language.t("dialog.compactionContext.placeholder")}
              onInput={(event) => setValue(event.currentTarget.value)}
            />
            <Show when={!parsed()}>
              <p class="text-12-regular text-v2-text-text-danger">
                {language.t("dialog.compactionContext.invalid")}
              </p>
            </Show>
          </div>

          <div class="flex flex-wrap gap-1.5">
            <For each={PRESETS}>
              {(preset) => (
                <Button
                  type="button"
                  size="small"
                  variant={parsed() === preset.tokens ? "neutral" : "ghost-muted"}
                  onClick={() => setValue(String(preset.tokens))}
                >
                  {preset.label}
                </Button>
              )}
            </For>
          </div>

          <div class="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost-muted" onClick={cancel}>
              {language.t("common.cancel")}
            </Button>
            <Button type="submit" variant="submit" disabled={!parsed()}>
              {language.t("dialog.compactionContext.confirm")}
            </Button>
          </div>
        </form>
      </DialogBody>
    </Dialog>
  )
}
