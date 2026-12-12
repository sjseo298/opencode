import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack, type JSX } from "solid-js"
import { useParams } from "@solidjs/router"
import { Popover } from "@kobalte/core/popover"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { isObjectivesExecutionPhase } from "@opencode/schema/objectives"
import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { Keybind } from "@opencode/ui/keybind"
import { Slash } from "@opencode/ui/slash"
import { Tooltip } from "@opencode/ui/tooltip"
import { ComposerEditor } from "./editor/editor"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import {
  DialogCompactionContextWindow,
  formatContextWindowShort,
} from "@/providers/models/compaction-context-dialog"
import { createCompactionModelSelection, createRoleModelSelection } from "@/providers/models/role-models"
import { DialogSelectModelUnpaid } from "@/providers/models/unpaid"
import { formatKeybind, useCommand } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { useData } from "@/runtime/server/current"
import { useUsageFormat } from "@/usage/format"
import type { ModelBadge } from "@/usage/limits"
import { composerSecrets, secretScopeKey } from "@/secrets/composer-secret-state"
import { InlineSecretBar } from "@/secrets/inline-secret-bar"
import { useSessionLayout } from "@/session/session-layout"
import { createEnvSecretsEnabled } from "@/secrets/enabled"
import { useWorkspaceLocation } from "@/workspaces/location"
import type { ComposerModel } from "./model"
import type { ComposerModelLabel } from "./model-label"
import {
  createModelChipState,
  selectModelChipPending,
  transitionModelChip,
  type ModelChipEvent,
} from "./model-chip-machine"

