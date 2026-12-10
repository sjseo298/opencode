import { createResource, createSignal, For, Show, type JSX } from "solid-js"
import { useQueryClient } from "@tanstack/solid-query"
import type { ExperimentalPruneOutput } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog, useDialogLayer } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import { Select } from "@opencode/ui/select"
import { Switch } from "@opencode/ui/switch"
import { ServerConnection } from "@/runtime/server/registry"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { notifySessionTabsRemoved } from "@/shell/titlebar/session-events"
import { showToast } from "@/shell/notifications/toast"

const DAY_MS = 24 * 60 * 60 * 1000

const AGE_PRESETS = [7, 14, 30, 60, 90] as const

const STEP_TITLE = {
  age: "dialog.prune.title.age",
  scope: "dialog.prune.title.scope",
  preview: "dialog.prune.title.preview",
} as const

type PruneStep = keyof typeof STEP_TITLE

type PruneScope = {
  olderThanDays: number
  currentProject: boolean
  archivedOnly: boolean
}

export type PruneDialogProps = {
  /** The session the dialog opened from; it is never offered for deletion. */
  sessionID?: string
  directory: string
  projectID?: string
}

/**
 * Multi-step /prune flow mirroring the TUI's DialogPrune: age preset → scope toggles → dry-run preview → confirm.
 * The preview refetches whenever its step opens, so it always reflects current server state.
 */
