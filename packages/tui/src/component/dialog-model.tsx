import type { ModelInfo } from "@opencode/client"
import { useRenderer } from "@opentui/solid"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { useLocal } from "../context/local"
import { DialogSelect } from "../ui/dialog-select"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogIntegration } from "./dialog-integration"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"
import { useData } from "../context/data"
import { modelPreferenceKey } from "../model-preference"
import { useLocation } from "../context/location"
import { useNewDesigns } from "../config"
import { useRoute } from "../context/route"
import { useClient } from "../context/client"
import { useToast } from "../ui/toast"
import { isObjectivesExecutionPhase, readSessionRoleModels } from "@opencode/schema/objectives"
import { DialogFreeModels } from "./dialog-model-free"
import { FavoriteMarker, isFreeModel, prioritizeFavorites, sortModelOptions } from "./model-options"
import { Spinner } from "./spinner"

export type ModelDialogMode = "execution" | "plan" | "both"

const signInDefaults = new Map([["google-ai-plan", { modelID: "gemini-4-hydrogen", variant: "high" }]])

/** After a sign-in: selects the provider's recommended model, or lists the models the integration just connected. */
export function openAfterSignIn(
  local: ReturnType<typeof useLocal>,
  dialog: ReturnType<typeof useDialog>,
  integrationID?: string,
  mode?: ModelDialogMode,
) {
  const preset = integrationID ? signInDefaults.get(integrationID) : undefined
  const model = integrationID && preset ? { providerID: integrationID, modelID: preset.modelID } : undefined
  if (mode === "plan" || !preset || !model || !local.model.available(model)) {
    dialog.replace(() => <DialogModel integrationID={integrationID} mode={mode} />)
    return
  }
  local.model.set(model, { recent: true })
  if (local.model.variant.list().includes(preset.variant)) local.model.variant.set(preset.variant)
  dialog.clear()
}

export function DialogModel(props: { integrationID?: string; mode?: ModelDialogMode }) {
  const local = useLocal()
  const dialog = useDialog()
  const newDesigns = useNewDesigns()
  const connected = useConnected()
  const route = useRoute()
  const data = useData()
  const client = useClient()
  const toast = useToast()
  const mode = () => props.mode ?? "execution"

  function select(providerID: string, modelID: string) {
    if (mode() === "both") {
      local.model.plan.set({ providerID, modelID }, { recent: true })
      local.model.execution.set({ providerID, modelID }, { recent: true })
      local.model.set({ providerID, modelID }, { recent: true })
      const sharedVariant = local.model.execution.variant.current() ?? local.model.plan.variant.current()
      if (route.data.type === "session") {
        const sessionID = route.data.sessionID
        const session = data.session.get(sessionID)
        const nextRef = { providerID, id: modelID, ...(sharedVariant ? { variant: sharedVariant } : {}) }
        const nextMeta = {
          ...(session?.metadata ?? {}),
          planModel: nextRef,
          executionModel: nextRef,
        }
        void client.api.session.update({ sessionID, metadata: nextMeta }).catch(() => undefined)
        void client.api.session.switchModel({ sessionID, model: nextRef }).catch(() => undefined)
      }
      const variants = local.model.execution.variant.list()
      if (variants.length > 0) {
        dialog.replace(() => <DialogVariant mode="both" />)
        return
      }
      toast.show({ message: `Plan & Execution model: ${providerID}/${modelID}`, variant: "info", duration: 2500 })
      dialog.clear()
      return
    }

    if (mode() === "plan") {
      local.model.plan.set({ providerID, modelID }, { recent: true })
      const planVariant = local.model.plan.variant.current()
      if (route.data.type === "session") {
        const sessionID = route.data.sessionID
        const session = data.session.get(sessionID)
        const nextPlan = { providerID, id: modelID, ...(planVariant ? { variant: planVariant } : {}) }
        const nextMeta = {
          ...(session?.metadata ?? {}),
          planModel: nextPlan,
        }
        void client.api.session.update({ sessionID, metadata: nextMeta }).catch(() => undefined)
        if (!isObjectivesExecutionPhase(session?.metadata)) {
          local.model.set({ providerID, modelID }, { recent: true })
          void client.api.session.switchModel({ sessionID, model: nextPlan }).catch(() => undefined)
        }
      }
      const planVariants = local.model.plan.variant.list()
      if (planVariants.length > 0) {
        dialog.replace(() => <DialogVariant mode="plan" />)
        return
      }
      toast.show({ message: `Plan model: ${providerID}/${modelID}`, variant: "info", duration: 2500 })
      dialog.clear()
      return
    }

    local.model.execution.set({ providerID, modelID }, { recent: true })
    const execVariant = local.model.execution.variant.current()
    let stayOnPlan = false
    if (route.data.type === "session") {
      const sessionID = route.data.sessionID
      const session = data.session.get(sessionID)
      const roles = readSessionRoleModels(session?.metadata)
      const nextExec = { providerID, id: modelID, ...(execVariant ? { variant: execVariant } : {}) }
      const nextMeta = {
        ...(session?.metadata ?? {}),
        executionModel: nextExec,
      }
      void client.api.session.update({ sessionID, metadata: nextMeta }).catch(() => undefined)
      const inExecution = isObjectivesExecutionPhase(session?.metadata)
      const distinctPlan =
        roles.planModel &&
        (!roles.executionModel ||
          roles.planModel.providerID !== roles.executionModel.providerID ||
          roles.planModel.id !== roles.executionModel.id)
      stayOnPlan = Boolean(!inExecution && distinctPlan)
    }

    if (!stayOnPlan) {
      local.model.set({ providerID, modelID }, { recent: true })
    }
    const execVariants = local.model.execution.variant.list()
    if (execVariants.length > 0) {
      dialog.replace(() => <DialogVariant mode="execution" />)
      return
    }
    if (stayOnPlan) {
      toast.show({
        message: `Execution model: ${providerID}/${modelID} (active on plan approval)`,
        variant: "info",
        duration: 3000,
      })
    }
    dialog.clear()
  }

  function connect() {
    dialog.replace(() => (
      <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID, mode())} />
    ))
  }

  return (
    <Show
      when={newDesigns() && !connected() && !props.integrationID}
      fallback={
        <DialogConnectedModels
          integrationID={props.integrationID}
          mode={mode()}
          onSelect={select}
          onConnect={connect}
        />
      }
    >
      <DialogFreeModels onSelect={select} onConnect={connect} />
    </Show>
  )
}

