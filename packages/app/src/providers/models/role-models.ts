import { createEffect, createMemo, createSignal } from "solid-js"
import { Option, Schema } from "effect"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { isObjectivesExecutionPhase, readSessionRoleModels } from "@opencode/schema/objectives"
import type { ModelSelection } from "@/providers/models/selection"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { useWorkspaceLocation } from "@/workspaces/location"

const PLAN_STORAGE_KEY = "opencode.roleModels.plan"

const EXEC_STORAGE_KEY = "opencode.roleModels.execution"

const StoredRoleModelSchema = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  variant: Schema.optional(Schema.String),
})

export type StoredRoleModel = typeof StoredRoleModelSchema.Type

const decodeStoredRole = Schema.decodeUnknownOption(Schema.fromJsonString(StoredRoleModelSchema))

function loadStoredRoleModel(key: string): StoredRoleModel | undefined {
  if (typeof globalThis.localStorage === "undefined") return undefined

  const raw = globalThis.localStorage.getItem(key)

  if (!raw) return undefined

  return Option.getOrUndefined(decodeStoredRole(raw))
}

function saveStoredRoleModel(key: string, next: StoredRoleModel | undefined) {
  if (typeof globalThis.localStorage === "undefined") return

  if (!next) {
    globalThis.localStorage.removeItem(key)

    return
  }

  const payload = next.variant
    ? { providerID: next.providerID, modelID: next.modelID, variant: next.variant }
    : { providerID: next.providerID, modelID: next.modelID }

  globalThis.localStorage.setItem(key, JSON.stringify(payload))
}

const [planModelDefault, setPlanModelDefaultSignal] = createSignal(loadStoredRoleModel(PLAN_STORAGE_KEY))

const [execModelDefault, setExecModelDefaultSignal] = createSignal(loadStoredRoleModel(EXEC_STORAGE_KEY))

export function toSessionModelMetadata(ref: { providerID: string; id: string; variant?: string }) {
  const entries: Array<[string, string]> = [
    ["providerID", ref.providerID],
    ["id", ref.id],
  ]

  if (ref.variant) entries.push(["variant", ref.variant])

  return Object.fromEntries(entries)
}

export function getPlanModelDefault() {
  return planModelDefault()
}

export function setPlanModelDefault(next: StoredRoleModel | undefined) {
  setPlanModelDefaultSignal(next)
  saveStoredRoleModel(PLAN_STORAGE_KEY, next)
}

export function getExecutionModelDefault() {
  return execModelDefault()
}

export function setExecutionModelDefault(next: StoredRoleModel | undefined) {
  setExecModelDefaultSignal(next)
  saveStoredRoleModel(EXEC_STORAGE_KEY, next)
}