export function DialogPrune(props: PruneDialogProps): JSX.Element {
  const sdk = useServerSDK()
  const dialog = useDialog()
  const language = useLanguage()
  const queryClient = useQueryClient()
  const [step, setStep] = createSignal<PruneStep>("age")
  const [scope, setScope] = createSignal<PruneScope>({ olderThanDays: 30, currentProject: true, archivedOnly: false })
  const [deleted, setDeleted] = createSignal<ExperimentalPruneOutput | undefined>()
  // Bumped on every delete so the preview refetches when returning to the preview step afterwards.
  const [revision, setRevision] = createSignal(0)

  // Like the TUI's scoping: without a stable project id (the global project), scope by directory instead.
  const scopeInput = () => {
    if (!scope().currentProject) return {}

    return props.projectID ? { project: props.projectID } : { directory: props.directory }
  }

  // Belt-and-suspenders next to the server-side active-claim exclusion: never offer the visible session for deletion.
  const excludedSessions = () => (props.sessionID ? [props.sessionID] : [])

  const [preview] = createResource(
    () => (step() === "preview" && !deleted() ? { ...scope(), revision: revision() } : undefined),
    async (current) => {
      if (current === undefined) return deleted()

      return sdk.api.experimental.prune({
        olderThanDays: current.olderThanDays,
        archivedOnly: current.archivedOnly,
        dryRun: true,
        excludeSessionIDs: excludedSessions(),
        ...scopeInput(),
      })
    },
  )

  const runDelete = () => {
    const current = scope()

    void sdk.api.experimental
      .prune({
        olderThanDays: current.olderThanDays,
        archivedOnly: current.archivedOnly,
        dryRun: false,
        excludeSessionIDs: excludedSessions(),
        ...scopeInput(),
      })
      .then((result) => {
        setDeleted(result)
        setRevision((prev) => prev + 1)
        refreshSessionLists(result)
        showToast({
          variant: "success",
          title: language.t("dialog.prune.toast.pruned", { count: result.totalPruned }),
        })
      })
      .catch((cause: unknown) =>
        showToast({
          variant: "error",
          title: formatServerError(cause, language.t, language.t("common.requestFailed")),
        }),
      )
  }

  // Home and inbox caches reload, and the pruned sessions' open tabs close like a manual delete does.
  const refreshSessionLists = (result: ExperimentalPruneOutput) => {
    if (result.dryRun || result.totalPruned === 0) return

    for (const key of ["home-sessions", "inbox-sessions", "inbox-archived-sessions"]) {
      void queryClient.invalidateQueries({ queryKey: [key, sdk.server], exact: true })
    }

    void queryClient.invalidateQueries({ queryKey: ["project-sessions"] })
    notifySessionTabsRemoved({
      server: ServerConnection.key(sdk.server),
      directory: props.directory,
      sessionIDs: result.pruned.map((session) => session.id),
    })
  }

  const ageOptions = () => AGE_PRESETS.map((days) => ({ value: days, label: ageLabel(days) }))
  const matched = () => preview()?.pruned ?? []

  const sessionFooter = (session: ExperimentalPruneOutput["pruned"][number]) =>
    [
      language.t("dialog.prune.age.days", { days: Math.max(0, Math.floor((Date.now() - session.createdAt) / DAY_MS)) }),
      session.archived ? language.t("dialog.prune.archived") : undefined,
    ]
      .filter(Boolean)
      .join(" \u00b7 ")

  return (
    <Dialog size={step() === "preview" ? "large" : "normal"} fit>
      <DialogHeader>
        <DialogTitle>{language.t(STEP_TITLE[step()])}</DialogTitle>
      </DialogHeader>
      <DialogBody class="p-0">
        <Show when={step() === "age"}>
          <div class="flex flex-col gap-3 px-5 pb-5 pt-2">
            <div class="text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
              {language.t("dialog.prune.age.description")}
            </div>
            <Select
              data-action="prune-age-days"
              options={ageOptions()}
              current={ageOptions().find((option) => option.value === scope().olderThanDays) ?? ageOptions()[2]}
              value={(option) => String(option.value)}
              label={(option) => option.label}
              placement="bottom-end"
              gutter={6}
              onSelect={(option) => {
                if (!option) return
                setScope((prev) => ({ ...prev, olderThanDays: option.value }))
                setStep("scope")
              }}
            />
          </div>
        </Show>
        <Show when={step() === "scope"}>
          <div class="flex flex-col gap-3 px-5 pb-5 pt-2">
            <div class="text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
              {language.t("dialog.prune.scope.description", { days: scope().olderThanDays })}
            </div>
            <ToggleRow
              action="prune-current-project"
              title={language.t("dialog.prune.scope.currentProject")}
              description={language.t("dialog.prune.scope.currentProject.description")}
              checked={scope().currentProject}
              onChange={(checked) => setScope((prev) => ({ ...prev, currentProject: checked }))}
            />
            <ToggleRow
              action="prune-archived-only"
              title={language.t("dialog.prune.scope.archivedOnly")}
              description={language.t("dialog.prune.scope.archivedOnly.description")}
              checked={scope().archivedOnly}
              onChange={(checked) => setScope((prev) => ({ ...prev, archivedOnly: checked }))}
            />
            <div class="flex items-center justify-end gap-2 pt-1">
              <Button size="small" variant="ghost" onClick={() => setStep("age")}>
                {language.t("dialog.prune.back")}
              </Button>
              <Button
                size="small"
                variant="submit"
                data-action="prune-preview"
                onClick={() => {
                  setDeleted(undefined)
                  setStep("preview")
                }}
              >
                {language.t("dialog.prune.scope.preview")}
              </Button>
            </div>
          </div>
        </Show>
        <Show when={step() === "preview"}>
          <div class="flex flex-col gap-3 px-5 pb-5 pt-2">
            <Show when={!deleted()}>
              <div class="text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
                {preview.loading
                  ? language.t("dialog.prune.preview.searching")
                  : preview.error
                    ? formatServerError(preview.error, language.t, language.t("common.requestFailed"))
                    : language.t("dialog.prune.preview.matches", { count: matched().length })}
              </div>
              <Show when={!preview.loading && !preview.error && matched().length > 0}>
                <MenuScroll class="max-h-[320px]" viewportClass="flex flex-col gap-1 p-0.5">
                  <For each={matched()}>
                    {(session) => (
                      <div class="flex items-center justify-between gap-3 rounded-lg border border-v2-border-border-base bg-v2-background-bg-layer-01 px-3 py-2">
                        <span
                          class="min-w-0 flex-1 truncate text-[13px] font-medium leading-[var(--line-height-base)] text-v2-text-text-base"
                          dir="auto"
                        >
                          {session.title || language.t("dialog.prune.untitled")}
                        </span>
                        <span class="shrink-0 font-mono text-[11px] leading-[var(--line-height-compact)] text-v2-text-text-muted">
                          {sessionFooter(session)}
                        </span>
                      </div>
                    )}
                  </For>
                </MenuScroll>
              </Show>
              <Show when={!preview.loading && !preview.error && matched().length === 0}>
                <div class="py-6 text-center text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
                  {language.t("dialog.prune.preview.empty")}
                </div>
              </Show>
            </Show>
            <Show when={deleted()}>
              <div class="py-2 text-[13px] leading-[var(--line-height-base)] text-v2-text-text-base">
                {language.t("dialog.prune.result.deleted", { count: deleted()?.totalPruned ?? 0 })}
              </div>
            </Show>
            <div class="flex items-center justify-end gap-2 pt-1">
              <Show when={!deleted()}>
                <Button size="small" variant="ghost" onClick={() => setStep("scope")}>
                  {language.t("dialog.prune.back")}
                </Button>
              </Show>
              <Show
                when={!deleted()}
                fallback={
                  <Button size="small" variant="submit" onClick={() => dialog.close()}>
                    {language.t("dialog.prune.close")}
                  </Button>
                }
              >
                <Button
                  size="small"
                  variant="danger"
                  data-action="prune-delete"
                  disabled={preview.loading || !!preview.error || matched().length === 0}
                  onClick={() => void dialog.show(() => <DialogPruneConfirm count={matched().length} onConfirm={runDelete} />)}
                >
                  {language.t("dialog.prune.confirm.button", { count: matched().length })}
                </Button>
              </Show>
            </div>
          </div>
        </Show>
      </DialogBody>
    </Dialog>
  )

  function ageLabel(days: number) {
    return language.t("dialog.prune.age.olderThan", { days }) + (days === 30 ? ` ${language.t("settings.objectives.defaultBadge")}` : "")
  }
}

