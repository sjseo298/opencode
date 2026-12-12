export * as ObjectivesView from "./objectives.js"

import { Option, Schema } from "effect"
import { Model } from "./model.js"
import { AgyNotifyResultSchema } from "./persistent-pty.js"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"
import type { SessionMetadata } from "./session-metadata.js"

export type ObjectiveStatus =
  | "pending"
  | "exploring"
  | "blocked"
  | "resolved"
  | "discarded"
  | "cancelled"

export interface DelegationView {
  mode: "main" | "subagent"
  justification?: string
}

export interface TertiaryObjectiveView {
  id: string
  title: string
  status: ObjectiveStatus
  rationale: string
  delegation?: DelegationView
  blocker?: string
  validationProof?: string
}

export interface SecondaryObjectiveView {
  id: string
  title: string
  status: ObjectiveStatus
  rationale: string
  delegation?: DelegationView
  blocker?: string
  validationProof?: string
  affectedResources?: {
    files?: string[]
    services?: string[]
    envs?: string[]
    dbSchemas?: string[]
  }
  children?: TertiaryObjectiveView[]
}

export type PrimaryObjectiveStatus =
  | "pending"
  | "investigating"
  | "exploring"
  | "resolved"
  | "presented_awaiting_confirmation"

export type FindingLifecycle = "NEW" | "EXTENDED" | "SUBSUMED"

export type OptionStatusView = "PENDING" | "EXPLORING" | "DISCARDED" | "SUCCESSFUL" | "CANCELLED"

export interface DoDCriterionView {
  id: string
  statement: string
  verifiableBy?: string
  satisfiedBy?: string[]
  proofRef?: string
}

export interface FindingView {
  id: string
  title: string
  lifecycle: FindingLifecycle
  status?: string
  result: string
  soRef?: string
  evidenceType?: string
  delegation?: DelegationView
}

export interface OptionView {
  id: string
  statement: string
  status: OptionStatusView
  result?: string
  reason?: string
}

export interface FingerprintView {
  key: string
  symptom: string
  soRef?: string
  status?: string
  fixRef?: string
}

export interface ContextMetricsView {
  tokensUsed?: number
  contextWindow?: number
  percentUsed?: number
  recommendFreshSession?: boolean
}

export interface ExecutionModelView {
  providerID: string
  id: string
  variant?: string
}

export interface SessionRoleModels {
  planModel?: ExecutionModelView
  executionModel?: ExecutionModelView
  /**
   * Per-session compaction model override.
   * - `ExecutionModelView`: use this dedicated model for this session.
   * - `"auto"`: no dedicated model (overrides any global `compaction.model`): the summary is written by the
   *   session's execution-model role when configured, falling back to the session's active model otherwise.
   * - `undefined`: inherit the global `compaction.model` setting.
   */
  compactionModel?: ExecutionModelView | "auto"
  /** Per-session context window (tokens) override for `compactionModel`. */
  compactionContextWindow?: number
}

const decodeModelRefOption = Schema.decodeUnknownOption(Model.Ref)

/**
 * Normalizes a model variant string for comparison and display.
 * Core resolves an omitted variant to `"default"`, so `undefined`, `""`, and `"default"` are equivalent.
 */
export function normalizeModelVariant(variant: string | undefined): string | undefined {
  const trimmed = variant?.trim()
  if (!trimmed || trimmed.toLowerCase() === "default") return undefined
  return trimmed
}

/** Safely decodes a persisted `session.metadata.planModel`, `executionModel`, or `compactionModel` reference. */
export function normalizeSessionModelRef(raw: unknown): ExecutionModelView | undefined {
  const decoded = Option.getOrUndefined(decodeModelRefOption(raw))
  if (!decoded) return undefined
  const variant = normalizeModelVariant(decoded.variant)
  return {
    providerID: decoded.providerID,
    id: decoded.id,
    ...(variant ? { variant } : {}),
  }
}