export function createRoleModelSelection(input: {
  role: "plan" | "execution" | "both"
  base: ModelSelection
  sessionID?: () => string | undefined
}): ModelSelection {
  const data = useData()
  const sdk = useServerSDK()

  const findInList = (providerID: string, modelID: string) =>
    input.base.list().find((item) => item.provider.id === providerID && item.id === modelID)

  const resolveCurrent = () => {
    const sid = input.sessionID?.()
    const session = sid ? data.session.get(sid) : undefined
    const roles = readSessionRoleModels(session?.metadata)

    if (input.role === "both") {
      const preferred = isObjectivesExecutionPhase(session?.metadata)
        ? (roles.executionModel ?? roles.planModel)
        : (roles.planModel ?? roles.executionModel)

      if (preferred) {
        const match = findInList(preferred.providerID, preferred.id)

        if (match) return match
      }

      const fallback = planModelDefault() ?? execModelDefault()

      if (fallback) {
        const match = findInList(fallback.providerID, fallback.modelID)

        if (match) return match
      }

      return input.base.current()
    }

    if (input.role === "plan") {
      if (roles.planModel) {
        const match = findInList(roles.planModel.providerID, roles.planModel.id)

        if (match) return match
      }

      const fallback = planModelDefault()

      if (fallback) {
        const match = findInList(fallback.providerID, fallback.modelID)

        if (match) return match
      }

      return input.base.current()
    }

    if (roles.executionModel) {
      const match = findInList(roles.executionModel.providerID, roles.executionModel.id)

      if (match) return match
    }

    const fallback = execModelDefault()

    if (fallback) {
      const match = findInList(fallback.providerID, fallback.modelID)

      if (match) return match
    }

    return input.base.current()
  }

  const resolveVariant = () => {
    const sid = input.sessionID?.()
    const session = sid ? data.session.get(sid) : undefined
    const roles = readSessionRoleModels(session?.metadata)

    if (input.role === "both") {
      const preferred = isObjectivesExecutionPhase(session?.metadata)
        ? (roles.executionModel ?? roles.planModel)
        : (roles.planModel ?? roles.executionModel)

      if (preferred) return preferred.variant

      const stored = planModelDefault() ?? execModelDefault()

      if (stored) return stored.variant

      return input.base.variant.current()
    }

    if (input.role === "plan") {
      if (roles.planModel) return roles.planModel.variant

      const stored = planModelDefault()

      if (stored) return stored.variant

      return input.base.variant.current()
    }

    if (roles.executionModel) return roles.executionModel.variant

    const stored = execModelDefault()

    if (stored) return stored.variant

    return input.base.variant.current()
  }

  const listVariants = () => Object.keys(resolveCurrent()?.variants ?? {})

  const setRoleVariant = (value: string | undefined) => {
    const cur = resolveCurrent()

    if (!cur) return

    const normalized = value && value !== "default" ? value : undefined
    const sid = input.sessionID?.()
    const session = sid ? data.session.get(sid) : undefined

    if (input.role === "both") {
      setPlanModelDefault({ providerID: cur.provider.id, modelID: cur.id, variant: normalized })
      setExecutionModelDefault({ providerID: cur.provider.id, modelID: cur.id, variant: normalized })

      if (sid) {
        const nextRef = toSessionModelMetadata({ providerID: cur.provider.id, id: cur.id, variant: normalized })

        void sdk.api.session
          .update({
            sessionID: sid,
            metadata: { ...(session?.metadata ?? {}), planModel: nextRef, executionModel: nextRef },
          })
          .catch(() => undefined)
        void sdk.api.session
          .switchModel({
            sessionID: sid,
            model: { providerID: cur.provider.id, id: cur.id, variant: normalized },
          })
          .catch(() => undefined)
      }

      input.base.variant.set(normalized)

      return
    }

    if (input.role === "plan") {
      setPlanModelDefault({ providerID: cur.provider.id, modelID: cur.id, variant: normalized })

      if (sid) {
        const nextPlan = toSessionModelMetadata({ providerID: cur.provider.id, id: cur.id, variant: normalized })

        void sdk.api.session
          .update({ sessionID: sid, metadata: { ...(session?.metadata ?? {}), planModel: nextPlan } })
          .catch(() => undefined)

        if (!isObjectivesExecutionPhase(session?.metadata)) {
          input.base.variant.set(normalized)
          void sdk.api.session
            .switchModel({
              sessionID: sid,
              model: { providerID: cur.provider.id, id: cur.id, variant: normalized },
            })
            .catch(() => undefined)
        }
      }

      return
    }

    setExecutionModelDefault({ providerID: cur.provider.id, modelID: cur.id, variant: normalized })

    if (sid) {
      const roles = readSessionRoleModels(session?.metadata)
      const nextExec = toSessionModelMetadata({ providerID: cur.provider.id, id: cur.id, variant: normalized })

      void sdk.api.session
        .update({ sessionID: sid, metadata: { ...(session?.metadata ?? {}), executionModel: nextExec } })
        .catch(() => undefined)

      const inExecution = isObjectivesExecutionPhase(session?.metadata)

      const distinctPlan =
        roles.planModel &&
        (roles.planModel.providerID !== cur.provider.id ||
          roles.planModel.id !== cur.id ||
          (roles.planModel.variant ?? undefined) !== (normalized ?? undefined))

      if (inExecution || !distinctPlan) {
        input.base.variant.set(normalized)
        void sdk.api.session
          .switchModel({
            sessionID: sid,
            model: { providerID: cur.provider.id, id: cur.id, variant: normalized },
          })
          .catch(() => undefined)
      }

      return
    }

    input.base.variant.set(normalized)
  }

  return {
    ...input.base,
    current: resolveCurrent,
    standard: resolveCurrent,
    key: () => {
      const cur = resolveCurrent()

      return cur ? { providerID: cur.provider.id, modelID: cur.id } : input.base.key()
    },
    variant: {
      ...input.base.variant,
      current: (target) => {
        const cur = resolveCurrent()

        if (target && cur && (target.providerID !== cur.provider.id || target.modelID !== cur.id)) {
          return input.base.variant.current(target)
        }

        return resolveVariant()
      },
      list: listVariants,
      set: setRoleVariant,
      cycle: () => {
        const variants = listVariants()

        if (variants.length === 0) return

        const current = resolveVariant()

        if (!current) {
          setRoleVariant(variants[0])

          return
        }

        const idx = variants.indexOf(current)

        setRoleVariant(idx === -1 || idx === variants.length - 1 ? undefined : variants[idx + 1])
      },
    },
    set: (next, options) => {
      if (!next) {
        if (input.role === "both") {
          setPlanModelDefault(undefined)
          setExecutionModelDefault(undefined)
          input.base.set(next, options)

          return
        }

        if (input.role === "plan") {
          setPlanModelDefault(undefined)

          return
        }

        setExecutionModelDefault(undefined)
        input.base.set(next, options)

        return
      }

      const sid = input.sessionID?.()
      const session = sid ? data.session.get(sid) : undefined

      if (input.role === "both") {
        const prev = planModelDefault() ?? execModelDefault()
        const same = prev?.providerID === next.providerID && prev?.modelID === next.modelID
        const variant = same ? prev?.variant : undefined

        setPlanModelDefault({ providerID: next.providerID, modelID: next.modelID, variant })
        setExecutionModelDefault({ providerID: next.providerID, modelID: next.modelID, variant })

        if (sid) {
          const nextRef = toSessionModelMetadata({ providerID: next.providerID, id: next.modelID, variant })

          const nextMeta = {
            ...(session?.metadata ?? {}),
            planModel: nextRef,
            executionModel: nextRef,
          }

          void sdk.api.session.update({ sessionID: sid, metadata: nextMeta }).catch(() => undefined)
          void sdk.api.session
            .switchModel({ sessionID: sid, model: { providerID: next.providerID, id: next.modelID, variant } })
            .catch(() => undefined)
        }

        input.base.set(next, options)

        return
      }

      if (input.role === "plan") {
        const prev = planModelDefault()
        const same = prev?.providerID === next.providerID && prev?.modelID === next.modelID
        const variant = same ? prev?.variant : undefined

        setPlanModelDefault({ providerID: next.providerID, modelID: next.modelID, variant })

        if (sid) {
          const nextPlan = toSessionModelMetadata({ providerID: next.providerID, id: next.modelID, variant })

          const nextMeta = {
            ...(session?.metadata ?? {}),
            planModel: nextPlan,
          }

          void sdk.api.session.update({ sessionID: sid, metadata: nextMeta }).catch(() => undefined)

          if (!isObjectivesExecutionPhase(session?.metadata)) {
            input.base.set(next, options)
            void sdk.api.session
              .switchModel({ sessionID: sid, model: { providerID: next.providerID, id: next.modelID, variant } })
              .catch(() => undefined)
          }
        }

        return
      }

      const prevExec = execModelDefault()
      const sameExec = prevExec?.providerID === next.providerID && prevExec?.modelID === next.modelID
      const execVariant = sameExec ? prevExec?.variant : undefined

      setExecutionModelDefault({ providerID: next.providerID, modelID: next.modelID, variant: execVariant })

      if (sid) {
        const roles = readSessionRoleModels(session?.metadata)

        const nextMeta = {
          ...(session?.metadata ?? {}),
          executionModel: toSessionModelMetadata({
            providerID: next.providerID,
            id: next.modelID,
            variant: execVariant,
          }),
        }

        void sdk.api.session.update({ sessionID: sid, metadata: nextMeta }).catch(() => undefined)

        const inExecution = isObjectivesExecutionPhase(session?.metadata)

        const distinctPlan =
          roles.planModel &&
          (!roles.executionModel ||
            roles.planModel.providerID !== roles.executionModel.providerID ||
            roles.planModel.id !== roles.executionModel.id)

        if (!inExecution && distinctPlan) return
      }

      input.base.set(next, options)
    },
  }
}