export function Composer(props: {
  class?: string
  model: ComposerModel
  borderUnderlay?: boolean
  readOnly?: boolean
  suggestionBoundary?: () => HTMLElement | undefined
  footer?: JSX.Element
}) {
  const dialog = useDialog()
  const command = useCommand()
  const language = useLanguage()
  const params = useParams()
  const data = useData()
  const workspace = useWorkspaceLocation()

  const envSecrets = createEnvSecretsEnabled(
    () => data,
    () => workspace().directory,
  )

  const layout = useSessionLayout()
  const secretScope = () => secretScopeKey(layout.params.id, workspace().directory)

  const bothSelection = createRoleModelSelection({
    role: "both",
    base: props.model.model.selection,
    sessionID: () => params.id,
  })

  const planSelection = createRoleModelSelection({
    role: "plan",
    base: props.model.model.selection,
    sessionID: () => params.id,
  })

  const executionSelection = createRoleModelSelection({
    role: "execution",
    base: props.model.model.selection,
    sessionID: () => params.id,
  })

  const compactionSelection = createCompactionModelSelection({
    base: props.model.model.selection,
    sessionID: () => params.id,
    onPickModel: (picked) => {
      void dialog.show(
        () => (
          <DialogCompactionContextWindow
            modelLabel={picked.label}
            initialTokens={picked.suggestedContextWindow}
            onConfirm={(tokens) => {
              compactionSelection.setWithContext(
                { providerID: picked.providerID, modelID: picked.modelID },
                tokens,
              )
            }}
          />
        ),
        props.model.restoreFocus,
      )
    },
  })

  const inExecutionPhase = createMemo(() => {
    const sid = params.id

    if (!sid) return false

    return isObjectivesExecutionPhase(data.session.get(sid)?.metadata)
  })

  const isCompacting = createMemo(() => {
    const sid = params.id

    if (!sid) return false

    const latest = data.session.message.list(sid).findLast((msg) => msg.type === "compaction")

    return Boolean(latest && latest.type === "compaction" && latest.status === "running")
  })

  const activeRole = createMemo<"plan" | "exec" | "compaction">(() => {
    if (isCompacting()) return "compaction"

    if (inExecutionPhase()) return "exec"

    return "plan"
  })

  const modelName = () => {
    const preview = props.model.model.preview

    if (preview) return preview.model
    const model = executionSelection.standard?.() ?? executionSelection.current()

    if (model) return model.name
    const key = executionSelection.key()

    if (key) return language.t("dialog.model.unavailable", { model: key.modelID })

    return language.t("dialog.model.select.title")
  }

  const execModelLabel = (): ComposerModelLabel => {
    const preview = props.model.model.preview
    const current = executionSelection.standard?.() ?? executionSelection.current()

    if (current) {
      return { provider: current.provider.name, model: current.name }
    }

    const label = preview ? preview.label : props.model.model.label

    if (label) return label

    return { provider: preview ? preview.provider : props.model.model.providerName, model: modelName() }
  }

  const planModelLabel = (): ComposerModelLabel => {
    const current = planSelection.standard?.() ?? planSelection.current()

    if (current) {
      return { provider: current.provider.name, model: current.name }
    }

    return execModelLabel()
  }

  const compactionModelLabel = (): ComposerModelLabel => {
    if (compactionSelection.isAuto()) {
      return { provider: "", model: language.t("composer.model.compactionAuto") }
    }

    const current = compactionSelection.current()

    if (current) {
      return { provider: current.provider.name, model: current.name }
    }

    const raw = compactionSelection.raw()

    return { provider: "", model: raw || language.t("composer.model.compactionAuto") }
  }

  const activeRolePrefix = () => {
    const role = activeRole()

    if (role === "compaction") return language.t("composer.model.compactionPrefix")

    if (role === "exec") return language.t("composer.model.execPrefix")

    return language.t("composer.model.planPrefix")
  }

  const activeModelLabel = () => {
    const role = activeRole()

    if (role === "compaction") return compactionModelLabel()

    if (role === "exec") return execModelLabel()

    return planModelLabel()
  }

  const activeVariant = () => {
    const role = activeRole()

    if (role === "compaction") return compactionSelection.variant.current()

    if (role === "exec") return executionSelection.variant.current()

    return planSelection.variant.current()
  }

  return (
    <div class="flex flex-col gap-3">
      <ComposerEditor
        controller={props.model}
        borderUnderlay={props.borderUnderlay}
        readOnly={props.readOnly}
        class={props.class}
        modelControlsVisible={!props.model.model.loading || !!props.model.model.preview}
        hideVariantControl
        attachKeybind={command.keybindParts("file.attach")}
        attachShortcut={command.keybind("file.attach")}
        alternateKeybind={[formatKeybind("mod", language.t), "↵"]}
        queueFirstKeybind={[formatKeybind("alt", language.t), "↵"]}
        queueFirstLabel={language.t("session.queue.first")}
        exitShellKeybind={[formatKeybind("esc", language.t)]}
        suggestionBoundary={props.suggestionBoundary}
        footer={props.footer}
        secrets={envSecrets() ? composerSecrets.attached(secretScope()) : undefined}
        secretLabel={language.t("settings.secrets.action.add")}
        onAddSecret={envSecrets() ? () => composerSecrets.open(secretScope()) : undefined}
        onSecretClick={(secret) =>
          composerSecrets.open(secretScope(), {
            mode: "rotate",
            name: secret.name,
            scope: secret.scope,
            projectID: secret.projectID,
          })
        }
        onSecretRemove={(name) => composerSecrets.detach(secretScope(), name)}
        secretEditor={
          // Only while a draft is open: the editor wraps whatever it gets in padding, so an empty element would still show.
          envSecrets() && composerSecrets.draft(secretScope()) ? (
            <Show when={composerSecrets.draft(secretScope())} keyed>
              {(draft) => (
                <InlineSecretBar
                  mode={draft.mode}
                  initialName={draft.name}
                  initialScope={draft.scope}
                  projectID={draft.mode === "rotate" ? draft.projectID : workspace().current?.project.id}
                  onSaved={(saved) => {
                    composerSecrets.attach(secretScope(), saved)
                    composerSecrets.close(secretScope())
                    props.model.restoreFocus()
                  }}
                  onCancel={() => {
                    composerSecrets.close(secretScope())
                    props.model.restoreFocus()
                  }}
                />
              )}
            </Show>
          ) : undefined
        }
        modelControl={
          <ComposerRoleModelsControl
            loading={props.model.model.loading}
            preview={!!props.model.model.preview}
            paid={props.model.model.paid}
            activeRole={activeRole()}
            activePrefix={activeRolePrefix()}
            activeLabel={activeModelLabel()}
            activeVariant={activeVariant()}
            planSelection={planSelection}
            planLabel={planModelLabel()}
            executionSelection={executionSelection}
            executionLabel={execModelLabel()}
            bothSelection={bothSelection}
            compactionSelection={compactionSelection}
            compactionLabel={compactionModelLabel()}
            canCompact={Boolean(params.id)}
            onCompact={() => command.trigger("session.compact")}
            badge={(props.model.model.preview ?? props.model.model).badge}
            keybind={command.keybindParts("model.choose")}
            onClose={props.model.restoreFocus}
            onUnpaidClick={() => dialog.show(() => <DialogSelectModelUnpaid model={props.model.model.selection} />)}
          />
        }
      />
    </div>
  )
}