/** Parses a `compaction.model` config entry (`"provider/id#variant"` or `{ providerID, model, variant? }`). */
export function normalizeConfiguredCompactionModel(
  raw: string | { readonly providerID: string; readonly model: string; readonly variant?: string } | undefined,
): ExecutionModelView | undefined {
  if (!raw) return undefined
  if (typeof raw === "string") {
    const [base, variant] = raw.split("#")
    const slash = base.indexOf("/")
    if (slash <= 0) return undefined
    const normalized = normalizeModelVariant(variant)
    return {
      providerID: base.slice(0, slash),
      id: base.slice(slash + 1),
      ...(normalized ? { variant: normalized } : {}),
    }
  }
  const normalized = normalizeModelVariant(raw.variant)
  return {
    providerID: raw.providerID,
    id: raw.model,
    ...(normalized ? { variant: normalized } : {}),
  }
}

/** Reads the per-session Plan, Execution, and Compaction models from `session.metadata`. */
export function readSessionRoleModels(metadata: SessionMetadata | undefined): SessionRoleModels {
  const planModel = normalizeSessionModelRef(metadata?.planModel)
  const objectives = normalizePrimaryObjectiveView(metadata?.objectives)
  const executionModel = normalizeSessionModelRef(metadata?.executionModel) ?? objectives?.executionModel
  const rawCompaction = metadata?.compactionModel
  const compactionModel = rawCompaction === "auto" ? "auto" : normalizeSessionModelRef(rawCompaction)
  const rawCompactionCtx = metadata?.compactionContextWindow
  const compactionContextWindow =
    typeof rawCompactionCtx === "number" && Number.isInteger(rawCompactionCtx) && rawCompactionCtx > 0
      ? rawCompactionCtx
      : undefined
  return {
    ...(planModel ? { planModel } : {}),
    ...(executionModel ? { executionModel } : {}),
    ...(compactionModel ? { compactionModel } : {}),
    ...(compactionContextWindow !== undefined ? { compactionContextWindow } : {}),
  }
}

/** True when the session's Objectives Protocol plan has been approved and is in execution phase. */
export function isObjectivesExecutionPhase(metadata: SessionMetadata | undefined): boolean {
  const po = normalizePrimaryObjectiveView(metadata?.objectives)
  return Boolean(po?.approvedByUser && po.status !== "presented_awaiting_confirmation")
}

/** Structural equality check for two model references (treating omitted and `"default"` variants as equal). */
export function sameModelRef(a: ExecutionModelView | undefined, b: ExecutionModelView | undefined): boolean {
  if (!a || !b) return false
  return (
    a.providerID === b.providerID &&
    a.id === b.id &&
    normalizeModelVariant(a.variant) === normalizeModelVariant(b.variant)
  )
}

export const LOCAL_MODEL_SWITCH_DEFAULTS = {
  switchDelayMs: 5_000,
  readyTimeoutMs: 90_000,
} as const

const LOCAL_PROVIDER_IDS = new Set([
  "llamacpp",
  "llama.cpp",
  "llama-cpp",
  "mlx",
  "ollama",
  "lmstudio",
  "lm-studio",
  "splash",
  "esca",
  "local",
])

/**
 * Returns true when the provider ID or endpoint URL belongs to a local inference server
 * (llama.cpp, llamacppselector, MLX, Ollama, LM Studio, or localhost/127.0.0.1/::1).
 */
export function isLocalModelProvider(providerID: string | undefined, baseURL?: string): boolean {
  if (providerID) {
    const normalized = providerID.trim().toLowerCase()
    if (LOCAL_PROVIDER_IDS.has(normalized)) return true
  }
  if (!baseURL) return false
  try {
    const host = new URL(baseURL).hostname.toLowerCase()
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0"
  } catch {
    return false
  }
}

