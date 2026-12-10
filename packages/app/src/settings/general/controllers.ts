import { createEffect, createMemo, createSignal, onMount, untrack, type Accessor } from "solid-js"
import { Option, Schema } from "effect"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { ConfigSessionRetention } from "@opencode/schema/config/session-retention"
import type { ConfigEntry, ConfigShellOption } from "@opencode/client/promise"
import type { ColorScheme } from "@opencode/ui/theme/context"
import { useTheme } from "@opencode/ui/theme/context"
import {
  AntigravityAccountsRpc,
  DEFAULT_ANTIGRAVITY_SETTINGS,
  type AntigravitySettings,
} from "@opencode/schema/antigravity"
import { HomeMemoryRpc, type HomeMemoryStatus } from "@opencode/schema/home-memory"
import {
  monoDefault,
  monoFontFamily,
  monoInput,
  sansDefault,
  sansFontFamily,
  sansInput,
  type ReduceMotion,
  terminalDefault,
  terminalFontFamily,
  terminalInput,
  useSettings,
} from "@/settings/model"
import { usePlatform } from "@/runtime/platform/platform"
import { desktopZoomLevels, type DesktopZoomLevel } from "@/shell/commands/desktop-menu"
import { playSoundById, SOUND_OPTIONS } from "@/shell/notifications/sound"
import { createSoundPreviewController } from "./behavior"
import { ServerConnection } from "@/runtime/server/registry"
import { useServerCtx } from "@/runtime/server/runtime"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { errorMessage } from "@/shell/layout/helpers"
import {
  createOptimisticSettingState,
  selectSettingMeta,
  selectSettingValue,
  transitionOptimisticSetting,
  type OptimisticSettingEffect,
  type OptimisticSettingEvent,
  type SettingWriteFailure,
} from "./machine"

/**
 * Drives one optimistically written setting. Writes outlive the owner on purpose: a queued choice still reaches the
 * source after Settings closes, and a failure still reports.
 */
export function createOptimisticSetting<T, M, S>(options: {
  /** `undefined` while no source can take the setting; another value reads it again. */
  source: Accessor<S | undefined>
  initial: T
  initialMeta: M
  load: (source: S) => Promise<{ value: T; meta: M }>
  write: (value: T, source: S) => Promise<void> | void
  onError?: (failure: SettingWriteFailure) => void
}) {
  const [state, setState] = createSignal(createOptimisticSettingState<T, M, S>(options.initial, options.initialMeta))
  const timers = new Map<number, ReturnType<typeof setTimeout>>()

  const dispatch = (event: OptimisticSettingEvent<T, M, S>) =>
    untrack(() => {
      const previous = state()
      const next = transitionOptimisticSetting(previous, event)

      if (next.state !== previous) setState(next.state)
      next.effects.forEach(run)
    })

  const settle = (attempt: number, event: OptimisticSettingEvent<T, M, S>) => {
    clearTimeout(timers.get(attempt))
    timers.delete(attempt)
    dispatch(event)
  }

  function run(effect: OptimisticSettingEffect<T, S>) {
    if (effect.type === "notify.error") return options.onError?.(effect.failure)

    const attempt = effect.attempt

    if (effect.type === "load") {
      void Promise.try(() => options.load(effect.source)).then(
        (result) => dispatch({ type: "load.succeeded", attempt, value: result.value, meta: result.meta }),
        () => dispatch({ type: "load.failed", attempt }),
      )

      return
    }

    timers.set(
      attempt,
      setTimeout(() => settle(attempt, { type: "write.timed-out", attempt }), effect.timeoutMs),
    )
    void Promise.try(() => options.write(effect.value, effect.source)).then(
      () => settle(attempt, { type: "write.succeeded", attempt }),
      (cause) => settle(attempt, { type: "write.failed", attempt, message: errorMessage(cause, "") }),
    )
  }

  createEffect(() => dispatch({ type: "source.synced", source: options.source() }))

  return {
    value: () => selectSettingValue(state()),
    meta: () => selectSettingMeta(state()),
    select: (value: T) => dispatch({ type: "write.requested", value }),
  }
}

export function globalConfigDocuments(entries: readonly ConfigEntry[]) {
  const boundary = entries.findIndex((entry) => entry.type === "directory")
  const global = boundary === -1 ? entries : entries.slice(0, boundary)

  return global.filter((entry): entry is Extract<ConfigEntry, { type: "document" }> => entry.type === "document")
}