function ComposerRoleModelsControl(props: {
  loading: boolean
  preview: boolean
  paid: boolean
  activeRole: "plan" | "exec" | "compaction"
  activePrefix: string
  activeLabel: ComposerModelLabel
  activeVariant?: string
  planSelection: ComposerModel["model"]["selection"]
  planLabel: ComposerModelLabel
  executionSelection: ComposerModel["model"]["selection"]
  executionLabel: ComposerModelLabel
  bothSelection: ComposerModel["model"]["selection"]
  compactionSelection: ReturnType<typeof createCompactionModelSelection>
  compactionLabel: ComposerModelLabel
  canCompact: boolean
  onCompact: () => void
  badge?: ModelBadge
  keybind: string[]
  onClose: () => void
  onUnpaidClick: () => void
}) {
  const shouldAnimate = createMemo<boolean>((previous) => previous ?? (props.loading && !props.preview))
  const mobile = createMediaQuery("(max-width: 767px)")
  const dialog = useDialog()
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)
  const format = useUsageFormat()

  const badge = () => {
    const value = props.badge

    if (!value) return

    if (value.kind === "free") return { label: language.t("model.tag.free"), danger: false }

    return {
      label: language.t("usage.budget.left", { amount: format.money(value.left, "auto") }),
      danger: value.danger,
    }
  }

  const [chip, setChip] = createSignal(createModelChipState())
  const pending = createMemo(() => selectModelChipPending(chip()))
  let timer: ReturnType<typeof setTimeout> | undefined
  let trigger: HTMLButtonElement | undefined

  const openMenu = () => {
    if (!props.paid) return props.onUnpaidClick()
    setOpen((prev) => !prev)
  }

  const dispatch = (event: ModelChipEvent) => {
    const next = transitionModelChip(chip(), event)
    setChip(next.state)
    next.effects.forEach((effect) => {
      if (effect.type === "open") return openMenu()
      clearTimeout(timer)

      if (effect.type === "timer.start")
        timer = setTimeout(() => dispatch({ type: "timed-out", attempt: effect.attempt }), effect.delayMs)
    })
  }

  createEffect(() => {
    if (!props.loading) untrack(() => dispatch({ type: "loaded", mobile: mobile(), dialogOpen: !!dialog.active }))
  })

  createEffect(() => {
    if (dialog.active) {
      setOpen(false)
      untrack(() => dispatch({ type: "cancelled" }))
    }
  })

  createEffect(() => {
    if (!pending()) return
    const cancel = () => dispatch({ type: "cancelled" })
    makeEventListener(
      document,
      "pointerdown",
      (event) => {
        if (!(event.target instanceof Node && trigger?.contains(event.target))) cancel()
      },
      { capture: true },
    )
    makeEventListener(document, "keydown", cancel, { capture: true })
    makeEventListener(window, "blur", cancel)
  })

  onCleanup(() => dispatch({ type: "disposed" }))

  const openRoleDialog = (model: ComposerModel["model"]["selection"], title: string, keepOpenOnSelect = false) => {
    setOpen(false)
    void dialog.show(
      () => <DialogSelectModel model={model} title={title} keepOpenOnSelect={keepOpenOnSelect} />,
      props.onClose,
    )
  }

  return (
    <Show when={!props.loading || props.preview}>
      <Popover open={open()} onOpenChange={setOpen} placement="top-start" gutter={8}>
        <Tooltip
          inactive={mobile() || open()}
          placement="top"
          value={
            <>
              {language.t("composer.model.rolesTooltip")}
              <Keybind keys={props.keybind} variant="neutral" />
            </>
          }
        >
          <Popover.Trigger
            as={Button}
            ref={trigger}
            data-action="composer-model"
            data-control-type="popover"
            variant="ghost-muted"
            size="normal"
            class="min-w-0 max-w-[70cqw] justify-start ![font-weight:440]"
            classList={{ "animate-in fade-in": shouldAnimate() }}
            style={{ height: "28px" }}
            aria-busy={pending() || undefined}
            onMouseDown={(event: MouseEvent) => event.preventDefault()}
            onClick={(event: MouseEvent) => {
              if (!props.loading) {
                if (!props.paid) {
                  event.preventDefault()
                  props.onUnpaidClick()
                }

                return
              }

              event.preventDefault()
              dispatch({
                type: "clicked",
                detail: event.detail,
                loading: props.loading,
                mobile: mobile(),
                dialogOpen: !!dialog.active,
              })
            }}
          >
            <span class="flex min-w-0 items-center whitespace-nowrap leading-4">
              <span
                data-slot="composer-active-role"
                data-role={props.activeRole}
                class="mr-1.5 inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-none"
                classList={{
                  "border-v2-border-border-strong bg-v2-background-bg-layer-02 text-v2-text-text-strong":
                    props.activeRole === "plan",
                  "border-v2-state-border-success bg-v2-state-bg-success text-v2-state-fg-success":
                    props.activeRole === "exec",
                  "border-v2-state-border-warning bg-v2-state-bg-warning text-v2-state-fg-warning":
                    props.activeRole === "compaction",
                }}
              >
                <span
                  class="size-1.5 shrink-0 rounded-full"
                  classList={{
                    "bg-v2-text-text-strong": props.activeRole === "plan",
                    "bg-v2-state-fg-success": props.activeRole === "exec",
                    "bg-v2-state-fg-warning animate-pulse": props.activeRole === "compaction",
                  }}
                />
                {props.activePrefix}
              </span>
              <Show when={props.activeLabel.provider}>
                {(name) => (
                  <>
                    <bdi class="min-w-0 shrink-[2] truncate text-v2-text-text-faint">{name()}</bdi>
                    <Slash />
                    <span class="sr-only">{" / "}</span>
                  </>
                )}
              </Show>
              <bdi class="min-w-0 truncate">{props.activeLabel.model}</bdi>
              <Show when={props.activeVariant}>
                {(variant) => <span class="ml-1 shrink-0 text-v2-text-text-faint">{`(${variant()})`}</span>}
              </Show>
            </span>
            <Show when={badge()}>
              {(item) => (
                <Badge class="shrink-0" variant={item().danger ? "danger" : "neutral"}>
                  {item().label}
                </Badge>
              )}
            </Show>
            <span class="-ml-0.5 -mr-1 flex shrink-0">
              <Icon name="chevron-down" />
            </span>
          </Popover.Trigger>
        </Tooltip>
        <Popover.Portal>
          <Popover.Content
            data-slot="composer-role-models-panel"
            class="z-50 w-[356px] max-w-[calc(100vw-24px)] overflow-hidden rounded-lg border border-v2-border-border-muted bg-v2-background-bg-layer-01 shadow-[var(--v2-elevation-floating)] focus:outline-none"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              props.onClose()
            }}
          >
            <div class="flex items-center justify-between gap-2 border-b border-v2-border-border-muted px-3 py-2">
              <span class="text-12-medium text-v2-text-text-faint">{language.t("composer.model.rolesTitle")}</span>
              <button
                type="button"
                data-action="composer-model-set-both"
                class="rounded px-1.5 py-0.5 text-11-medium text-v2-text-text-muted transition-colors hover:bg-v2-background-bg-layer-02 hover:text-v2-text-text-strong"
                onClick={() => openRoleDialog(props.bothSelection, language.t("command.model.both"))}
              >
                {language.t("composer.model.setBoth")}
              </button>
            </div>
            <div class="flex flex-col divide-y divide-v2-border-border-muted">
              <RoleModelRow
                role="plan"
                roleLabel={language.t("composer.model.planPrefix")}
                badge={props.activeRole === "plan" ? language.t("composer.model.roleActive") : undefined}
                active={props.activeRole === "plan"}
                label={props.planLabel}
                variants={props.planSelection.variant.list()}
                currentVariant={props.planSelection.variant.current()}
                onSelectVariant={(variant) => props.planSelection.variant.set(variant)}
                onChange={() => openRoleDialog(props.planSelection, language.t("command.model.plan"))}
              />
              <RoleModelRow
                role="exec"
                roleLabel={language.t("composer.model.execPrefix")}
                badge={props.activeRole === "exec" ? language.t("composer.model.roleActive") : undefined}
                active={props.activeRole === "exec"}
                label={props.executionLabel}
                variants={props.executionSelection.variant.list()}
                currentVariant={props.executionSelection.variant.current()}
                onSelectVariant={(variant) => props.executionSelection.variant.set(variant)}
                onChange={() => openRoleDialog(props.executionSelection, language.t("command.model.choose"))}
              />
              <RoleModelRow
                role="compaction"
                roleLabel={language.t("composer.model.compactionPrefix")}
                badge={(() => {
                  if (props.activeRole === "compaction") return language.t("composer.model.roleActive")

                  const scope = props.compactionSelection.isSessionOverride()
                    ? language.t("composer.model.roleSession")
                    : language.t("composer.model.roleGlobal")

                  return props.compactionSelection.isAuto()
                    ? scope
                    : `${formatContextWindowShort(props.compactionSelection.contextWindow())} ctx · ${scope}`
                })()}
                active={props.activeRole === "compaction"}
                label={props.compactionLabel}
                variants={[]}
                extraActions={[
                  ...(props.canCompact
                    ? [
                        {
                          label: language.t("composer.model.compactNow"),
                          onClick: () => {
                            setOpen(false)
                            props.onCompact()
                          },
                        },
                      ]
                    : []),
                  ...(!props.compactionSelection.isAuto()
                    ? [
                        {
                          label: language.t("composer.model.useAuto"),
                          onClick: () => props.compactionSelection.resetToAuto(),
                        },
                      ]
                    : []),
                ]}
                onChange={() => openRoleDialog(props.compactionSelection, language.t("command.model.compaction"), true)}
              />
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover>
    </Show>
  )
}