/** Extracts the summary text from the most recent completed compaction message. */
export function extractLatestCompactionSummary(
  messages: ReadonlyArray<{ readonly type?: string; readonly status?: string; readonly summary?: string }> | undefined,
): string | undefined {
  if (!messages?.length) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type === "compaction" && msg.status === "completed" && typeof msg.summary === "string") {
      const trimmed = msg.summary.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

/**
 * Returns true when a user chat message explicitly requests starting a new plan / replanning cycle.
 * Used by the Objectives Protocol to mechanically force escalation from the execution model back
 * to the planning model (via compaction + model switch) instead of letting the execution model
 * author a new plan directly.
 */
export function isExplicitNewPlanPrompt(text: string): boolean {
  const normalized = text.trim()
  if (!normalized) return false
  return (
    /\b(nuevo\s+plan|plan\s+nuevo|otro\s+plan|new\s+plan|another\s+plan|fresh\s+plan)\b/i.test(normalized) ||
    /\b(empezar|comenzar|iniciar|crear|hacer|armar|definir)\s+(un\s+)?(nuevo\s+)?plan\b/i.test(normalized) ||
    /\b(start|create|make|begin|build)\s+(a\s+)?(new|fresh)\s+plan\b/i.test(normalized) ||
    /\b(re-?planific\w*|re-?plan)\b/i.test(normalized)
  )
}

/**
 * Builds the canonical user handoff prompt delivered to the execution model after plan approval.
 * When `compactionSummary` is present (execution model differs from planning model), embeds the
 * summary produced by the compaction model before handing control to the execution model.
 */
export function buildExecutionHandoffPrompt(input: {
  mode: "same_session" | "fresh_session"
  compactionSummary?: string
  treeSummary?: string
  executionModelLabel?: string
  planModelLabel?: string
}): string {
  const roleReminder = input.executionModelLabel
    ? `Rol activo: MODELO EJECUTOR (${input.executionModelLabel}). Puedes ejecutar el plan aprobado y realizar ajustes menores sobre este mismo plan ('add_secondary'/'update_secondary'). ` +
      `Tienes ESTRICTAMENTE PROHIBIDO (bloqueado mecánicamente) iniciar o presentar un nuevo plan ('set_primary'/'present_plan'): si el usuario solicita un nuevo plan o una tarea no relacionada, invoca INMEDIATAMENTE objective_manage({ action: 'request_replan', reason, userRequest }) y detente para compactar y devolver el control al modelo de planificación${input.planModelLabel ? ` (${input.planModelLabel})` : ""}.`
    : undefined

  const parts: string[] = []
  if (input.mode === "same_session") {
    parts.push("Plan aprobado explícitamente por el usuario.")
    if (input.compactionSummary) {
      const summaryHeader = input.executionModelLabel
        ? "Resumen de lo realizado anteriormente (compactación previa al cambio de modelo):"
        : "Resumen de lo realizado anteriormente (compactación previa al inicio de la ejecución):"
      parts.push(`${summaryHeader}\n\n${input.compactionSummary}`)
    }
    parts.push(
      input.executionModelLabel
        ? `Ahora tienes el control como modelo ejecutor (${input.executionModelLabel}). Procede con la ejecución de SO-1.`
        : "Procede con la ejecución de SO-1.",
    )
    if (roleReminder) parts.push(roleReminder)
    return parts.join("\n\n")
  }

  parts.push("Plan de objetivos aprobado por el usuario.")
  if (input.compactionSummary) {
    parts.push(
      `Resumen de lo realizado en la sesión de planeación (compactación previa al cambio de modelo):\n\n${input.compactionSummary}`,
    )
  }
  if (input.treeSummary) parts.push(input.treeSummary)
  if (input.executionModelLabel) {
    parts.push(
      `Ahora tienes el control como modelo ejecutor (${input.executionModelLabel}). No lo cambies salvo instrucción explícita.`,
    )
  }
  if (roleReminder) parts.push(roleReminder)
  parts.push(
    "Instrucción: Sincronízate con el Protocolo de Objetivos (action: 'sync') y comienza la ejecución de las tareas planificadas.",
  )
  return parts.join("\n\n")
}

/**
 * Builds the canonical user handoff prompt delivered to the planning model when the execution
 * model mechanically escalates a new request that requires a fresh planning cycle (`request_replan`).
 */
export type ObjectivesContextMode = "compact" | "keep_full"
export type ReplanContextMode = ObjectivesContextMode

export const ObjectivesHandoffInputSchema = Schema.Struct({
  sessionID: Schema.String,
  mode: Schema.Literals(["same_session", "fresh_session", "approve_only"]),
  executionModel: optional(Model.Ref),
  compactionModel: optional(Schema.Union([Schema.Literal("auto"), Model.Ref])),
  contextMode: optional(Schema.Literals(["compact", "keep_full"])),
}).annotate({ identifier: "ObjectivesView.HandoffInput" })

export const ObjectivesHandoffOutputSchema = Schema.Struct({
  ok: Schema.Boolean,
  targetSessionID: optional(Schema.String),
  compacted: Schema.Boolean,
  compactionSummary: optional(Schema.String),
  notifiedAgy: optional(AgyNotifyResultSchema),
  error: optional(Schema.String),
}).annotate({ identifier: "ObjectivesView.HandoffOutput" })

export type ObjectivesHandoffOutput = typeof ObjectivesHandoffOutputSchema.Type

export const PendingReplanRequestSchema = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  userRequest: Schema.String,
  planModelLabel: optional(Schema.String),
  executionModelLabel: optional(Schema.String),
  requestedAt: Schema.Number,
}).annotate({ identifier: "ObjectivesView.PendingReplanRequest" })