export function notifyServerSettingError(language: ReturnType<typeof useLanguage>, failure: SettingWriteFailure) {
  showToast({
    variant: "error",
    title: language.t("common.requestFailed"),
    description:
      failure.kind === "timeout"
        ? language.t("home.sessions.load.timeout")
        : failure.message || language.t("common.requestFailed"),
  })
}

export function createServerShellController(server: Accessor<ServerConnection.Any>) {
  const language = useLanguage()

  // Reads again for the controller a server's new credentials start; a server without one keeps the last value.
  const setting = createOptimisticSetting({
    source: useServerCtx(server),
    initial: "",
    initialMeta: Array.of<ConfigShellOption>(),
    load: async (context) => {
      const [entries, shells] = await Promise.all([
        context.sdk.api.config.get().catch(() => []),
        context.sdk.api.config.shells().catch(() => []),
      ])

      return {
        meta: shells,
        value:
          globalConfigDocuments(entries)
            .flatMap((entry) => (entry.info.shell !== undefined ? [entry.info.shell] : []))
            .at(-1) ?? "",
      }
    },
    write: async (value, context) => {
      await context.sdk.api.experimental.config.update({ shell: value || null })
    },
    onError: (failure) => notifyServerSettingError(language, failure),
  })

  return {
    shells: setting.meta,
    current: setting.value,
    select: setting.select,
  }
}

export type CompactionModelOption = { id: string; name: string }

const CompactionModelStringSchema = Schema.String

const decodeCompactionModelString = Schema.decodeUnknownOption(CompactionModelStringSchema)

const CompactionModelObjectSchema = Schema.Struct({
  providerID: Schema.String,
  model: Schema.String,
  variant: Schema.optional(Schema.String),
})

const decodeCompactionModelObject = Schema.decodeUnknownOption(CompactionModelObjectSchema)