function ToggleRow(props: {
  action: string
  title: string
  description: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <div class="flex items-center justify-between gap-3 rounded-lg border border-v2-border-border-base bg-v2-background-bg-layer-01 px-3 py-2.5">
      <div class="flex min-w-0 flex-col gap-0.5">
        <span class="text-[13px] font-medium leading-[var(--line-height-base)] text-v2-text-text-base">
          {props.title}
        </span>
        <span class="text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted">
          {props.description}
        </span>
      </div>
      <div data-action={props.action}>
        <Switch checked={props.checked} onChange={props.onChange} />
      </div>
    </div>
  )
}

/** Second confirmation before deleting, mirroring the TUI's y/n prompt. */
export function DialogPruneConfirm(props: { count: number; onConfirm: () => void }): JSX.Element {
  const dialog = useDialog()
  const layer = useDialogLayer()
  const language = useLanguage()

  const close = () => dialog.close(layer?.id)

  return (
    <Dialog size="normal" fit>
      <DialogHeader hideClose>
        <DialogTitle>{language.t("dialog.prune.confirm.title", { count: props.count })}</DialogTitle>
      </DialogHeader>
      <DialogBody class="p-0">
        <div class="flex flex-col gap-4 px-5 pb-5 pt-2">
          <div class="text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
            {language.t("dialog.prune.confirm.warning")}
          </div>
          <div class="text-[13px] leading-[var(--line-height-base)] text-v2-text-text-muted">
            {language.t("dialog.prune.confirm.protected")}
          </div>
          <div class="flex items-center justify-end gap-2">
            <Button size="small" variant="ghost" autofocus onClick={close}>
              {language.t("common.cancel")}
            </Button>
            <Button
              size="small"
              variant="danger"
              data-action="prune-confirm-delete"
              onClick={() => {
                close()
                props.onConfirm()
              }}
            >
              {language.t("dialog.prune.confirm.delete")}
            </Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}