export type PendingReplanRequestView = typeof PendingReplanRequestSchema.Type

const decodePendingReplanOption = Schema.decodeUnknownOption(PendingReplanRequestSchema)

/** Safely decodes `session.metadata.pendingReplan` when a replanning context choice is awaiting user input. */
export function readPendingReplanRequest(
  metadata: SessionMetadata | undefined,
): PendingReplanRequestView | undefined {
  if (!metadata?.pendingReplan) return undefined
  return Option.getOrUndefined(decodePendingReplanOption(metadata.pendingReplan))
}

export const ObjectivesReplanConfirmInputSchema = Schema.Struct({
  sessionID: Schema.String,
  contextMode: Schema.Literals(["compact", "keep_full"]),
}).annotate({ identifier: "ObjectivesView.ReplanConfirmInput" })

export const ObjectivesReplanCancelInputSchema = Schema.Struct({
  sessionID: Schema.String,
}).annotate({ identifier: "ObjectivesView.ReplanCancelInput" })

export const ObjectivesReplanCancelOutputSchema = Schema.Struct({
  ok: Schema.Boolean,
}).annotate({ identifier: "ObjectivesView.ReplanCancelOutput" })

/**
 * Canonical server-owned RPC for atomic plan approval / replanning context handoff.
 * Guarantees fail-closed ordering: settle -> optional compact (wait for session.compaction.ended) ->
 * switchModel / session.create -> deliver handoff prompt.
 */
export const ObjectivesHandoffRpc = Rpc.define({
  id: "objectives.handoff",
  methods: {
    approveAndHandoff: {
      input: Schema.toStandardSchemaV1(ObjectivesHandoffInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesHandoffOutputSchema),
    },
    confirmReplan: {
      input: Schema.toStandardSchemaV1(ObjectivesReplanConfirmInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesHandoffOutputSchema),
    },
    cancelReplan: {
      input: Schema.toStandardSchemaV1(ObjectivesReplanCancelInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesReplanCancelOutputSchema),
    },
  },
  events: {},
})

export const ObjectivesExternalActionSchema = Schema.Literals([
  "set_primary",
  "update_primary",
  "add_secondary",
  "update_secondary",
  "add_tertiary",
  "update_tertiary",
  "add_finding",
  "update_finding",
  "add_option",
  "update_option",
  "update_dod",
  "present_plan",
  "complete_primary",
  "audit",
]).annotate({ identifier: "ObjectivesView.ExternalAction" })

export type ObjectivesExternalAction = typeof ObjectivesExternalActionSchema.Type

export const ObjectivesExternalGuideInputSchema = Schema.Struct({}).annotate({
  identifier: "ObjectivesView.ExternalGuideInput",
})

export const ObjectivesExternalGuideOutputSchema = Schema.Struct({
  protocolVersion: Schema.String,
  protocolHash: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  guideMarkdown: Schema.String,
  allowedPlanningActions: Schema.Array(Schema.String),
  blockedExecutionActions: Schema.Array(Schema.String),
}).annotate({ identifier: "ObjectivesView.ExternalGuideOutput" })

export type ObjectivesExternalGuideOutput = typeof ObjectivesExternalGuideOutputSchema.Type

export const ObjectivesExternalActionInputSchema = Schema.Struct({
  sessionID: Schema.String,
  action: ObjectivesExternalActionSchema,
  payload: optional(Schema.Record(Schema.String, Schema.Unknown)),
  followHandoff: optional(Schema.Boolean),
}).annotate({ identifier: "ObjectivesView.ExternalActionInput" })

export type ObjectivesExternalActionInput = typeof ObjectivesExternalActionInputSchema.Type