export function createServerCompactionModelController(server: Accessor<ServerConnection.Any | undefined>) {
  const language = useLanguage()
  const source = useServerCtx(server)

  const setting = createOptimisticSetting({
    source,
    initial: "",
    initialMeta: Array.of<CompactionModelOption>(),
    load: async (context) => {
      const [entries, models] = await Promise.all([
        context.sdk.api.config.get().catch(() => []),
        context.sdk.api.model
          .list()
          .then((res) => res.data)
          .catch(() => []),
      ])

      const options = models
        .map((m) => ({
          id: `${m.providerID}/${m.id}`,
          name: `${m.providerID}/${m.name || m.id}`,
        }))
        .sort((a, b) => a.id.localeCompare(b.id, undefined, { sensitivity: "base" }))

      const current =
        entries
          .flatMap((entry) => {
            if (entry.type !== "document" || !entry.info.compaction?.model) return []
            const m = entry.info.compaction.model
            const strOpt = decodeCompactionModelString(m)

            if (Option.isSome(strOpt)) return [strOpt.value]
            const objOpt = decodeCompactionModelObject(m)

            if (Option.isSome(objOpt)) {
              const val = objOpt.value

              return [`${val.providerID}/${val.model}${val.variant ? `#${val.variant}` : ""}`]
            }

            return []
          })
          .at(-1) ?? ""

      return {
        meta: options,
        value: current,
      }
    },
    write: async (value, context) => {
      await context.sdk.api.experimental.config.update({ compaction: { model: value || null } })
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  const contextSetting = createOptimisticSetting({
    source,
    initial: ConfigCompaction.DEFAULT_CONTEXT_WINDOW,
    initialMeta: undefined,
    load: async (context) => {
      const entries = await context.sdk.api.config.get().catch(() => [])

      const current =
        entries
          .flatMap((entry) => {
            if (entry.type !== "document" || entry.info.compaction?.context_window === undefined) return []

            return [entry.info.compaction.context_window]
          })
          .at(-1) ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW

      return { meta: undefined, value: current }
    },
    write: async (value, context) => {
      await context.sdk.api.experimental.config.update({ compaction: { context_window: value } })
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  return {
    models: setting.meta,
    current: setting.value,
    select: setting.select,
    contextWindow: contextSetting.value,
    selectContextWindow: contextSetting.select,
  }
}

export function createAppearanceSettingsController() {
  const settings = useSettings()
  const platform = usePlatform()
  const language = useLanguage()
  const theme = useTheme()
  const themes = createMemo(() => theme.ids().map((id) => ({ id, name: theme.name(id) })))

  onMount(() => void theme.loadThemes())

  return {
    scheme: {
      current: theme.colorScheme,
      select: (value: ColorScheme) => theme.setColorScheme(value),
    },
    theme: {
      options: themes,
      ids: theme.ids,
      name: theme.name,
      current: createMemo(() => themes().find((option) => option.id === theme.committedThemeId())),
      committedId: theme.committedThemeId,
      mode: theme.mode,
      swatch: theme.swatch,
      select: (option: { id: string } | null) => option && theme.setTheme(option.id),
      selectId: (id: string) => theme.setTheme(id),
      preview: (id: string) => theme.previewTheme(id),
      cancelPreview: () => theme.cancelPreview(),
    },
    zoom: {
      available: () => platform.zoomLevel !== undefined,
      options: [...desktopZoomLevels],
      current: () => platform.zoomLevel?.() ?? 1,
      label: (level: DesktopZoomLevel) => new Intl.NumberFormat(language.intl(), { style: "percent" }).format(level),
      select: (level: DesktopZoomLevel) => void platform.setZoomLevel?.(level),
    },
    reduceMotion: {
      current: settings.appearance.reduceMotion,
      select: (value: ReduceMotion) => settings.appearance.setReduceMotion(value),
    },
    fonts: {
      ui: createMemo(() => ({
        value: sansInput(settings.appearance.uiFont()),
        family: sansFontFamily(settings.appearance.uiFont()),
        placeholder: sansDefault,
      })),
      code: createMemo(() => ({
        value: monoInput(settings.appearance.font()),
        family: monoFontFamily(settings.appearance.font()),
        placeholder: monoDefault,
      })),
      terminal: createMemo(() => ({
        value: terminalInput(settings.appearance.terminalFont()),
        family: terminalFontFamily(settings.appearance.terminalFont()),
        placeholder: terminalDefault,
      })),
      setUI: (value: string) => settings.appearance.setUIFont(value),
      setCode: (value: string) => settings.appearance.setFont(value),
      setTerminal: (value: string) => settings.appearance.setTerminalFont(value),
    },
  }
}

const noneSound = { id: "none", label: "sound.option.none" } as const

export const soundOptions = [noneSound, ...SOUND_OPTIONS]

export type SoundSelectOption = (typeof soundOptions)[number]

export function createSoundSettingsController() {
  const settings = useSettings()
  const preview = createSoundPreviewController(playSoundById)

  const channel = (
    enabled: Accessor<boolean>,
    current: Accessor<string>,
    setEnabled: (value: boolean) => void,
    set: (id: string) => void,
  ) => ({
    current: createMemo(() =>
      enabled() ? (soundOptions.find((option) => option.id === current()) ?? noneSound) : noneSound,
    ),
    highlight: (option: SoundSelectOption | undefined) => {
      if (!option) return
      preview.play(option.id === "none" ? undefined : option.id)
    },
    select: (option: SoundSelectOption | null) => {
      if (!option) return

      if (option.id === "none") {
        setEnabled(false)
        preview.stop()

        return
      }

      setEnabled(true)
      set(option.id)
      preview.play(option.id)
    },
  })

  return {
    agent: channel(
      settings.sounds.agentEnabled,
      settings.sounds.agent,
      (value) => settings.sounds.setAgentEnabled(value),
      (id) => settings.sounds.setAgent(id),
    ),
    permissions: channel(
      settings.sounds.permissionsEnabled,
      settings.sounds.permissions,
      (value) => settings.sounds.setPermissionsEnabled(value),
      (id) => settings.sounds.setPermissions(id),
    ),
    questions: channel(
      settings.sounds.questionsEnabled,
      settings.sounds.questions,
      (value) => settings.sounds.setQuestionsEnabled(value),
      (id) => settings.sounds.setQuestions(id),
    ),
    errors: channel(
      settings.sounds.errorsEnabled,
      settings.sounds.errors,
      (value) => settings.sounds.setErrorsEnabled(value),
      (id) => settings.sounds.setErrors(id),
    ),
  }
}

export type ObjectivesConfigValues = {
  max_actions_without_sync: number
  repeated_action_warning_threshold: number
  search_attach_threshold: number
  search_novel_threshold: number
  finding_min_chars: number
  delegation_justification_min_chars: number
  fresh_session_percent_threshold: number
  fresh_session_tokens_threshold: number
  relevance_cooldown_ms: number
  primary_pre_compaction_threshold: number
  subagent_pre_compaction_threshold: number
  min_subagent_budget: number
  embeddings_enabled: boolean
  unattended: boolean
  llamacpp_kv_offload: boolean
  llamacpp_slot_save_path?: string
  subagent_model?: string
  local_model_switch_delay_ms: number
  local_model_ready_timeout_ms: number
  compaction_handoff_timeout_ms: number
  require_alibaba_auth_for_quota: boolean
}

export const DEFAULT_OBJECTIVES_UI_CONFIG: ObjectivesConfigValues = {
  max_actions_without_sync: 15,
  repeated_action_warning_threshold: 2,
  search_attach_threshold: 0.68,
  search_novel_threshold: 0.55,
  finding_min_chars: 15,
  delegation_justification_min_chars: 10,
  fresh_session_percent_threshold: 35,
  fresh_session_tokens_threshold: 30000,
  relevance_cooldown_ms: 3000,
  primary_pre_compaction_threshold: 85,
  subagent_pre_compaction_threshold: 90,
  min_subagent_budget: 16000,
  embeddings_enabled: true,
  unattended: false,
  llamacpp_kv_offload: true,
  local_model_switch_delay_ms: 5000,
  local_model_ready_timeout_ms: 90000,
  compaction_handoff_timeout_ms: 1800000,
  require_alibaba_auth_for_quota: true,
}

export function createServerObjectivesController(server: Accessor<ServerConnection.Any | undefined>) {
  const language = useLanguage()
  let lastSynced: ObjectivesConfigValues = { ...DEFAULT_OBJECTIVES_UI_CONFIG }

  const setting = createOptimisticSetting({
    source: useServerCtx(server),
    initial: DEFAULT_OBJECTIVES_UI_CONFIG,
    initialMeta: Array.of<CompactionModelOption>(),
    load: async (context) => {
      const [entries, models] = await Promise.all([
        context.sdk.api.config.get().catch(() => []),
        context.sdk.api.model
          .list()
          .then((res) => res.data)
          .catch(() => []),
      ])

      const options = models
        .map((m) => ({
          id: `${m.providerID}/${m.id}`,
          name: `${m.providerID}/${m.name || m.id}`,
        }))
        .sort((a, b) => a.id.localeCompare(b.id, undefined, { sensitivity: "base" }))

      const merged: ObjectivesConfigValues = { ...DEFAULT_OBJECTIVES_UI_CONFIG }

      for (const entry of entries) {
        if (entry.type !== "document" || !entry.info.objectives) continue
        const obj = entry.info.objectives

        if (obj.max_actions_without_sync !== undefined) merged.max_actions_without_sync = obj.max_actions_without_sync

        if (obj.repeated_action_warning_threshold !== undefined)
          merged.repeated_action_warning_threshold = obj.repeated_action_warning_threshold

        if (obj.search_attach_threshold !== undefined) merged.search_attach_threshold = obj.search_attach_threshold

        if (obj.search_novel_threshold !== undefined) merged.search_novel_threshold = obj.search_novel_threshold

        if (obj.finding_min_chars !== undefined) merged.finding_min_chars = obj.finding_min_chars

        if (obj.delegation_justification_min_chars !== undefined)
          merged.delegation_justification_min_chars = obj.delegation_justification_min_chars

        if (obj.fresh_session_percent_threshold !== undefined)
          merged.fresh_session_percent_threshold = obj.fresh_session_percent_threshold

        if (obj.fresh_session_tokens_threshold !== undefined)
          merged.fresh_session_tokens_threshold = obj.fresh_session_tokens_threshold

        if (obj.relevance_cooldown_ms !== undefined) merged.relevance_cooldown_ms = obj.relevance_cooldown_ms

        if (obj.primary_pre_compaction_threshold !== undefined)
          merged.primary_pre_compaction_threshold = obj.primary_pre_compaction_threshold

        if (obj.subagent_pre_compaction_threshold !== undefined)
          merged.subagent_pre_compaction_threshold = obj.subagent_pre_compaction_threshold

        if (obj.min_subagent_budget !== undefined) merged.min_subagent_budget = obj.min_subagent_budget

        if (obj.embeddings_enabled !== undefined) merged.embeddings_enabled = obj.embeddings_enabled

        if (obj.unattended !== undefined) merged.unattended = obj.unattended

        if (obj.llamacpp_kv_offload !== undefined) merged.llamacpp_kv_offload = obj.llamacpp_kv_offload

        if (obj.llamacpp_slot_save_path !== undefined) merged.llamacpp_slot_save_path = obj.llamacpp_slot_save_path

        if (obj.subagent_model !== undefined) merged.subagent_model = obj.subagent_model

        if (obj.local_model_switch_delay_ms !== undefined)
          merged.local_model_switch_delay_ms = obj.local_model_switch_delay_ms

        if (obj.local_model_ready_timeout_ms !== undefined)
          merged.local_model_ready_timeout_ms = obj.local_model_ready_timeout_ms

        if (obj.compaction_handoff_timeout_ms !== undefined)
          merged.compaction_handoff_timeout_ms = obj.compaction_handoff_timeout_ms

        if (obj.require_alibaba_auth_for_quota !== undefined)
          merged.require_alibaba_auth_for_quota = obj.require_alibaba_auth_for_quota
      }

      lastSynced = { ...merged }

      return {
        meta: options,
        value: merged,
      }
    },
    write: async (value, context) => {
      const keys: Array<keyof ObjectivesConfigValues> = [
        "max_actions_without_sync",
        "repeated_action_warning_threshold",
        "search_attach_threshold",
        "search_novel_threshold",
        "finding_min_chars",
        "delegation_justification_min_chars",
        "fresh_session_percent_threshold",
        "fresh_session_tokens_threshold",
        "relevance_cooldown_ms",
        "primary_pre_compaction_threshold",
        "subagent_pre_compaction_threshold",
        "min_subagent_budget",
        "embeddings_enabled",
        "unattended",
        "llamacpp_kv_offload",
        "llamacpp_slot_save_path",
        "subagent_model",
        "local_model_switch_delay_ms",
        "local_model_ready_timeout_ms",
        "compaction_handoff_timeout_ms",
        "require_alibaba_auth_for_quota",
      ]

      const patch: { [K in keyof ObjectivesConfigValues]?: ObjectivesConfigValues[K] | null } = {}

      const assign = <K extends keyof ObjectivesConfigValues>(key: K) => {
        const next = value[key]

        patch[key] = next === undefined || next === "" ? null : next
      }

      for (const key of keys) {
        if (value[key] !== lastSynced[key]) {
          assign(key)
        }
      }

      if (Object.keys(patch).length === 0) return

      await context.sdk.api.experimental.config.update({ objectives: patch })
      lastSynced = { ...value }
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  return {
    current: setting.value,
    models: setting.meta,
    update: <K extends keyof ObjectivesConfigValues>(key: K, value: ObjectivesConfigValues[K]) => {
      setting.select({ ...setting.value(), [key]: value === "" ? undefined : value })
    },
    resetDefaults: () => {
      setting.select({ ...DEFAULT_OBJECTIVES_UI_CONFIG })
    },
  }
}

export type AlibabaSettingsValues = {
  usage_poll_minutes: number
  footer_indicator: boolean
}

export const DEFAULT_ALIBABA_UI_CONFIG: AlibabaSettingsValues = {
  usage_poll_minutes: 10,
  footer_indicator: true,
}

export function createServerAlibabaController(server: Accessor<ServerConnection.Any | undefined>) {
  const language = useLanguage()

  let lastSynced: AlibabaSettingsValues = { ...DEFAULT_ALIBABA_UI_CONFIG }

  const setting = createOptimisticSetting({
    source: useServerCtx(server),
    initial: DEFAULT_ALIBABA_UI_CONFIG,
    initialMeta: Array.of<unknown>(),
    load: async (context) => {
      const entries = await context.sdk.api.config.get().catch(() => [])

      const merged: AlibabaSettingsValues = { ...DEFAULT_ALIBABA_UI_CONFIG }

      for (const entry of entries) {
        if (entry.type !== "document" || !entry.info.alibaba) continue
        const obj = entry.info.alibaba

        if (obj.usage_poll_minutes !== undefined) merged.usage_poll_minutes = obj.usage_poll_minutes

        if (obj.footer_indicator !== undefined) merged.footer_indicator = obj.footer_indicator
      }

      lastSynced = { ...merged }

      return {
        meta: Array.of<unknown>(),
        value: merged,
      }
    },
    write: async (value, context) => {
      const keys: Array<keyof AlibabaSettingsValues> = ["usage_poll_minutes", "footer_indicator"]

      const patch: { [K in keyof AlibabaSettingsValues]?: AlibabaSettingsValues[K] | null } = {}

      const assign = <K extends keyof AlibabaSettingsValues>(key: K) => {
        const next = value[key]

        patch[key] = next ?? null
      }

      for (const key of keys) {
        if (value[key] !== lastSynced[key]) {
          assign(key)
        }
      }

      if (Object.keys(patch).length === 0) return

      await context.sdk.api.experimental.config.update({ alibaba: patch })
      lastSynced = { ...value }
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  return {
    current: setting.value,
    update: <K extends keyof AlibabaSettingsValues>(key: K, value: AlibabaSettingsValues[K]) => {
      setting.select({ ...setting.value(), [key]: value })
    },
    resetDefaults: () => {
      setting.select({ ...DEFAULT_ALIBABA_UI_CONFIG })
    },
  }
}

export type SessionRetentionSettingsValues = {
  enabled: boolean
  max_age_days: number
  archived_only: boolean
  check_interval_minutes: number
}

export const DEFAULT_SESSION_RETENTION_UI_CONFIG: SessionRetentionSettingsValues = {
  enabled: ConfigSessionRetention.DEFAULTS.enabled,
  max_age_days: ConfigSessionRetention.DEFAULTS.max_age_days,
  archived_only: ConfigSessionRetention.DEFAULTS.archived_only,
  check_interval_minutes: ConfigSessionRetention.DEFAULTS.check_interval_minutes,
}

export function createServerSessionRetentionController(server: Accessor<ServerConnection.Any | undefined>) {
  const language = useLanguage()
  let lastSynced: SessionRetentionSettingsValues = { ...DEFAULT_SESSION_RETENTION_UI_CONFIG }

  const setting = createOptimisticSetting({
    source: useServerCtx(server),
    initial: DEFAULT_SESSION_RETENTION_UI_CONFIG,
    initialMeta: Array.of<unknown>(),
    load: async (context) => {
      const entries = await context.sdk.api.config.get().catch(() => [])

      const merged: SessionRetentionSettingsValues = { ...DEFAULT_SESSION_RETENTION_UI_CONFIG }

      for (const entry of entries) {
        if (entry.type !== "document" || !entry.info.session_retention) continue
        const retention = entry.info.session_retention

        if (retention.enabled !== undefined) merged.enabled = retention.enabled

        if (retention.max_age_days !== undefined) merged.max_age_days = retention.max_age_days

        if (retention.archived_only !== undefined) merged.archived_only = retention.archived_only

        if (retention.check_interval_minutes !== undefined) merged.check_interval_minutes = retention.check_interval_minutes
      }

      lastSynced = { ...merged }

      return {
        meta: Array.of<unknown>(),
        value: merged,
      }
    },
    write: async (value, context) => {
      const patch: { [K in keyof SessionRetentionSettingsValues]?: SessionRetentionSettingsValues[K] | null } = {}

      if (value.enabled !== lastSynced.enabled) patch.enabled = value.enabled

      if (value.max_age_days !== lastSynced.max_age_days) patch.max_age_days = value.max_age_days

      if (value.archived_only !== lastSynced.archived_only) patch.archived_only = value.archived_only

      if (value.check_interval_minutes !== lastSynced.check_interval_minutes)
        patch.check_interval_minutes = value.check_interval_minutes

      if (Object.keys(patch).length === 0) return

      await context.sdk.api.experimental.config.update({ session_retention: patch })
      lastSynced = { ...value }
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  return {
    current: setting.value,
    update: <K extends keyof SessionRetentionSettingsValues>(key: K, value: SessionRetentionSettingsValues[K]) => {
      setting.select({ ...setting.value(), [key]: value })
    },
  }
}

export function createServerAntigravityController(server: Accessor<ServerConnection.Any | undefined>) {
  const language = useLanguage()

  const setting = createOptimisticSetting({
    source: useServerCtx(server),
    initial: DEFAULT_ANTIGRAVITY_SETTINGS,
    initialMeta: undefined,
    load: async (context) => {
      const cfg = await context.sdk.api
        .rpc(AntigravityAccountsRpc)
        .getConfig({})
        .catch(() => DEFAULT_ANTIGRAVITY_SETTINGS)

      return {
        meta: undefined,
        value: {
          ...DEFAULT_ANTIGRAVITY_SETTINGS,
          ...cfg,
        },
      }
    },
    write: async (value, context) => {
      await context.sdk.api.rpc(AntigravityAccountsRpc).updateConfig(value)
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  return {
    current: setting.value,
    update: <K extends keyof AntigravitySettings>(key: K, value: AntigravitySettings[K]) => {
      setting.select({ ...setting.value(), [key]: value })
    },
  }
}

export type MediaGenerationSettingsValues = {
  home_memory: boolean
  home_memory_idle_minutes: number
  image_local_only: boolean
  image_max_batch_prompts: number
  image_timeout_per_image_minutes: number
  video_local_only: boolean
}

type MediaGenerationPatch = {
  home_memory?: boolean
  home_memory_idle_minutes?: number
  image_generate?: {
    remote_policy?: "local_only" | "ask"
    max_batch_prompts?: number
    timeout_per_image_minutes?: number
  }
  video_generate?: { remote_policy: "local_only" | "ask" }
}

export const DEFAULT_MEDIA_GENERATION_UI_CONFIG: MediaGenerationSettingsValues = {
  home_memory: true,
  home_memory_idle_minutes: 10,
  image_local_only: false,
  image_max_batch_prompts: 8,
  image_timeout_per_image_minutes: 5,
  video_local_only: false,
}

export function createServerMediaGenerationController(server: Accessor<ServerConnection.Any | undefined>) {
  const language = useLanguage()
  const serverCtx = useServerCtx(server)
  let lastSynced: MediaGenerationSettingsValues = { ...DEFAULT_MEDIA_GENERATION_UI_CONFIG }
  const [homeMemoryStatus, setHomeMemoryStatus] = createSignal<HomeMemoryStatus | undefined>(undefined)
  const [homeMemoryBusy, setHomeMemoryBusy] = createSignal(false)

  const refreshHomeMemory = async () => {
    const context = serverCtx()

    if (!context) return

    const status = await context.sdk.api
      .rpc(HomeMemoryRpc)
      .status({})
      .catch(() => undefined)

    setHomeMemoryStatus(status)
  }

  const setting = createOptimisticSetting({
    source: serverCtx,
    initial: DEFAULT_MEDIA_GENERATION_UI_CONFIG,
    initialMeta: Array.of<unknown>(),
    load: async (context) => {
      const [entries, status] = await Promise.all([
        context.sdk.api.config.get().catch(() => []),
        context.sdk.api
          .rpc(HomeMemoryRpc)
          .status({})
          .catch(() => undefined),
      ])

      setHomeMemoryStatus(status)

      const merged: MediaGenerationSettingsValues = { ...DEFAULT_MEDIA_GENERATION_UI_CONFIG }

      for (const entry of entries) {
        if (entry.type !== "document" || !entry.info.experimental) continue
        const img = entry.info.experimental.image_generate

        if (img && img !== true) {
          if (img.remote_policy !== undefined) {
            merged.image_local_only = img.remote_policy === "local_only"
          }

          if (img.max_batch_prompts !== undefined) {
            merged.image_max_batch_prompts = img.max_batch_prompts
          }

          if (img.timeout_per_image_minutes !== undefined) {
            merged.image_timeout_per_image_minutes = img.timeout_per_image_minutes
          }
        }

        const vid = entry.info.experimental.video_generate

        if (vid && vid !== true && vid.remote_policy !== undefined) {
          merged.video_local_only = vid.remote_policy === "local_only"
        }

        if (entry.info.experimental.home_memory !== undefined) {
          merged.home_memory = entry.info.experimental.home_memory === true
        }

        if (entry.info.experimental.home_memory_idle_minutes !== undefined) {
          merged.home_memory_idle_minutes = entry.info.experimental.home_memory_idle_minutes
        }
      }

      lastSynced = { ...merged }

      return {
        meta: Array.of<unknown>(),
        value: merged,
      }
    },
    write: async (value, context) => {
      const experimental: MediaGenerationPatch = {}

      if (value.image_local_only !== lastSynced.image_local_only) {
        experimental.image_generate = {
          ...experimental.image_generate,
          remote_policy: value.image_local_only ? "local_only" : "ask",
        }
      }

      if (value.image_max_batch_prompts !== lastSynced.image_max_batch_prompts) {
        experimental.image_generate = {
          ...experimental.image_generate,
          max_batch_prompts: value.image_max_batch_prompts,
        }
      }

      if (value.image_timeout_per_image_minutes !== lastSynced.image_timeout_per_image_minutes) {
        experimental.image_generate = {
          ...experimental.image_generate,
          timeout_per_image_minutes: value.image_timeout_per_image_minutes,
        }
      }

      if (value.video_local_only !== lastSynced.video_local_only) {
        experimental.video_generate = { remote_policy: value.video_local_only ? "local_only" : "ask" }
      }

      if (value.home_memory !== lastSynced.home_memory) {
        experimental.home_memory = value.home_memory
      }

      if (value.home_memory_idle_minutes !== lastSynced.home_memory_idle_minutes) {
        experimental.home_memory_idle_minutes = value.home_memory_idle_minutes
      }

      if (Object.keys(experimental).length === 0) return

      await context.sdk.api.experimental.config.update({ experimental })
      lastSynced = { ...value }

      if (experimental.home_memory !== undefined || experimental.home_memory_idle_minutes !== undefined) {
        await refreshHomeMemory()
      }
    },
    onError: (failure) =>
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description:
          failure.kind === "timeout"
            ? language.t("home.sessions.load.timeout")
            : failure.message || language.t("common.requestFailed"),
      }),
  })

  return {
    current: setting.value,
    homeMemoryStatus,
    homeMemoryBusy,
    readHomeMemoryFile: async (filePath: string) => {
      const context = serverCtx()

      if (!context) return ""

      const res = await context.sdk.api
        .rpc(HomeMemoryRpc)
        .read({ path: filePath })
        .catch(() => ({ path: filePath, content: "" }))

      return res.content
    },
    runHomeMemoryNow: async () => {
      const context = serverCtx()

      if (!context || homeMemoryBusy()) return

      setHomeMemoryBusy(true)

      try {
        const res = await context.sdk.api.rpc(HomeMemoryRpc).runNow({})
        await refreshHomeMemory()

        if (res.started && res.sessionID) {
          showToast({
            variant: "success",
            title: language.t("settings.homeMemory.row.run.startedTitle"),
            description: language.t("settings.homeMemory.row.run.startedDescription"),
          })

          return res
        }

        showToast({
          variant: "default",
          title: language.t("settings.homeMemory.row.run.title"),
          description:
            res.reason === "already_ran_today"
              ? language.t("settings.homeMemory.row.run.alreadyRanToday")
              : language.t("settings.homeMemory.row.run.noRecentChats"),
        })

        return res
      } catch (error) {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : language.t("common.requestFailed"),
        })
      } finally {
        setHomeMemoryBusy(false)
      }
    },
    dismissHomeMemoryPrompt: async () => {
      const context = serverCtx()

      if (!context) return

      await context.sdk.api
        .rpc(HomeMemoryRpc)
        .dismissPrompt({})
        .catch(() => undefined)
      await refreshHomeMemory()
    },
    clearHomeMemoryFiles: async () => {
      const context = serverCtx()

      if (!context || homeMemoryBusy()) return

      setHomeMemoryBusy(true)

      try {
        await context.sdk.api.rpc(HomeMemoryRpc).clear({})
        await refreshHomeMemory()
      } catch (error) {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : language.t("common.requestFailed"),
        })
      } finally {
        setHomeMemoryBusy(false)
      }
    },
    update: <K extends keyof MediaGenerationSettingsValues>(key: K, value: MediaGenerationSettingsValues[K]) => {
      setting.select({ ...setting.value(), [key]: value })
    },
  }
}

export type MediaGenerationSettingsController = ReturnType<typeof createServerMediaGenerationController>

export type AlibabaSettingsController = ReturnType<typeof createServerAlibabaController>

export type AntigravitySettingsController = ReturnType<typeof createServerAntigravityController>

export type ShellSettingsController = ReturnType<typeof createServerShellController>

export type CompactionModelSettingsController = ReturnType<typeof createServerCompactionModelController>

export type ObjectivesSettingsController = ReturnType<typeof createServerObjectivesController>

export type SessionRetentionSettingsController = ReturnType<typeof createServerSessionRetentionController>

export type AppearanceSettingsController = ReturnType<typeof createAppearanceSettingsController>

export type SoundSettingsController = ReturnType<typeof createSoundSettingsController>