function RoleModelRow(props: {
  role: "plan" | "exec" | "compaction"
  roleLabel: string
  badge?: string
  active: boolean
  label: ComposerModelLabel
  variants: string[]
  currentVariant?: string
  onSelectVariant?: (variant: string | undefined) => void
  extraActions?: ReadonlyArray<{ label: string; onClick: () => void }>
  onChange: () => void
}) {
  const language = useLanguage()

  return (
    <div
      data-slot="composer-role-row"
      data-role={props.role}
      data-active={props.active ? "true" : undefined}
      class="flex flex-col gap-1.5 border-l-2 px-3 py-2.5 transition-colors"
      classList={{
        "border-l-transparent": !props.active,
        "border-l-v2-text-text-strong bg-v2-background-bg-layer-02": props.active && props.role === "plan",
        "border-l-v2-state-fg-success bg-v2-state-bg-success": props.active && props.role === "exec",
        "border-l-v2-state-fg-warning bg-v2-state-bg-warning": props.active && props.role === "compaction",
      }}
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1.5">
          <span
            class="size-2 shrink-0 rounded-full"
            classList={{
              "bg-v2-border-border-strong": !props.active,
              "bg-v2-text-text-strong": props.active && props.role === "plan",
              "bg-v2-state-fg-success": props.active && props.role === "exec",
              "bg-v2-state-fg-warning animate-pulse": props.active && props.role === "compaction",
            }}
          />
          <span
            class="text-12-medium"
            classList={{
              "text-v2-text-text-strong": !props.active || props.role === "plan",
              "text-v2-state-fg-success": props.active && props.role === "exec",
              "text-v2-state-fg-warning": props.active && props.role === "compaction",
            }}
          >
            {props.roleLabel}
          </span>
          <Show when={props.badge}>
            {(badge) => (
              <Badge class="shrink-0 text-[10px]" variant={props.active ? "accent" : "subtle"}>
                {badge()}
              </Badge>
            )}
          </Show>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <For each={props.extraActions ?? []}>
            {(action) => (
              <Button
                type="button"
                variant="ghost-faint"
                size="small"
                class="h-6 px-1.5 text-11-medium"
                onClick={action.onClick}
              >
                {action.label}
              </Button>
            )}
          </For>
          <Button
            type="button"
            variant="ghost-muted"
            size="small"
            class="h-6 px-2 text-11-medium"
            onClick={props.onChange}
          >
            {language.t("composer.model.change")}
          </Button>
        </div>
      </div>

      <button
        type="button"
        class="flex min-w-0 items-center text-left text-13-regular text-v2-text-text-base hover:text-v2-text-text-strong focus:outline-none"
        onClick={props.onChange}
      >
        <Show when={props.label.provider}>
          {(provider) => (
            <>
              <span class="shrink-0 text-v2-text-text-faint">{provider()}</span>
              <span class="mx-1 shrink-0 text-v2-text-text-faint">/</span>
            </>
          )}
        </Show>
        <span class="min-w-0 break-all">{props.label.model}</span>
      </button>

      <Show when={props.variants.length > 0 && props.onSelectVariant}>
        <div class="flex flex-wrap items-center gap-1 pt-0.5">
          <span class="mr-0.5 text-[11px] text-v2-text-text-faint">{`${language.t("composer.model.thinking")}:`}</span>
          <For each={["default", ...props.variants.filter((v) => v !== "default")]}>
            {(variant) => {
              const selected = () => (props.currentVariant ?? "default") === variant

              return (
                <button
                  type="button"
                  class="rounded px-1.5 py-0.5 text-[11px] leading-tight transition-colors"
                  classList={{
                    "bg-v2-background-bg-layer-03 font-medium text-v2-text-text-strong": selected(),
                    "text-v2-text-text-faint hover:bg-v2-background-bg-layer-02 hover:text-v2-text-text-base":
                      !selected(),
                  }}
                  onClick={() => props.onSelectVariant?.(variant === "default" ? undefined : variant)}
                >
                  {variant}
                </button>
              )
            }}
          </For>
        </div>
      </Show>
    </div>
  )
}