export const ObjectivesExternalActionOutputSchema = Schema.Struct({
  ok: Schema.Boolean,
  sessionID: Schema.String,
  status: optional(Schema.String),
  approvedByUser: optional(Schema.Boolean),
  previousPlanState: optional(Schema.Literals(["none", "resolved", "unapproved_draft", "active_replaced"])),
  previousPlanTitle: optional(Schema.String),
  message: Schema.String,
  tree: optional(Schema.Record(Schema.String, Schema.Unknown)),
  audit: optional(Schema.Record(Schema.String, Schema.Unknown)),
  error: optional(Schema.String),
}).annotate({ identifier: "ObjectivesView.ExternalActionOutput" })

export type ObjectivesExternalActionOutput = typeof ObjectivesExternalActionOutputSchema.Type

export const ObjectivesExternalStatusInputSchema = Schema.Struct({
  sessionID: Schema.String,
  followHandoff: optional(Schema.Boolean),
}).annotate({ identifier: "ObjectivesView.ExternalStatusInput" })

export type ObjectivesExternalStatusInput = typeof ObjectivesExternalStatusInputSchema.Type

export const ObjectivesExternalStatusOutputSchema = Schema.Struct({
  found: Schema.Boolean,
  requestedSessionID: Schema.String,
  resolvedSessionID: Schema.String,
  handedOffToSessionID: optional(Schema.String),
  lineage: Schema.Array(Schema.String),
  sessionTitle: optional(Schema.String),
  status: optional(Schema.String),
  approvedByUser: optional(Schema.Boolean),
  tree: optional(Schema.Record(Schema.String, Schema.Unknown)),
  audit: optional(Schema.Record(Schema.String, Schema.Unknown)),
  summary: Schema.String,
}).annotate({ identifier: "ObjectivesView.ExternalStatusOutput" })

export type ObjectivesExternalStatusOutput = typeof ObjectivesExternalStatusOutputSchema.Type

export const ObjectivesExternalReportOutputSchema = Schema.Struct({
  found: Schema.Boolean,
  requestedSessionID: Schema.String,
  resolvedSessionID: Schema.String,
  handedOffToSessionID: optional(Schema.String),
  lineage: Schema.Array(Schema.String),
  sessionTitle: optional(Schema.String),
  status: optional(Schema.String),
  approvedByUser: optional(Schema.Boolean),
  projectionMarkdown: Schema.String,
  tree: optional(Schema.Record(Schema.String, Schema.Unknown)),
  audit: optional(Schema.Record(Schema.String, Schema.Unknown)),
}).annotate({ identifier: "ObjectivesView.ExternalReportOutput" })

export type ObjectivesExternalReportOutput = typeof ObjectivesExternalReportOutputSchema.Type

/**
 * Canonical RPC for external planning clients (MCP stdio & Streamable HTTP) to read the live
 * Objectives Protocol specification, author draft plans for OpenCode to approve & execute,
 * and inspect execution status/reports (including Fresh Session handoff lineage).
 */
export const ObjectivesExternalRpc = Rpc.define({
  id: "objectives.external",
  methods: {
    getGuide: {
      input: Schema.toStandardSchemaV1(ObjectivesExternalGuideInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesExternalGuideOutputSchema),
    },
    applyPlanningAction: {
      input: Schema.toStandardSchemaV1(ObjectivesExternalActionInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesExternalActionOutputSchema),
    },
    getStatus: {
      input: Schema.toStandardSchemaV1(ObjectivesExternalStatusInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesExternalStatusOutputSchema),
    },
    exportReport: {
      input: Schema.toStandardSchemaV1(ObjectivesExternalStatusInputSchema),
      output: Schema.toStandardSchemaV1(ObjectivesExternalReportOutputSchema),
    },
  },
  events: {},
})