function DialogConnectedModels(props: {
  // Lists only the models of this integration's providers, such as OpenCode's workspace and OpenCode Go.
  integrationID?: string
  mode?: ModelDialogMode
  onSelect: (providerID: string, modelID: string) => void
  onConnect: () => void
}) {
  const local = useLocal()
  const dialog = useDialog()
  const newDesigns = useNewDesigns()
  const data = useData()
  const location = useLocation()
  const [query, setQuery] = createSignal("")
  // Under new designs, favoriting does not reorder the list until the dialog is reopened.
  const favoritesAtOpen = [...local.model.favorite()]
  const favoritePriority = new Set(favoritesAtOpen.map(modelPreferenceKey))
  const isFavorite = (value: { providerID: string; modelID: string } | undefined) =>
    value !== undefined &&
    local.model.favorite().some((item) => item.providerID === value.providerID && item.modelID === value.modelID)
  // Under new designs the detail row shows the price, so the trailing slot only marks favorites.
  const trailing = (model: ModelInfo, favorite: boolean) => {
    if (newDesigns()) return favorite ? <FavoriteMarker /> : undefined
    return isFreeModel(model) ? "Free" : undefined
  }
  // OpenCode's own free models get their own group at the end of the list instead of joining "OpenCode".
  const freeGroup = (model: ModelInfo) =>
    newDesigns() && !props.integrationID && model.providerID === "opencode" && isFreeModel(model)

  // ── FORK: model-dialog-width ──
  // MERGE INSTRUCTIONS:
  // - Keep this block in fork builds.
  // - If upstream refactors the dialog layout, adapt this block to the new API.
  // - If conflict resolution needs it, this block may be removed temporarily and
  //   restored after reconciling upstream changes.
  const MODEL_DIALOG_TITLE_WIDTH = 122
  // ── END FORK ──

  createEffect(() => {
    // ── FORK: model-dialog-width ──
    dialog.setSize("xlarge")
    // ── END FORK ──
  })

  const connected = useConnected()
  const providers = createMemo(
    () => new Map((data.location.provider.list(location.ref) ?? []).map((item) => [item.id, item])),
  )
  const models = createMemo(() => data.location.model.list(location.ref) ?? [])

  const showExtra = createMemo(() => connected() && !props.integrationID)

  // Right after a sign-in, some providers are still discovering their models, such as a LiteLLM proxy's deployments,
  // so an empty list says it is loading for a while before saying it is empty.
  const renderer = useRenderer()
  const [discovering, setDiscovering] = createSignal(props.integrationID !== undefined)
  if (props.integrationID) {
    const timer = renderer.clock.setTimeout(() => setDiscovering(false), 10_000)
    onCleanup(() => renderer.clock.clearTimeout(timer))
  }

  // Built apart from the query so that typing reuses the same options and the list keeps its rows instead of
  // rebuilding one per model on every key.
  const modelOptions = createMemo(() =>
    sortModelOptions(
      models()
        .filter((model) => model.status !== "deprecated")
        .filter(
          (model) =>
            !props.integrationID ||
            model.providerID === props.integrationID ||
            providers().get(model.providerID)?.integrationID === props.integrationID,
        )
        .map((model) => {
          const provider = providers().get(model.providerID)
          const value = { providerID: model.providerID, modelID: model.id }
          const favorite = isFavorite(value)
          return {
            value,
            providerID: model.providerID,
            providerName: provider?.name ?? model.providerID,
            title: model.name,
            // ── FORK: model-dialog-width ──
            titleWidth: MODEL_DIALOG_TITLE_WIDTH,
            // ── END FORK ──
            releaseDate: model.time.released,
            description: newDesigns() ? undefined : favorite ? "(Favorite)" : undefined,
            category: connected() ? (freeGroup(model) ? "Free" : (provider?.name ?? model.providerID)) : undefined,
            footer: trailing(model, favorite),
            // Search results name the provider inline. The trailing slot keeps the favorite marker instead of
            // falling back to the provider name.
            searchDescription: newDesigns() ? (provider?.name ?? model.providerID) : undefined,
            searchFooter: newDesigns() ? (trailing(model, favorite) ?? "") : undefined,
            free: isFreeModel(model),
            onSelect() {
              props.onSelect(model.providerID, model.id)
            },
          }
        }),
      connected(),
    ),
  )

  const options = createMemo(() => {
    const needle = query().trim()
    if (needle)
      return prioritizeFavorites(
        sortModelOptions(
          fuzzysort.go(needle, modelOptions(), { keys: ["title", "category"] }).map((item) => item.obj),
          false,
        ),
        favoritePriority,
      )

    const showSections = showExtra()
    const favorites = connected() ? (newDesigns() ? favoritesAtOpen : local.model.favorite()) : []
    const recents = local.model.recent()

    function toOptions(items: typeof favorites, category: string) {
      if (!showSections) return []
      return items.flatMap((item) => {
        const model = models().find((model) => model.providerID === item.providerID && model.id === item.modelID)
        if (!model) return []
        const provider = providers().get(model.providerID)
        return [
          {
            key: item,
            value: { providerID: model.providerID, modelID: model.id },
            title: model.name ?? item.modelID,
            // ── FORK: model-dialog-width ──
            titleWidth: MODEL_DIALOG_TITLE_WIDTH,
            // ── END FORK ──
            releaseDate: model.time.released,
            description: provider?.name ?? model.providerID,
            category,
            footer: trailing(model, isFavorite(item)),
            onSelect: () => {
              props.onSelect(model.providerID, model.id)
            },
          },
        ]
      })
    }

    const favoriteOptions = toOptions(favorites, "Favorites")
    const recentOptions = toOptions(
      recents.filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    const listed = modelOptions().filter((option) => {
      if (!showSections) return true
      if (
        favorites.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID)
      )
        return false
      if (recents.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID))
        return false
      return true
    })

    if (!connected()) return prioritizeFavorites(listed, favoritePriority)

    return [
      ...favoriteOptions,
      ...recentOptions,
      ...listed.filter((option) => option.category !== "Free"),
      ...listed.filter((option) => option.category === "Free"),
    ]
  })

  const title = createMemo(
    () =>
      (props.integrationID &&
        data.location.integration.list(location.ref)?.find((item) => item.id === props.integrationID)?.name) ||
      (props.mode === "both"
        ? "Select model (Plan + Execution)"
        : props.mode === "plan"
          ? "Select plan model"
          : "Select execution model"),
  )

  const currentHighlighted = createMemo(() =>
    props.mode === "plan" ? local.model.plan.current() : (local.model.execution.current() ?? local.model.current()),
  )

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      searchInTitle
      titlePlaceholder="Search models"
      options={options()}
      actions={[
        {
          command: "model.dialog.provider",
          title: newDesigns()
            ? connected()
              ? "connect integration"
              : "view all integrations"
            : connected()
              ? "Connect an integration"
              : "View all integrations",
          selection: "none",
          onTrigger: props.onConnect,
        },
        {
          command: "model.dialog.favorite",
          title: newDesigns() ? (option) => (isFavorite(option?.value) ? "unfavorite" : "favorite") : "Favorite",
          onTrigger: (option) => {
            local.model.toggleFavorite(option.value as { providerID: string; modelID: string })
          },
        },
      ]}
      onFilter={setQuery}
      emptyView={
        discovering() ? (
          <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
            <Spinner>Loading models…</Spinner>
          </box>
        ) : undefined
      }
      flat={true}
      skipFilter={true}
      title={title()}
      current={currentHighlighted()}
    />
  )
}