const CompactionModelObjectSchema = Schema.Struct({
  providerID: Schema.String,
  model: Schema.String,
  variant: Schema.optional(Schema.String),
})

type CompactionModelConfig = string | typeof CompactionModelObjectSchema.Type

type ParsedCompactionModel = {
  providerID: string
  modelID: string
  variant?: string
}

const decodeCompactionString = Schema.decodeUnknownOption(Schema.String)

const decodeCompactionObject = Schema.decodeUnknownOption(CompactionModelObjectSchema)

function parseCompactionString(str: string): ParsedCompactionModel | undefined {
  const trimmed = str.trim()

  if (!trimmed) return undefined

  const [base, variant] = trimmed.split("#")
  const slash = base.indexOf("/")

  if (slash <= 0 || slash === base.length - 1) return undefined

  const result: ParsedCompactionModel = {
    providerID: base.slice(0, slash),
    modelID: base.slice(slash + 1),
  }

  if (variant) result.variant = variant

  return result
}

function parseCompactionModelRef(raw: CompactionModelConfig): ParsedCompactionModel | undefined {
  const str = Option.getOrUndefined(decodeCompactionString(raw))

  if (str !== undefined) return parseCompactionString(str)

  const obj = Option.getOrUndefined(decodeCompactionObject(raw))

  if (!obj) return undefined

  const result: ParsedCompactionModel = {
    providerID: obj.providerID,
    modelID: obj.model,
  }

  if (obj.variant) result.variant = obj.variant

  return result
}