export function buildReplanHandoffPrompt(input: {
  reason: string
  userRequest: string
  planModelLabel?: string
  compactionSummary?: string
  contextMode?: ReplanContextMode
}): string {
  const modeNote =
    input.contextMode === "keep_full"
      ? "Se ha solicitado un nuevo ciclo de planificación (escalación mecánica desde el modelo ejecutor conservando TODO el contexto completo de la sesión actual por decisión del usuario, sin compactar)."
      : "Se ha solicitado un nuevo ciclo de planificación (escalación mecánica desde el modelo ejecutor tras compactar el contexto previo)."
  const parts: string[] = [modeNote, `Motivo de la re-planificación: ${input.reason}`]
  if (input.compactionSummary) {
    parts.push(
      `Resumen de lo realizado anteriormente (compactación previa al regreso al modelo de planificación):\n\n${input.compactionSummary}`,
    )
  }
  parts.push(`Solicitud del usuario a planificar:\n${input.userRequest}`)
  if (input.planModelLabel) {
    parts.push(`Ahora tienes el control como modelo de planificación (${input.planModelLabel}).`)
  }
  parts.push(
    "Instrucción: Investiga lo necesario (exploración de solo lectura permitida), define el nuevo Plan de Objetivos (`set_primary` / `add_secondary`) y preséntalo al usuario con `present_plan` antes de ejecutar cambios.",
  )
  return parts.join("\n\n")
}

export interface PrimaryObjectiveView {
  title: string
  status: PrimaryObjectiveStatus
  definitionOfDone: string
  approvedByUser?: boolean
  originSessionID?: string
  // Model picked in the plan-approval dialog for executing the plan; it may
  // differ from the model that authored the plan and survives fresh-session handoff.
  executionModel?: ExecutionModelView
  secondaries: SecondaryObjectiveView[]
  dodCriteria?: DoDCriterionView[]
  findings?: FindingView[]
  options?: OptionView[]
  fingerprints?: FingerprintView[]
  checkpointNote?: string
  contextMetrics?: ContextMetricsView
}

const ObjectiveStatusSchema = Schema.Literals([
  "pending",
  "exploring",
  "blocked",
  "resolved",
  "discarded",
  "cancelled",
])

const DelegationSchema = Schema.Struct({
  mode: Schema.Literals(["main", "subagent"]),
  justification: optional(Schema.String),
})

const TertiarySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: optional(ObjectiveStatusSchema),
  rationale: optional(Schema.String),
  delegation: optional(DelegationSchema),
  blocker: optional(Schema.String),
  validationProof: optional(Schema.String),
})

const AffectedResourcesSchema = Schema.Struct({
  files: optional(Schema.Array(Schema.String)),
  services: optional(Schema.Array(Schema.String)),
  envs: optional(Schema.Array(Schema.String)),
  dbSchemas: optional(Schema.Array(Schema.String)),
})

const SecondarySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: optional(ObjectiveStatusSchema),
  rationale: optional(Schema.String),
  delegation: optional(DelegationSchema),
  blocker: optional(Schema.String),
  validationProof: optional(Schema.String),
  affectedResources: optional(AffectedResourcesSchema),
  children: optional(Schema.Array(TertiarySchema)),
})

const DodCriterionSchema = Schema.Struct({
  id: Schema.String,
  statement: Schema.String,
  verifiableBy: optional(Schema.String),
  satisfiedBy: optional(Schema.Array(Schema.String)),
  proofRef: optional(Schema.String),
})

const FindingSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  lifecycle: optional(Schema.Literals(["NEW", "EXTENDED", "SUBSUMED"])),
  status: optional(Schema.String),
  result: optional(Schema.String),
  soRef: optional(Schema.String),
  evidenceType: optional(Schema.String),
  delegation: optional(DelegationSchema),
})

const OptionSchema = Schema.Struct({
  id: Schema.String,
  statement: Schema.String,
  status: optional(Schema.Literals(["PENDING", "EXPLORING", "DISCARDED", "SUCCESSFUL", "CANCELLED"])),
  result: optional(Schema.String),
  reason: optional(Schema.String),
})

const FingerprintSchema = Schema.Struct({
  key: Schema.String,
  symptom: Schema.String,
  soRef: optional(Schema.String),
  status: optional(Schema.String),
  fixRef: optional(Schema.String),
})

const ContextMetricsSchema = Schema.Struct({
  tokensUsed: optional(Schema.Number),
  contextWindow: optional(Schema.Number),
  percentUsed: optional(Schema.Number),
  recommendFreshSession: optional(Schema.Boolean),
})

