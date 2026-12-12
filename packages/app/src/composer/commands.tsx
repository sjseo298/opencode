import { createMemo } from "solid-js"
import { useCommand, type CommandOption } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import { DialogCompactionContextWindow } from "@/providers/models/compaction-context-dialog"
import { createCompactionModelSelection, createRoleModelSelection } from "@/providers/models/role-models"
import { createModelPresets } from "@/providers/models/preset-menu"
import { PRESET_SLOTS, toggleSpeed } from "@/providers/models/presets"
import { useSettings } from "@/settings/model"
import { createMediaQuery } from "@solid-primitives/media"
import { useLocal, type ModelSelection } from "@/providers/models/selection"
import { useDialog } from "@opencode/ui/context/dialog"
import { useSessionLayout } from "@/session/session-layout"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { showToast } from "@/shell/notifications/toast"
import { toaster } from "@opencode/ui/toast"
import { createConfigReloadState, transitionConfigReload, type ConfigReloadEvent } from "@/composer/reload-machine"
import { composerSecrets, secretScopeKey } from "@/secrets/composer-secret-state"
import { createEnvSecretsEnabled } from "@/secrets/enabled"
import { parseSecretCommandName } from "@/secrets/name"

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useComposerCommands = (input: { model?: ModelSelection } = {}) => {
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const workspace = useWorkspaceLocation()
  const { params } = useSessionLayout()
  const data = useData()
  const sdk = useServerSDK()

  const envSecrets = createEnvSecretsEnabled(
    () => data,
    () => workspace().directory,
  )

  const model = input.model ?? local.model
  const modelCommand = withCategory(language.t("command.category.model"))
  const agentCommand = withCategory(language.t("command.category.agent"))
  const providerCommand = withCategory(language.t("command.category.provider"))
  const viewCommand = withCategory(language.t("command.category.view"))
  const serverCommand = withCategory(language.t("command.category.server"))
  const sessionCommand = withCategory(language.t("command.category.session"))

  // Mirrors the TUI's `/connect`, which the Console's setup steps tell people to run.
  const connectProvider = async () => {
    const { DialogConnectProvider } = await import("@/providers/connect/dialog")
    // Like the TUI, the model chosen after connecting applies to this composer.
    void dialog.show(() => <DialogConnectProvider directory={workspace().directory} selection={model} />)
  }

  const openAlibabaUsage = async () => {
    const { DialogAlibabaUsage } = await import("@/providers/alibaba/usage-dialog")
    void dialog.show(() => <DialogAlibabaUsage directory={workspace().directory} sessionID={params.id} />)
  }

  const openAlibabaDiscounts = async () => {
    const { DialogAlibabaDiscounts } = await import("@/providers/alibaba/discounts-dialog")
    void dialog.show(() => <DialogAlibabaDiscounts directory={workspace().directory} sessionID={params.id} />)
  }

  // /prune works across sessions, so it registers with the composer (available on Home drafts too), not only
  // while a session tab is mounted. The visible draft's or session's id is excluded from deletion.
  const openPrune = async () => {
    const { DialogPrune } = await import("@/session/commands/prune-dialog")
    const current = workspace().current
    // Without a stable project id (the global project), scope by directory like the TUI does.
    const projectID = current?.project.id && current.project.id !== "global" ? current.project.id : undefined

    void dialog.show(() => (
      <DialogPrune sessionID={params.id} directory={workspace().directory} projectID={projectID} />
    ))
  }

  const openSubscriptions = async () => {
    const { DialogSubscriptions } = await import("@/providers/subscriptions/subscriptions-dialog")
    void dialog.show(() => <DialogSubscriptions directory={workspace().directory} sessionID={params.id} />)
  }

  const openAntigravity = async () => {
    const { DialogAntigravity } = await import("@/providers/antigravity/dialog")
    void dialog.show(() => <DialogAntigravity directory={workspace().directory} />)
  }

  const openSecretBar = (_source?: string, rawInput?: string) => {
    const initialName = rawInput ? parseSecretCommandName(rawInput) : ""
    composerSecrets.open(secretScopeKey(params.id, workspace().directory), { mode: "add", name: initialName })
  }

  // Mirrors the TUI's `/reload`. The server rebuilds every loaded location and announces the changed agents,
  // commands, models and skills, so the data layer refreshes them without restarting the app.
  // The result still reports after this composer unmounts: toasts are app-wide.
  let reloadState = createConfigReloadState()
  let reloadToast: number | undefined

  const reloadConfig = (event: ConfigReloadEvent) => {
    const next = transitionConfigReload(reloadState, event)
    reloadState = next.state
    next.effects.forEach((effect) => {
      if (effect.type === "reload.run")
        return void sdk.api.location.reload().then(
          () => reloadConfig({ type: "reload.succeeded", attempt: effect.attempt }),
          (cause: unknown) => reloadConfig({ type: "reload.failed", attempt: effect.attempt, cause }),
        )

      if (effect.type === "toast.pending.show")
        return void (reloadToast = showToast({
          variant: "loading",
          title: language.t("command.config.reload.pending"),
          persistent: true,
        }))

      if (effect.type === "toast.pending.dismiss") {
        if (reloadToast !== undefined) toaster.dismiss(reloadToast)
        reloadToast = undefined

        return
      }

      if (effect.type === "toast.succeeded")
        return void showToast({ variant: "success", title: language.t("command.config.reload.done") })

      showToast({
        variant: "error",
        title: language.t("command.config.reload.failed"),
        description: formatServerError(effect.cause, language.t),
      })
    })
  }

  const settings = useSettings()
  const mobile = createMediaQuery("(max-width: 767px)")
  // The preset menu (Settings › Experimental) stands in for the model dialog on wider screens.
  const presetMenu = () => settings.general.modelPresets() !== "off" && !mobile()

  // Read only while the menu is on, so the experiment costs nothing when it is off.
  const presets = createMemo(() => (presetMenu() ? createModelPresets({ model }) : undefined))

  const bothModel = createRoleModelSelection({
    role: "both",
    base: model,
    sessionID: () => params.id,
  })

  const executionModel = createRoleModelSelection({
    role: "execution",
    base: model,
    sessionID: () => params.id,
  })

  const planModel = createRoleModelSelection({
    role: "plan",
    base: model,
    sessionID: () => params.id,
  })

  const compactionModel = createCompactionModelSelection({
    base: model,
    sessionID: () => params.id,
    onPickModel: (picked) => {
      void dialog.show(() => (
        <DialogCompactionContextWindow
          modelLabel={picked.label}
          initialTokens={picked.suggestedContextWindow}
          onConfirm={(tokens) => {
            compactionModel.setWithContext({ providerID: picked.providerID, modelID: picked.modelID }, tokens)
          }}
        />
      ))
    },
  })

  const chooseBothModels = () => {
    void dialog.show(() => <DialogSelectModel model={bothModel} title={language.t("command.model.both")} />)
  }

  const chooseModel = () => {
    void dialog.show(() => <DialogSelectModel model={executionModel} title={language.t("command.model.choose")} />)
  }

  const choosePlanModel = () => {
    void dialog.show(() => <DialogSelectModel model={planModel} title={language.t("command.model.plan")} />)
  }

  const chooseCompactionModel = () => {
    void dialog.show(() => (
      <DialogSelectModel model={compactionModel} title={language.t("command.model.compaction")} keepOpenOnSelect />
    ))
  }

  const chooseVariant = async () => {
    if (model.variant.list().length === 0) {
      showToast({
        title: language.t("dialog.variant.empty"),
      })

      return
    }

    const { DialogSelectVariant } = await import("@/session/commands/session-control-dialogs")
    void dialog.show(() => <DialogSelectVariant model={model} />)
  }

  const viewUsage = async () => {
    const { DialogUsage } = await import("@/usage/dialog")
    const current = model.current()

    // Console refuses with 402 only when the workspace can't pay, which the dialog explains.
    const last = params.id
      ? data.session.message.list(params.id)?.findLast((message) => message.type === "assistant")
      : undefined

    void dialog.show(() => (
      <DialogUsage
        location={workspace().ref}
        model={current && { providerID: current.provider.id, modelID: current.id, name: current.name }}
        credits={last?.type === "assistant" && last.error?.status === 402}
        onSwitchModel={chooseModel}
      />
    ))
  }

  command.register("composer", () => [
    modelCommand({
      id: "model.both",
      title: language.t("command.model.both"),
      description: language.t("command.model.both.description"),
      slash: "model",
      onSelect: chooseBothModels,
    }),
    modelCommand({
      id: "model.choose",
      title: language.t("command.model.choose"),
      description: language.t("command.model.choose.description"),
      keybind: "mod+'",
      slash: "modelsExecution",
      onSelect: chooseModel,
    }),
    modelCommand({
      id: "model.plan",
      title: language.t("command.model.plan"),
      description: language.t("command.model.plan.description"),
      slash: "modelPlan",
      onSelect: choosePlanModel,
    }),
    modelCommand({
      id: "model.compaction",
      title: language.t("command.model.compaction"),
      description: language.t("command.model.compaction.description"),
      slash: "modelCompaction",
      onSelect: chooseCompactionModel,
    }),
    modelCommand({
      id: "model.variant.cycle",
      title: language.t("command.model.variant.cycle"),
      description: language.t("command.model.variant.cycle.description"),
      keybind: "shift+mod+d",
      onSelect: () => model.variant.cycle(),
    }),
    modelCommand({
      id: "model.variant.choose",
      title: language.t("command.model.variant.choose"),
      description: language.t("command.model.variant.choose.description"),
      slash: "variants",
      slashAliases: ["thinking", "effort"],
      keywords: "variants thinking effort",
      onSelect: () => void chooseVariant(),
    }),
    // Each saved preset switches from the keyboard without opening the menu.
    ...(presets()
      ?.valid()
      .slice(0, PRESET_SLOTS)
      .map((_, index) =>
        modelCommand({
          id: `model.preset.${index + 1}`,
          title: language.t("model.presets.switch", { number: index + 1 }),
          description: language.t("model.presets.switch.description", { number: index + 1 }),
          keybind: `alt+${index + 1}`,
          onSelect: () => presets()?.switchTo(index + 1),
        }),
      ) ?? []),
    // With the preset menu on, /fast turns the fast speed on or off, as ⌥F does in the menu: from any other speed it
    // goes back to standard.
    ...(presetMenu() && model.speed?.list().some((speed) => speed.faster)
      ? [
          modelCommand({
            id: "model.speed.fast",
            title: language.t("command.model.speed.fast"),
            description: language.t("command.model.speed.fast.description"),
            slash: "fast",
            onSelect: () => {
              const speed = model.speed

              if (speed) speed.set(speed.current() ? undefined : toggleSpeed(speed.list()))
            },
          }),
        ]
      : []),
    // Only for a model that has other speeds, so nothing about speeds shows for the rest.
    ...(model.speed?.list().length
      ? [
          modelCommand({
            id: "model.speed.cycle",
            title: language.t("command.model.speed.cycle"),
            description: language.t("command.model.speed.cycle.description"),
            slash: "speed",
            onSelect: () => model.speed?.cycle(),
          }),
        ]
      : []),
    viewCommand({
      id: "usage.view",
      title: language.t("command.usage.view"),
      description: language.t("command.usage.view.description"),
      slash: "usage",
      onSelect: () => void viewUsage(),
    }),
    providerCommand({
      id: "provider.connect",
      title: language.t("command.provider.connect"),
      description: language.t("command.provider.connect.description"),
      slash: "connect",
      onSelect: connectProvider,
    }),
    providerCommand({
      id: "antigravity.accounts",
      title: language.t("command.antigravity.accounts"),
      description: language.t("command.antigravity.accounts.description"),
      keywords: "ag antigravity google accounts quotas",
      slash: "antigravity",
      slashAliases: ["ag"],
      onSelect: () => void openAntigravity(),
    }),
    providerCommand({
      id: "alibaba.usage",
      title: language.t("command.alibaba.usage"),
      description: language.t("command.alibaba.usage.description"),
      keywords: "alibaba token plan quota usage",
      slash: "alibabaUsage",
      onSelect: () => void openAlibabaUsage(),
    }),
    providerCommand({
      id: "alibaba.discounts",
      title: language.t("command.alibaba.discounts"),
      description: language.t("command.alibaba.discounts.description"),
      keywords: "alibaba token plan discounts models night cheap",
      slash: "alibabaDiscounts",
      onSelect: () => void openAlibabaDiscounts(),
    }),
    providerCommand({
      id: "subscriptions.view",
      title: language.t("command.subscriptions"),
      description: language.t("command.subscriptions.description"),
      keywords: "subscriptions alibaba antigravity agy quota token plan",
      slash: "subscriptions",
      onSelect: () => void openSubscriptions(),
    }),
    sessionCommand({
      id: "session.prune",
      title: language.t("command.session.prune"),
      description: language.t("command.session.prune.description"),
      keywords: "prune delete old sessions retention cleanup",
      slash: "prune",
      onSelect: () => void openPrune(),
    }),
    providerCommand({
      id: "secret.set",
      title: language.t("command.secret.set"),
      description: language.t("command.secret.set.description"),
      slash: "secret",
      slashArguments: true,
      disabled: !envSecrets(),
      hidden: !envSecrets(),
      onSelect: (source, input) => openSecretBar(source, input),
    }),
    serverCommand({
      id: "config.reload",
      title: language.t("command.config.reload"),
      description: language.t("command.config.reload.description"),
      slash: "reload",
      onSelect: () => reloadConfig({ type: "reload.requested" }),
    }),
    agentCommand({
      id: "agent.cycle",
      title: language.t("command.agent.cycle"),
      description: language.t("command.agent.cycle.description"),
      keybind: "mod+.",
      slash: "agent",
      slashAliases: ["agents"],
      disabled: !local.agent.visible(),
      onSelect: () => local.agent.move(1),
    }),
    agentCommand({
      id: "agent.cycle.reverse",
      title: language.t("command.agent.cycle.reverse"),
      description: language.t("command.agent.cycle.reverse.description"),
      keybind: "shift+mod+.",
      disabled: !local.agent.visible(),
      onSelect: () => local.agent.move(-1),
    }),
  ])
}