export type DraftCompactionModel =
  | { kind: "auto" }
  | { kind: "model"; providerID: string; modelID: string; contextWindow: number }

const [draftCompactionModel, setDraftCompactionModelSignal] = createSignal<DraftCompactionModel | undefined>(undefined)

export function getDraftCompactionModel() {
  return draftCompactionModel()
}

export function setDraftCompactionModel(next: DraftCompactionModel | undefined) {
  setDraftCompactionModelSignal(next)
}

export function createCompactionModelSelection(input: {
  base: ModelSelection
  sessionID?: () => string | undefined
  onPickModel?: (picked: { providerID: string; modelID: string; label: string; suggestedContextWindow: number }) => void
}): ModelSelection & {
  readonly isAuto: () => boolean
  readonly isSessionOverride: () => boolean
  readonly raw: () => string
  readonly contextWindow: () => number
  readonly setWithContext: (next: { providerID: string; modelID: string }, contextWindow: number) => void
  readonly resetToAuto: () => void
} {
  const data = useData()
  const sdk = useServerSDK()
  const workspace = useWorkspaceLocation()
  const language = useLanguage()

  createEffect(() => {
    const directory = workspace().directory

    if (!directory) return

    if (data.location.config.list({ directory }) === undefined) {
      void data.location.config.sync({ directory }).catch(() => undefined)
    }
  })

  const serverRef = createMemo(() => {
    const directory = workspace().directory
    const entries = directory ? data.location.config.list({ directory }) : undefined

    if (!entries) return undefined

    return entries
      .flatMap((entry) => {
        if (entry.type !== "document" || !entry.info.compaction?.model) return []

        const parsed = parseCompactionModelRef(entry.info.compaction.model)

        return parsed ? [parsed] : []
      })
      .at(-1)
  })

  const serverContextWindow = createMemo(() => {
    const directory = workspace().directory
    const entries = directory ? data.location.config.list({ directory }) : undefined

    if (!entries) return undefined

    return entries
      .flatMap((entry) => {
        if (entry.type !== "document" || entry.info.compaction?.context_window === undefined) return []

        return [entry.info.compaction.context_window]
      })
      .at(-1)
  })

  const sessionRoles = createMemo(() => {
    const sid = input.sessionID?.()

    if (!sid) return undefined

    return readSessionRoleModels(data.session.get(sid)?.metadata)
  })

  const isSessionOverride = createMemo(() => {
    const sid = input.sessionID?.()

    if (sid) return sessionRoles()?.compactionModel !== undefined

    return draftCompactionModel() !== undefined
  })

  const activeRef = createMemo<ParsedCompactionModel | undefined>(() => {
    const sid = input.sessionID?.()

    if (sid) {
      const roleModel = sessionRoles()?.compactionModel

      if (roleModel === "auto") return undefined

      if (roleModel) {
        const ref: ParsedCompactionModel = { providerID: roleModel.providerID, modelID: roleModel.id }

        if (roleModel.variant) ref.variant = roleModel.variant

        return ref
      }

      return serverRef()
    }

    const draft = draftCompactionModel()

    if (draft?.kind === "auto") return undefined

    if (draft?.kind === "model") return { providerID: draft.providerID, modelID: draft.modelID }

    return serverRef()
  })

  const activeContextWindow = createMemo(() => {
    const sid = input.sessionID?.()

    if (sid) {
      return (
        sessionRoles()?.compactionContextWindow ?? serverContextWindow() ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW
      )
    }

    const draft = draftCompactionModel()

    if (draft?.kind === "model") return draft.contextWindow

    return serverContextWindow() ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW
  })

  const resolveCurrent = () => {
    const ref = activeRef()

    if (!ref) return undefined

    return input.base.list().find((item) => item.provider.id === ref.providerID && item.id === ref.modelID)
  }

  const persistForSession = (next: ParsedCompactionModel | undefined, contextWindow?: number) => {
    const sid = input.sessionID?.()

    if (!sid) {
      if (!next) {
        setDraftCompactionModel({ kind: "auto" })

        return
      }

      setDraftCompactionModel({
        kind: "model",
        providerID: next.providerID,
        modelID: next.modelID,
        contextWindow: contextWindow ?? activeContextWindow(),
      })

      return
    }

    const session = data.session.get(sid)
    const { compactionContextWindow: _prevCtx, ...baseMeta } = session?.metadata ?? {}

    const nextMeta =
      next && contextWindow !== undefined
        ? {
            ...baseMeta,
            compactionModel: toSessionModelMetadata({ providerID: next.providerID, id: next.modelID }),
            compactionContextWindow: contextWindow,
          }
        : {
            ...baseMeta,
            compactionModel: next ? toSessionModelMetadata({ providerID: next.providerID, id: next.modelID }) : "auto",
          }

    void sdk.api.session
      .update({ sessionID: sid, metadata: nextMeta })
      .catch((cause: unknown) => {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: formatServerError(cause, language.t),
        })
      })
  }

  return {
    ...input.base,
    current: resolveCurrent,
    standard: resolveCurrent,
    key: () => {
      const ref = activeRef()

      return ref ? { providerID: ref.providerID, modelID: ref.modelID } : undefined
    },
    variant: {
      ...input.base.variant,
      current: () => activeRef()?.variant,
    },
    isAuto: () => activeRef() === undefined,
    isSessionOverride,
    raw: () => {
      const ref = activeRef()

      if (!ref) return ""

      return `${ref.providerID}/${ref.modelID}${ref.variant ? `#${ref.variant}` : ""}`
    },
    contextWindow: activeContextWindow,
    setWithContext: (next, contextWindow) => {
      persistForSession({ providerID: next.providerID, modelID: next.modelID }, contextWindow)
    },
    resetToAuto: () => persistForSession(undefined),
    set: (next) => {
      if (!next) {
        persistForSession(undefined)

        return
      }

      if (input.onPickModel) {
        const match = input.base.list().find((item) => item.provider.id === next.providerID && item.id === next.modelID)

        const label = match ? `${match.provider.name} / ${match.name}` : `${next.providerID}/${next.modelID}`

        const suggested =
          match?.limit.context && match.limit.context > 0 ? match.limit.context : activeContextWindow()

        input.onPickModel({
          providerID: next.providerID,
          modelID: next.modelID,
          label,
          suggestedContextWindow: suggested,
        })

        return
      }

      persistForSession({ providerID: next.providerID, modelID: next.modelID }, activeContextWindow())
    },
  }
}