export const RawPrimaryObjectiveSchema = Schema.Struct({
  title: Schema.String,
  status: optional(
    Schema.Literals(["pending", "investigating", "exploring", "resolved", "presented_awaiting_confirmation"]),
  ),
  definitionOfDone: optional(Schema.String),
  approvedByUser: optional(Schema.Boolean),
  originSessionID: optional(Schema.String),
  executionModel: optional(Model.Ref),
  secondaries: optional(Schema.Array(SecondarySchema)),
  dodCriteria: optional(Schema.Array(DodCriterionSchema)),
  dod: optional(Schema.Array(DodCriterionSchema)),
  findings: optional(Schema.Array(FindingSchema)),
  options: optional(Schema.Array(OptionSchema)),
  fingerprints: optional(Schema.Array(FingerprintSchema)),
  checkpointNote: optional(Schema.String),
  contextMetrics: optional(ContextMetricsSchema),
}).annotate({ identifier: "Objectives.PrimaryView" })

const decodeRawObjectives = Schema.decodeUnknownOption(RawPrimaryObjectiveSchema)

export function isObjectiveClosed(status: ObjectiveStatus): boolean {
  return status === "resolved" || status === "discarded" || status === "cancelled"
}

export function normalizePrimaryObjectiveView(rawObjectives: unknown): PrimaryObjectiveView | undefined {
  const decoded = decodeRawObjectives(rawObjectives)

  if (Option.isNone(decoded) || !decoded.value.title) return undefined

  const raw = decoded.value
  const initialStatus: PrimaryObjectiveStatus = raw.status ?? "exploring"

  const secondaries: SecondaryObjectiveView[] = (raw.secondaries ?? []).map((s) => ({
    id: s.id,
    title: s.title,
    status: s.status ?? "pending",
    rationale: s.rationale ?? "",
    delegation: s.delegation ? { mode: s.delegation.mode, justification: s.delegation.justification } : undefined,
    blocker: s.blocker,
    validationProof: s.validationProof,
    affectedResources: s.affectedResources
      ? {
          files: s.affectedResources.files ? [...s.affectedResources.files] : undefined,
          services: s.affectedResources.services ? [...s.affectedResources.services] : undefined,
          envs: s.affectedResources.envs ? [...s.affectedResources.envs] : undefined,
          dbSchemas: s.affectedResources.dbSchemas ? [...s.affectedResources.dbSchemas] : undefined,
        }
      : undefined,
    children:
      s.children && s.children.length > 0
        ? s.children.map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status ?? "pending",
            rationale: t.rationale ?? "",
            delegation: t.delegation ? { mode: t.delegation.mode, justification: t.delegation.justification } : undefined,
            blocker: t.blocker,
            validationProof: t.validationProof,
          }))
        : undefined,
  }))

  const hasOpenChild = secondaries.some(
    (s) => !isObjectiveClosed(s.status) || (s.children ?? []).some((t) => !isObjectiveClosed(t.status)),
  )

  const allChildrenClosed =
    secondaries.length > 0 &&
    secondaries.every((s) => isObjectiveClosed(s.status) && (s.children ?? []).every((t) => isObjectiveClosed(t.status)))

  const status: PrimaryObjectiveStatus =
    initialStatus === "resolved" && hasOpenChild
      ? "exploring"
      : initialStatus !== "resolved" &&
          initialStatus !== "investigating" &&
          initialStatus !== "presented_awaiting_confirmation" &&
          allChildrenClosed
        ? "resolved"
        : initialStatus

  const rawDod = raw.dodCriteria ?? raw.dod

  const dodCriteria: DoDCriterionView[] | undefined =
    rawDod && rawDod.length > 0
      ? rawDod.map((d) => ({
          id: d.id,
          statement: d.statement,
          verifiableBy: d.verifiableBy,
          satisfiedBy: d.satisfiedBy ? [...d.satisfiedBy] : undefined,
          proofRef: d.proofRef,
        }))
      : undefined

  const findings: FindingView[] | undefined =
    raw.findings && raw.findings.length > 0
      ? raw.findings.map((f) => ({
          id: f.id,
          title: f.title,
          lifecycle: f.lifecycle ?? "NEW",
          status: f.status,
          result: f.result ?? "",
          soRef: f.soRef,
          evidenceType: f.evidenceType,
          delegation: f.delegation ? { mode: f.delegation.mode, justification: f.delegation.justification } : undefined,
        }))
      : undefined

  const options: OptionView[] | undefined =
    raw.options && raw.options.length > 0
      ? raw.options.map((o) => ({
          id: o.id,
          statement: o.statement,
          status: o.status ?? "PENDING",
          result: o.result,
          reason: o.reason,
        }))
      : undefined

  const fingerprints: FingerprintView[] | undefined =
    raw.fingerprints && raw.fingerprints.length > 0
      ? raw.fingerprints.map((fp) => ({
          key: fp.key,
          symptom: fp.symptom,
          soRef: fp.soRef,
          status: fp.status,
          fixRef: fp.fixRef,
        }))
      : undefined

  return {
    title: raw.title,
    status,
    definitionOfDone: raw.definitionOfDone ?? "",
    approvedByUser: raw.approvedByUser,
    originSessionID: raw.originSessionID,
    executionModel: raw.executionModel ? { ...raw.executionModel } : undefined,
    secondaries,
    dodCriteria,
    findings,
    options,
    fingerprints,
    checkpointNote: raw.checkpointNote,
    contextMetrics: raw.contextMetrics ? { ...raw.contextMetrics } : undefined,
  }
}

export function normalizeSessionObjectives(metadata: SessionMetadata | undefined): PrimaryObjectiveView | undefined {
  return normalizePrimaryObjectiveView(metadata?.objectives)
}

export function activeSecondaryObjective(po: PrimaryObjectiveView | undefined): SecondaryObjectiveView | undefined {
  if (!po) return undefined

  return (
    po.secondaries.find((s) => s.status === "exploring" || s.status === "blocked") ??
    po.secondaries.find((s) => s.status === "pending") ??
    po.secondaries.findLast((s) => s.status === "resolved") ??
    po.secondaries[0]
  )
}

export function formatTreeSummary(po: PrimaryObjectiveView | undefined): string {
  if (!po || !po.title) return ""
  const lines: string[] = ["### Active Objective Tree", `**Primary Objective:** ${po.title}`]

  if (po.definitionOfDone) {
    lines.push(`**Definition of Done (DoD):** ${po.definitionOfDone}`)
  }

  if (po.secondaries.length > 0) {
    lines.push("", "**Secondary Objectives:**")

    for (const so of po.secondaries) {
      const del = so.delegation?.mode ? ` [${so.delegation.mode}]` : ""
      lines.push(`- **${so.id}** [${so.status.toUpperCase()}]${del} ${so.title}`)

      if (so.rationale) lines.push(`  - *Rationale:* ${so.rationale}`)
    }
  }

  if (po.findings && po.findings.length > 0) {
    lines.push("", "**Exploration Findings:**")

    for (const f of po.findings) {
      lines.push(`- **${f.id}**: ${f.title}`)

      if (f.result) lines.push(`  - *Result:* ${f.result}`)
    }
  }

  return lines.join("\n")
}

export function cloneObjectivesForFreshSession(
  metadata: SessionMetadata | undefined,
  originSessionID: string,
): Record<string, unknown> {
  const raw = metadata?.objectives
  const cloned =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (JSON.parse(JSON.stringify(raw)) as Record<string, unknown>)
      : {}

  // executionModel (if set at approval time) is preserved by the deep clone so the
  // fresh session can switch to the model the user chose to execute the plan.
  return {
    ...cloned,
    status: "exploring",
    approvedByUser: true,
    originSessionID,
    phase: { paused: false, reason: "Transferred to fresh session" },
  }
}

export function prepareObjectivesRefinementMetadata(metadata: SessionMetadata | undefined): Record<string, unknown> {
  const base: Record<string, unknown> = metadata ? { ...metadata } : {}
  const raw = metadata?.objectives

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const cloned = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
    delete cloned.planPresentedAt

    const prevPhase =
      cloned.phase && typeof cloned.phase === "object" && !Array.isArray(cloned.phase)
        ? (cloned.phase as Record<string, unknown>)
        : {}

    base.objectives = {
      ...cloned,
      status: "investigating",
      approvedByUser: false,
      phase: {
        ...prevPhase,
        paused: false,
        reason: "Ajustes solicitados por el usuario",
      },
    }
  }

  base.planRefinementRequested = true

  return base
}
