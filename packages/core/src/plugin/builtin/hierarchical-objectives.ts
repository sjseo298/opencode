import { createHash } from "node:crypto"
import { Message } from "@opencode/ai/effect"
import {
  buildExecutionHandoffPrompt,
  buildReplanHandoffPrompt,
  cloneObjectivesForFreshSession,
  formatTreeSummary,
  isExplicitNewPlanPrompt,
  isObjectivesExecutionPhase,
  normalizeModelVariant,
  ObjectivesExternalRpc,
  ObjectivesHandoffRpc,
  readPendingReplanRequest,
  readSessionRoleModels,
  sameModelRef,
  type ObjectivesContextMode,
  type ObjectivesHandoffOutput,
  type PendingReplanRequestView,
  type ReplanContextMode,
} from "@opencode/schema/objectives"
import { Plugin as OpenCodePlugin } from "@opencode/plugin"
import { buildAgyApprovalNoticePrompt, type AgyNotifyResult } from "@opencode/schema/persistent-pty"
import { Tool } from "@opencode/schema/tool"
import { Schema } from "effect"
import {
  type ActionEntry,
  type AffectedResources,
  type DoDCriterion,
  type Finding,
  type FindingEvidence,
  type Fingerprint,
  type Option,
  type OptionStatus,
  type PhaseState,
  type Precondition,
  FINDING_EVIDENCE_TYPES,
  type FindingStatus,
  AGENT_CONFIG_MAX_ACTIONS_CEILING,
  AGENT_CONFIG_MAX_EXPLORATION_CEILING,
  READONLY_ACTION_WEIGHT,
  EFFECTFUL_ACTION_WEIGHT,
  DEFAULT_OBJECTIVES_CONFIG,
  type ObjectivesProtocolConfig,
  getObjectivesConfig,
  setSessionObjectivesConfig,
  normalizeObjectivesConfigInput,
  relevantProjectFiles,
  evaluateDoD,
  isPlaceholder,
  nextConcreteAction,
  nextDoDCriterionId,
  nextFindingId,
  nextOptionId,
  normalizeFingerprintKey,
  parseDocument,
  renderProjection,
  repairDocumentInvariants,
  runComplianceAudit,
  searchFindings,
  validateFindingFields,
} from "./objectives-model.js"
import { createObjectivesStore, type ObjectivesStore } from "./objectives-persistence.js"
import { autoConfigureEmbeddingsScorer, warmUpFindingsEmbeddings } from "./objectives-embeddings.js"

// F-7: public swap point — an embeddings backend replaces the default dependency-free lexical scorer.
export {
  setFindingScorer,
  AGENT_CONFIG_MAX_ACTIONS_CEILING,
  AGENT_CONFIG_MAX_EXPLORATION_CEILING,
  READONLY_ACTION_WEIGHT,
  EFFECTFUL_ACTION_WEIGHT,
  DEFAULT_OBJECTIVES_CONFIG,
  getObjectivesConfig,
  setGlobalObjectivesConfig,
  setSessionObjectivesConfig,
  normalizeObjectivesConfigInput,
} from "./objectives-model.js"
export type { FindingScorer, ObjectivesProtocolConfig } from "./objectives-model.js"
export {
  autoConfigureEmbeddingsScorer,
  createLmStudioFindingScorer,
  fetchEmbedding,
  cosineSimilarity,
  warmUpFindingsEmbeddings,
} from "./objectives-embeddings.js"

export type SecondaryObjectiveStatus =
  | "pending"
  | "exploring"
  | "blocked"
  | "resolved"
  | "discarded"
  | "cancelled"

export type PrimaryObjectiveStatus =
  | "pending"
  | "investigating"
  | "exploring"
  | "resolved"
  | "presented_awaiting_confirmation"

export interface DelegationAssessment {
  mode: "main" | "subagent"
  justification: string
}

export interface TertiaryObjective {
  id: string // "SO-1-T2" etc. — hierarchical child of its parent Secondary Objective
  title: string
  status: SecondaryObjectiveStatus
  rationale: string // Why this tertiary sub-objective is necessary to close its parent SO
  delegation?: DelegationAssessment // Assessment of whether this sub-objective is delegated or executed in the main thread
  blocker?: string // Concrete symptom, obstacle, or root cause if blocked
  validationProof?: string // Verifiable test output, exit code, or command evidence
  lastProgressNote?: string // Latest factual progress checkpoint note (persisted for compaction & sidebar)
  lastProgressAt?: number // Timestamp of last progress checkpoint
  consecutiveProgressNotes?: number // Consecutive note_progress calls without structural updates (capped)
  createdAt: number
  updatedAt: number
}

export interface SecondaryObjective {
  id: string // "SO-1", "SO-2", etc.
  title: string
  status: SecondaryObjectiveStatus
  rationale: string // Why this SO is necessary to advance or unblock the PO
  delegation?: DelegationAssessment // Assessment of whether this SO is delegated to a subagent or executed in the main thread
  blocker?: string // Concrete symptom, obstacle, or root cause if blocked
  validationProof?: string // Verifiable test output, exit code, or command evidence
  lastProgressNote?: string // Latest factual progress checkpoint note (persisted for compaction & sidebar)
  lastProgressAt?: number // Timestamp of last progress checkpoint
  consecutiveProgressNotes?: number // Consecutive note_progress calls without structural updates (capped)
  children?: TertiaryObjective[] // Nested tertiary sub-objectives; present only when the SO was decomposed because it proved too large
  affectedResources?: AffectedResources // Blast radius: files/envs/schemas/services this SO may touch
  preconditions?: Precondition[] // Declarative gates: actionClass -> required tokens/scripts before it counts toward proof
  actionLog?: ActionEntry[] // Anti-loop: normalized actions executed while this SO was active
  touchedFiles?: string[] // Files modified via edit/write while this SO was active (docs-surface detection)
  blastRadiusViolations?: string[] // Files modified outside declared affectedResources.files
  createdAt: number
  updatedAt: number
}

export interface ContextMetrics {
  tokensUsed?: number
  contextWindow?: number
  percentUsed?: number
  recommendFreshSession: boolean
  secondaryCount: number
  findingsCount: number
}

export interface ExecutionModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface PlanHandoffPayload {
  version: number
  originSessionID: string
  transferredAt: number
  tree: PrimaryObjective
  suggestedPrompt: string
  executionModel?: ExecutionModelRef
}

// Parses 'provider/id#variant' strings (subagentModel precedent) or structured refs
// into an ExecutionModelRef; returns undefined for invalid input.
export function parseExecutionModelRef(input: unknown): ExecutionModelRef | undefined {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const raw = input as Record<string, unknown>
    const providerID = typeof raw.providerID === "string" ? raw.providerID.trim() : ""
    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    const variant = normalizeModelVariant(typeof raw.variant === "string" ? raw.variant : undefined)
    if (!providerID.includes("/") && providerID && id) return { providerID, id, ...(variant ? { variant } : {}) }
    return undefined
  }
  if (typeof input !== "string") return undefined
  const text = input.trim()
  const providerEnd = text.indexOf("/")
  if (providerEnd <= 0) return undefined
  const providerID = text.slice(0, providerEnd)
  const variantStart = text.indexOf("#", providerEnd + 1)
  const id = text.slice(providerEnd + 1, variantStart === -1 ? undefined : variantStart)
  const variant = variantStart === -1 ? undefined : text.slice(variantStart + 1)
  if (!id || !providerID || providerID.includes("#") || (variant !== undefined && (!variant || variant.includes("#"))))
    return undefined
  return { providerID, id, ...(variant ? { variant } : {}) }
}

export function formatExecutionModelRef(model: ExecutionModelRef): string {
  const variant = normalizeModelVariant(model.variant)
  return model.providerID + "/" + model.id + (variant ? "#" + variant : "")
}

// Applies the chosen execution model to a session via the plugin session API
// (idempotent: core treats an unchanged model as a no-op). Returns an error note on failure.
export async function applyExecutionModel(
  sessionID: string,
  model: ExecutionModelRef,
  pluginCtx: any = activePluginContext,
): Promise<string | undefined> {
  const session = pluginCtx?.session
  if (!sessionID || sessionID === "default-session" || typeof session?.switchModel !== "function") return undefined
  try {
    await session.switchModel({
      sessionID,
      model: { providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) },
    })
    return undefined
  } catch (error) {
    return "Could not switch session model to '" + formatExecutionModelRef(model) + "': " + String(error)
  }
}

const activeMechanicalHandoffs = new Map<string, Promise<ObjectivesHandoffOutput>>()
const autoRecoveryInFlight = new Set<string>()

interface PendingPlanHandoffRecord {
  mode: "same_session" | "fresh_session"
  executionModel?: ExecutionModelRef
  requestedAt: number
}

function readPendingPlanHandoff(metadata: Record<string, unknown> | undefined): PendingPlanHandoffRecord | undefined {
  const raw = metadata?.pendingPlanHandoff
  if (!raw || typeof raw !== "object") return undefined
  const record = raw as Record<string, unknown>
  if (record.mode !== "same_session" && record.mode !== "fresh_session") return undefined
  const exec = parseExecutionModelRef(record.executionModel)
  const requestedAt = typeof record.requestedAt === "number" ? record.requestedAt : 0
  return {
    mode: record.mode,
    ...(exec ? { executionModel: exec } : {}),
    requestedAt,
  }
}

async function clearPendingPlanHandoffMetadata(
  sessionID: string,
  pluginCtx: any = activePluginContext,
): Promise<void> {
  await updateSessionMetadataLocked(
    sessionID,
    (current) => {
      if (!("pendingPlanHandoff" in current)) return undefined
      const nextMetadata: Record<string, unknown> = { ...current }
      delete nextMetadata.pendingPlanHandoff
      return nextMetadata
    },
    pluginCtx,
  )
}

/**
 * Self-healing recovery for interrupted plan-approval or replanning handoffs.
 * If a session still has `pendingReplan` or `pendingPlanHandoff` persisted in `session.metadata`
 * AND its latest substantive message is already a completed compaction (e.g. after a client
 * disconnect / HTTP 499 or server restart mid-compaction), automatically finishes the model switch
 * and delivers the handoff prompt without requiring manual user intervention.
 */
export async function recoverInterruptedHandoff(
  sessionID: string,
  pluginCtx: any = activePluginContext,
): Promise<boolean> {
  if (!sessionID || sessionID === "default-session") return false
  if (activeMechanicalHandoffs.has(sessionID) || autoRecoveryInFlight.has(sessionID)) return false
  const sessionApi = pluginCtx?.session
  if (typeof sessionApi?.get !== "function") return false

  const sess = await sessionApi.get({ sessionID }).catch(() => undefined)
  if (!sess?.metadata || typeof sess.metadata !== "object") return false

  const pendingReplan = readPendingReplanRequest(sess.metadata)
  const pendingPlanHandoff = readPendingPlanHandoff(sess.metadata as Record<string, unknown>)
  if (!pendingReplan && !pendingPlanHandoff) return false

  const compacted = await readAlreadyCompactedSummary(sessionApi, sessionID)
  if (!compacted.alreadyCompacted) return false

  autoRecoveryInFlight.add(sessionID)
  try {
    if (pendingReplan) {
      const res = await executeMechanicalReplanHandoff({ sessionID, contextMode: "compact" }, pluginCtx)
      return res.ok
    }
    if (pendingPlanHandoff) {
      const res = await executeMechanicalPlanHandoff(
        {
          sessionID,
          mode: pendingPlanHandoff.mode,
          ...(pendingPlanHandoff.executionModel ? { executionModel: pendingPlanHandoff.executionModel } : {}),
          contextMode: "compact",
        },
        pluginCtx,
      )
      return res.ok
    }
    return false
  } finally {
    autoRecoveryInFlight.delete(sessionID)
  }
}

export const COMPACTION_BARRIER_DEFAULT_TIMEOUT_MS = 30 * 60_000
const COMPACTION_BARRIER_POLL_INTERVAL_MS = 1_500
const HANDOFF_SETTLE_WAIT_MS = 5_000
const HANDOFF_INTERRUPT_WAIT_MS = 3_000

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Waits briefly for a session to settle idle before a mechanical handoff.
 * Never blocks indefinitely: if the session is still busy after `waitMs`, interrupts it
 * (when supported) and waits briefly again before proceeding.
 */
async function waitForSessionSettle(
  sessionApi: {
    wait?: (input: { sessionID: string }) => Promise<unknown>
    interrupt?: (input: { sessionID: string; resume?: boolean }) => Promise<unknown>
  },
  sessionID: string,
  waitMs = HANDOFF_SETTLE_WAIT_MS,
  interruptWaitMs = HANDOFF_INTERRUPT_WAIT_MS,
): Promise<void> {
  if (typeof sessionApi.wait !== "function") return
  const settled = await waitWithTimeout(sessionApi.wait({ sessionID }), waitMs)
  if (settled) return
  if (typeof sessionApi.interrupt === "function") {
    await sessionApi.interrupt({ sessionID, resume: false }).catch(() => undefined)
    await waitWithTimeout(sessionApi.wait({ sessionID }), interruptWaitMs)
  }
}

async function readSessionMessagesList(sessionApi: any, sessionID: string): Promise<any[]> {
  // V2 Promise Plugin API exposes `session.context({ sessionID }) -> { data: PublicSessionMessage[] }`
  // (active messages starting from the latest compaction). Fall back to `session.messages` for test mocks.
  if (typeof sessionApi?.context === "function") {
    const raw = await sessionApi.context({ sessionID }).catch(() => undefined)
    if (Array.isArray(raw?.data)) return raw.data
    if (Array.isArray(raw)) return raw
  }
  if (typeof sessionApi?.messages === "function") {
    const raw = await sessionApi.messages({ sessionID }).catch(() => undefined)
    if (Array.isArray(raw)) return raw
    if (Array.isArray(raw?.messages)) return raw.messages
    if (Array.isArray(raw?.data)) return raw.data
  }
  return []
}

async function readLatestCompactionMessage(
  sessionApi: any,
  sessionID: string,
): Promise<{ id?: string; status?: string; summary: string; error?: string } | undefined> {
  const list = await readSessionMessagesList(sessionApi, sessionID)
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i]
    if (msg?.type !== "compaction") continue
    return {
      id: typeof msg.id === "string" ? msg.id : undefined,
      status: typeof msg.status === "string" ? msg.status : undefined,
      summary: typeof msg.summary === "string" ? msg.summary.trim() : "",
      error:
        typeof msg.error?.message === "string"
          ? msg.error.message
          : typeof msg.error === "string"
            ? msg.error
            : undefined,
    }
  }
  return undefined
}

/**
 * Checks whether the session's latest substantive message (ignoring idle/model-switched/failed
 * compaction entries) is already a completed compaction. Used to make compaction barriers
 * idempotent when a user retries after a client disconnect or when "Nothing to compact yet" fires.
 */
async function readAlreadyCompactedSummary(
  sessionApi: any,
  sessionID: string,
): Promise<{ alreadyCompacted: true; summary: string } | { alreadyCompacted: false }> {
  const list = await readSessionMessagesList(sessionApi, sessionID)
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i]
    if (!msg) continue
    if (msg.type === "idle" || msg.type === "model-switched") continue
    if (msg.type === "compaction") {
      if (msg.status === "failed") continue
      if (msg.status === "completed") {
        return {
          alreadyCompacted: true,
          summary: typeof msg.summary === "string" ? msg.summary.trim() : "",
        }
      }
      return { alreadyCompacted: false }
    }
    // Reached a user or assistant message after any previous compaction -> needs fresh compaction
    return { alreadyCompacted: false }
  }
  return { alreadyCompacted: false }
}

/**
 * Mechanical, race-free, idempotent compaction barrier.
 * 1. If the session is already freshly compacted (no new user/assistant messages since the last
 *    completed compaction), reuses its summary immediately instead of failing with "Nothing to compact yet".
 * 2. Subscribes to `session.compaction.ended` / `session.compaction.failed` BEFORE admitting
 *    `session.compact`, then waits up to 30 minutes (default) for that exact compaction to finish
 *    and for the session to settle idle. Fails closed on real compaction errors or timeout.
 */
export async function runCompactionBarrier(
  sessionID: string,
  timeoutMs?: number,
  pluginCtx: any = activePluginContext,
): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
  const ctx = pluginCtx
  const sessionApi = ctx?.session
  const eventApi = ctx?.event
  if (!sessionID || sessionID === "default-session" || typeof sessionApi?.compact !== "function") {
    return { ok: false, error: "Session compaction API is not available." }
  }

  const cfg = getObjectivesConfig(sessionID)
  const configuredTimeoutMs = cfg.compactionHandoffTimeoutMs || COMPACTION_BARRIER_DEFAULT_TIMEOUT_MS
  const effectiveTimeoutMs = Math.max(
    60_000,
    timeoutMs ?? Math.max(configuredTimeoutMs, cfg.localModelReadyTimeoutMs * 2),
  )
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), effectiveTimeoutMs)

  try {
    // 1. Ensure session is settled before starting compaction
    if (typeof sessionApi.wait === "function") {
      await sessionApi.wait({ sessionID }).catch(() => undefined)
    }

    // 1b. Idempotency check: if the session was already freshly compacted (e.g., client disconnected
    // while compaction finished on the server), reuse the completed compaction summary directly.
    const existingCompaction = await readAlreadyCompactedSummary(sessionApi, sessionID)
    if (existingCompaction.alreadyCompacted) {
      return { ok: true, summary: existingCompaction.summary }
    }

    // 1c. Snapshot the latest compaction message ID before admitting a new compaction
    const previousCompaction = await readLatestCompactionMessage(sessionApi, sessionID)
    const previousCompactionID = previousCompaction?.id

    // 2. Open durable event subscription BEFORE admitting compaction so the ended/failed event cannot be missed
    const stream: AsyncIterable<any> | undefined =
      typeof eventApi?.subscribe === "function"
        ? eventApi.subscribe({
            types: ["session.compaction.ended", "session.compaction.failed"],
            signal: abortController.signal,
          })
        : undefined

    // 3. Admit steered compaction (Core resolves configured `compaction.model` + LocalModelGuard)
    const admitted = await sessionApi.compact({ sessionID, delivery: "steer" })
    const admittedID = typeof admitted?.id === "string" ? admitted.id : undefined

    if (!stream) {
      if (typeof sessionApi.wait === "function") {
        await sessionApi.wait({ sessionID })
      }
      const recovered = await readAlreadyCompactedSummary(sessionApi, sessionID)
      return { ok: true, summary: recovered.alreadyCompacted ? recovered.summary : "" }
    }

    type BarrierOutcome = { ok: true; summary: string } | { ok: false; error: string }

    // 4a. Event-stream waiter (fast path when durable bus delivers the terminal event)
    const waitForEvent = async (): Promise<BarrierOutcome> => {
      for await (const evt of stream) {
        const data = evt?.data
        if (!data || data.sessionID !== sessionID) continue
        if (admittedID && data.inputID && data.inputID !== admittedID) continue

        if (evt.type === "session.compaction.ended") {
          if (typeof sessionApi.wait === "function") {
            await sessionApi.wait({ sessionID }).catch(() => undefined)
          }
          return { ok: true, summary: typeof data.text === "string" ? data.text.trim() : "" }
        }

        if (evt.type === "session.compaction.failed") {
          const errType = typeof data.error?.type === "string" ? data.error.type : ""
          const msg =
            typeof data.error?.message === "string"
              ? data.error.message
              : typeof data.error === "string"
                ? data.error
                : "Compaction failed"
          // If Core reports "Nothing to compact yet" (compaction.unavailable), recover idempotently
          // by reusing the latest completed compaction summary instead of deadlocking the handoff.
          if (errType === "compaction.unavailable" || /nothing to compact/i.test(msg)) {
            if (typeof sessionApi.wait === "function") {
              await sessionApi.wait({ sessionID }).catch(() => undefined)
            }
            const recovered = await readAlreadyCompactedSummary(sessionApi, sessionID)
            return { ok: true, summary: recovered.alreadyCompacted ? recovered.summary : "" }
          }
          return { ok: false, error: msg }
        }
      }
      return {
        ok: false,
        error: `Compaction timed out after ${Math.round(effectiveTimeoutMs / 1000)}s before completing.`,
      }
    }

    // 4b. Polling fallback: if the event stream misses or lags behind the terminal event (e.g. lazy
    // subscription or local model finishing while stream re-attaches), detect the persisted terminal
    // compaction message directly from session history so the handoff never deadlocks.
    const waitForPersistedCompaction = async (): Promise<BarrierOutcome> => {
      while (!abortController.signal.aborted) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, COMPACTION_BARRIER_POLL_INTERVAL_MS)
          abortController.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t)
              resolve()
            },
            { once: true },
          )
        })
        if (abortController.signal.aborted) break

        const latest = await readLatestCompactionMessage(sessionApi, sessionID)
        const isNewCompaction =
          Boolean(latest) &&
          ((admittedID !== undefined && latest?.id === admittedID) ||
            (latest?.id !== undefined && latest.id !== previousCompactionID))

        if (isNewCompaction && latest?.status === "completed") {
          if (typeof sessionApi.wait === "function") {
            await sessionApi.wait({ sessionID }).catch(() => undefined)
          }
          return { ok: true, summary: latest.summary }
        }

        if (isNewCompaction && latest?.status === "failed") {
          const msg = latest.error || "Compaction failed"
          if (/nothing to compact/i.test(msg)) {
            const recovered = await readAlreadyCompactedSummary(sessionApi, sessionID)
            return { ok: true, summary: recovered.alreadyCompacted ? recovered.summary : "" }
          }
          return { ok: false, error: msg }
        }

        // Also check if the session already settled with a completed compaction at the tail.
        const settled = await readAlreadyCompactedSummary(sessionApi, sessionID)
        if (settled.alreadyCompacted) {
          if (typeof sessionApi.wait === "function") {
            await sessionApi.wait({ sessionID }).catch(() => undefined)
          }
          return { ok: true, summary: settled.summary }
        }
      }
      return {
        ok: false,
        error: `Compaction timed out after ${Math.round(effectiveTimeoutMs / 1000)}s before completing.`,
      }
    }

    return await Promise.race([waitForEvent(), waitForPersistedCompaction()])
  } catch (err) {
    return {
      ok: false,
      error: abortController.signal.aborted
        ? `Compaction timed out after ${Math.round(effectiveTimeoutMs / 1000)}s.`
        : err instanceof Error
          ? err.message
          : String(err),
    }
  } finally {
    clearTimeout(timer)
    abortController.abort()
  }
}

/**
 * Atomic, fail-closed server-side plan approval + compaction barrier + execution handoff.
 * Guarantees that when the execution model differs from the planning model, compaction MUST
 * complete before switching models or delivering the execution prompt.
 */
export async function executeMechanicalPlanHandoff(
  input: {
    sessionID: string
    mode: "same_session" | "fresh_session" | "approve_only"
    executionModel?: ExecutionModelRef
    compactionModel?: ExecutionModelRef | "auto"
    contextMode?: ObjectivesContextMode
  },
  pluginCtx: any = activePluginContext,
): Promise<ObjectivesHandoffOutput> {
  const { sessionID, mode } = input
  if (!sessionID || sessionID === "default-session") {
    return { ok: false, compacted: false, error: "Invalid sessionID." }
  }
  const existingHandoff = activeMechanicalHandoffs.get(sessionID)
  if (existingHandoff) {
    return await existingHandoff
  }
  const sessionApi = pluginCtx?.session
  if (!sessionApi) {
    return { ok: false, compacted: false, error: "Plugin session API is unavailable." }
  }

  const run = (async (): Promise<ObjectivesHandoffOutput> => {
    try {
    // Step 1: ensure origin session settles idle (bounded so a lingering turn never deadlocks handoff)
    await waitForSessionSettle(sessionApi, sessionID)

    const sess = typeof sessionApi.get === "function" ? await sessionApi.get({ sessionID }).catch(() => undefined) : undefined
    const po = sessionObjectives.get(sessionID) ?? (await hydrateSessionObjectives(sessionID))
    const roles = readSessionRoleModels(sess?.metadata)
    const currentModel = sess?.model
      ? {
          providerID: sess.model.providerID,
          id: sess.model.id,
          ...(sess.model.variant ? { variant: sess.model.variant } : {}),
        }
      : undefined
    const targetModel = input.executionModel ?? roles.executionModel ?? po?.executionModel ?? currentModel
    const modelDiffers = Boolean(targetModel && (!currentModel || !sameModelRef(targetModel, currentModel)))
    const dualRolesConfigured = Boolean(roles.planModel && targetModel && !sameModelRef(roles.planModel, targetModel))
    const roleSwitch = modelDiffers || dualRolesConfigured
    const shouldCompact =
      mode === "approve_only"
        ? false
        : input.contextMode === "compact"
          ? true
          : input.contextMode === "keep_full"
            ? false
            : roleSwitch
    const executionModelLabel = targetModel ? formatExecutionModelRef(targetModel) : undefined
    const planModelLabel = roles.planModel ? formatExecutionModelRef(roles.planModel) : undefined

    // Persist any compactionModel chosen in the approval dialog BEFORE running the compaction barrier
    // so SessionCompaction resolves the user's selected model (and fresh sessions inherit it).
    if (input.compactionModel !== undefined) {
      const nextCompaction =
        input.compactionModel === "auto"
          ? "auto"
          : {
              providerID: input.compactionModel.providerID,
              id: input.compactionModel.id,
              ...(input.compactionModel.variant ? { variant: input.compactionModel.variant } : {}),
            }
      await updateSessionMetadataLocked(
        sessionID,
        (current) => ({
          ...current,
          compactionModel: nextCompaction,
        }),
        pluginCtx,
      )
    }

    // Step 2: COMPACTION BARRIER when requested (`contextMode === "compact"`) or by default on role/model switch
    let compactionSummary: string | undefined
    let compacted = false
    if (shouldCompact) {
      // FORK: Persist the approved execution model top-level BEFORE the compaction barrier, not only in Step 3A.
      // SessionCompaction resolves the summary model from roles (readSessionRoleModels), so the barrier would
      // otherwise compact with the still-active plan model on the first approval. Conflict resolution: keep the
      // executionModel field when upstream updates this file.
      // Persist recovery marker before compaction so a server restart or client drop can self-heal.
      await updateSessionMetadataLocked(
        sessionID,
        (current) => ({
          ...current,
          ...(targetModel
            ? {
                executionModel: {
                  providerID: targetModel.providerID,
                  id: targetModel.id,
                  ...(targetModel.variant ? { variant: targetModel.variant } : {}),
                },
              }
            : {}),
          pendingPlanHandoff: {
            mode,
            ...(targetModel
              ? {
                  executionModel: {
                    providerID: targetModel.providerID,
                    id: targetModel.id,
                    ...(targetModel.variant ? { variant: targetModel.variant } : {}),
                  },
                }
              : {}),
            requestedAt: Date.now(),
          },
        }),
        pluginCtx,
      )
      const barrier = await runCompactionBarrier(sessionID, undefined, pluginCtx)
      if (!barrier.ok) {
        await clearPendingPlanHandoffMetadata(sessionID, pluginCtx)
        return {
          ok: false,
          compacted: false,
          error: `Compactación previa fallida — traspaso cancelado para proteger el contexto: ${barrier.error}`,
        }
      }
      compacted = true
      compactionSummary = barrier.summary || undefined
    }

    await clearPendingPlanHandoffMetadata(sessionID, pluginCtx)

    // Step 3-0: approve_only (approve plan for external/manual execution without auto-launching OpenCode's agent)
    if (mode === "approve_only") {
      if (!po) {
        return { ok: false, compacted: false, error: `No active objective tree found for session ${sessionID}.` }
      }
      if (targetModel) {
        await updateSessionMetadataLocked(
          sessionID,
          (current) => ({
            ...current,
            executionModel: {
              providerID: targetModel.providerID,
              id: targetModel.id,
              ...(targetModel.variant ? { variant: targetModel.variant } : {}),
            },
          }),
          pluginCtx,
        )
      }
      po.approvedByUser = true
      if (targetModel) po.executionModel = targetModel
      po.status = "exploring"
      authenticatedApprovalSessions.add(sessionID)
      pendingPlanApprovalSessions.delete(sessionID)
      if (po.phase) {
        po.phase.paused = false
        po.phase.reason = "Aprobado por el usuario (sin lanzamiento automático)"
      }
      po.updatedAt = Date.now()
      persistSessionObjectives(sessionID)
      await syncSessionObjectivesMetadata(sessionID, po, pluginCtx)

      const notifyAgy = pluginCtx?.experimental?.terminal?.notifyAgy
      const notifiedAgy: AgyNotifyResult | undefined = notifyAgy
        ? await notifyAgy({
            sessionID,
            text: buildAgyApprovalNoticePrompt({ sessionID, title: po.title }),
          }).catch(
            (err: unknown): AgyNotifyResult => ({
              notified: false,
              reason: err instanceof Error ? err.message : String(err),
            }),
          )
        : undefined

      return {
        ok: true,
        targetSessionID: sessionID,
        compacted: false,
        ...(notifiedAgy ? { notifiedAgy } : {}),
      }
    }

    // Step 3A: same_session handoff (compaction already completed on this session)
    if (mode === "same_session") {
      if (targetModel && modelDiffers) {
        const switchErr = await applyExecutionModel(sessionID, targetModel, pluginCtx)
        if (switchErr) {
          return { ok: false, compacted, error: switchErr }
        }
        await updateSessionMetadataLocked(
          sessionID,
          (current) => ({
            ...current,
            executionModel: {
              providerID: targetModel.providerID,
              id: targetModel.id,
              ...(targetModel.variant ? { variant: targetModel.variant } : {}),
            },
          }),
          pluginCtx,
        )
      }

      if (po) {
        po.approvedByUser = true
        if (targetModel) po.executionModel = targetModel
        po.status = "exploring"
        authenticatedApprovalSessions.add(sessionID)
        pendingPlanApprovalSessions.delete(sessionID)
        if (po.phase) {
          po.phase.paused = false
          po.phase.reason = "Aprobado por el usuario"
        }
        persistSessionObjectives(sessionID)
        await syncSessionObjectivesMetadata(sessionID, po, pluginCtx)
      }

      await sessionApi.prompt({
        sessionID,
        text: buildExecutionHandoffPrompt({
          mode: "same_session",
          compactionSummary,
          executionModelLabel: roleSwitch ? executionModelLabel : undefined,
          planModelLabel: roleSwitch ? planModelLabel : undefined,
        }),
        metadata: {
          planApproval: true,
          ...(roleSwitch && executionModelLabel ? { planExecutionModel: executionModelLabel } : {}),
        },
      })

      return {
        ok: true,
        targetSessionID: sessionID,
        compacted,
        ...(compactionSummary ? { compactionSummary } : {}),
      }
    }

    // Step 3B: fresh_session handoff (create clean session with compaction summary + cloned tree)
    const clonedRaw = cloneObjectivesForFreshSession(sess?.metadata, sessionID)
    const clonedTree: Record<string, unknown> = targetModel
      ? {
          ...clonedRaw,
          executionModel: {
            providerID: targetModel.providerID,
            id: targetModel.id,
            ...(targetModel.variant ? { variant: targetModel.variant } : {}),
          },
        }
      : clonedRaw

    const freshMetadata: Record<string, unknown> = {
      objectives: clonedTree,
    }
    if (roles.planModel) {
      freshMetadata.planModel = {
        providerID: roles.planModel.providerID,
        id: roles.planModel.id,
        ...(roles.planModel.variant ? { variant: roles.planModel.variant } : {}),
      }
    }
    if (targetModel) {
      freshMetadata.executionModel = {
        providerID: targetModel.providerID,
        id: targetModel.id,
        ...(targetModel.variant ? { variant: targetModel.variant } : {}),
      }
    }
    const effectiveCompactionModel = input.compactionModel ?? roles.compactionModel
    if (effectiveCompactionModel !== undefined) {
      freshMetadata.compactionModel =
        effectiveCompactionModel === "auto"
          ? "auto"
          : {
              providerID: effectiveCompactionModel.providerID,
              id: effectiveCompactionModel.id,
              ...(effectiveCompactionModel.variant ? { variant: effectiveCompactionModel.variant } : {}),
            }
    }

    const created = await sessionApi.create({
      title: po?.title ? `[Ejecución] ${po.title}` : "Sesión de Ejecución",
      parentID: undefined,
      location: sess?.location ? { directory: sess.location.directory } : undefined,
      agent: sess?.agent,
      model: targetModel
        ? {
            providerID: targetModel.providerID,
            id: targetModel.id,
            ...(targetModel.variant ? { variant: targetModel.variant } : {}),
          }
        : undefined,
      metadata: freshMetadata,
    })

    authenticatedApprovalSessions.add(created.id)
    pendingForcedReplanSessions.delete(created.id)
    const treeSummary = formatTreeSummary(clonedTree as any)
    await sessionApi.prompt({
      sessionID: created.id,
      text: buildExecutionHandoffPrompt({
        mode: "fresh_session",
        compactionSummary,
        treeSummary,
        executionModelLabel,
        planModelLabel,
      }),
      metadata: {
        planApproval: true,
        ...(roleSwitch && executionModelLabel ? { planExecutionModel: executionModelLabel } : {}),
      },
    })

    return {
      ok: true,
      targetSessionID: created.id,
      compacted,
      ...(compactionSummary ? { compactionSummary } : {}),
    }
  } catch (err) {
    return {
      ok: false,
      compacted: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    activeMechanicalHandoffs.delete(sessionID)
  }
  })()

  activeMechanicalHandoffs.set(sessionID, run)
  return await run
}

export const pendingReplanRequests = new Map<string, PendingReplanRequestView>()

async function clearPendingReplanMetadata(
  sessionID: string,
  pluginCtx: any = activePluginContext,
): Promise<void> {
  pendingReplanRequests.delete(sessionID)
  pendingReplanHandoffSessions.delete(sessionID)
  pendingForcedReplanSessions.delete(sessionID)
  await updateSessionMetadataLocked(
    sessionID,
    (current) => {
      if (!("pendingReplan" in current)) return undefined
      const nextMetadata: Record<string, unknown> = { ...current }
      delete nextMetadata.pendingReplan
      return nextMetadata
    },
    pluginCtx,
  )
}

/**
 * Atomic, fail-closed server-side replan handoff triggered after the user chooses in the native
 * dialog whether to compact the previous context (`compact`) or share the full context (`keep_full`)
 * with the planning model.
 */
export async function executeMechanicalReplanHandoff(
  input: {
    sessionID: string
    contextMode: ReplanContextMode
  },
  pluginCtx: any = activePluginContext,
): Promise<ObjectivesHandoffOutput> {
  const { sessionID, contextMode } = input
  if (!sessionID || sessionID === "default-session") {
    return { ok: false, compacted: false, error: "Invalid sessionID." }
  }
  const existingHandoff = activeMechanicalHandoffs.get(sessionID)
  if (existingHandoff) {
    return await existingHandoff
  }
  const sessionApi = pluginCtx?.session
  if (!sessionApi) {
    return { ok: false, compacted: false, error: "Plugin session API is unavailable." }
  }

  const run = (async (): Promise<ObjectivesHandoffOutput> => {
    try {
    // Validate pending replan BEFORE waiting on the session so a stale dialog/tab never
    // blocks indefinitely behind an unrelated busy execution turn.
    const initialSess =
      typeof sessionApi.get === "function" ? await sessionApi.get({ sessionID }).catch(() => undefined) : undefined
    const pending = readPendingReplanRequest(initialSess?.metadata) ?? pendingReplanRequests.get(sessionID)
    if (!pending) {
      return { ok: false, compacted: false, error: "No pending replanning request found for this session." }
    }

    await waitForSessionSettle(sessionApi, sessionID)

    const sess =
      typeof sessionApi.get === "function"
        ? (await sessionApi.get({ sessionID }).catch(() => undefined)) ?? initialSess
        : initialSess

    const roles = readSessionRoleModels(sess?.metadata)
    const planModel = roles.planModel
    const planModelLabel = planModel ? formatExecutionModelRef(planModel) : pending.planModelLabel

    let compacted = false
    let compactionSummary: string | undefined
    if (contextMode === "compact") {
      const barrier = await runCompactionBarrier(sessionID, undefined, pluginCtx)
      if (!barrier.ok) {
        return {
          ok: false,
          compacted: false,
          error: `Compactación previa fallida — re-planificación cancelada para proteger el contexto: ${barrier.error}`,
        }
      }
      compacted = true
      compactionSummary = barrier.summary || undefined
    }

    await clearPendingReplanMetadata(sessionID, pluginCtx)

    // Only transition the objective tree back to planning (`investigating` / unapproved) once the
    // user actually confirms the replan; cancelling the dialog leaves the approved execution plan intact.
    const po = sessionObjectives.get(sessionID) ?? (await hydrateSessionObjectives(sessionID))
    if (po) {
      po.approvedByUser = false
      po.status = "investigating"
      po.planPresentedAt = undefined
      authenticatedApprovalSessions.delete(sessionID)
      pendingPlanApprovalSessions.delete(sessionID)
      po.phase = { paused: false, since: Date.now(), reason: `Re-planificación confirmada: ${pending.reason}` }
      persistSessionObjectives(sessionID)
      await syncSessionObjectivesMetadata(sessionID, po, pluginCtx)
    }

    if (planModel) {
      const switchErr = await applyExecutionModel(sessionID, planModel, pluginCtx)
      if (switchErr) {
        return { ok: false, compacted, error: switchErr }
      }
    }

    if (typeof sessionApi.prompt === "function") {
      await sessionApi.prompt({
        sessionID,
        text: buildReplanHandoffPrompt({
          reason: pending.reason,
          userRequest: pending.userRequest,
          planModelLabel,
          compactionSummary,
          contextMode,
        }),
        metadata: { planReplan: true },
      })
    }

    return {
      ok: true,
      targetSessionID: sessionID,
      compacted,
      ...(compactionSummary ? { compactionSummary } : {}),
    }
  } catch (err) {
    return {
      ok: false,
      compacted: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    activeMechanicalHandoffs.delete(sessionID)
  }
  })()

  activeMechanicalHandoffs.set(sessionID, run)
  return await run
}

export async function cancelMechanicalReplan(
  sessionID: string,
  pluginCtx: any = activePluginContext,
): Promise<{ ok: boolean }> {
  await clearPendingReplanMetadata(sessionID, pluginCtx)
  return { ok: true }
}

export interface PrimaryObjective {
  title: string
  status: PrimaryObjectiveStatus
  definitionOfDone: string // Acceptance criteria (legacy blob; kept for compatibility and rendering)
  secondaries: SecondaryObjective[]
  validationProof?: string // Concrete proof attached to the Primary Objective itself
  topicKey?: string // Cross-session identity for export/import (e.g. "outlook_bulk_triage")
  dod?: DoDCriterion[] // Decomposed Definition of Done (F-3); empty means legacy single-criterion mode
  findings?: Finding[] // First-class knowledge units (F-2)
  options?: Option[] // Multi-candidate options with a live Result column (F-5)
  fingerprints?: Fingerprint[] // Normalized blocker fingerprints (F-7/C-4)
  phase?: PhaseState // Plan-pause / checkpoint state (F-6)
  unattended?: boolean // Unattended / headless automation mode flag
  config?: Partial<ObjectivesProtocolConfig> // Per-session protocol configuration overrides
  plannedSecondaryCount?: number // Declared expected count of secondaries for validation before presenting
  approvedByUser?: boolean // Internal unforgeable guard: tracks whether user approved the plan
  executionModel?: ExecutionModelRef // Model chosen at plan approval to EXECUTE the plan; may differ from the planning model and survives fresh-session handoff
  planPresentedAt?: number // Timestamp when plan was presented to the user
  contextMetrics?: ContextMetrics // Diagnostic metrics computed upon presenting plan
  originSessionID?: string // Traceability link if this session was spawned from another
  touchedFiles?: string[] // Session-level record of files modified via edit/write
  relevantDocumentableFiles?: string[] // Files judged (via one-shot /btw or heuristic) to require documentation
  createdAt: number
  updatedAt: number
}

// In-memory objective state per session for process runtime
export const sessionObjectives: Map<string, PrimaryObjective> =
  ((globalThis as any).__OPENCODE_OBJECTIVES__ ??= new Map<string, PrimaryObjective>())
export const postCompactionSessions = new Set<string>()
export const pendingPlanApprovalSessions = new Set<string>()
export const authenticatedApprovalSessions = new Set<string>()
export const pendingForcedReplanSessions = new Map<
  string,
  { userRequest: string; reason: string; planModelLabel: string; currentModelLabel: string }
>()
export const pendingReplanHandoffSessions = new Set<string>()

/**
 * Mechanical role guard: when a distinct `planModel` is configured for this session and the active
 * `session.model` does NOT match `planModel` (i.e. we are running on the execution model), block
 * planning-only actions (`set_primary`, `present_plan`) and instruct the execution LLM to invoke
 * `request_replan` instead.
 */
async function checkPlanningRoleGuard(sessionID: string, actionName: string): Promise<string | undefined> {
  const sessionApi = activePluginContext?.session
  if (!sessionID || sessionID === "default-session" || typeof sessionApi?.get !== "function") return undefined
  const sess = await sessionApi.get({ sessionID }).catch(() => undefined)
  if (!sess?.model) return undefined
  const roles = readSessionRoleModels(sess.metadata)
  if (!roles.planModel) return undefined
  const currentModel: ExecutionModelRef = {
    providerID: sess.model.providerID,
    id: sess.model.id,
    ...(sess.model.variant ? { variant: sess.model.variant } : {}),
  }
  if (sameModelRef(roles.planModel, currentModel)) return undefined
  const currentLabel = formatExecutionModelRef(currentModel)
  const planLabel = formatExecutionModelRef(roles.planModel)
  return (
    `🛑 [PLANNING_ROLE_VIOLATION — BLOQUEO MECÁNICO]: Eres el modelo EJECUTOR (${currentLabel}), NO el modelo de PLANIFICACIÓN configurado (${planLabel}). ` +
    `Tienes ESTRICTAMENTE PROHIBIDO llamar a '${actionName}' para crear o presentar un nuevo plan. ` +
    `Acción obligatoria AHORA:\n` +
    `1. Si el usuario solicitó un NUEVO plan o una nueva tarea que requiere planificación, invoca INMEDIATAMENTE:\n` +
    `   objective_manage({ action: "request_replan", reason: "<por qué se requiere un nuevo plan>", userRequest: "<solicitud literal del usuario>" })\n` +
    `   y DETENTE inmediatamente (no llames más herramientas). OpenCode compactará el contexto con el modelo de compactación y devolverá el control a ${planLabel}.\n` +
    `2. Si solo necesitas un ajuste menor sobre el plan activo actual, usa 'add_secondary' o 'update_secondary' en lugar de '${actionName}'.`
  )
}

export const sessionSubagentCache = new Map<string, boolean>()

export function markSubagentSession(sessionID: string, isSubagent = true) {
  sessionSubagentCache.set(sessionID, isSubagent)
}

export function isSubagentSessionCached(sessionID: string): boolean | undefined {
  return sessionSubagentCache.get(sessionID)
}

// Inspection tracking for anti-loop protocol per session
export const consecutiveReadCounts = new Map<string, number>()
export const antiLoopWarnings = new Map<string, string>()

// Action tracking for objective tree continuous sync enforcement (approved execution mode)
export const actionsWithoutObjectiveSync = new Map<string, number>()
export const MAX_ACTIONS_WITHOUT_OBJECTIVE_SYNC = DEFAULT_OBJECTIVES_CONFIG.maxActionsWithoutSync

// Cumulative exploration action tracking in pre-approval mode (!po or !isApproved).
// Intentionally NOT reset by draft actions (add_secondary, add_finding, etc.) or by Tier-2 throws;
// cleared only on present_plan, genuine approval, or user chat intervention.
export const preApprovalExplorationCounts = new Map<string, number>()

// Pending Tier-1 non-blocking sync/exploration advisories queued in execute.before and appended in execute.after
export const pendingSyncAdvisories = new Map<string, string>()

// Consecutive tool failure counts per session for stagnation detection (F-9)
export const consecutiveFailureCounts = new Map<string, number>()

function getSyncActionWeight(tool: string): number {
  return READONLY_TOOLS.has(tool) ? READONLY_ACTION_WEIGHT : EFFECTFUL_ACTION_WEIGHT
}

function addWeightedActionCount(prev: number, weight: number): number {
  return Math.round((prev + weight) * 100) / 100
}

function findActiveExecutionTarget(po: PrimaryObjective): {
  activeSO?: SecondaryObjective
  activeTO?: TertiaryObjective
  nextPendingSO?: SecondaryObjective
} {
  const activeSO = po.secondaries.find((s) => s.status === "exploring")
  const activeTO = activeSO?.children?.find((t) => t.status === "exploring")
  const nextPendingSO = po.secondaries.find((s) => s.status === "pending")
  return { activeSO, activeTO, nextPendingSO }
}

function formatTargetLabel(activeSO: SecondaryObjective, activeTO?: TertiaryObjective): { id: string; label: string } {
  if (activeTO) {
    return {
      id: activeTO.id,
      label: `${activeTO.id} ("${activeTO.title}") under ${activeSO.id}`,
    }
  }
  return {
    id: activeSO.id,
    label: `${activeSO.id} ("${activeSO.title}")`,
  }
}

function buildTier1SyncAdvisory(
  activeSO: SecondaryObjective,
  activeTO: TertiaryObjective | undefined,
  unsyncedScore: number,
): string {
  const target = formatTargetLabel(activeSO, activeTO)
  return (
    `💡 [Objective Sync Advisory — ${target.label}]: You have accumulated ${unsyncedScore} weighted actions without checkpointing progress. ` +
    `Do NOT re-plan and do NOT invent filler findings. Choose the matching update for ${target.id}: ` +
    `(1) call objective_manage(action: 'note_progress', note: '<factual 1-line progress>') to checkpoint ongoing work, ` +
    `(2) resolve ${target.id} with 'validationProof' if done, ` +
    `(3) split with 'add_tertiary' if scope grew too large, or ` +
    `(4) call 'add_finding' ONLY if a genuine new blocker/fact emerged.`
  )
}

function buildTier2SyncEscalation(
  activeSO: SecondaryObjective,
  activeTO: TertiaryObjective | undefined,
  unsyncedScore: number,
  threshold: number,
): string {
  const target = formatTargetLabel(activeSO, activeTO)
  return (
    `⚠️ [Objective Sync Warning — ${target.label}]: You reached ${unsyncedScore} weighted actions (2x threshold ${threshold}) without syncing after the Tier-1 advisory. ` +
    `Do NOT re-plan and do NOT invent filler findings. Checkpoint ${target.id} now via 'note_progress', resolve it with 'validationProof', ` +
    `split via 'add_tertiary', or register a real blocker with 'add_finding' before continuing. ` +
    `Do NOT invoke 'session_compact' for this warning (compact only upon [CRITICAL PRE-COMPACTION ADVISORY]).`
  )
}

function buildExplorationPeriodicAdvisory(
  po: PrimaryObjective | undefined,
  count: number,
  interval: number,
): string {
  if (!po) {
    return (
      `⚠️ [Exploration Budget Advisory (${count} read-only actions, reminder every ${interval})]: ` +
      `You have executed ${count} exploration actions without establishing an objective plan. ` +
      `When reconnaissance is complete, structure your plan via 'objective_manage(action: "set_primary", ...)' -> 'add_secondary' -> 'present_plan'. ` +
      `Mutating operations and objective closures remain strictly blocked until the user approves the plan.`
    )
  }
  const countLabel =
    po.plannedSecondaryCount !== undefined
      ? `${po.secondaries.length}/${po.plannedSecondaryCount}`
      : `${po.secondaries.length}`
  return (
    `⚠️ [Exploration Budget Advisory (${count} read-only actions, reminder every ${interval})]: ` +
    `You have executed ${count} pre-approval exploration actions on "${po.title}" (${countLabel} secondary objective(s) drafted) without presenting the plan for user approval. ` +
    `When ready, finish drafting and call 'objective_manage(action: "present_plan")'. ` +
    `Mutating operations and closing/starting any objective remain strictly blocked until explicit user approval.`
  )
}

// Track active outer Code Mode (`execute`) call IDs per session so inner tool calls
// sharing the same context.id do not double-count or abort mid-script on sync checks.
export const activeCodeModeCalls = new Map<string, Set<string>>()

function isInnerCodeModeCall(sessionID: string, tool: string, callId?: unknown): boolean {
  if (tool === "execute" || typeof callId !== "string" || callId.length === 0) return false
  return activeCodeModeCalls.get(sessionID)?.has(callId) === true
}

function registerCodeModeCall(sessionID: string, callId?: unknown): void {
  if (typeof callId !== "string" || callId.length === 0) return
  let active = activeCodeModeCalls.get(sessionID)
  if (!active) {
    active = new Set<string>()
    activeCodeModeCalls.set(sessionID, active)
  }
  active.add(callId)
}

function unregisterCodeModeCall(sessionID: string, callId?: unknown): void {
  if (typeof callId !== "string" || callId.length === 0) return
  const active = activeCodeModeCalls.get(sessionID)
  if (!active) return
  active.delete(callId)
  if (active.size === 0) activeCodeModeCalls.delete(sessionID)
}

function extractAfterEventText(event: any): string {
  const content = event?.result?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .filter((item: any) => item?.type === "text" && typeof item.text === "string")
      .map((item: any) => item.text)
      .join("\n")
  }
  if (typeof event?.error?.message === "string") return event.error.message
  return ""
}

function appendAfterEventGuidance(event: any, guidance: string, dedupMarker: string): boolean {
  if (!event) return false
  if (event.status === "error" && event.error) {
    const err = event.error
    if (typeof err.message !== "string" || err.message.includes(dedupMarker)) return false
    const updatedMessage = `${err.message}\n\n${guidance}`
    if (err instanceof Tool.Error) {
      event.error = new Tool.Error({
        message: updatedMessage,
        ...(err.error !== undefined ? { error: err.error } : {}),
        ...(err.metadata !== undefined ? { metadata: err.metadata } : {}),
      })
    } else {
      err.message = updatedMessage
    }
    return true
  }
  if (!event.result) return false
  if (typeof event.result.content === "string") {
    if (event.result.content.includes(dedupMarker)) return false
    event.result.content += `\n\n${guidance}`
    return true
  }
  if (Array.isArray(event.result.content)) {
    const alreadyPresent = event.result.content.some(
      (item: any) => item?.type === "text" && typeof item.text === "string" && item.text.includes(dedupMarker),
    )
    if (alreadyPresent) return false
    event.result.content = [...event.result.content, { type: "text", text: guidance }]
    return true
  }
  return false
}

export const isTestEnvironment = () =>
  typeof process !== "undefined" &&
  (process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test" || Boolean(process.env.VITEST))

// Track whether the primary objective was closed when add_secondary is invoked, to remind the agent once
const postCloseSecondaryRemindedSessions = new Set<string>()

// Per-session warnings about repeated actions (F-9), surfaced on the next tool output and cleared.
const actionWarnings = new Map<string, string[]>()

// Persistent store (F-1). Set by the plugin when the context exposes a JSON KV storage domain.
let activeStore: ObjectivesStore | undefined
export function setObjectivesStore(store: ObjectivesStore | undefined): void {
  activeStore = store
}

export function getObjectivesStore(): ObjectivesStore | undefined {
  return activeStore
}

let activePluginContext: any = undefined

export function setActivePluginContext(ctx: any): void {
  activePluginContext = ctx
}

export function getActivePluginContext(): any {
  return activePluginContext
}

const sessionMetadataQueues = new Map<string, Promise<void>>()

/**
 * Serializes read-modify-write updates to `session.metadata` per session so fire-and-forget
 * `persistSessionObjectives()` calls can never race with and clobber concurrent writes
 * (`pendingReplan`, `executionModel`, `planRefinementRequested`, etc.).
 */
async function updateSessionMetadataLocked(
  sessionID: string,
  updater: (current: Record<string, unknown>) => Record<string, unknown> | undefined,
  pluginCtx: any = activePluginContext,
): Promise<void> {
  const sessionApi = pluginCtx?.session
  if (
    !sessionID ||
    sessionID === "default-session" ||
    typeof sessionApi?.get !== "function" ||
    typeof sessionApi?.update !== "function"
  ) {
    return
  }
  const previous = sessionMetadataQueues.get(sessionID) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const existing = await sessionApi.get({ sessionID }).catch(() => undefined)
      const current = (existing?.metadata && typeof existing.metadata === "object" ? existing.metadata : {}) as Record<
        string,
        unknown
      >
      const updated = updater(current)
      if (!updated) return
      await sessionApi.update({ sessionID, metadata: updated }).catch(() => undefined)
    })
  sessionMetadataQueues.set(sessionID, next)
  try {
    await next
  } finally {
    if (sessionMetadataQueues.get(sessionID) === next) {
      sessionMetadataQueues.delete(sessionID)
    }
  }
}

export async function syncSessionObjectivesMetadata(
  sessionID: string,
  po: PrimaryObjective,
  pluginCtx: any = activePluginContext,
): Promise<void> {
  await updateSessionMetadataLocked(
    sessionID,
    (current) => ({
      ...current,
      objectives: po,
      objectivesUpdatedAt: Date.now(),
      planRefinementRequested: false,
    }),
    pluginCtx,
  )
}

async function reconcilePendingRefinementFromMetadata(
  sessionID: string,
  po: PrimaryObjective | undefined,
): Promise<boolean> {
  if (!po || !activePluginContext?.session?.get || !sessionID || sessionID === "default-session") return false
  try {
    const sess = await activePluginContext.session.get({ sessionID }).catch(() => undefined)
    if (!sess?.metadata?.planRefinementRequested) return false
    po.status = "investigating"
    po.approvedByUser = false
    po.planPresentedAt = undefined
    authenticatedApprovalSessions.delete(sessionID)
    pendingPlanApprovalSessions.delete(sessionID)
    if (po.phase) {
      po.phase.paused = false
      po.phase.reason = "Ajustes solicitados por el usuario"
    } else {
      po.phase = { paused: false, since: Date.now(), reason: "Ajustes solicitados por el usuario" }
    }
    po.updatedAt = Date.now()
    persistSessionObjectives(sessionID)
    return true
  } catch {
    return false
  }
}

function persistSessionObjectives(sessionID: string): void {
  const po = sessionObjectives.get(sessionID)
  if (!po) return
  if (activeStore) {
    void activeStore.save(sessionID, po as unknown as Record<string, any>).catch(() => {})
  }
  void syncSessionObjectivesMetadata(sessionID, po).catch(() => {})
}

export const PRE_APPROVAL_MUTATING_TOOLS = new Set([
  "edit",
  "write",
  "apply_diff",
  "apply_patch",
  "patch",
  "delete_file",
  "generate_image",
  "generate_video",
  "automation.create",
  "automation.pause",
  "automation.resume",
  "automation.delete",
  "machine.copy",
  "machine.move",
  "machine.forward",
  "machine.unforward",
  "browse_click",
  "browse.click",
  "browse_fill",
  "browse.fill",
  "browse_type",
  "browse.type",
  "browse_drag",
  "browse.drag",
  "browse_press",
  "browse.press",
  "browse_select",
  "browse.select",
  "browse_upload",
  "browse.upload",
  "worktree_create",
  "worktree_remove",
  "opencode.worktree_create",
  "opencode.worktree_remove",
  "artifact_create",
  "artifact_update",
  "artifact_delete",
  "opencode.artifact_create",
  "opencode.artifact_update",
  "opencode.artifact_delete",
])

export function isPreApprovalMutatingTool(tool: string): boolean {
  const norm = tool.trim().toLowerCase()
  if (PRE_APPROVAL_MUTATING_TOOLS.has(norm)) return true
  // Catch namespaced browse/worktree/artifact mutation variants (e.g. "mcp__browse__click")
  if (/(?:^|[._/])browse[._/](click|fill|type|drag|press|select|upload)$/i.test(norm)) return true
  if (/(?:^|[._/])(worktree_(create|remove)|artifact_(create|update|delete))$/i.test(norm)) return true
  if (/(?:^|[._/])automation[._/]+(create|pause|resume|delete)$/i.test(norm)) return true
  if (/(?:^|[._/])machine[._/]+(copy|move|forward|unforward)$/i.test(norm)) return true
  return false
}

const MUTATING_SHELL_CMD_RE =
  /(?:^|[;&|]\s*|\$\(\s*)(?:sudo\s+)?(?:rm|rmdir|mv|cp|mkdir|touch|chmod|chown|chgrp|ln|truncate|dd|tee)\b/i
const MUTATING_INPLACE_RE = /(?:^|[;&|]\s*)(?:sed|perl)\b[^\n]*\s-[a-zA-Z]*i\b/i
const MUTATING_GIT_RE =
  /(?:^|[;&|]\s*)git\s+(?:-[a-zA-Z]\s+\S+\s+)*(?:add|apply|commit|push|pull|merge|rebase|reset|checkout|switch|restore|cherry-pick|revert|stash|clean|rm|mv|tag|init|clone|branch\s+-[dDmM])\b/i
const MUTATING_PKG_RE =
  /(?:^|[;&|]\s*)(?:bun|npm|pnpm|yarn)\s+(?:install|i|add|remove|rm|uninstall|update|upgrade|publish|link)\b/i
const MUTATING_CURL_RE =
  /(?:^|[;&|]\s*)curl\b[^\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s*(?:POST|PUT|PATCH|DELETE)|--data\b|-d\s|-F\s|--upload-file\b|-o\s|-O\b)/i
// File-transfer, archive-extraction and system-install commands mutate the filesystem.
const MUTATING_TRANSFER_RE = /(?:^|[;&|]\s*)(?:rsync|unzip|install|patch)\b/i
// tar with extraction flags (-x, -xf, -xvf, --extract) writes files to disk.
const MUTATING_TAR_RE = /(?:^|[;&|]\s*)tar\s+(?:-{1,2}x[a-zA-Z]*|-[a-zA-Z]*x[a-zA-Z]*|--extract\b|[a-zA-Z]*x[a-zA-Z]*\s)/i
// Inline interpreter code (python -c / node -e / bun -e) that writes to disk.
const INTERPRETER_INLINE_RE = /(?:^|[;&|]\s*)(?:python[\d.]*|node|bun|deno)\s+(?:-{1,2}[a-zA-Z]+\s+)*-{1,2}(?:c|e)\b/i
const INLINE_WRITE_RE = /(?:write\w*|open\s*\(|fs\s*\.|mkdir|unlink|rmtree|shutil|pathlib|\.dump\(|\.save\(|chmod|chown|rename|truncate|append|remove)/i

export function isMutatingShellCommand(command: string): boolean {
  const raw = (command ?? "").trim()
  if (!raw) return false

  // Strip quoted strings to avoid false positives on literals like `grep "a > b"` or `git log --format="-> %s"`.
  const unquoted = raw.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')

  // Detect file output redirections (> or >>) while ignoring safe fd / /dev/null redirections.
  const withoutSafeRedirects = unquoted
    .replace(/\b[0-9]*>&[0-9]+\b/g, "")
    .replace(/(?:[0-9]*|&)>>?\s*\/dev\/null\b/g, "")
  if (/(?:^|[^<])>>?\s*[^\s&|;]/.test(withoutSafeRedirects)) return true

  if (MUTATING_SHELL_CMD_RE.test(unquoted)) return true
  if (MUTATING_INPLACE_RE.test(unquoted)) return true
  if (MUTATING_GIT_RE.test(unquoted)) return true
  if (MUTATING_PKG_RE.test(unquoted)) return true
  if (MUTATING_CURL_RE.test(unquoted)) return true
  if (MUTATING_TRANSFER_RE.test(unquoted)) return true
  if (MUTATING_TAR_RE.test(unquoted)) return true
  // Inline interpreter payloads live inside quotes, so test the raw command for write tokens.
  if (INTERPRETER_INLINE_RE.test(raw) && INLINE_WRITE_RE.test(raw)) return true
  return false
}

export const READONLY_TOOLS = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "question",
])

// Static normative instructions for Protocolo de Objetivos.
// MUST BE 100% INVARIANT across all turns to preserve llama.cpp / LLM KV cache prefix caching.
export const PROTOCOLO_OBJETIVOS_INSTRUCTIONS = [
  "## Protocolo de Objetivos (Objectives Protocol)",
  "You are equipped with the **Protocolo de Objetivos** (also referred to as 'Objectives Protocol' or 'Hierarchical Objectives Protocol').",
  "MANDATORY TRIGGER: You MUST strictly follow this exact framework whenever the user instructs you to follow, execute, or apply the 'protocolo de objetivos', 'protocolo de objetivos jerárquicos', 'objectives protocol' (or 'protocolo de investigacion'), OR WHENEVER any task requires planning (multi-step execution, non-trivial analysis, debugging, refactoring, or implementation). The requirement of planning is, in and of itself, sufficient to mandate the Protocolo de Objetivos.",
  "ORDER OF OPERATIONS (PLAN FIRST, EXECUTE SECOND): You MUST construct the objective plan FIRST via `objective_manage` before executing code modifications, running mutating tasks, or attempting fixes. Never execute first and document objectives after the fact. READ-ONLY RECONNAISSANCE PERMITTED (RECON PHASE): You ARE permitted and encouraged to perform read-only reconnaissance (reading files, directory listings, searching code, checking configuration, or running a read-only scout subagent) BEFORE calling `set_primary`. Gathering structural facts to establish a grounded, accurate plan does NOT violate planning-first; only mutating operations (edits, writes, mutating commands, builds) are prohibited prior to plan creation and approval.",
  "1. Identify and establish the **Primary Objective** and its concrete, verifiable **Definition of Done**.",
  "2. Decompose the task into initial **Secondary Objectives (SO-N)** with the **Rationale** explaining why each subtask or blocker resolution is necessary.",
  "3. Incremental Plan Construction & Mandatory Plan Presentation: Construct the plan incrementally to avoid oversized monolithic payloads that risk token cutoff (stop reason: length) or long generation hangs. Call `objective_manage` with `action: 'set_primary'`, `title`, `definitionOfDone`, `dodCriteria`, and `plannedSecondaryCount: N` declaring the intended number of subtasks. Then register initial secondary objectives strictly ONE BY ONE via `add_secondary` and initial reconnaissance findings strictly ONE BY ONE via `add_finding` (batch addition is disallowed to prevent generation lag and token cutoff). Before presenting the plan, all declared planned secondaries must be registered. Once the draft is complete, call `action: 'present_plan'` to transition the tree to `presented_awaiting_confirmation`. Draft planning actions (`add_secondary` in pending, `add_finding`, `update_dod`) are automatically permitted during planning and review without requiring 'draft: true'. MANDATORY USER PLAN APPROVAL GUARD: You CANNOT start working on any objective (setting status to 'exploring' or 'resolved') or modify project files until the user explicitly reviews and approves the plan. The internal state 'approvedByUser' strictly guards execution: present the plan and wait for the user's explicit confirmation before beginning execution. MANDATORY PLAN PRESENTATION & STRICT ANTI-SIMULATION DIRECTIVE: Whenever the user requests planning ('presentame un plan', 'haz un plan', 'diseña un plan', etc.) or whenever a task requires planning/implementation, you MUST strictly use `objective_manage` to construct and present the plan. You MUST NEVER simulate informal proposals in markdown text, present numbered phase lists in chat, or ask conversational questions like '¿Deseas que implemente?' or '¿Cómo deseas proceder?'. Doing so bypasses the protocol and prevents OpenCode's native UI dialog (`DialogPlanApproval`) from appearing. Present the plan clearly in your response, pause your turn, and wait for confirmation via the native modal dialog (this paused state is explicitly exempt from the rule against ending turns with unresolved work). Once the user approves, call `action: 'resume_plan'` with their instructions to begin execution. If the user selects plan refinement/adjustments, modify the plan (`update_primary`, `set_primary`, `add_secondary`, `update_secondary`, `update_dod`) while in `investigating` mode and then call `action: 'present_plan'` again so the user can review and approve the updated plan.",
  "4. Dynamic Secondary Objective Discovery & Immediate Re-Planning: As you analyze, research, or execute secondary objectives, whenever you discover unforeseen subtasks, blockers, edge cases, or dependencies that were not anticipated in the initial plan, smoothly add them to the plan via `objective_manage` (`action: 'add_secondary'`). The plan evolves dynamically as findings emerge. This obligation holds even AFTER execution has started: whenever you discover new secondary or tertiary objectives, WHENEVER the user intervenes to refine or correct direction, scope, or approach of the CURRENT topic, OR when you yourself realize a required step is missing from the plan, IMMEDIATELY update the objective list via `objective_manage` (`action: 'add_secondary'` / `action: 'update_secondary'`) before continuing work. A stale plan is prohibited.",
  "4b. Unrelated Topic Pivot, Minor Adjustments vs Mandatory Mechanical Escalation (`request_replan`): Distinguish clearly between (a) a minor modification, clarification, or follow-up on the SAME active plan — the execution model MAY handle this directly via `add_secondary` / `update_secondary` without switching models — and (b) a NEW plan, unrelated topic, major architectural pivot, or new feature that requires fresh planning (or when the previous Primary Objective was already resolved/completed). In case (b), the execution model is MECHANICALLY BLOCKED (`PLANNING_ROLE_VIOLATION`) from calling `set_primary` or `present_plan` whenever a distinct `planModel` is configured, and MUST NOT pile unrelated tasks onto the old tree: instead, IMMEDIATELY invoke `objective_manage` with `action: 'request_replan'`, `reason`, and `userRequest` (the user's request verbatim or faithfully summarized), then STOP and yield control. `request_replan` mechanically locks the turn, runs compaction (using the configured compaction model), switches the session to the configured Planning LLM (`planModel`), and hands off the compacted context + user request so the planning cycle starts cleanly (`set_primary` -> `present_plan`). Before any plan is approved (including at the start of a new conversation), the session ALWAYS runs on the Planning LLM (`planModel`).",
  "5. Subtasks / Level-3 Decomposition (Cardinality Note): A Secondary Objective may be decomposed into Level-3 subtasks (TO-N) ONLY when it proves too large to execute as a single unit (broad scope, multiple independent steps, or high context cost). CARDINALITY RULE: 'Tertiary' refers strictly to the 3rd hierarchical depth level (PO [1] -> SO [2] -> TO [3]), NEVER a fixed quantity of 3. You may and should create as many subtasks (`SO-N-T1`, `SO-N-T2` ... `SO-N-TN`, e.g. 2, 4, 7, 10...) as needed so each fits safely within the subagent budget. Do NOT pre-create subtasks for small secondaries. They are FIRST-CLASS children of their parent SO: register them with `objective_manage` (`action: 'add_tertiary'`, passing the parent SO id in `id`, e.g. `SO-2`, plus title and rationale) and manage them with `action: 'update_tertiary'` using each tertiary's own id (e.g. `SO-2-T1`). They inherit every protocol rule: rationale, Done-means-Done validation proof, reconciliation, and subagent candidacy. CLOSURE RULE (NO SHORTCUTS): a secondary objective can only be resolved when ALL of its tertiary objectives are closed (resolved/discarded/cancelled), and the Primary Objective can only be completed when EVERY secondary objective — including all of their tertiary objectives — is closed; the tool rejects both shortcuts.",
  "6. Mandatory Documentation Update Objective: When ANY Primary or Secondary objective makes relevant modifications to the repository (changes affecting public behavior, APIs, configuration schemas, user-facing features, or plugin/SDK surfaces), you MUST create a dedicated Secondary Objective that updates the affected documentation (READMEs, API docs, specification/methodology documents, changelogs) and resolve it with concrete proof. The Primary Objective MUST NOT be closed while relevant repository modifications remain undocumented. The tool auto-creates this documentation objective when it detects public-surface file changes and no documentation objective exists.",
  "7. Enforce 'Done means Done': NEVER conclude or mark any objective resolved without executing real commands and attaching concrete proof (`validationProof`).",
  "8. Continuously keep objectives updated: when new blockers, sub-tasks, or progress occur, call `objective_manage` (`action: 'add_secondary'` or `action: 'update_secondary'`) to register them before concluding your turn. Do not leave stale in_progress or pending items if you already completed their work.",
  "9. Mandatory Objective Reconciliation Before Final Response: Before presenting your final result or concluding your final response to the user, your FIRST action MUST be to update and reconcile all objectives via `objective_manage` when an objective tree is active in the session. Leaving open objectives in the graphical interface when concluding is strictly unacceptable (status `presented_awaiting_confirmation` is the only approved paused state). You MUST NOT leave objectives open, in-progress, or pending if their work is done. Once every secondary objective — including all of their tertiary sub-objectives — and the Definition of Done are verified, call `objective_manage` with `action: 'complete_primary'` (or `action: 'resolve_primary'`) to formally resolve and close the Primary Objective. For purely read-only informational queries or single-step operations where no objective tree was established, deliver your answer directly without calling `objective_manage` retroactively.",
  "10. Subagent Delegation & Task Sizing: You may leverage the `subagent` tool to offload focused, deep investigations or isolated diagnostics. MANDATORY DELEGATION REASONING RULE: every secondary objective, tertiary objective, AND finding is a candidate for delegation; the agent MUST explicitly evaluate and record its delegation decision (`delegation: { mode: 'main' | 'subagent', justification: '...' }`). Delegation to subagents is CRITICAL TO PRESERVE YOUR CONTEXT WINDOW: executing context-heavy, repetitive, or exploratory tasks in the main session rapidly exhausts available context tokens. Delegation assessment is MANDATORY when transitioning an objective to 'exploring' or 'resolved', and when registering any finding via 'add_finding'. The decision ([main] or [subagent]) is displayed compactly beside each objective and finding in the objective tree and sidebar. Delegate when the work is isolated, context-heavy (many files/logs), and a free slot exists (`max_subagents = total_slots - 1`), which protects your primary session's context; execute in the main thread only when the task is small or tightly coupled, always recording the concrete justification upon moving to `exploring` (no blind main-thread execution). CONCURRENCY RULE (`max_subagents = total_slots - 1`): One slot is occupied by your active primary session, so you may enable at most `total_slots - 1` concurrent subagents as reported by the server's `/props` context API (defaulting to strictly ONE subagent at a time when 2 slots are active, 2 subagents for 3 slots, or 3 subagents for 4 slots). TASK SIZING & CONTEXT BUDGET GATE: Do NOT delegate overly large tasks to subagents or they will run out of available context; always assign medium-sized, achievable tasks. Before invoking `subagent`, you MUST call the `context_budget` tool to inspect `availableHeadroom` and `maxRecommendedSubagentBudget` (computed dynamically as `(headroom - parentReserve) / maxSubagents`), and pass `contextBudget: { availableHeadroom: <tokens> }` to `subagent`. If the intended task exceeds `maxRecommendedSubagentBudget`, you MUST decompose the Secondary Objective into Level-3 Subtasks (`SO-N-T1` through `SO-N-TN`; create as many as needed, not limited to 3) rather than delegating an oversized monolithic task.",
  "11. Post-Compaction Resumption & Anti-Premature Compaction Rule: Immediately after compaction finishes, when resuming the session, you MUST first review what has been accomplished in the objectives (read the preserved objective tree/snapshot from the compaction summary under ## Objective and ## Work State) and call `objective_manage` to synchronize and update the active objectives before taking any other action. Do not re-investigate resolved items. The tree is auto-persisted and auto-hydrated: call `action: 'sync'` first after compaction or on session resume to rehydrate from the persistent store and repair any divergence. STRICT ANTI-PREMATURE COMPACTION RULE: NEVER invoke `session_compact` speculatively, after routine milestones, or in reaction to `[Objective Sync Warning]` notifications. Do not guess your context consumption—only invoke `session_compact` when the system explicitly injects `[CRITICAL PRE-COMPACTION ADVISORY]` (at 85% of context ceiling) or when `context_budget` reports `DELEGATION_BLOCKED` (`canDelegate: false`).",
  "12. Findings (F-NNN) & Mandatory Blocker Interception: every durable discovery, diagnostic fact, failing command, or error is registered with `action: 'add_finding'` the moment it is encountered (checkpoint immediately, BEFORE attempting any fix or next step). When a problem, blocker, or unexpected result occurs, NEVER silently solve it without registering the finding first. Findings are critical because they uncover blockers and essential facts that can force the redefinition, cancellation, or creation of objectives. Each finding must include typed evidence (COMMAND_OUTPUT, QUERY_RESULT, LOG_EXCERPT, FILE_READ, SCREENSHOT), the literal result without interpretation, delegation assessment if applicable, and one concrete executable next action. Newly created findings start in 'open' status and auto-associate with the active Secondary Objective (soRef); if no SO is active or if omitted, they default to the first SO (or 'PO' if no secondaries exist), offering full flexibility to register findings before starting a specific SO or in batch with `set_primary`. NO secondary objective can be resolved while it has associated OPEN findings (close them via action: 'update_finding' with status: 'closed'). Furthermore, no Primary Objective can close while any finding in the tree remains OPEN. Search-before-write is ENFORCED by the tool: if an existing finding scores >= 0.68 against the new one, you MUST extend that finding with `action: 'update_finding'` instead of creating a duplicate; between 0.55 and 0.68 you may create only with a forced seeAlso cross-reference; below 0.55 it is genuinely new. Findings older than 30 days are stale: historical reference only — revalidate live against the real system before applying their fix or discarding options.",
  "13. Options & Closure: in multi-candidate investigations every candidate is an Option (`action: 'add_option'` / `action: 'update_option'`) whose Result column ALWAYS reflects the currently known state. At most one Option may be SUCCESSFUL (proof required); registering SUCCESSFUL auto-cancels the siblings in one operation. DISCARDED requires a reason. The Primary Objective CANNOT be completed while any option remains in 'PENDING' or 'EXPLORING' status — all options must reach a definitive conclusion (SUCCESSFUL, DISCARDED, or CANCELLED) before complete_primary.",
  "14. Definition of Done: decompose it into verifiable criteria (array of objects in 'dodCriteria' with separate fields { id, statement, verifiableBy, satisfiedBy, proofRef }, managed with action: 'update_dod' or 'proof_dod'). Criteria listing resolved secondary objectives in 'satisfiedBy' automatically inherit proofRef upon SO resolution. The Primary Objective cannot be resolved while any criterion lacks proofRef. The exact property name for proof is strictly 'proofRef'. Direct criterion proof assignment is supported via action 'proof_dod' (id + proofRef) or passing 'dodProofs: { D1: ... }' directly in 'complete_primary'. When a finding invalidates a criterion, edit the criterion with action: 'update_dod' at the moment of discovery — never reinterpret silently at the end.",
  "15. Compliance audit: the tool runs a mechanical audit on every resolved/blocked/discarded transition and on complete_primary (typed proof present, no unvalidated root-cause phrasing such as 'should pass' / 'logically' / 'the root cause is' without adjacent execution evidence, EXPLORING options have a live Result, findings are complete). A failed audit REJECTS the transition with the violation list — fix the violations and retry. Run `action: 'audit'` on demand to inspect the current violations.",
  "16. Plan pause & checkpoints: before multi-step work present the plan with `action: 'present_plan'` (or `presentPlan: true` on `set_primary`) — the tree FREEZES until the user explicitly confirms, then resume with `action: 'resume_plan'` carrying the user's instruction; if the user selected a different execution model in the approval dialog, pass `executionModel: 'provider/id#variant'` to resume_plan/approve_plan (or handoff_plan) so it is persisted on the tree and applied to the session via switchModel. After each significant phase call `action: 'checkpoint'`: the report is derived ONLY from the objective tree (no parallel mental model), and the tree pauses until the user's next instruction.",
  "17. Blocker fingerprints & anti-loop: when a finding resolves a blocker, register its fingerprint with `action: 'add_fingerprint'` so future sessions answer 'did we solve this before?' in a lookup instead of re-analysis. The tool tracks repeated read actions per SO and warns on duplicates; opening an SO whose title matches a resolved/discarded fingerprint requires an explicit `justification`.",
  "18. Cross-session persistence: the whole tree (objectives, findings, options, fingerprints, DoD criteria) is auto-persisted and auto-hydrated; `action: 'export_tree'` returns the serialized document plus the auto-rendered EXPLORATION-style projection, and `action: 'import_tree'` hydrates a session from a topic key or a serialized document. The EXPLORATION document is ALWAYS an auto-rendered projection of the live tree — never a hand-maintained mirror with its own vocabulary. Only offer or export an exploration document for complex architectural, diagnostic, or deep engineering investigations; never ask or offer export for routine Q&A, ephemeral listings, or simple support queries.",
  "19. Iterative Objective Synchronization (mechanically enforced): Work strictly one Secondary Objective at a time. Transition it to `exploring` before beginning implementation, and only resolve it after validation with concrete proof. A `pending -> resolved` jump (anti-batch resolution) and a second simultaneous `exploring` SO (single active target invariant) are mechanically rejected by the tool. These gates govern the objective lifecycle without intrusive edit limits and without modifying `event.system`, preserving llama.cpp prefix-cache stability across turns.",
].join("\n")

export const MAX_CONSECUTIVE_READS = DEFAULT_OBJECTIVES_CONFIG.maxActionsWithoutSync

export function clearSessionObjectives(sessionID: string) {
  sessionObjectives.delete(sessionID)
  consecutiveReadCounts.delete(sessionID)
  antiLoopWarnings.delete(sessionID)
  actionWarnings.delete(sessionID)
  actionsWithoutObjectiveSync.delete(sessionID)
  preApprovalExplorationCounts.delete(sessionID)
  pendingSyncAdvisories.delete(sessionID)
  consecutiveFailureCounts.delete(sessionID)
  activeCodeModeCalls.delete(sessionID)
  postCloseSecondaryRemindedSessions.delete(sessionID)
}

export function getObjectives(sessionID: string): PrimaryObjective | undefined {
  return sessionObjectives.get(sessionID)
}

// F-1 hydration: in-memory first, then the persistent store (source of truth across
// compaction and restarts), then message-history reconstruction as last resort.
export async function hydrateSessionObjectives(
  sessionID: string,
  messages?: readonly unknown[],
): Promise<PrimaryObjective | undefined> {
  const inMemory = sessionObjectives.get(sessionID)
  if (inMemory) return inMemory
  if (activeStore) {
    const doc = await activeStore.load(sessionID)
    if (doc) {
      repairDocumentInvariants(doc)
      const po = doc as unknown as PrimaryObjective
      if (po.config) {
        setSessionObjectivesConfig(sessionID, po.config)
      }
      sessionObjectives.set(sessionID, po)
      // Pre-warm embeddings cache in background for all hydrated findings
      if (Array.isArray(po.findings) && po.findings.length > 0) {
        void warmUpFindingsEmbeddings(po.findings).catch(() => {})
      }
      return po
    }
  }
  // Check session.metadata.objectives from durable session storage
  if (activePluginContext?.session && sessionID && sessionID !== "default-session") {
    try {
      const sess = await activePluginContext.session.get({ sessionID }).catch(() => undefined)
      if (sess?.metadata?.objectivesConfig && typeof sess.metadata.objectivesConfig === "object") {
        setSessionObjectivesConfig(sessionID, sess.metadata.objectivesConfig)
      }
      if (sess?.metadata?.objectives) {
        const po = sess.metadata.objectives as PrimaryObjective
        if (po.config && typeof po.config === "object") {
          setSessionObjectivesConfig(sessionID, po.config)
        }
        if (po && po.title) {
          repairDocumentInvariants(po as any)
          sessionObjectives.set(sessionID, po)
          return po
        }
      }
    } catch {}
  }
  if (Array.isArray(messages)) {
    const po = reconstructObjectivesFromMessages(sessionID, messages)
    if (po) {
      persistSessionObjectives(sessionID)
      if (Array.isArray(po.findings) && po.findings.length > 0) {
        void warmUpFindingsEmbeddings(po.findings).catch(() => {})
      }
    }
    return po
  }
  return undefined
}

export function setPrimaryObjective(
  sessionID: string,
  title: string,
  definitionOfDone: string,
  initialSecondaries?: SecondaryObjective[],
  extra?: {
    topicKey?: string
    dod?: DoDCriterion[]
    plannedSecondaryCount?: number
    approvedByUser?: boolean
    unattended?: boolean
    reset?: boolean
    config?: Partial<ObjectivesProtocolConfig>
  },
): PrimaryObjective {
  const existing = sessionObjectives.get(sessionID)
  if (extra?.config) {
    setSessionObjectivesConfig(sessionID, extra.config)
  }
  const resolvedCfg = getObjectivesConfig(sessionID)
  const effectiveUnattended = extra?.unattended ?? existing?.unattended ?? (resolvedCfg.unattended ? true : undefined)
  const now = Date.now()
  const isNewTopic = Boolean(extra?.reset) || !existing || existing.title.trim().toLowerCase() !== title.trim().toLowerCase()
  if (isNewTopic) {
    postCloseSecondaryRemindedSessions.delete(sessionID)
  }
  const hasPlanned = extra?.plannedSecondaryCount !== undefined && extra.plannedSecondaryCount > 0

  const isApproved =
    extra?.approvedByUser ??
    (!isNewTopic ? existing?.approvedByUser : undefined) ??
    (effectiveUnattended || (isTestEnvironment() && !hasPlanned) ? true : false)

  const po: PrimaryObjective = {
    title: title.trim(),
    status: isApproved ? "exploring" : "investigating",
    definitionOfDone: definitionOfDone.trim(),
    secondaries: initialSecondaries !== undefined ? initialSecondaries : isNewTopic ? [] : (existing?.secondaries ?? []),
    validationProof: undefined,
    topicKey: extra?.topicKey?.trim() || (!isNewTopic ? existing?.topicKey : undefined),
    dod: extra?.dod ?? (!isNewTopic ? existing?.dod : undefined),
    findings: isNewTopic ? [] : (existing?.findings ?? []),
    options: isNewTopic ? [] : (existing?.options ?? []),
    fingerprints: isNewTopic ? [] : (existing?.fingerprints ?? []),
    phase: isNewTopic ? undefined : existing?.phase,
    unattended: effectiveUnattended,
    config: extra?.config
      ? { ...(existing?.config ?? {}), ...normalizeObjectivesConfigInput(extra.config) }
      : existing?.config,
    plannedSecondaryCount: extra?.plannedSecondaryCount,
    approvedByUser: isApproved,
    touchedFiles: isNewTopic ? [] : (existing?.touchedFiles ?? []),
    createdAt: !isNewTopic && existing ? existing.createdAt : now,
    updatedAt: now,
  }
  sessionObjectives.set(sessionID, po)
  persistSessionObjectives(sessionID)
  return po
}

const isClosedStatus = (status: SecondaryObjectiveStatus) =>
  status === "resolved" || status === "discarded" || status === "cancelled"

function isUnattendedEnvironment(sessionID?: string): boolean {
  const cfg = getObjectivesConfig(sessionID)
  return Boolean(
    cfg.unattended ||
      (typeof process !== "undefined" &&
        (process.env.OPENCODE_UNATTENDED === "true" || process.env.UNATTENDED === "true")),
  )
}

export function isPlanApprovedForExecution(po: PrimaryObjective | undefined, sessionID?: string): boolean {
  if (!po) return false
  if (po.approvedByUser === true) return true
  if (po.unattended === true) return true
  if (isUnattendedEnvironment(sessionID)) return true
  return false
}

export function updatePrimaryObjective(
  sessionID: string,
  updates: {
    status?: PrimaryObjectiveStatus
    title?: string
    definitionOfDone?: string
    validationProof?: string
    dod?: DoDCriterion[]
  },
  opts?: { bypassGates?: boolean },
): { success: boolean; error?: string; po?: PrimaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }

  // Apply non-status updates first so closure gates see the fresh proof/criteria.
  if (updates.title !== undefined && updates.title.trim()) po.title = updates.title.trim()
  if (updates.definitionOfDone !== undefined && updates.definitionOfDone.trim()) po.definitionOfDone = updates.definitionOfDone.trim()
  if (updates.validationProof !== undefined) po.validationProof = updates.validationProof?.trim() || undefined
  if (updates.dod !== undefined) po.dod = updates.dod
  if (updates.status !== "resolved" && !isPlanApprovedForExecution(po, sessionID)) {
    po.planPresentedAt = undefined
  }

  // Absolute non-bypassable invariant: NEVER close or finalize the PO without user plan approval.
  if (updates.status === "resolved" && !isPlanApprovedForExecution(po, sessionID)) {
    return {
      success: false,
      error:
        "⚠️ [Protocol Guard - Plan Approval Required]: Cannot close or finalize the Primary Objective without explicit user approval of the plan (approvedByUser: false). Present the plan via 'present_plan' and await user confirmation.",
    }
  }

  if (updates.status === "resolved" && !opts?.bypassGates) {
    // No-shortcuts closure rule: an SO counts as closed only when the SO itself AND every one of its tertiary sub-objectives are closed.
    const openSecondaries = po.secondaries.filter(
      (s) => !isClosedStatus(s.status) || (s.children ?? []).some((t) => !isClosedStatus(t.status)),
    )
    if (openSecondaries.length > 0) {
      return {
        success: false,
        error: `Cannot resolve Primary Objective while there are still open secondary objectives: ${openSecondaries.map((s) => s.id).join(", ")}. Resolve or discard all secondary objectives and their tertiary sub-objectives first.`,
      }
    }

    // F-3 gate: every DoD criterion must carry a typed proofRef (legacy mode: the PO proof).
    const dodEval = evaluateDoD(po)
    const unsatisfied = dodEval.criteria.filter((c) => !c.satisfied)
    if (unsatisfied.length > 0) {
      return {
        success: false,
        error: `Cannot resolve Primary Objective: unsatisfied Definition of Done criterion(s): ${unsatisfied
          .map((u) => `${u.criterion.id} — ${u.reason}`)
          .join("; ")}. Attach proofRef to each criterion (action 'update_dod') and re-verify.`,
      }
    }

    // F-4 gate: mechanical compliance audit must pass before closure.
    const audit = runComplianceAudit(po)
    if (!audit.pass) {
      return {
        success: false,
        error: `Cannot resolve Primary Objective: compliance audit failed — ${audit.violations.join(" | ")}`,
      }
    }
  }

  if (updates.status !== undefined) po.status = updates.status
  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)

  return { success: true, po }
}

export function addSecondaryObjective(
  sessionID: string,
  title: string,
  rationale: string,
  explicitId?: string,
  extra?: { affectedResources?: AffectedResources; preconditions?: Precondition[]; delegation?: DelegationAssessment; retainStatus?: boolean },
): SecondaryObjective {
  let po = sessionObjectives.get(sessionID)
  const now = Date.now()
  if (!po) {
    po = {
      title: "Main Task Investigation",
      status: "exploring",
      definitionOfDone: "Resolve all blockers and verify requirements.",
      secondaries: [],
      findings: [],
      options: [],
      fingerprints: [],
      touchedFiles: [],
      createdAt: now,
      updatedAt: now,
    }
    sessionObjectives.set(sessionID, po)
  }

  const cleanId = explicitId?.trim()
  if (cleanId) {
    const existing = po.secondaries.find((s) => s.id.toLowerCase() === cleanId.toLowerCase())
    if (existing) {
      if (title.trim()) existing.title = title.trim()
      if (rationale.trim()) existing.rationale = rationale.trim()
      if (extra?.delegation) existing.delegation = extra.delegation
      if (extra?.affectedResources) existing.affectedResources = extra.affectedResources
      if (extra?.preconditions) existing.preconditions = extra.preconditions
      existing.updatedAt = now
      persistSessionObjectives(sessionID)
      return existing
    }
  }

  const existingByTitle = po.secondaries.find(
    (s) => s.title.toLowerCase() === title.trim().toLowerCase(),
  )
  if (existingByTitle) {
    if (rationale.trim()) existingByTitle.rationale = rationale.trim()
    if (extra?.delegation) existingByTitle.delegation = extra.delegation
    if (extra?.affectedResources) existingByTitle.affectedResources = extra.affectedResources
    if (extra?.preconditions) existingByTitle.preconditions = extra.preconditions
    existingByTitle.updatedAt = now
    persistSessionObjectives(sessionID)
    return existingByTitle
  }

  let id = cleanId
  if (!id) {
    let maxIdx = 0
    for (const s of po.secondaries) {
      const match = s.id.match(/^SO-(\d+)$/i)
      if (match) {
        const num = parseInt(match[1], 10)
        if (num > maxIdx) maxIdx = num
      }
    }
    id = `SO-${Math.max(maxIdx, po.secondaries.length) + 1}`
  }

  const so: SecondaryObjective = {
    id,
    title: title.trim(),
    status: "pending",
    rationale: rationale.trim(),
    delegation: extra?.delegation,
    affectedResources: extra?.affectedResources,
    preconditions: extra?.preconditions,
    createdAt: now,
    updatedAt: now,
  }
  po.secondaries.push(so)

  // Invariante de coherencia jerárquica:
  // Si el PO ya estaba cerrado (resolved) o en pausa (presented_awaiting_confirmation)
  // y se agrega un nuevo SO abierto, el PO se REABRE automáticamente a 'exploring' (a menos que retainStatus esté activo para borradores).
  if (!extra?.retainStatus && (po.status === "resolved" || po.status === "presented_awaiting_confirmation")) {
    po.status = "exploring"
    if (po.phase) {
      po.phase.paused = false
    }
  }

  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return so
}

export function validateDelegationAssessment(
  delegation: DelegationAssessment | undefined,
  id: string,
  sessionID?: string,
): string | undefined {
  if (!delegation) return undefined
  const minChars = getObjectivesConfig(sessionID).delegationJustificationMinChars
  const mode = delegation.mode
  const just = typeof delegation.justification === "string" ? delegation.justification.trim() : ""
  if (mode !== "main" && mode !== "subagent") {
    return `${id}: delegation mode must be 'main' or 'subagent'.`
  }
  if (just.length < minChars) {
    return `${id}: delegation justification must be >= ${minChars} characters (got ${just.length}).`
  }
  if (isPlaceholder(just, minChars)) {
    return `${id}: delegation justification looks like a placeholder: "${just}".`
  }
  return undefined
}

export function updateSecondaryObjective(
  sessionID: string,
  id: string,
  updates: {
    status?: SecondaryObjectiveStatus
    title?: string
    rationale?: string
    delegation?: DelegationAssessment
    blocker?: string
    validationProof?: string
    affectedResources?: AffectedResources
    preconditions?: Precondition[]
  },
  opts?: { preconditionsMet?: string[]; bypassGates?: boolean },
): { success: boolean; error?: string; objective?: SecondaryObjective; poReopened?: boolean } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }

  const target = po.secondaries.find((s) => s.id.toLowerCase() === id.trim().toLowerCase())
  if (!target) {
    return { success: false, error: `Secondary objective ${id} not found.` }
  }

  // Absolute non-bypassable invariant: NEVER close or finalize any SO without user plan approval.
  if (updates.status && isClosedStatus(updates.status) && !isPlanApprovedForExecution(po, sessionID)) {
    return {
      success: false,
      error: `⚠️ [Protocol Guard - Plan Approval Required]: Cannot close or finalize ${id} (status: '${updates.status}') without explicit user approval of the plan (approvedByUser: false). Present the plan via 'present_plan' and await user confirmation.`,
    }
  }

  if (updates.status === "exploring" && !opts?.bypassGates && !updates.delegation && !target.delegation) {
    return {
      success: false,
      error: `Cannot transition ${id} to 'exploring' without delegation assessment. You must provide 'delegation: { mode: 'main' | 'subagent', justification: '...' }' to explicitly evaluate whether subagent delegation is appropriate.`,
    }
  }

  if (updates.delegation) {
    const delErr = validateDelegationAssessment(updates.delegation, id)
    if (delErr) {
      return { success: false, error: delErr }
    }
  }

  if (updates.status === "resolved" && !opts?.bypassGates) {
    // No-shortcuts closure rule: an SO cannot be resolved while any of its tertiary sub-objectives remain open — the sum of its children is what closes it.
    const openTertiaries = (target.children ?? []).filter((t) => !isClosedStatus(t.status))
    if (openTertiaries.length > 0) {
      return {
        success: false,
        error: `Cannot mark ${id} as resolved while it has open tertiary objectives: ${openTertiaries.map((t) => t.id).join(", ")}. Resolve or discard each tertiary objective first.`,
      }
    }

    // Strict Done-means-Done Rule: validation proof is mandatory for "resolved"
    const proof = updates.validationProof?.trim() || target.validationProof?.trim()
    if (!proof) {
      return {
        success: false,
        error: `Cannot mark ${id} as resolved without concrete validation proof. Deduction alone is a hypothesis, not proof. Run the test/command and attach the observed output.`,
      }
    }

    // F-8 gate: declared preconditions must be acknowledged as met before the proof counts.
    const preconditions = target.preconditions ?? []
    if (preconditions.length > 0) {
      const met = new Set((opts?.preconditionsMet ?? []).map((p) => p.trim().toLowerCase()))
      const missing = preconditions.filter((p) => !met.has(p.actionClass.trim().toLowerCase()))
      if (missing.length > 0) {
        return {
          success: false,
          error: `Cannot mark ${id} as resolved: precondition(s) not acknowledged as met: ${missing
            .map((p) => `${p.actionClass} (requires: ${p.requires.join(", ")})`)
            .join("; ")}. Pass 'preconditionsMet' listing each satisfied actionClass.`,
        }
      }
    }

    // Gate: No secondary objective can be resolved while it has associated OPEN findings
    const openFindings = (po.findings ?? []).filter(
      (f) =>
        f.lifecycle !== "SUBSUMED" &&
        f.soRef.toLowerCase() === target.id.toLowerCase() &&
        f.status === "open",
    )
    if (openFindings.length > 0) {
      const ids = openFindings.map((f) => f.id).join(", ")
      return {
        success: false,
        error: `Cannot mark ${id} as resolved: finding(s) [${ids}] associated with this objective are still OPEN. Close them with action 'update_finding' (findingId, status: 'closed') before resolving.`,
      }
    }

    // F-4 gate: mechanical compliance audit on the resolved transition.
    // Audit the proposed transition state (target with new proof/status applied) rather than the pre-update state.
    const proposed = {
      ...po,
      secondaries: po.secondaries.map((s) =>
        s.id === target.id
          ? {
              ...s,
              status: "resolved",
              validationProof: proof,
            }
          : s,
      ),
    }
    const audit = runComplianceAudit(proposed)
    if (!audit.pass) {
      return {
        success: false,
        error: `Cannot mark ${id} as resolved: compliance audit failed — ${audit.violations.join(" | ")}`,
      }
    }
  }

  if (updates.status === "blocked" && !opts?.bypassGates) {
    const proposedBlocker = updates.blocker?.trim() || target.blocker?.trim()
    const proposed = {
      ...po,
      secondaries: po.secondaries.map((s) =>
        s.id === target.id
          ? {
              ...s,
              status: "blocked",
              blocker: proposedBlocker,
            }
          : s,
      ),
    }
    const audit = runComplianceAudit(proposed)
    if (!audit.pass) {
      return {
        success: false,
        error: `Cannot mark ${id} as blocked: compliance audit failed — ${audit.violations.join(" | ")}`,
      }
    }
  }

  if (updates.status !== undefined) target.status = updates.status
  if (updates.title !== undefined) target.title = updates.title.trim()
  if (updates.rationale !== undefined) target.rationale = updates.rationale.trim()
  if (updates.blocker !== undefined) target.blocker = updates.blocker?.trim() || undefined
  if (updates.delegation !== undefined) target.delegation = updates.delegation
  if (updates.affectedResources !== undefined) target.affectedResources = updates.affectedResources
  if (updates.preconditions !== undefined) target.preconditions = updates.preconditions
  if (updates.validationProof !== undefined && updates.status !== "resolved") {
    target.validationProof = updates.validationProof?.trim() || undefined
  }
  if (updates.status === "resolved") {
    target.validationProof = updates.validationProof?.trim() || target.validationProof?.trim()
    const finalProof = target.validationProof

    // Auto-inherit validationProof to any DoD criterion that lists this SO in satisfiedBy and lacks its own proofRef
    if (finalProof && Array.isArray(po.dod)) {
      for (const crit of po.dod) {
        if (!crit.proofRef || crit.proofRef.trim().length === 0) {
          if (Array.isArray(crit.satisfiedBy) && crit.satisfiedBy.map((s) => s.trim().toLowerCase()).includes(target.id.toLowerCase())) {
            crit.proofRef = `${target.id}: ${finalProof}`
          }
        }
      }
    }

    const prevBlocker = target.blocker?.trim()
    if (prevBlocker) {
      const key = normalizeFingerprintKey(prevBlocker)
      if (key) {
        po.fingerprints ??= []
        const existingFp = po.fingerprints.find((f) => f.key === key)
        const fix = (target.validationProof || "Resolved with validation proof").slice(0, 100)
        if (existingFp) {
          existingFp.status = "resolved"
          existingFp.fixRef = fix
        } else {
          po.fingerprints.push({
            key,
            symptom: prevBlocker,
            soRef: target.id,
            status: "resolved",
            fixRef: fix,
            createdAt: Date.now(),
          })
        }
      }
    }
  }

  // Cascada ascendente: Si el SO pasa a un estado abierto ('pending', 'exploring', 'blocked')
  // y el PO estaba cerrado o pausado, el PO se reabre automáticamente a 'exploring'.
  let poReopened = false
  if (isOpenStatus(target.status)) {
    if (po.status === "resolved" || po.status === "presented_awaiting_confirmation") {
      po.status = "exploring"
      if (po.phase) po.phase.paused = false
      poReopened = true
    }
  }

  const now = Date.now()
  target.consecutiveProgressNotes = 0
  target.updatedAt = now
  po.updatedAt = now
  persistSessionObjectives(sessionID)

  return { success: true, objective: target, poReopened }
}

function isOpenStatus(status: string): boolean {
  return status === "pending" || status === "exploring" || status === "blocked"
}

export function addTertiaryObjective(
  sessionID: string,
  parentSOId: string,
  title: string,
  rationale: string,
  explicitId?: string,
  extra?: { delegation?: DelegationAssessment },
): { success: boolean; error?: string; objective?: TertiaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}. Call 'set_primary' first.` }
  }

  const parent = po.secondaries.find((s) => s.id.toLowerCase() === parentSOId.trim().toLowerCase())
  if (!parent) {
    return {
      success: false,
      error: `Parent secondary objective '${parentSOId}' not found. Register it with action 'add_secondary' before adding tertiary objectives under it.`,
    }
  }

  const now = Date.now()
  parent.children ??= []

  const cleanId = explicitId?.trim()
  if (cleanId) {
    const existing = parent.children.find((t) => t.id.toLowerCase() === cleanId.toLowerCase())
    if (existing) {
      if (title.trim()) existing.title = title.trim()
      if (rationale.trim()) existing.rationale = rationale.trim()
      if (extra?.delegation) existing.delegation = extra.delegation
      existing.updatedAt = now
      persistSessionObjectives(sessionID)
      return { success: true, objective: existing }
    }
  }

  const existingByTitle = parent.children.find((t) => t.title.toLowerCase() === title.trim().toLowerCase())
  if (existingByTitle) {
    if (rationale.trim()) existingByTitle.rationale = rationale.trim()
    if (extra?.delegation) existingByTitle.delegation = extra.delegation
    existingByTitle.updatedAt = now
    persistSessionObjectives(sessionID)
    return { success: true, objective: existingByTitle }
  }

  const parentNum = parent.id.match(/^SO-(\d+)/i)?.[1] ?? "0"
  let id = cleanId
  if (!id) {
    let maxIdx = 0
    for (const t of parent.children) {
      const match = t.id.match(new RegExp(`^SO-${parentNum}-T(\\d+)$`, "i"))
      if (match) {
        const num = parseInt(match[1], 10)
        if (num > maxIdx) maxIdx = num
      }
    }
    id = `SO-${parentNum}-T${maxIdx + 1}`
  }

  const tertiary: TertiaryObjective = {
    id,
    title: title.trim(),
    status: "pending",
    rationale: rationale.trim(),
    delegation: extra?.delegation,
    createdAt: now,
    updatedAt: now,
  }
  parent.children.push(tertiary)

  // Invariante de coherencia jerárquica:
  // Si el PO estaba cerrado o pausado y se añade un TO abierto, el PO se REABRE automáticamente a 'exploring'.
  if (po.status === "resolved" || po.status === "presented_awaiting_confirmation") {
    po.status = "exploring"
    if (po.phase) {
      po.phase.paused = false
    }
  }

  // De la misma manera, si el padre SO estaba resuelto, se reabre a exploring
  if (parent.status === "resolved") {
    parent.status = "exploring"
    parent.updatedAt = now
  }

  parent.consecutiveProgressNotes = 0
  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return { success: true, objective: tertiary }
}

export function updateTertiaryObjective(
  sessionID: string,
  id: string,
  updates: {
    status?: SecondaryObjectiveStatus
    title?: string
    rationale?: string
    delegation?: DelegationAssessment
    blocker?: string
    validationProof?: string
  },
  opts?: { bypassGates?: boolean },
): { success: boolean; error?: string; objective?: TertiaryObjective; poReopened?: boolean; parentReopened?: boolean } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }

  let target: TertiaryObjective | undefined
  for (const so of po.secondaries) {
    target = (so.children ?? []).find((t) => t.id.toLowerCase() === id.trim().toLowerCase())
    if (target) break
  }
  if (!target) {
    return { success: false, error: `Tertiary objective ${id} not found.` }
  }

  // Absolute non-bypassable invariant: NEVER close or finalize any TO without user plan approval.
  if (updates.status && isClosedStatus(updates.status) && !isPlanApprovedForExecution(po, sessionID)) {
    return {
      success: false,
      error: `⚠️ [Protocol Guard - Plan Approval Required]: Cannot close or finalize ${id} (status: '${updates.status}') without explicit user approval of the plan (approvedByUser: false). Present the plan via 'present_plan' and await user confirmation.`,
    }
  }

  if (updates.status === "exploring" && !opts?.bypassGates && !updates.delegation && !target.delegation) {
    return {
      success: false,
      error: `Cannot transition ${id} to 'exploring' without delegation assessment. You must provide 'delegation: { mode: 'main' | 'subagent', justification: '...' }' to explicitly evaluate whether subagent delegation is appropriate.`,
    }
  }

  if (updates.delegation) {
    const delErr = validateDelegationAssessment(updates.delegation, id)
    if (delErr) {
      return { success: false, error: delErr }
    }
  }

  if (updates.status === "resolved" && !opts?.bypassGates) {
    // Strict Done-means-Done Rule: validation proof is mandatory for "resolved"
    const proof = updates.validationProof?.trim() || target.validationProof?.trim()
    if (!proof) {
      return {
        success: false,
        error: `Cannot mark ${id} as resolved without concrete validation proof. Deduction alone is a hypothesis, not proof. Run the test/command and attach the observed output.`,
      }
    }
    const proposed = {
      ...po,
      secondaries: po.secondaries.map((s) => ({
        ...s,
        children: (s.children ?? []).map((t) =>
          t.id === target.id
            ? { ...t, status: "resolved" as SecondaryObjectiveStatus, validationProof: proof }
            : t,
        ),
      })),
    }
    const audit = runComplianceAudit(proposed)
    if (!audit.pass) {
      return {
        success: false,
        error: `Cannot mark ${id} as resolved: compliance audit failed — ${audit.violations.join(" | ")}`,
      }
    }
    target.validationProof = proof
    const prevBlocker = target.blocker?.trim()
    if (prevBlocker) {
      const key = normalizeFingerprintKey(prevBlocker)
      if (key) {
        po.fingerprints ??= []
        const existingFp = po.fingerprints.find((f) => f.key === key)
        const fix = (proof || "Resolved with validation proof").slice(0, 100)
        if (existingFp) {
          existingFp.status = "resolved"
          existingFp.fixRef = fix
        } else {
          po.fingerprints.push({
            key,
            symptom: prevBlocker,
            soRef: target.id,
            status: "resolved",
            fixRef: fix,
            createdAt: Date.now(),
          })
        }
      }
    }
  }

  if (updates.status !== undefined) target.status = updates.status
  if (updates.title !== undefined) target.title = updates.title.trim()
  if (updates.rationale !== undefined) target.rationale = updates.rationale.trim()
  if (updates.delegation !== undefined) target.delegation = updates.delegation
  if (updates.blocker !== undefined) target.blocker = updates.blocker?.trim() || undefined
  if (updates.validationProof !== undefined && updates.status !== "resolved") {
    target.validationProof = updates.validationProof?.trim() || undefined
  }

  // Cascada ascendente: Si el TO pasa a un estado abierto ('pending', 'exploring', 'blocked'):
  // 1. Si el padre SO estaba 'resolved', se reabre a 'exploring'.
  // 2. Si el PO estaba 'resolved' o en pausa, se reabre a 'exploring'.
  let poReopened = false
  let parentReopened = false
  const parentSO = po.secondaries.find((s) => (s.children ?? []).some((t) => t.id === target?.id))
  if (isOpenStatus(target.status)) {
    if (parentSO && parentSO.status === "resolved") {
      parentSO.status = "exploring"
      parentSO.updatedAt = Date.now()
      parentReopened = true
    }
    if (po.status === "resolved" || po.status === "presented_awaiting_confirmation") {
      po.status = "exploring"
      if (po.phase) po.phase.paused = false
      poReopened = true
    }
  }

  const now = Date.now()
  target.consecutiveProgressNotes = 0
  target.updatedAt = now
  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return { success: true, objective: target, poReopened, parentReopened }
}

export const MAX_CONSECUTIVE_PROGRESS_NOTES = 3

const TRIVIAL_PROGRESS_RE =
  /^(still\s+working|working\s+on\s+it|in\s+progress|continuing|progress\s+update|checking|almost\s+done|keep\s+going|making\s+progress|updating)\.?$/i

export function noteObjectiveProgress(
  sessionID: string,
  note: string,
  targetId?: string,
): {
  success: boolean
  error?: string
  targetId?: string
  count?: number
  limit?: number
  message?: string
} {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }

  let target: SecondaryObjective | TertiaryObjective | undefined
  if (targetId && targetId.trim()) {
    const cleanId = targetId.trim().toLowerCase()
    for (const so of po.secondaries) {
      if (so.id.toLowerCase() === cleanId) {
        target = so
        break
      }
      const child = (so.children ?? []).find((t) => t.id.toLowerCase() === cleanId)
      if (child) {
        target = child
        break
      }
    }
    if (!target) {
      return { success: false, error: `Objective '${targetId}' not found.` }
    }
    if (target.status !== "exploring") {
      return {
        success: false,
        error: `Cannot record progress on ${target.id} (status: '${target.status}'). Progress checkpoints require an objective in 'exploring' status.`,
      }
    }
  } else {
    const active = findActiveExecutionTarget(po)
    target = active.activeTO ?? active.activeSO
    if (!target) {
      const hint = active.nextPendingSO
        ? ` Transition ${active.nextPendingSO.id} to 'exploring' via 'update_secondary' first.`
        : ""
      return {
        success: false,
        error: `No active objective in 'exploring' status to attach progress to.${hint}`,
      }
    }
  }

  const trimmed = (note ?? "").trim()
  const minChars = getObjectivesConfig(sessionID).findingMinChars
  if (!trimmed || trimmed.length < minChars || isPlaceholder(trimmed) || TRIVIAL_PROGRESS_RE.test(trimmed)) {
    return {
      success: false,
      error: `note_progress requires a concrete factual progress note (>= ${minChars} non-placeholder characters, e.g. 'Scanned 20/40 Outlook pages; 12 matching threads collected'). Trivial or placeholder notes are rejected.`,
    }
  }

  const nextCount = (target.consecutiveProgressNotes ?? 0) + 1
  if (nextCount > MAX_CONSECUTIVE_PROGRESS_NOTES) {
    return {
      success: false,
      error:
        `Progress checkpoint cap reached (${MAX_CONSECUTIVE_PROGRESS_NOTES}/${MAX_CONSECUTIVE_PROGRESS_NOTES} consecutive notes on ${target.id}): ` +
        `do not keep checkpointing indefinitely. Resolve ${target.id} with 'validationProof', split it into smaller subtasks via 'add_tertiary', or register a real blocker with 'add_finding'.`,
    }
  }

  const now = Date.now()
  target.lastProgressNote = trimmed
  target.lastProgressAt = now
  target.consecutiveProgressNotes = nextCount
  target.updatedAt = now
  po.updatedAt = now
  persistSessionObjectives(sessionID)

  const capHint =
    nextCount === MAX_CONSECUTIVE_PROGRESS_NOTES
      ? ` (final consecutive checkpoint ${nextCount}/${MAX_CONSECUTIVE_PROGRESS_NOTES} — next update should resolve ${target.id}, split via 'add_tertiary', or register a real finding)`
      : ""
  const message = `✓ Progress noted on ${target.id} (${nextCount}/${MAX_CONSECUTIVE_PROGRESS_NOTES}): ${trimmed}${capHint}`
  return {
    success: true,
    targetId: target.id,
    count: nextCount,
    limit: MAX_CONSECUTIVE_PROGRESS_NOTES,
    message,
  }
}

// ---------- Epistemic layer: findings, options, DoD, fingerprints (F-2..F-5, F-7) ----------

function normalizeEvidence(input: any): FindingEvidence {
  const now = Date.now()
  if (typeof input === "string") {
    return { type: "FILE_READ", source: input.trim(), capturedAt: now }
  }
  if (input && typeof input === "object") {
    const type = FINDING_EVIDENCE_TYPES.includes(input.type) ? input.type : "FILE_READ"
    return { type, source: String(input.source ?? "").trim(), capturedAt: now }
  }
  return { type: "FILE_READ", source: "", capturedAt: now }
}

export function addFinding(
  sessionID: string,
  input: {
    soRef?: string
    title?: string
    evidence?: any
    result?: string
    nextAction?: string
    delegation?: DelegationAssessment
    impactOnOption?: { optionId: string; newStatus: OptionStatus; reason: string }
    seeAlso?: string[]
    supersedes?: string[]
    spawnedBy?: string
    status?: string
  },
): { success: boolean; error?: string; warning?: string; finding?: Finding } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}. Call 'set_primary' first.` }
  }

  // Smart default for soRef: active exploring SO first, then first SO, then "PO"
  const activeSoId = po.secondaries.find((s) => s.status === "exploring")?.id
  const firstSoId = po.secondaries[0]?.id
  const defaultSoRef = activeSoId ?? firstSoId ?? "PO"
  const soRef = (input.soRef?.trim() || defaultSoRef)
  if (soRef !== "PO" && !po.secondaries.some((s) => s.id.toLowerCase() === soRef.toLowerCase())) {
    return { success: false, error: `Finding soRef '${soRef}' does not match any secondary objective id (or 'PO').` }
  }

  const cfg = getObjectivesConfig(sessionID)
  const evidence = normalizeEvidence(input.evidence)
  const effectiveResult =
    (input.result?.trim()) ||
    (typeof evidence.source === "string" && evidence.source.trim().length >= cfg.findingMinChars
      ? evidence.source.trim()
      : "")

  // Resilient fallback for nextAction: if omitted or too short, generate a sensible action
  const minChars = cfg.findingMinChars
  let effectiveNextAction = input.nextAction?.trim()
  if (!effectiveNextAction || effectiveNextAction.length < minChars) {
    const titleSnippet = input.title?.trim() || "identified finding"
    effectiveNextAction = `Investigate and address ${titleSnippet.slice(0, 50)} in objective plan`
  }

  const violations = validateFindingFields(
    {
      title: input.title,
      result: effectiveResult,
      nextAction: effectiveNextAction,
      evidenceSource: evidence.source,
    },
    sessionID,
  )
  if (violations.length > 0) {
    return { success: false, error: `Finding rejected (anti-placeholder validation): ${violations.join(" | ")}` }
  }

  if (!input.delegation) {
    return {
      success: false,
      error:
        "Finding rejected: delegation assessment is mandatory. You must provide 'delegation: { mode: 'main' | 'subagent', justification: '...' }' to explicitly evaluate whether subagent delegation is appropriate.",
    }
  }
  const delErr = validateDelegationAssessment(input.delegation, "Finding rejected", sessionID)
  if (delErr) {
    return { success: false, error: delErr }
  }

  po.findings ??= []

  // Search-before-write (F-2): the tool decides whether this is new, an extension, or a duplicate.
  const query = `${input.title?.trim() ?? ""} ${effectiveResult}`
  const hits = searchFindings(po.findings, query)
  const top = hits[0]
  if (top && top.score >= cfg.searchAttachThreshold) {
    const candidates = hits
      .slice(0, 3)
      .map((h) => `${h.findingId} (score ${h.score})`)
      .join(", ")
    return {
      success: false,
      error: `Search-before-write: this finding is NOT new. Existing candidate(s): ${candidates}. Extend ${top.findingId} in place with action 'update_finding' (findingId=${top.findingId}) instead of creating a duplicate.`,
    }
  }

  // F-5 invariant: if the finding changes an option, the option is updated FIRST (single operation).
  if (input.impactOnOption) {
    const optionResult = applyOptionChange(po, input.impactOnOption.optionId, {
      status: input.impactOnOption.newStatus,
      reason: input.impactOnOption.reason,
    })
    if (!optionResult.success) {
      return { success: false, error: `Finding rejected: option update failed — ${optionResult.error}` }
    }
  }

  const now = Date.now()
  const rawStatus = input.status?.trim().toLowerCase()
  const initialStatus: FindingStatus =
    rawStatus === "closed" || rawStatus === "resolved"
      ? "closed"
      : rawStatus === "deferred"
        ? "deferred"
        : rawStatus === "out_of_scope" || rawStatus === "out-of-scope"
          ? "out_of_scope"
          : "open"
  const finding: Finding = {
    id: nextFindingId(po.findings),
    soRef,
    title: input.title!.trim(),
    evidence,
    result: effectiveResult,
    impactOnOption: input.impactOnOption,
    nextAction: effectiveNextAction,
    delegation: input.delegation,
    seeAlso: top && top.score >= cfg.searchNovelThreshold ? [top.findingId, ...(input.seeAlso ?? [])] : (input.seeAlso ?? []),
    supersedes: input.supersedes ?? [],
    spawnedBy: input.spawnedBy,
    lifecycle: "NEW",
    status: initialStatus,
    createdAt: now,
    updatedAt: now,
  }
  po.findings.push(finding)
  const owningSO = po.secondaries.find((s) => s.id.toLowerCase() === finding.soRef.toLowerCase())
  if (owningSO) {
    owningSO.consecutiveProgressNotes = 0
    for (const child of owningSO.children ?? []) {
      if (child.status === "exploring") child.consecutiveProgressNotes = 0
    }
  }
  po.updatedAt = now
  persistSessionObjectives(sessionID)

  const warning =
    top && top.score >= cfg.searchNovelThreshold
      ? `Similarity warning: ${top.findingId} scored ${top.score} (${cfg.searchNovelThreshold}–${cfg.searchAttachThreshold} band). Cross-referenced via seeAlso; verify this is genuinely new knowledge.`
      : undefined

  return { success: true, finding, warning }
}

export function updateFinding(
  sessionID: string,
  findingId: string,
  updates: {
    title?: string
    result?: string
    nextAction?: string
    delegation?: DelegationAssessment
    evidence?: any
    seeAlso?: string[]
    supersedes?: string[]
    subsumedBy?: string
    status?: string
    soRef?: string
    impactOnOption?: { optionId: string; newStatus: OptionStatus; reason: string }
  },
): { success: boolean; error?: string; finding?: Finding } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const finding = (po.findings ?? []).find((f) => f.id.toLowerCase() === findingId.trim().toLowerCase())
  if (!finding) {
    return { success: false, error: `Finding ${findingId} not found.` }
  }

  if (updates.subsumedBy) {
    finding.lifecycle = "SUBSUMED"
    finding.supersedes = [...new Set([...finding.supersedes, updates.subsumedBy.trim()])]
  } else {
    // In-place extension (C-2): a finding is never duplicated — it is extended where it lives.
    if (updates.title?.trim()) finding.title = updates.title.trim()
    if (updates.result?.trim()) finding.result = updates.result.trim()
    if (updates.nextAction?.trim()) finding.nextAction = updates.nextAction.trim()
    if (updates.status !== undefined) {
      const norm = updates.status.trim().toLowerCase()
      if (norm === "closed" || norm === "resolved") {
        finding.status = "closed"
      } else if (norm === "deferred") {
        finding.status = "deferred"
      } else if (norm === "out_of_scope" || norm === "out-of-scope") {
        finding.status = "out_of_scope"
      } else if (norm === "open") {
        finding.status = "open"
      }
    }
    if (updates.soRef?.trim()) {
      const targetSo = updates.soRef.trim()
      if (targetSo === "PO" || po.secondaries.some((s) => s.id.toLowerCase() === targetSo.toLowerCase())) {
        finding.soRef = targetSo
      }
    }
    if (updates.delegation !== undefined) {
      if (updates.delegation) {
        const delErr = validateDelegationAssessment(updates.delegation, findingId)
        if (delErr) {
          return { success: false, error: delErr }
        }
      }
      finding.delegation = updates.delegation
    }
    if (updates.evidence !== undefined) finding.evidence = normalizeEvidence(updates.evidence)
    if (updates.seeAlso) finding.seeAlso = [...new Set([...finding.seeAlso, ...updates.seeAlso.map((s) => s.trim())])]
    if (updates.supersedes) finding.supersedes = [...new Set([...finding.supersedes, ...updates.supersedes.map((s) => s.trim())])]
    if (updates.impactOnOption) {
      const optionResult = applyOptionChange(po, updates.impactOnOption.optionId, {
        status: updates.impactOnOption.newStatus,
        reason: updates.impactOnOption.reason,
      })
      if (!optionResult.success) {
        return { success: false, error: `Finding update rejected: option update failed — ${optionResult.error}` }
      }
      finding.impactOnOption = updates.impactOnOption
    }
    finding.lifecycle = "EXTENDED"
  }

  finding.updatedAt = Date.now()
  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)
  return { success: true, finding }
}

function applyOptionChange(
  po: PrimaryObjective,
  optionId: string,
  changes: { status?: OptionStatus; result?: string; reason?: string; proofRef?: string },
): { success: boolean; error?: string } {
  po.options ??= []
  const option = po.options.find((o) => o.id.toLowerCase() === optionId.trim().toLowerCase())
  if (!option) {
    return { success: false, error: `Option ${optionId} not found. Register it with action 'add_option' first.` }
  }
  const newStatus = changes.status
  if (newStatus === "SUCCESSFUL") {
    const proof = changes.proofRef?.trim() || option.proofRef?.trim() || ""
    if (!proof) {
      return { success: false, error: `Option ${option.id} cannot be SUCCESSFUL without proofRef.` }
    }
    const existing = po.options.find((o) => o.status === "SUCCESSFUL" && o.id !== option.id)
    if (existing) {
      return { success: false, error: `Option ${option.id} cannot be SUCCESSFUL: ${existing.id} already is (at most one per topic).` }
    }
    option.proofRef = proof
  }
  if (newStatus === "DISCARDED" && !(changes.reason?.trim() || option.reason?.trim() || "")) {
    return { success: false, error: `Option ${option.id} cannot be DISCARDED without a reason (silent discard is prohibited).` }
  }
  if (changes.result?.trim()) option.result = changes.result.trim()
  if (changes.reason?.trim()) option.reason = changes.reason.trim()
  if (newStatus) option.status = newStatus
  option.updatedAt = Date.now()

  // F-5 invariant: SUCCESSFUL auto-cancels every open sibling in the same operation.
  // Preserves DISCARDED options (and already SUCCESSFUL/CANCELLED ones) to avoid erasing their documented rationale.
  if (newStatus === "SUCCESSFUL") {
    for (const sibling of po.options) {
      if (sibling.id === option.id) continue
      if (sibling.status === "SUCCESSFUL" || sibling.status === "CANCELLED" || sibling.status === "DISCARDED") continue
      sibling.status = "CANCELLED"
      sibling.result = `Cancelled: ${option.id} reached SUCCESSFUL.`
      sibling.updatedAt = Date.now()
    }
  }
  return { success: true }
}

export function addOption(
  sessionID: string,
  statement: string,
  status?: OptionStatus,
  result?: string,
): { success: boolean; error?: string; option?: Option } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}. Call 'set_primary' first.` }
  }
  const clean = statement.trim()
  if (clean.length < 10) {
    return { success: false, error: `Option statement must be a complete candidate description (>=10 chars, got ${clean.length}).` }
  }
  po.options ??= []
  const now = Date.now()
  const option: Option = {
    id: nextOptionId(po.options),
    statement: clean,
    status: status ?? "PENDING",
    result: result?.trim() ?? "",
    createdAt: now,
    updatedAt: now,
  }
  po.options.push(option)
  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return { success: true, option }
}

export function updateOption(
  sessionID: string,
  optionId: string,
  changes: { status?: OptionStatus; result?: string; reason?: string; proofRef?: string },
): { success: boolean; error?: string; option?: Option } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const result = applyOptionChange(po, optionId, changes)
  if (!result.success) return result
  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)
  const option = (po.options ?? []).find((o) => o.id.toLowerCase() === optionId.trim().toLowerCase())
  return { success: true, option }
}

export function addFingerprint(
  sessionID: string,
  input: { normalizedKey?: string; symptom?: string; soRef?: string; status?: string; fixRef?: string },
): { success: boolean; error?: string; fingerprint?: Fingerprint } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}. Call 'set_primary' first.` }
  }
  const symptom = input.symptom?.trim()
  if (!symptom) return { success: false, error: "Fingerprint requires a symptom description." }
  const soRef = input.soRef?.trim()
  if (!soRef) return { success: false, error: "Fingerprint requires the owning objective id (soRef, e.g. 'SO-2')." }
  const fixRef = input.fixRef?.trim()
  if (!fixRef) return { success: false, error: "Fingerprint requires the finding id that resolved the blocker (fixRef)." }
  const key = input.normalizedKey?.trim() || normalizeFingerprintKey(symptom)
  if (!key) return { success: false, error: "Fingerprint key is empty after normalization." }

  po.fingerprints ??= []
  const existing = po.fingerprints.find((fp) => fp.key === key)
  if (existing) {
    existing.symptom = symptom
    existing.soRef = soRef
    existing.status = input.status?.trim() || existing.status
    existing.fixRef = fixRef
  } else {
    po.fingerprints.push({ key, symptom, soRef, status: input.status?.trim() ?? "resolved", fixRef, createdAt: Date.now() })
  }
  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)
  return { success: true, fingerprint: existing ?? po.fingerprints[po.fingerprints.length - 1] }
}

export function setDoDCriteria(
  sessionID: string,
  criteria: { id?: string; statement?: string; verifiableBy?: string; satisfiedBy?: string[]; proofRef?: string }[],
): { success: boolean; error?: string; dod?: DoDCriterion[] } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  po.dod ??= []
  if (
    po.dod.length === 1 &&
    po.dod[0].id === "D1" &&
    po.dod[0].statement === po.definitionOfDone &&
    !po.dod[0].proofRef
  ) {
    po.dod = []
  }
  for (const item of criteria) {
    const statement = item.statement?.trim()
    const cleanId = item.id?.trim()
    const existing = cleanId ? po.dod.find((c) => c.id.toLowerCase() === cleanId.toLowerCase()) : undefined
    let proofRef = item.proofRef !== undefined ? (item.proofRef?.trim() || undefined) : undefined

    const satisfiedByList = item.satisfiedBy
      ? item.satisfiedBy.map((s) => s.trim())
      : (existing?.satisfiedBy ?? [])

    if (!proofRef && satisfiedByList.length > 0) {
      const resolvedProofs = po.secondaries
        .filter((s) => satisfiedByList.includes(s.id) && s.status === "resolved" && s.validationProof?.trim())
        .map((s) => `${s.id}: ${s.validationProof!.trim()}`)
      if (resolvedProofs.length > 0) {
        proofRef = resolvedProofs.join("; ")
      }
    }

    if (existing) {
      if (statement) existing.statement = statement
      if (item.verifiableBy?.trim()) existing.verifiableBy = item.verifiableBy.trim()
      existing.satisfiedBy = satisfiedByList
      if (proofRef !== undefined) existing.proofRef = proofRef
    } else {
      if (!statement) continue
      po.dod.push({
        id: cleanId || nextDoDCriterionId(po.dod),
        statement,
        verifiableBy: item.verifiableBy?.trim() ?? "",
        satisfiedBy: satisfiedByList,
        proofRef,
      })
    }
  }
  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)
  return { success: true, dod: po.dod }
}

// F-9: record a normalized action against the active SO; repeat keys queue and return a stagnation warning.
function recordToolAction(sessionID: string, tool: string, input: any): string | undefined {
  const po = sessionObjectives.get(sessionID)
  if (!po) return undefined
  const active =
    po.secondaries.find((s) => s.status === "exploring") ?? po.secondaries.find((s) => s.status === "pending")
  if (!active) return undefined

  const normalizedKey = normalizeToolActionKey(tool, input)
  active.actionLog ??= []
  const entry = active.actionLog.find((e) => e.normalizedKey === normalizedKey)
  let stagnationWarning: string | undefined
  if (entry) {
    entry.count += 1
    entry.lastAt = Date.now()
    const repeatThreshold = getObjectivesConfig(sessionID).repeatedActionWarningThreshold
    if (entry.count >= repeatThreshold) {
      const warnings = (actionWarnings.get(sessionID) ?? []).filter(
        (existing) => !existing.startsWith(`Repeated action on ${active.id}: ${normalizedKey} executed `),
      )
      stagnationWarning = `Repeated action on ${active.id}: ${normalizedKey} executed ${entry.count} times. Value-first check: does skipping it change the known conclusion? If not, stop repeating it.`
      warnings.push(stagnationWarning)
      actionWarnings.set(sessionID, warnings)
    }
  } else {
    active.actionLog.push({ kind: tool, normalizedKey, count: 1, lastAt: Date.now() })
  }
  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)
  return stagnationWarning
}

function normalizeToolActionKey(tool: string, input: any): string {
  const value = (key: string) => (typeof input?.[key] === "string" ? input[key] : "")
  const collapseWhitespace = (text: string) => text.trim().replace(/\s+/g, " ")
  switch (tool) {
    case "read": {
      const path = value("path")
      const offset = typeof input?.offset === "number" ? input.offset : undefined
      const limit = typeof input?.limit === "number" ? input.limit : undefined
      const range = offset !== undefined || limit !== undefined ? `@${offset ?? ""}:${limit ?? ""}` : ""
      return `read:${path}${range}`
    }
    case "list":
      return `list:${value("path")}`
    case "glob":
      return `glob:${value("pattern")}`
    case "grep":
      return `grep:${value("pattern")}:${value("path")}`
    case "websearch":
      return `websearch:${value("query")}`
    case "webfetch":
      return `webfetch:${value("url")}`
    case "shell": {
      const cmd = collapseWhitespace(value("command")).slice(0, 140)
      const wd = value("workdir").trim()
      return wd ? `shell:${cmd}@${wd}` : `shell:${cmd}`
    }
    case "execute": {
      const code = collapseWhitespace(value("code"))
      const digest = createHash("sha256").update(code).digest("hex").slice(0, 16)
      return `execute:${digest}`
    }
    default:
      try {
        return `${tool}:${JSON.stringify(input ?? {}).slice(0, 120)}`
      } catch {
        return tool
      }
  }
}

// F-10: session generator hook for one-shot /btw evaluations
let sessionGenerator: ((input: { sessionID: string; prompt: string }) => Promise<{ text: string } | string>) | undefined

// In-flight evaluation dedup: prevents concurrent duplicate calls for the same file in the same session
const inFlightEvaluations = new Map<string, Set<string>>()

export function setSessionGenerator(
  gen: ((input: { sessionID: string; prompt: string }) => Promise<{ text: string } | string>) | undefined,
): void {
  sessionGenerator = gen
}

// Mutex & rate-limiting guards for one-shot relevance evaluation to protect llama.cpp slots & KV cache
let isLlamaCppRelevanceInFlight = false
let lastLlamaCppRelevanceAt = 0
const sessionModelMap = new Map<string, string>()

export function setSessionModel(sessionID: string, modelID: string) {
  if (sessionID && modelID) sessionModelMap.set(sessionID, modelID)
}

export function getSessionModel(sessionID: string): string | undefined {
  return sessionModelMap.get(sessionID)
}

function resolveLlamaCppOrigin(): string {
  const env =
    process.env.OPENCODE_LLAMACPP_BASE_URL ||
    process.env.LLAMACPP_BASE_URL ||
    process.env.LLAMACPP_URL
  if (env) return env.replace(/\/+$/, "")
  return "http://127.0.0.1:9999"
}

export async function queryIsolatedLlamaCppRelevance(path: string, options?: { force?: boolean; model?: string }): Promise<boolean | undefined> {
  const now = Date.now()
  const cooldownMs = getObjectivesConfig().relevanceCooldownMs
  if (!options?.force && (isLlamaCppRelevanceInFlight || now - lastLlamaCppRelevanceAt < cooldownMs)) {
    return undefined // Fallback to heuristic to prevent slot thrashing & request bursts
  }

  isLlamaCppRelevanceInFlight = true
  lastLlamaCppRelevanceAt = now

  try {
    const origin = resolveLlamaCppOrigin()
    // 1. Inspect slots: verify slot 1 is idle and we have at least 2 slots
    const slotsUrl = origin.endsWith("/v1") ? `${origin.slice(0, -3)}/slots` : `${origin}/slots`
    try {
      const slotsRes = await fetch(slotsUrl, { signal: AbortSignal.timeout(1000) })
      if (slotsRes.ok) {
        const slots = (await slotsRes.json()) as any[]
        if (Array.isArray(slots)) {
          // If server has only 1 slot, or slot 1 is currently busy, DO NOT send one-shot!
          if (slots.length < 2) return undefined
          if (slots[1]?.is_processing === true) return undefined
        }
      }
    } catch {
      // /slots probe failed or not supported; continue cautiously
    }

    // Resolve model name if not provided
    let modelName = options?.model
    if (!modelName) {
      try {
        const statusUrl = origin.endsWith("/v1") ? `${origin.slice(0, -3)}/status` : `${origin}/status`
        const statusRes = await fetch(statusUrl, { signal: AbortSignal.timeout(800) })
        if (statusRes.ok) {
          const statusJson = (await statusRes.json()) as any
          modelName = statusJson?.model?.modelID || statusJson?.model?.name || statusJson?.active_model
        }
      } catch {}
    }

    // 2. Send isolated one-shot (<60 tokens, stream: false, max_tokens: 5, id_slot: 1)
    const completionsUrl = origin.endsWith("/v1") ? `${origin}/chat/completions` : `${origin}/v1/chat/completions`
    const prompt = `File: "${path}"\nDoes this file modify public APIs, system architecture, configuration schemas, or CLI behavior that strictly requires updating project documentation? Answer strictly YES or NO.`

    const res = await fetch(completionsUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(modelName ? { model: modelName } : {}),
        messages: [{ role: "user", content: prompt }],
        max_tokens: 5,
        temperature: 0.0,
        stream: false,
        id_slot: 1, // Explicitly pin to slot 1 so Slot 0's KV cache is 100% protected!
      }),
      signal: AbortSignal.timeout(2500),
    })

    if (!res.ok) return undefined
    const json = (await res.json()) as any
    const text = json?.choices?.[0]?.message?.content ?? ""
    if (/^\s*YES\b/i.test(text.trim())) return true
    if (/^\s*NO\b/i.test(text.trim())) return false
    return undefined
  } catch {
    return undefined
  } finally {
    isLlamaCppRelevanceInFlight = false
  }
}

async function evaluateChangeDocumentationRelevance(sessionID: string, path: string): Promise<boolean> {
  // If it's a test, mock, or lockfile, never require documentation
  const { isEphemeralOrTestFile } = await import("./objectives-model.js")
  if (isEphemeralOrTestFile(path)) return false

  // Si el modelo activo pertenece a esca / mlx (o modelos locales sin slots separados),
  // se asume directamente relevante cualquier archivo no efímero/test sin realizar ninguna llamada HTTP one-shot.
  // Esto protege la memoria Metal de MLX y previene la evicción del LRUPromptCache (10 secuencias max).
  const sessionModel = sessionModelMap.get(sessionID) ?? ""
  const isMlxOrEsca =
    sessionModel.startsWith("esca/") ||
    sessionModel.startsWith("escha/") ||
    sessionModel.startsWith("mlx/") ||
    sessionModel.toLowerCase().includes("escha") ||
    sessionModel.toLowerCase().includes("esca") ||
    sessionModel.toLowerCase().includes("mlx")

  if (isMlxOrEsca) {
    return true
  }

  // If mock/custom sessionGenerator was provided (e.g. tests)
  if (sessionGenerator) {
    try {
      const prompt = [
        "You are an automated software architecture gatekeeper.",
        `Question: Are the modifications to file "${path}" relevant to the project structure, features, public contracts, or behavior such that documentation should be updated?`,
        "Answer strictly YES or NO followed by a brief reason.",
      ].join("\n\n")

      const res = await sessionGenerator({ sessionID, prompt })
      const text = typeof res === "string" ? res : (res as any)?.text ?? ""
      if (/^\s*YES\b/i.test(text.trim())) return true
      if (/^\s*NO\b/i.test(text.trim())) return false
    } catch {
      // generator failure: fall back to heuristic
    }
  } else {
    // Opción B: Evaluación one-shot aislada y protegida en llamacpp (id_slot: 1, <60 tokens, con modelo activo)
    // Solo se invoca para backends de llamacpp donde id_slot 1 aísla la petición del slot 0.
    const isolatedResult = await queryIsolatedLlamaCppRelevance(path, { model: sessionModel || undefined })
    if (isolatedResult !== undefined) {
      return isolatedResult
    }
  }

  // Fallback: heuristic relevance detection
  const { isRelevantProjectFile } = await import("./objectives-model.js")
  return isRelevantProjectFile(path)
}

function trackTouchedFile(sessionID: string, path: string): void {
  const po = sessionObjectives.get(sessionID)
  if (!po || !path) return
  po.touchedFiles ??= []
  if (!po.touchedFiles.includes(path)) po.touchedFiles.push(path)
  const active =
    po.secondaries.find((s) => s.status === "exploring") ?? po.secondaries.find((s) => s.status === "pending")
  if (active) {
    active.touchedFiles ??= []
    if (!active.touchedFiles.includes(path)) active.touchedFiles.push(path)
    if (active.affectedResources?.files && active.affectedResources.files.length > 0) {
      const declared = active.affectedResources.files
      const matches = declared.some((f) => path.endsWith(f) || f.endsWith(path) || path.includes(f))
      if (!matches) {
        active.blastRadiusViolations ??= []
        if (!active.blastRadiusViolations.includes(path)) {
          active.blastRadiusViolations.push(path)
        }
      }
    }
  }

  // OPTIMIZACIÓN ASIMÉTRICA:
  // 1. Si el archivo YA está marcado como relevante en po.relevantDocumentableFiles,
  //    permanece relevante durante toda la sesión. NO se vuelve a evaluar (costo cero).
  // 2. Si aún NO está marcado como relevante, una modificación posterior puede cambiar su estado
  //    (de no relevante a relevante). Solo se evita la llamada concurrente si ya hay una en curso.
  const alreadyRelevant = po.relevantDocumentableFiles?.includes(path) ?? false
  if (alreadyRelevant) {
    po.updatedAt = Date.now()
    persistSessionObjectives(sessionID)
    return
  }

  // Evitar llamadas duplicadas concurrentes mientras se está evaluando el archivo
  let sessionInFlight = inFlightEvaluations.get(sessionID)
  if (!sessionInFlight) {
    sessionInFlight = new Set<string>()
    inFlightEvaluations.set(sessionID, sessionInFlight)
  }

  if (!sessionInFlight.has(path)) {
    sessionInFlight.add(path)
    void evaluateChangeDocumentationRelevance(sessionID, path)
      .then((isRelevant) => {
        if (isRelevant) {
          const current = sessionObjectives.get(sessionID)
          if (current) {
            current.relevantDocumentableFiles ??= []
            if (!current.relevantDocumentableFiles.includes(path)) {
              current.relevantDocumentableFiles.push(path)
              persistSessionObjectives(sessionID)
            }
          }
        }
      })
      .finally(() => {
        sessionInFlight?.delete(path)
      })
      .catch(() => {})
  }

  po.updatedAt = Date.now()
  persistSessionObjectives(sessionID)
}

// F-6: plan pause / resume / checkpoint state machine.
export function presentPlan(
  sessionID: string,
  reason?: string,
  options?: {
    tokensUsed?: number
    contextWindow?: number
    unattended?: boolean
  },
): { success: boolean; error?: string; po?: PrimaryObjective; contextMetrics?: ContextMetrics } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const now = Date.now()
  po.status = "presented_awaiting_confirmation"
  po.planPresentedAt = now
  po.phase = { paused: true, since: now, checkpointAt: po.phase?.checkpointAt, reason: reason?.trim() || undefined }
  pendingPlanApprovalSessions.add(sessionID)
  authenticatedApprovalSessions.delete(sessionID)
  preApprovalExplorationCounts.delete(sessionID)
  pendingSyncAdvisories.delete(sessionID)

  if (options?.unattended !== undefined) {
    po.unattended = options.unattended
  }

  const cfg = getObjectivesConfig(sessionID)
  const tokensUsed = options?.tokensUsed
  const contextWindow = options?.contextWindow
  const percentUsed =
    typeof tokensUsed === "number" && typeof contextWindow === "number" && contextWindow > 0
      ? Math.round((tokensUsed / contextWindow) * 100)
      : undefined
  const recommendFreshSession =
    (percentUsed !== undefined && percentUsed >= cfg.freshSessionPercentThreshold) ||
    (typeof tokensUsed === "number" && tokensUsed >= cfg.freshSessionTokensThreshold)

  const contextMetrics: ContextMetrics = {
    tokensUsed,
    contextWindow,
    percentUsed,
    recommendFreshSession,
    secondaryCount: po.secondaries.length,
    findingsCount: (po.findings ?? []).length,
  }
  po.contextMetrics = contextMetrics
  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return { success: true, po, contextMetrics }
}

export function resumePlan(
  sessionID: string,
  note?: string,
  executionModel?: ExecutionModelRef,
): { success: boolean; error?: string; po?: PrimaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const now = Date.now()
  if (executionModel) po.executionModel = executionModel
  po.approvedByUser = true
  authenticatedApprovalSessions.add(sessionID)
  pendingPlanApprovalSessions.delete(sessionID)
  preApprovalExplorationCounts.delete(sessionID)
  pendingSyncAdvisories.delete(sessionID)
  if (po.status === "presented_awaiting_confirmation" || po.status === "investigating") po.status = "exploring"
  po.phase = { ...po.phase, paused: false, reason: note?.trim() || po.phase?.reason }
  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return { success: true, po }
}

export function approvePlan(
  sessionID: string,
  note?: string,
  executionModel?: ExecutionModelRef,
): { success: boolean; error?: string; po?: PrimaryObjective } {
  return resumePlan(sessionID, note, executionModel)
}

export function revokePlanApproval(
  sessionID: string,
  reason?: string,
): { success: boolean; error?: string; po?: PrimaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const now = Date.now()
  po.approvedByUser = false
  po.status = "presented_awaiting_confirmation"
  authenticatedApprovalSessions.delete(sessionID)
  pendingPlanApprovalSessions.add(sessionID)
  po.phase = { ...po.phase, paused: true, reason: reason?.trim() || "Aprobación invalidada por el usuario" }
  po.updatedAt = now
  persistSessionObjectives(sessionID)
  return { success: true, po }
}

export function createPlanHandoff(
  sessionID: string,
  targetSessionID?: string,
  executionModel?: ExecutionModelRef,
): { success: boolean; error?: string; payload?: PlanHandoffPayload; targetSessionID?: string; po?: PrimaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const now = Date.now()
  const clonedTree: PrimaryObjective = JSON.parse(JSON.stringify(po))
  if (executionModel) clonedTree.executionModel = executionModel
  clonedTree.status = "exploring"
  clonedTree.approvedByUser = true
  clonedTree.phase = { paused: false, since: now, checkpointAt: clonedTree.phase?.checkpointAt, reason: "Transferred to fresh session" }
  clonedTree.originSessionID = sessionID
  clonedTree.updatedAt = now

  const suggestedPrompt =
    `<plan-handoff>\n` +
    `Execution session launched from approved plan in session ${sessionID}.\n` +
    `Primary Objective: ${clonedTree.title}\n` +
    `Definition of Done: ${clonedTree.definitionOfDone}\n` +
    `Imported: ${clonedTree.secondaries.length} Secondary Objective(s), ${(clonedTree.findings ?? []).length} Finding(s).\n` +
    `Context headroom: 100% clean (0 prior conversational chat tokens).\n` +
    (clonedTree.executionModel
      ? `Execution model (user-selected at approval, may differ from the planning model): ${formatExecutionModelRef(clonedTree.executionModel)}. Apply it before running SO-1 via session model switch.\n`
      : "") +
    `The imported findings (F-NNN) carry the exploration-stage discoveries (files, commands, evidence): treat them as established facts and do NOT repeat that exploration.\n` +
    `Instruction: Begin execution of the first pending secondary objective (SO-1) immediately.\n` +
    `</plan-handoff>`

  const payload: PlanHandoffPayload = {
    version: 1,
    originSessionID: sessionID,
    transferredAt: now,
    tree: clonedTree,
    suggestedPrompt,
    executionModel: clonedTree.executionModel,
  }

  if (targetSessionID?.trim()) {
    sessionObjectives.set(targetSessionID.trim(), clonedTree)
    persistSessionObjectives(targetSessionID.trim())
  }

  return {
    success: true,
    payload,
    targetSessionID: targetSessionID?.trim(),
    po: clonedTree,
  }
}

export function makeCheckpoint(sessionID: string, note?: string): { success: boolean; error?: string; report?: string; po?: PrimaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  const since = po.phase?.checkpointAt ?? 0
  const completed: string[] = []
  for (const so of po.secondaries) {
    if (so.status === "resolved" && so.updatedAt > since) {
      completed.push(`${so.id} (proof: ${(so.validationProof ?? "—").slice(0, 80)})`)
    }
    for (const t of so.children ?? []) {
      if (t.status === "resolved" && t.updatedAt > since) completed.push(`${t.id}`)
    }
  }
  const newFindings = (po.findings ?? []).filter((f) => f.createdAt > since).map((f) => f.id)
  const dodEval = evaluateDoD(po)
  const satisfied = dodEval.criteria.filter((c) => c.satisfied).length
  const open = po.secondaries
    .filter((s) => s.status === "pending" || s.status === "exploring" || s.status === "blocked")
    .map((s) => `${s.id} [${s.status.toUpperCase()}]`)

  const lines: string[] = [
    "### Phase Checkpoint (derived from the objective tree only)",
    `- PO: ${po.title} [${po.status.toUpperCase()}] — DoD: ${satisfied}/${dodEval.criteria.length} criterion(s) satisfied`,
    `- Completed since last checkpoint (${since > 0 ? new Date(since).toISOString() : "start"}): ${completed.length > 0 ? completed.join(", ") : "(none)"}`,
  ]
  if (newFindings.length > 0) lines.push(`- New findings: ${newFindings.join(", ")}`)
  lines.push(`- Open objectives: ${open.length > 0 ? open.join(", ") : "(none)"}`)
  const next = nextConcreteAction(po)
  if (next) lines.push(`**Next concrete action:** ${next}`)

  const now = Date.now()
  po.phase = { paused: true, since: now, checkpointAt: now, reason: note?.trim() || undefined }
  po.updatedAt = now
  persistSessionObjectives(sessionID)

  return {
    success: true,
    po,
    report: `${lines.join("\n")}\nPAUSED: present this checkpoint to the user and call 'resume_plan' with their instruction to continue.`,
  }
}

// F-1: post-compaction / resume sync — the persistent store wins over in-memory state.
export async function syncSessionObjectives(sessionID: string): Promise<{ success: boolean; error?: string; report?: string; po?: PrimaryObjective }> {
  if (!activeStore) {
    const po = sessionObjectives.get(sessionID)
    return {
      success: true,
      po,
      report: "No persistent store available in this context; the in-memory tree is kept as-is.",
    }
  }
  const doc = await activeStore.load(sessionID)
  if (!doc) {
    return {
      success: true,
      po: sessionObjectives.get(sessionID),
      report: "No persisted document found for this session; nothing to hydrate.",
    }
  }
  const inMem = sessionObjectives.get(sessionID)
  const divergences: string[] = []
  if (inMem) {
    if (inMem.status !== doc.status) divergences.push(`PO status: memory=${inMem.status} store=${doc.status} (store wins)`)
    const memById = new Map(inMem.secondaries.map((s) => [s.id.toLowerCase(), s]))
    for (const so of doc.secondaries as SecondaryObjective[]) {
      const m = memById.get(so.id.toLowerCase())
      if (!m) divergences.push(`${so.id}: missing in memory (store wins)`)
      else if (m.status !== so.status) divergences.push(`${so.id}: memory=${m.status} store=${so.status} (store wins)`)
    }
    for (const m of inMem.secondaries) {
      if (!(doc.secondaries as SecondaryObjective[]).some((s) => s.id.toLowerCase() === m.id.toLowerCase())) {
        divergences.push(`${m.id}: missing in store (dropped)`)
      }
    }
  }
  const repairs = repairDocumentInvariants(doc)
  const po = doc as unknown as PrimaryObjective
  sessionObjectives.set(sessionID, po)
  persistSessionObjectives(sessionID)

  // Pre-warm embeddings cache in background for all hydrated findings
  if (Array.isArray(po.findings) && po.findings.length > 0) {
    void warmUpFindingsEmbeddings(po.findings).catch(() => {})
  }

  const lines: string[] = [
    `Hydrated from persistent store: ${doc.secondaries.length} SO(s), ${(doc.findings ?? []).length} finding(s), ${(doc.options ?? []).length} option(s), ${(doc.fingerprints ?? []).length} fingerprint(s).`,
  ]
  if (divergences.length > 0) lines.push(`Divergences detected (store won): ${divergences.join("; ")}`)
  if (repairs.length > 0) lines.push(`Invariants repaired: ${repairs.join("; ")}`)
  if (divergences.length === 0 && repairs.length === 0) lines.push("State coherent; no divergence detected.")

  return { success: true, po, report: lines.join("\n") }
}

export function exportSession(sessionID: string, topicKey?: string): { success: boolean; error?: string; payload?: string; report?: string; po?: PrimaryObjective } {
  const po = sessionObjectives.get(sessionID)
  if (!po) {
    return { success: false, error: `No active objective tree found for session ${sessionID}.` }
  }
  if (topicKey?.trim()) {
    po.topicKey = topicKey.trim()
    po.updatedAt = Date.now()
    persistSessionObjectives(sessionID)
  }
  return {
    success: true,
    po,
    payload: JSON.stringify({ version: 1, ...po }),
    report: renderProjection(po),
  }
}

export function importSession(
  sessionID: string,
  source: { topicKey?: string; tree?: string },
): { success: boolean; error?: string; report?: string; po?: PrimaryObjective } {
  let doc: Record<string, any> | undefined
  if (source.tree?.trim()) {
    try {
      doc = parseDocument(JSON.parse(source.tree.trim()))
    } catch {
      return { success: false, error: "import_tree: 'tree' is not valid JSON." }
    }
  } else if (source.topicKey?.trim() && activeStore) {
    // Synchronous wrapper: the store is async; import via the async path in the tool layer.
    return { success: false, error: "import_tree with topicKey is handled asynchronously by the tool action." }
  }
  if (!doc) {
    return { success: false, error: "import_tree: provide 'tree' (serialized JSON) or 'topicKey'." }
  }
  const repairs = repairDocumentInvariants(doc)
  const po = doc as unknown as PrimaryObjective
  sessionObjectives.set(sessionID, po)
  persistSessionObjectives(sessionID)
  const report = `Imported tree: ${doc.secondaries.length} SO(s), ${(doc.findings ?? []).length} finding(s), ${(doc.options ?? []).length} option(s).${repairs.length > 0 ? ` Repairs: ${repairs.join("; ")}` : ""}`
  return { success: true, po, report }
}

// ---------- Rendering ----------

export interface RenderObjectiveTreeOptions {
  compact?: boolean
  focusSOId?: string
  focusTOId?: string
  focusFindingId?: string
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text
}

export function renderObjectiveTree(po: PrimaryObjective, opts?: RenderObjectiveTreeOptions): string {
  const isCompact = opts?.compact === true
  const focusSO = opts?.focusSOId?.trim().toLowerCase()
  const focusTO = opts?.focusTOId?.trim().toLowerCase()
  const focusFinding = opts?.focusFindingId?.trim().toLowerCase()

  const lines: string[] = [
    `### Active Objective Tree (Methodology Enforced)`,
    `**Primary Objective [${po.status.toUpperCase()}]:** ${po.title}`,
    `**Definition of Done:** ${po.definitionOfDone}`,
    ``,
    `**Secondary Objectives:**`,
  ]

  if (po.secondaries.length === 0) {
    lines.push(`*(No secondary objectives defined yet. Define sub-objectives as tasks/blockers are discovered.)*`)
  } else {
    for (const so of po.secondaries) {
      const statusBadge = `[${so.status.toUpperCase()}]`
      const delBadge = so.delegation ? ` [${so.delegation.mode}]` : ""
      lines.push(`- **${so.id}** ${statusBadge}${delBadge} ${so.title}`)

      const isClosedSO = so.status === "resolved" || so.status === "discarded" || so.status === "cancelled"
      const isFocusedSO = Boolean(focusSO && so.id.toLowerCase() === focusSO)
      const hasViolations = Boolean(so.blastRadiusViolations && so.blastRadiusViolations.length > 0)
      const foldSO = isCompact && isClosedSO && !isFocusedSO && !hasViolations

      if (!foldSO) {
        lines.push(`  - *Rationale:* ${so.rationale}`)
        if (so.delegation) {
          lines.push(`  - 🤖 *Delegation (${so.delegation.mode}):* ${so.delegation.justification}`)
        }
        if (so.blocker) {
          lines.push(`  - ⚠️ *Blocker:* ${so.blocker}`)
        }
        if (so.lastProgressNote && so.status === "exploring") {
          lines.push(`  - 📝 *Progress:* ${so.lastProgressNote}`)
        }
        if (so.validationProof) {
          const proofText = isCompact && !isFocusedSO ? truncateText(so.validationProof, 240) : so.validationProof
          lines.push(`  - ✅ *Validation Proof:* ${proofText}`)
        }
        if (so.blastRadiusViolations && so.blastRadiusViolations.length > 0) {
          lines.push(`  - ⚠️ *Blast Radius Alert:* Modified files outside scope: ${so.blastRadiusViolations.join(", ")}`)
        }
      }

      // Tertiary sub-objectives render as children of their parent SO, mirroring how SOs nest under the PO.
      for (const t of so.children ?? []) {
        const tertiaryBadge = `[${t.status.toUpperCase()}]`
        const tDelBadge = t.delegation ? ` [${t.delegation.mode}]` : ""
        lines.push(`  - **${t.id}** ${tertiaryBadge}${tDelBadge} ${t.title}`)

        const isClosedTO = t.status === "resolved" || t.status === "discarded" || t.status === "cancelled"
        const isFocusedTO = Boolean(focusTO && t.id.toLowerCase() === focusTO)
        const foldTO = isCompact && isClosedTO && !isFocusedTO

        if (!foldTO) {
          lines.push(`    - *Rationale:* ${t.rationale}`)
          if (t.delegation) {
            lines.push(`    - 🤖 *Delegation (${t.delegation.mode}):* ${t.delegation.justification}`)
          }
          if (t.blocker) {
            lines.push(`    - ⚠️ *Blocker:* ${t.blocker}`)
          }
          if (t.lastProgressNote && t.status === "exploring") {
            lines.push(`    - 📝 *Progress:* ${t.lastProgressNote}`)
          }
          if (t.validationProof) {
            const tProof = isCompact && !isFocusedTO ? truncateText(t.validationProof, 240) : t.validationProof
            lines.push(`    - ✅ *Validation Proof:* ${tProof}`)
          }
        }
      }
    }
  }

  if (Array.isArray(po.dod) && po.dod.length > 0) {
    lines.push(``, `**Definition of Done Criteria:**`)
    for (const crit of po.dod) {
      const hasProof = Boolean(crit.proofRef && crit.proofRef.trim().length > 0)
      const satText = crit.satisfiedBy && crit.satisfiedBy.length > 0 ? ` [satisfiedBy: ${crit.satisfiedBy.join(", ")}]` : ""
      if (hasProof) {
        lines.push(`- **[${crit.id}]** [PROVEN] ${crit.statement}${satText}`)
        const proofText = isCompact ? truncateText(crit.proofRef!, 160) : crit.proofRef
        lines.push(`  - ✅ *Proof:* ${proofText}`)
      } else {
        lines.push(`- **[${crit.id}]** [MISSING PROOF] ${crit.statement}${satText}`)
        if (crit.verifiableBy) {
          lines.push(`  - 🔍 *Verifiable By:* ${crit.verifiableBy}`)
        }
      }
    }
  }

  const activeFindings = (po.findings ?? []).filter((f) => f.lifecycle !== "SUBSUMED")
  if (activeFindings.length > 0) {
    lines.push(``, `**Findings:**`)
    for (const f of activeFindings) {
      const refs: string[] = []
      refs.push((f.status ?? "open").toUpperCase())
      if (f.seeAlso.length > 0) refs.push(`see also ${f.seeAlso.join(", ")}`)
      if (f.lifecycle !== "NEW") refs.push(f.lifecycle)
      const fDelBadge = f.delegation ? ` [${f.delegation.mode}]` : ""
      const isFocusedFinding = Boolean(focusFinding && f.id.toLowerCase() === focusFinding)
      const isClosedFinding = (f.status ?? "open") === "closed"

      if (isCompact && !isFocusedFinding && isClosedFinding) {
        lines.push(`- **${f.id}** [${f.soRef}]${fDelBadge} ${f.title}${refs.length > 0 ? ` (${refs.join(" | ")})` : ""}`)
      } else if (isCompact && !isFocusedFinding) {
        const compactRes = truncateText(f.result, 240)
        lines.push(`- **${f.id}** [${f.soRef}]${fDelBadge} ${f.title} — ${compactRes}${refs.length > 0 ? ` (${refs.join(" | ")})` : ""}`)
        lines.push(`  - *Next:* ${f.nextAction}`)
      } else {
        lines.push(`- **${f.id}** [${f.soRef}]${fDelBadge} ${f.title} — ${f.result}${refs.length > 0 ? ` (${refs.join(" | ")})` : ""}`)
        if (f.delegation) {
          lines.push(`  - 🤖 *Delegation (${f.delegation.mode}):* ${f.delegation.justification}`)
        }
        lines.push(`  - *Next:* ${f.nextAction}`)
      }
    }
  }

  if ((po.options ?? []).length > 0) {
    lines.push(``, `**Options:**`)
    for (const o of po.options ?? []) {
      lines.push(`- **${o.id}** [${o.status}] ${o.statement} — *Result:* ${o.result?.trim() || "—"}`)
    }
  }

  if ((po.fingerprints ?? []).length > 0) {
    lines.push(``, `**Blocker Fingerprints:**`)
    for (const fp of po.fingerprints ?? []) {
      lines.push(`- **${fp.key}** [${fp.status}] ${fp.symptom} (${fp.soRef}, fix: ${fp.fixRef})`)
    }
  }

  if (po.status === "presented_awaiting_confirmation") {
    lines.push(``, `---`, `**📊 Plan Presentation & Context Diagnostics:**`)
    if (po.contextMetrics) {
      const cm = po.contextMetrics
      const tokensStr =
        typeof cm.tokensUsed === "number"
          ? typeof cm.contextWindow === "number"
            ? `${cm.tokensUsed.toLocaleString()} / ${cm.contextWindow.toLocaleString()} tokens (${cm.percentUsed ?? 0}% used)`
            : `${cm.tokensUsed.toLocaleString()} tokens used`
          : "Unmeasured"
      lines.push(`- **Context consumption:** ${tokensStr}`)
      lines.push(
        `- **Session recommendation:** ${
          cm.recommendFreshSession
            ? "⚠️ High context consumption during exploration. Starting execution in a **Fresh Session** is strongly recommended to maximize token headroom."
            : "✅ Sufficient context headroom available."
        }`,
      )
    }
    lines.push(
      `- **Interactive Confirmation Options (Choose one before execution):**`,
      `  1. **[Fresh Session]** Approve plan and launch in a fresh execution session with clean context and all objectives/findings preserved.`,
      `  2. **[Same Session]** Approve plan and continue execution in the current session.`,
      `  3. **[Refine Plan]** Request adjustments (the agent will update the plan draft without executing code).`,
      `  Note: the approval modal includes an execution-model selector; the plan may run on a different model than the one that authored it.`,
    )
  }

  return lines.join("\n")
}

export function formatCompactionObjectivesInput(po: PrimaryObjective): string {
  const completed = po.secondaries.filter((s) => s.status === "resolved")
  const active = po.secondaries.filter((s) => s.status === "exploring")
  const blocked = po.secondaries.filter((s) => s.status === "blocked")
  const pending = po.secondaries.filter((s) => s.status === "pending")

  // Tertiary sub-objectives ride under their parent SO line in every category section.
  const objectiveLines = (line: string, s: SecondaryObjective): string[] => [
    line,
    ...(s.children ?? []).map(
      (t) =>
        `  - [${t.id}] [${t.status.toUpperCase()}] ${t.title}${t.lastProgressNote && t.status === "exploring" ? ` (Progress: ${t.lastProgressNote})` : ""}${t.validationProof ? ` (Proof: ${t.validationProof})` : ""}`,
    ),
  ]

  const lines: string[] = [
    "## Protocolo de Objetivos - Mandatory Objective Snapshot (Compacted History) (Insumo de Compactación)",
    "CRITICAL INSTRUCTION FOR COMPACTION SUMMARY:",
    "You MUST preserve this active Objective Tree in the generated summary under ## Objective and ## Work State so that the next session can resume without loss of context.",
    "- In '## Objective' and '## Requirements', summarize the Primary Objective and Definition of Done.",
    "- Under '## Work State > ### Completed', preserve all completed secondary objectives with their IDs and validation proofs.",
    "- Under '## Work State > ### Active', preserve all active or exploring secondary objectives with their IDs and rationales.",
    "- Under '## Work State > ### Blocked', preserve all blocked secondary objectives with their IDs, blockers, and rationales.",
    "- In '## Next Move', state the immediate active or pending secondary objective to be resumed.",
    "",
    "CRITICAL MANDATORY INSTRUCTION FOR POST-COMPACTION RESUMPTION:",
    "Immediately after compaction finishes, when the session resumes, the VERY FIRST action the agent must perform is to read what has been accomplished so far in the objectives from this summary and call `objective_manage` to synchronize and update the active objectives before continuing execution. Call action 'sync' first: the tree is auto-persisted and the persistent store is the source of truth.",
    "",
    `[PO] ${po.title} [${po.status.toUpperCase()}]`,
    `Definition of Done: ${po.definitionOfDone || "Verified"}`,
    "",
    "### Completed Objectives",
    ...(completed.length > 0
      ? completed.flatMap((s) => objectiveLines(`- [${s.id}] [RESOLVED] ${s.title}${s.validationProof ? ` (Proof: ${s.validationProof})` : ""}`, s))
      : ["- (none)"]),
    "",
    "### Active / Exploring Objectives",
    ...(active.length > 0
      ? active.flatMap((s) =>
          objectiveLines(
            `- [${s.id}] [EXPLORING] ${s.title} (Rationale: ${s.rationale})${s.lastProgressNote ? ` [Progress: ${s.lastProgressNote}]` : ""}`,
            s,
          ),
        )
      : ["- (none)"]),
    "",
    "### Blocked Objectives",
    ...(blocked.length > 0
      ? blocked.flatMap((s) => objectiveLines(`- [${s.id}] [BLOCKED] ${s.title} (Blocker: ${s.blocker || "Unspecified"}; Rationale: ${s.rationale})`, s))
      : ["- (none)"]),
    "",
    "### Pending Objectives",
    ...(pending.length > 0
      ? pending.flatMap((s) => objectiveLines(`- [${s.id}] [PENDING] ${s.title} (Rationale: ${s.rationale})`, s))
      : ["- (none)"]),
    "",
  ]

  const activeFindings = (po.findings ?? []).filter((f) => f.lifecycle !== "SUBSUMED")
  if (activeFindings.length > 0) {
    lines.push("### Findings (preserve IDs, evidence and next actions)")
    for (const f of activeFindings) {
      const fStatus = (f.status ?? "open").toUpperCase()
      lines.push(`- [${f.id}] [${f.soRef}] [${fStatus}] ${f.title} (Evidence: ${f.evidence.type} ${f.evidence.source}; Result: ${f.result}; Next: ${f.nextAction})`)
    }
    lines.push("")
  }

  if ((po.options ?? []).length > 0) {
    lines.push("### Options (preserve the live Result column)")
    for (const o of po.options ?? []) {
      lines.push(`- [${o.id}] [${o.status}] ${o.statement} (Result: ${o.result || "—"})`)
    }
    lines.push("")
  }

  lines.push(renderObjectiveTree(po))
  return lines.join("\n")
}

export function reconstructObjectivesFromMessages(
  sessionID: string,
  messages?: readonly any[],
): PrimaryObjective | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined

  let po: PrimaryObjective | undefined = undefined

  // 1. Scan assistant tool calls if present
  for (const msg of messages) {
    if (msg.role !== "assistant" && msg.type !== "assistant") continue
    const parts = Array.isArray(msg.content) ? msg.content : []
    for (const part of parts) {
      if (part.type !== "tool") continue
      const name = (part.name || part.tool || "").toLowerCase()
      if (name !== "objective_manage") continue
      let input = part.state && "input" in part.state ? part.state.input : part.input
      if (typeof input === "string") {
        try {
          input = JSON.parse(input)
        } catch {
          continue
        }
      }
      if (!input || typeof input !== "object") continue

      const action = String(input.action || "").toLowerCase()
      if (action === "set_primary" || action === "init" || action === "set_objectives") {
        if (input.title && input.definitionOfDone) {
          const initialSecondaries = Array.isArray(input.secondaries) ? [] : undefined
          po = setPrimaryObjective(sessionID, input.title, input.definitionOfDone, initialSecondaries, {
            topicKey: typeof input.topicKey === "string" ? input.topicKey : undefined,
            dod: normalizeDoDInput(input.dodCriteria),
          })
          if (Array.isArray(input.secondaries)) {
            for (let i = 0; i < input.secondaries.length; i++) {
              const s = input.secondaries[i]
              const explicitId = (typeof s?.id === "string" && s.id.trim()) ? s.id.trim() : `SO-${i + 1}`
              const sTitle = s?.title?.trim() || s?.rationale?.trim() || explicitId || `Subtask ${i + 1}`
              const sRationale = s?.rationale?.trim() || s?.title?.trim() || "Planned subtask"
              const so = addSecondaryObjective(sessionID, sTitle, sRationale, explicitId, {
                affectedResources: normalizeAffectedResources(s?.affectedResources),
                preconditions: normalizePreconditions(s?.preconditions),
              })
              if (s.status && s.status !== "pending") {
                updateSecondaryObjective(sessionID, so.id, {
                  status: s.status,
                  blocker: s.blocker || undefined,
                  validationProof: s.validationProof || undefined,
                }, { bypassGates: true })
              }
            }
          }
        }
      } else if (action === "add_secondary" || action === "add_secondaries") {
        const items = Array.isArray(input.secondaries) && input.secondaries.length > 0
          ? input.secondaries
          : (input.title || input.rationale ? [{ id: input.id, title: input.title, rationale: input.rationale, status: input.status, blocker: input.blocker, validationProof: input.validationProof }] : [])
        for (const item of items) {
          const explicitId = (typeof item?.id === "string" && item.id.trim()) ? item.id.trim() : undefined
          const sTitle = item?.title?.trim() || item?.rationale?.trim() || explicitId || "Subtask"
          const sRationale = item?.rationale?.trim() || item?.title?.trim() || "Planned subtask"
          const so = addSecondaryObjective(sessionID, sTitle, sRationale, explicitId, {
            affectedResources: normalizeAffectedResources(item?.affectedResources),
            preconditions: normalizePreconditions(item?.preconditions),
          })
          if (item.status && item.status !== "pending") {
            updateSecondaryObjective(sessionID, so.id, {
              status: item.status,
              blocker: item.blocker || undefined,
              validationProof: item.validationProof || undefined,
            }, { bypassGates: true })
          }
        }
      } else if (action === "update_secondary" || action === "update_secondaries") {
        const items = Array.isArray(input.secondaries) && input.secondaries.length > 0
          ? input.secondaries
          : (input.id ? [{ id: input.id, status: input.status, title: input.title, rationale: input.rationale, blocker: input.blocker, validationProof: input.validationProof }] : [])
        for (const item of items) {
          if (item?.id) {
            updateSecondaryObjective(sessionID, item.id, {
              status: item.status,
              title: item.title,
              rationale: item.rationale,
              blocker: item.blocker,
              validationProof: item.validationProof,
            }, { bypassGates: true })
          }
        }
      } else if (action === "add_tertiary" || action === "add_tertaries") {
        const items = Array.isArray(input.secondaries) && input.secondaries.length > 0
          ? input.secondaries
          : (input.id || input.title ? [{ id: input.id, title: input.title, rationale: input.rationale, status: input.status, blocker: input.blocker, validationProof: input.validationProof }] : [])
        for (const item of items) {
          const parentId = typeof item?.id === "string" && item.id.trim() ? item.id.trim() : ""
          if (!parentId) continue
          const tTitle = item?.title?.trim() || item?.rationale?.trim() || "Tertiary sub-objective"
          const tRationale = item?.rationale?.trim() || item?.title?.trim() || "Planned tertiary subtask"
          const added = addTertiaryObjective(sessionID, parentId, tTitle, tRationale)
          if (!added.success || !added.objective) continue
          if (item.status && item.status !== "pending") {
            updateTertiaryObjective(sessionID, added.objective.id, {
              status: item.status,
              blocker: item.blocker || undefined,
              validationProof: item.validationProof || undefined,
            }, { bypassGates: true })
          }
        }
      } else if (action === "update_tertiary" || action === "update_tertaries") {
        const items = Array.isArray(input.secondaries) && input.secondaries.length > 0
          ? input.secondaries
          : (input.id ? [{ id: input.id, status: input.status, title: input.title, rationale: input.rationale, blocker: input.blocker, validationProof: input.validationProof }] : [])
        for (const item of items) {
          const tertiaryId = typeof item?.id === "string" && item.id.trim() ? item.id.trim() : ""
          if (!tertiaryId) continue
          updateTertiaryObjective(sessionID, tertiaryId, {
            status: item.status as SecondaryObjectiveStatus | undefined,
            title: typeof item.title === "string" ? item.title : undefined,
            rationale: typeof item.rationale === "string" ? item.rationale : undefined,
            blocker: item.blocker || undefined,
            validationProof: item.validationProof || undefined,
          }, { bypassGates: true })
        }
      } else if (action === "complete_primary" || action === "resolve_primary" || action === "close_primary") {
        if (po) {
          updatePrimaryObjective(sessionID, { status: "resolved", validationProof: input.validationProof }, { bypassGates: true })
        }
      } else if (action === "update_primary") {
        if (po) {
          updatePrimaryObjective(sessionID, {
            status: input.status,
            title: input.title,
            definitionOfDone: input.definitionOfDone,
            validationProof: input.validationProof,
            dod: normalizeDoDInput(input.dodCriteria) ?? po.dod,
          }, { bypassGates: true })
        }
      } else if (action === "add_finding") {
        const added = addFinding(sessionID, {
          soRef: input.soRef,
          title: input.title,
          evidence: input.evidence,
          result: input.result,
          nextAction: input.nextAction,
          seeAlso: Array.isArray(input.seeAlso) ? input.seeAlso : undefined,
          supersedes: Array.isArray(input.supersedes) ? input.supersedes : undefined,
          spawnedBy: input.spawnedBy,
        })
        if (added.finding) po = sessionObjectives.get(sessionID)
      } else if (action === "update_finding") {
        if (input.findingId) {
          updateFinding(sessionID, input.findingId, {
            title: input.title,
            result: input.result,
            nextAction: input.nextAction,
            evidence: input.evidence,
            seeAlso: Array.isArray(input.seeAlso) ? input.seeAlso : undefined,
            supersedes: Array.isArray(input.supersedes) ? input.supersedes : undefined,
            subsumedBy: input.subsumedBy,
          })
          po = sessionObjectives.get(sessionID)
        }
      } else if (action === "add_option") {
        addOption(sessionID, String(input.statement ?? ""), input.optionStatus, input.result)
        po = sessionObjectives.get(sessionID)
      } else if (action === "update_option") {
        if (input.optionId) {
          updateOption(sessionID, input.optionId, {
            status: input.optionStatus,
            result: input.result,
            reason: input.reason,
            proofRef: input.proofRef,
          })
          po = sessionObjectives.get(sessionID)
        }
      } else if (action === "add_fingerprint") {
        addFingerprint(sessionID, {
          normalizedKey: input.normalizedKey,
          symptom: input.symptom,
          soRef: input.soRef,
          status: input.status,
          fixRef: input.fixRef,
        })
        po = sessionObjectives.get(sessionID)
      } else if (action === "update_dod" || action === "set_dod") {
        const criteria = normalizeDoDInput(input.dodCriteria)
        if (criteria) {
          setDoDCriteria(sessionID, criteria)
          po = sessionObjectives.get(sessionID)
        }
      } else if (action === "present_plan") {
        presentPlan(sessionID, input.reason)
        po = sessionObjectives.get(sessionID)
      } else if (action === "resume_plan") {
        resumePlan(sessionID, input.note)
        po = sessionObjectives.get(sessionID)
      }
    }
  }

  if (po) return po

  // 2. Scan checkpoint/compaction messages
  for (const msg of messages) {
    const text =
      typeof msg?.content === "string"
        ? msg.content
        : Array.isArray(msg?.content)
          ? msg.content.map((c: any) => c.text || "").join("\n")
          : typeof msg?.summary === "string"
            ? msg.summary
            : ""
    if (!text || (!text.includes("<conversation-checkpoint>") && !text.includes("## Objective") && !text.includes("[PO]"))) {
      continue
    }

    let poTitle = ""
    let dod = "Complete all tasks and verify requirements."
    const poMatch = text.match(/\[PO\]\s+([^\n\[]+)/i)
    if (poMatch) {
      poTitle = poMatch[1].trim()
    } else {
      const objMatch = text.match(/## Objective\s*\n+-\s*([^\n]+)/i)
      if (objMatch) {
        poTitle = objMatch[1].trim()
      }
    }

    const dodMatch = text.match(/Definition of Done:\s*([^\n]+)/i)
    if (dodMatch) {
      dod = dodMatch[1].trim()
    }

    if (poTitle) {
      po = setPrimaryObjective(sessionID, poTitle, dod)

      // Supports both secondary (SO-N) and tertiary sub-objective ids (SO-N-TM, e.g. SO-2-T1)
      const soRegex = /-\s*\[(SO-\d+(?:-T\d+)?)\]\s*\[([A-Z_]+)\]\s*([^(\n]+)(?:\(([^)]+)\))?/gi
      // Two-pass recovery: plain SO-N lines register their parent first (keeping the checkpoint id),
      // tertiary sub-objective lines (SO-N-TM) attach under that parent afterwards.
      const validStatuses: SecondaryObjectiveStatus[] = [
        "pending", "exploring", "blocked", "resolved", "discarded", "cancelled",
      ]
      const pendingTertiaries: { id: string; title: string; rationale: string; blocker?: string; proof?: string; status: SecondaryObjectiveStatus }[] = []

      let match: RegExpExecArray | null
      while ((match = soRegex.exec(text)) !== null) {
        const rawId = match[1]
        const title = match[3].trim()
        const extra = match[4] || ""

        let rationale = "Preserved from session checkpoint"
        let blocker: string | undefined
        let proof: string | undefined

        const rMatch = extra.match(/Rationale:\s*([^;]+)/i)
        if (rMatch) rationale = rMatch[1].trim()

        const bMatch = extra.match(/Blocker:\s*([^;]+)/i)
        if (bMatch) blocker = bMatch[1].trim()

        const pMatch = extra.match(/(?:Proof|Validation Proof):\s*([^;]+)/i)
        if (pMatch) proof = pMatch[1].trim()

        const rawStatus = match[2].toLowerCase()
        const status: SecondaryObjectiveStatus = validStatuses.includes(rawStatus as any)
          ? (rawStatus as SecondaryObjectiveStatus)
          : "pending"

        if (!/-T\d+$/i.test(rawId)) {
          addSecondaryObjective(sessionID, title, rationale, rawId)
          updateSecondaryObjective(sessionID, rawId, {
            status,
            blocker,
            validationProof: proof,
          }, { bypassGates: true })
        } else {
          pendingTertiaries.push({ id: rawId, title, rationale, blocker, proof, status })
        }
      }

      for (const entry of pendingTertiaries) {
        const parentId = entry.id.replace(/-T\d+$/i, "")
        if (!po.secondaries.some((s) => s.id.toLowerCase() === parentId.toLowerCase())) {
          addSecondaryObjective(sessionID, `Recovered parent ${parentId}`, "Reconstructed from compaction checkpoint", parentId)
        }
        const added = addTertiaryObjective(sessionID, parentId, entry.title, entry.rationale, entry.id)
        if (added.success && added.objective) {
          updateTertiaryObjective(sessionID, added.objective.id, {
            status: entry.status,
            blocker: entry.blocker,
            validationProof: entry.proof,
          }, { bypassGates: true })
        }
      }

      if (po.secondaries.length > 0) {
        return po
      }
    }
  }

  return po
}

const ALLOWED_DOD_CRITERION_KEYS = new Set(["id", "statement", "verifiableBy", "satisfiedBy", "proofRef"])

function checkUnexpectedDoDKeys(raw: any): string[] {
  const warnings: string[] = []
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const keys = Object.keys(item)
    const unexpected = keys.filter((k) => !ALLOWED_DOD_CRITERION_KEYS.has(k))
    if (unexpected.length > 0) {
      warnings.push(
        `Unexpected property/properties ${unexpected.map((u) => `'${u}'`).join(", ")} found on criterion${item.id ? ` ${item.id}` : ""}. Allowed properties are strictly: 'id', 'statement', 'verifiableBy', 'satisfiedBy', 'proofRef'. Note: proof for DoD criteria must be provided using the key 'proofRef'.`,
      )
    }
  }
  return warnings
}

function normalizeDoDInput(raw: any, existingDod?: DoDCriterion[], secondaries?: Array<{ id: string; status: string; validationProof?: string }>): DoDCriterion[] | undefined {
  if (!raw) return undefined
  let parsedRaw = raw
  if (typeof parsedRaw === "string") {
    const trimmed = parsedRaw.trim()
    if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
      try {
        parsedRaw = JSON.parse(trimmed)
      } catch {}
    }
  }
  const list = Array.isArray(parsedRaw) ? parsedRaw : typeof parsedRaw === "object" ? [parsedRaw] : []
  if (list.length === 0) return undefined

  // Pre-merge incoming items that share the same ID (e.g. one item defines statement, another defines satisfiedBy)
  const mergedList: any[] = []
  const idMap = new Map<string, any>()
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rawId = typeof item?.id === "string" && item.id.trim() ? item.id.trim().toUpperCase() : undefined
    if (rawId && idMap.has(rawId)) {
      const existingItem = idMap.get(rawId)
      if (item.statement && typeof item.statement === "string" && item.statement.trim()) {
        existingItem.statement = item.statement.trim()
      }
      if (item.verifiableBy && typeof item.verifiableBy === "string" && item.verifiableBy.trim()) {
        existingItem.verifiableBy = item.verifiableBy.trim()
      }
      if (item.satisfiedBy) {
        const incomingSatisfied = Array.isArray(item.satisfiedBy)
          ? item.satisfiedBy
          : typeof item.satisfiedBy === "string"
            ? item.satisfiedBy.split(/[,\s]+/)
            : []
        existingItem.satisfiedBy = [
          ...new Set([
            ...(Array.isArray(existingItem.satisfiedBy) ? existingItem.satisfiedBy : []),
            ...incomingSatisfied.map((s: any) => String(s).trim()).filter(Boolean),
          ]),
        ]
      }
      if (item.proofRef && typeof item.proofRef === "string" && item.proofRef.trim()) {
        existingItem.proofRef = item.proofRef.trim()
      }
    } else {
      const cloned = { ...item }
      if (rawId) idMap.set(rawId, cloned)
      mergedList.push(cloned)
    }
  }

  const criteria: DoDCriterion[] = []
  let counter = 0
  for (const item of mergedList) {
    if (!item || typeof item !== "object") continue
    const rawId = typeof item?.id === "string" && item.id.trim() ? item.id.trim() : undefined
    const existing = rawId && existingDod ? existingDod.find((c) => c.id.toLowerCase() === rawId.toLowerCase()) : undefined
    const statement = typeof item?.statement === "string" && item.statement.trim() ? item.statement.trim() : existing?.statement
    if (!statement) continue
    counter += 1

    let verifiableBy =
      typeof item?.verifiableBy === "string" && item.verifiableBy.trim()
        ? item.verifiableBy.trim()
        : (existing?.verifiableBy ?? "")

    let satisfiedBy: string[] = []
    if (Array.isArray(item?.satisfiedBy)) {
      satisfiedBy = item.satisfiedBy.map((s: any) => String(s).trim()).filter(Boolean)
    } else if (typeof item?.satisfiedBy === "string" && item.satisfiedBy.trim()) {
      satisfiedBy = item.satisfiedBy.split(/[,\s]+/).map((s: string) => s.trim()).filter(Boolean)
    } else if (existing?.satisfiedBy) {
      satisfiedBy = existing.satisfiedBy
    }

    let proofRef: string | undefined = undefined
    if (typeof item?.proofRef === "string" && item.proofRef.trim()) {
      proofRef = item.proofRef.trim()
    } else {
      // Defensive extraction: check if proofRef was embedded in verifiableBy or statement
      const searchTexts = [verifiableBy, statement]
      for (const text of searchTexts) {
        const match = text.match(/(?:proofRef|proof_ref)\s*[:=]\s*([^;\n]+)/i)
        if (match && match[1]?.trim()) {
          proofRef = match[1].trim()
          break
        }
      }
      if (!proofRef) {
        proofRef = existing?.proofRef
      }
    }

    // Defensive extraction: check if satisfiedBy was embedded in verifiableBy or statement
    if (satisfiedBy.length === 0) {
      const searchTexts = [verifiableBy, statement]
      for (const text of searchTexts) {
        const match = text.match(/(?:satisfiedBy|satisfied_by)\s*[:=]\s*(\[[^\]]+\]|[^;\n]+)/i)
        if (match && match[1]?.trim()) {
          const rawList = match[1].trim().replace(/^\[|\]$/g, "")
          satisfiedBy = rawList.split(/[,\s]+/).map((s: string) => s.trim()).filter(Boolean)
          break
        }
      }
    }

    // If proofRef is still empty and satisfiedBy points to resolved SOs, auto-inherit proofRef
    if (!proofRef && satisfiedBy.length > 0 && Array.isArray(secondaries)) {
      const matchingProofs = secondaries
        .filter((s) => satisfiedBy.includes(s.id) && s.status === "resolved" && s.validationProof?.trim())
        .map((s) => `${s.id}: ${s.validationProof!.trim()}`)
      if (matchingProofs.length > 0) {
        proofRef = matchingProofs.join("; ")
      }
    }

    const targetId = rawId || existing?.id || `D${counter}`
    const existingInCriteria = criteria.find((c) => c.id.toLowerCase() === targetId.toLowerCase())
    if (existingInCriteria) {
      existingInCriteria.statement = statement
      if (verifiableBy) existingInCriteria.verifiableBy = verifiableBy
      if (satisfiedBy.length > 0) {
        existingInCriteria.satisfiedBy = [...new Set([...existingInCriteria.satisfiedBy, ...satisfiedBy])]
      }
      if (proofRef) existingInCriteria.proofRef = proofRef
    } else {
      criteria.push({
        id: targetId,
        statement,
        verifiableBy,
        satisfiedBy,
        proofRef,
      })
    }
  }

  // If raw list was a partial update (e.g. only passed criteria to update/prove), merge with existingDod criteria that were not in raw list
  if (existingDod && existingDod.length > 0) {
    for (const ex of existingDod) {
      if (!criteria.some((c) => c.id.toLowerCase() === ex.id.toLowerCase())) {
        criteria.push({ ...ex })
      }
    }
    // Sort criteria by id (D1, D2, ...) for deterministic order
    criteria.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
  }

  return criteria.length > 0 ? criteria : undefined
}

function normalizeAffectedResources(raw: any): AffectedResources | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const strArray = (value: any) => (Array.isArray(value) ? value.map((v: any) => String(v).trim()).filter(Boolean) : [])
  const files = strArray(raw.files)
  const envs = strArray(raw.envs)
  const dbSchemas = strArray(raw.dbSchemas)
  const services = strArray(raw.services)
  if (files.length + envs.length + dbSchemas.length + services.length === 0) return undefined
  return { files, envs, dbSchemas, services }
}

function normalizePreconditions(raw: any): Precondition[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const result: Precondition[] = []
  for (const item of raw) {
    const actionClass = typeof item?.actionClass === "string" ? item.actionClass.trim() : ""
    if (!actionClass) continue
    const requires = Array.isArray(item?.requires) ? item.requires.map((r: any) => String(r).trim()).filter(Boolean) : []
    result.push({ actionClass, requires })
  }
  return result.length > 0 ? result : undefined
}

// ---------- Tool Input Schema using Effect Schema ----------

const ObjectiveActionSchema = Schema.Union([
  Schema.Literal("set_primary"),
  Schema.Literal("init"),
  Schema.Literal("set_objectives"),
  Schema.Literal("complete_primary"),
  Schema.Literal("resolve_primary"),
  Schema.Literal("close_primary"),
  Schema.Literal("update_primary"),
  Schema.Literal("add_secondary"),
  Schema.Literal("update_secondary"),
  Schema.Literal("add_tertiary"),
  Schema.Literal("update_tertiary"),
  Schema.Literal("add_finding"),
  Schema.Literal("update_finding"),
  Schema.Literal("search_findings"),
  Schema.Literal("add_option"),
  Schema.Literal("update_option"),
  Schema.Literal("add_fingerprint"),
  Schema.Literal("update_dod"),
  Schema.Literal("proof_dod"),
  Schema.Literal("export_tree"),
  Schema.Literal("import_tree"),
  Schema.Literal("sync"),
  Schema.Literal("present_plan"),
  Schema.Literal("resume_plan"),
  Schema.Literal("approve_plan"),
  Schema.Literal("revoke_approval"),
  Schema.Literal("unapprove_plan"),
  Schema.Literal("handoff_plan"),
  Schema.Literal("request_replan"),
  Schema.Literal("checkpoint"),
  Schema.Literal("note_progress"),
  Schema.Literal("audit"),
  Schema.Literal("configure"),
  Schema.Literal("list"),
])
const SecondaryStatusSchema = Schema.Union([
  Schema.Literal("pending"),
  Schema.Literal("exploring"),
  Schema.Literal("blocked"),
  Schema.Literal("resolved"),
  Schema.Literal("discarded"),
  Schema.Literal("cancelled"),
])
const FindingStatusSchema = Schema.Union([
  Schema.Literal("open"),
  Schema.Literal("closed"),
  Schema.Literal("deferred"),
  Schema.Literal("out_of_scope"),
  Schema.Literal("OPEN"),
  Schema.Literal("CLOSED"),
  Schema.Literal("DEFERRED"),
  Schema.Literal("OUT_OF_SCOPE"),
])
const OptionStatusSchema = Schema.Union([
  Schema.Literal("PENDING"),
  Schema.Literal("EXPLORING"),
  Schema.Literal("DISCARDED"),
  Schema.Literal("SUCCESSFUL"),
  Schema.Literal("CANCELLED"),
])
const FindingEvidenceTypeSchema = Schema.Union([
  Schema.Literal("COMMAND_OUTPUT"),
  Schema.Literal("QUERY_RESULT"),
  Schema.Literal("LOG_EXCERPT"),
  Schema.Literal("FILE_READ"),
  Schema.Literal("SCREENSHOT"),
])

const DoDCriterionInputSchema = Schema.Struct({
  id: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Criterion id (e.g. 'D1'); auto-assigned when omitted" })),
  ),
  statement: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "What must be true for this criterion" })),
  ),
  verifiableBy: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Specific command/query that proves it" })),
  ),
  satisfiedBy: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "SO ids that discharge the criterion" })),
  ),
  proofRef: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Concrete proof (command output, exit code, artifact). Mandatory before complete_primary" })),
  ),
})

const PreconditionInputSchema = Schema.Struct({
  actionClass: Schema.String.pipe(Schema.annotate({ description: "Class of gated action (e.g. 'pdn-write', 'local-test')" })),
  requires: Schema.Array(Schema.String).pipe(Schema.annotate({ description: "Tokens/scripts/states required before the action counts toward proof" })),
})

const AffectedResourcesInputSchema = Schema.Struct({
  files: Schema.optional(Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "Files in the blast radius" }))),
  envs: Schema.optional(Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "Environments: LOCAL, LAB, PDN, ..." }))),
  dbSchemas: Schema.optional(Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "Database schemas touched" }))),
  services: Schema.optional(Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "Services touched" }))),
})

const FindingEvidenceInputSchema = Schema.Struct({
  type: Schema.optional(
    FindingEvidenceTypeSchema.pipe(Schema.annotate({ description: "Evidence type (defaults to FILE_READ)" })),
  ),
  source: Schema.String.pipe(Schema.annotate({ description: "Exact source: file+lines, command, SQL, log excerpt — no interpretation" })),
})

export const DelegationInputSchema = Schema.Struct({
  mode: Schema.Union([Schema.Literal("main"), Schema.Literal("subagent")]).pipe(
    Schema.annotate({ description: "Execution target: 'main' (primary session thread) or 'subagent' (delegated child session)" }),
  ),
  justification: Schema.String.pipe(
    Schema.annotate({ description: "Concrete justification for the delegation choice (why main thread vs subagent given context and slots)" }),
  ),
})

export const FindingInputItemSchema = Schema.Struct({
  id: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Finding identifier (e.g. 'F-001')" })),
  ),
  soRef: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Owning objective: an SO id (e.g. 'SO-1') or 'PO'. Defaults to the first SO." })),
  ),
  title: Schema.String.pipe(Schema.annotate({ description: "Title of the finding" })),
  evidence: Schema.optional(
    Schema.NullOr(Schema.Union([FindingEvidenceInputSchema, Schema.String])).pipe(
      Schema.annotate({ description: "Typed evidence or source string" }),
    ),
  ),
  result: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Literal observation or command output" })),
  ),
  nextAction: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Concrete next action" })),
  ),
  delegation: Schema.optional(
    Schema.NullOr(DelegationInputSchema).pipe(
      Schema.annotate({ description: "Delegation assessment for this finding" }),
    ),
  ),
  status: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Finding status: 'open', 'closed', 'deferred', 'out_of_scope'" })),
  ),
  seeAlso: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "Cross-referenced finding ids" })),
  ),
  supersedes: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.annotate({ description: "Superseded finding ids" })),
  ),
  spawnedBy: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Spawning objective id" })),
  ),
})

export const SecondaryInputItemSchema = Schema.Struct({
  id: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Identifier if updating existing SO (e.g. 'SO-1')" })),
  ),
  title: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Title of the secondary objective / subtask" })),
  ),
  rationale: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Why this SO is necessary to advance or unblock the PO" })),
  ),
  delegation: Schema.optional(
    Schema.NullOr(DelegationInputSchema).pipe(
      Schema.annotate({ description: "Assessment of subagent delegation vs main-thread execution for this secondary objective ({ mode: 'main' | 'subagent', justification: '...' })" }),
    ),
  ),
  status: Schema.optional(
    Schema.NullOr(SecondaryStatusSchema).pipe(
      Schema.annotate({
        description: "Status: 'pending', 'exploring', 'blocked', 'resolved', 'discarded', 'cancelled'",
      }),
    ),
  ),
  blocker: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Concrete blocker, error symptom, or obstacle if blocked" })),
  ),
  validationProof: Schema.optional(
    Schema.NullOr(Schema.String).pipe(Schema.annotate({ description: "Concrete test/command output proof. Mandatory when status='resolved'" })),
  ),
  affectedResources: Schema.optional(
    Schema.NullOr(AffectedResourcesInputSchema).pipe(Schema.annotate({ description: "Blast radius of this SO (files, envs, db schemas, services)" })),
  ),
  preconditions: Schema.optional(
    Schema.NullOr(Schema.Array(PreconditionInputSchema)).pipe(
      Schema.annotate({ description: "Declarative gates: actionClass -> required tokens/scripts before it counts toward proof" }),
    ),
  ),
  justification: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Required when the SO title matches a resolved/discarded blocker fingerprint" }),
    ),
  ),
  preconditionsMet: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(
      Schema.annotate({ description: "actionClass values acknowledged as met; mandatory to resolve an SO that declares preconditions" }),
    ),
  ),
})

export const ObjectiveInputSchema = Schema.Struct({
  action: ObjectiveActionSchema.pipe(
    Schema.annotate({
      description:
        "Action to perform: 'set_primary' (establish Primary Objective and declare plannedSecondaryCount), 'complete_primary' (close resolved Primary Objective), 'add_secondary' (add a single secondary objective), 'update_secondary' (update a single secondary objective), 'add_tertiary' (add a single tertiary sub-objective under an SO: 'id' is the PARENT SO id), 'update_tertiary' (manage a single tertiary: 'id' is the TO's own id), 'note_progress' (lightweight factual 1-line progress checkpoint on the active exploring SO/TO, max 3 consecutive), 'add_finding'/'update_finding'/'search_findings' (add a single epistemic finding F-NNN with typed evidence), 'add_option'/'update_option' (multi-candidate options with a live Result column), 'add_fingerprint' (blocker fingerprints), 'update_dod'/'proof_dod' (decomposed Definition of Done criteria and direct proof attaching), 'export_tree' (serialized document + rendered projection), 'import_tree' (hydrate from topicKey or serialized tree), 'sync' (rehydrate from the persistent store after compaction/resume), 'present_plan'/'resume_plan'/'checkpoint' (plan pause and phase checkpoints), 'audit' (run the compliance audit on demand), 'configure' (inspect or adjust bounded session thresholds), or 'list'. Secondaries and findings must be added strictly one by one using top-level properties; array inputs are removed. An SO cannot be resolved while any of its tertiary sub-objectives is open; the PO cannot close until every SO and TO is closed and every DoD criterion has a proofRef. When an objective tree is active, call to update and reconcile objectives before delivering the final response to the user, and immediately after compaction.",
    }),
  ),
  title: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Title of the Primary Objective (when action='set_primary'), a Secondary Objective (when action='add_secondary'), or a Finding (when action='add_finding'/'update_finding')",
      }),
    ),
  ),
  definitionOfDone: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Verifiable Definition of Done / acceptance criteria for the Primary Objective (required for 'set_primary')",
      }),
    ),
  ),
  id: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Identifier of the secondary objective to update, e.g. 'SO-1' (required for single 'update_secondary'). In 'add_tertiary' it is the PARENT secondary objective id; in 'update_tertiary' it is the tertiary's own id (e.g., 'SO-2-T1')",
      }),
    ),
  ),
  status: Schema.optional(
    Schema.NullOr(Schema.Union([SecondaryStatusSchema, FindingStatusSchema])).pipe(
      Schema.annotate({
        description:
          "New status for secondary objective ('pending', 'exploring', 'blocked', 'resolved', 'discarded', 'cancelled') or finding ('open', 'closed', 'deferred', 'out_of_scope')",
      }),
    ),
  ),
  rationale: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Mandatory rationale explaining why this secondary objective is necessary to unblock or complete the PO",
      }),
    ),
  ),
  blocker: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description: "Concrete obstacle, symptom, or error message if status is 'blocked'",
      }),
    ),
  ),
  validationProof: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Concrete verification proof (command run, test output, exit code). MANDATORY when status='resolved'",
      }),
    ),
  ),
  plannedSecondaryCount: Schema.optional(
    Schema.NullOr(Schema.Union([Schema.Number, Schema.String])).pipe(
      Schema.annotate({
        description:
          "Total number of secondary objectives you plan to establish (e.g. 5). The tool validates that all planned secondary objectives have been registered one by one via 'add_secondary' before 'present_plan' can freeze and present the plan to the user.",
      }),
    ),
  ),
  topicKey: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Cross-session identity for the tree (e.g. 'outlook_bulk_triage'). Used by 'set_primary' (tag), 'export_tree' (register topic) and 'import_tree' (hydrate from topic)",
      }),
    ),
  ),
  dodCriteria: Schema.optional(
    Schema.NullOr(Schema.Union([Schema.Array(DoDCriterionInputSchema), Schema.String])).pipe(
      Schema.annotate({
        description:
          "Decomposed Definition of Done criteria as an array of objects ({ id, statement, verifiableBy, satisfiedBy, proofRef }). Each field must be a separate property in the object. Use in 'set_primary' to establish, or in 'update_dod'/'update_primary' to upsert by id",
      }),
    ),
  ),
  dodProofs: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.String)).pipe(
      Schema.annotate({
        description:
          "Map of DoD criterion id to proofRef string, e.g. { 'D1': 'ls -la ... -> PASS', 'D2': '...' }. Usable in 'complete_primary', 'update_dod', and 'proof_dod'",
      }),
    ),
  ),
  evidence: Schema.optional(
    Schema.NullOr(Schema.Union([FindingEvidenceInputSchema, Schema.String])).pipe(
      Schema.annotate({
        description:
          "Typed evidence for a finding: { type: COMMAND_OUTPUT|QUERY_RESULT|LOG_EXCERPT|FILE_READ|SCREENSHOT, source } or a plain source string (treated as FILE_READ). If 'result' is omitted, a detailed source (>=15 chars) serves as fallback result.",
      }),
    ),
  ),
  findingId: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Finding id (e.g. 'F-001') for 'update_finding'" }),
    ),
  ),
  optionId: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Option id (e.g. 'OPT-1') for 'update_option', or the option affected by a finding's impactOnOption" }),
    ),
  ),
  optionStatus: Schema.optional(
    Schema.NullOr(OptionStatusSchema).pipe(
      Schema.annotate({
        description: "Option status: 'PENDING', 'EXPLORING', 'DISCARDED', 'SUCCESSFUL', 'CANCELLED' (for 'add_option'/'update_option' and finding impactOnOption)",
      }),
    ),
  ),
  statement: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Option candidate statement (for 'add_option')" }),
    ),
  ),
  result: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Literal finding observation or output (>=15 chars, required for 'add_finding'/'update_finding' unless detailed in evidence.source) or the current known state for an option (live Result column)",
      }),
    ),
  ),
  nextAction: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "One concrete executable next action (for findings)" }),
    ),
  ),
  soRef: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Owning objective of a finding/fingerprint: an SO id (e.g. 'SO-2') or 'PO'" }),
    ),
  ),
  reason: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description: "Mandatory reason for DISCARDED options; optional reason for 'present_plan'",
      }),
    ),
  ),
  proofRef: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description: "Proof reference for SUCCESSFUL options and DoD criteria (command output, log, artifact)",
      }),
    ),
  ),
  seeAlso: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(
      Schema.annotate({ description: "Cross-referenced finding ids (e.g. ['F-002'])" }),
    ),
  ),
  supersedes: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(
      Schema.annotate({ description: "Finding ids superseded by this one" }),
    ),
  ),
  subsumedBy: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Finding id that subsumes this one (marks it SUBSUMED; for 'update_finding')" }),
    ),
  ),
  spawnedBy: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Objective id that spawned this finding (e.g. 'SO-4')" }),
    ),
  ),
  normalizedKey: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Normalized blocker key for 'add_fingerprint' (auto-computed from symptom when omitted)" }),
    ),
  ),
  symptom: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Blocker symptom for 'add_fingerprint'" }),
    ),
  ),
  fixRef: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Finding id that resolved the blocker (for 'add_fingerprint')" }),
    ),
  ),
  query: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Search query for 'search_findings' (semantic/lexical match against existing findings)" }),
    ),
  ),
  justification: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description: "Explicit justification required when opening an SO that matches a resolved/discarded blocker fingerprint",
      }),
    ),
  ),
  preconditionsMet: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)).pipe(
      Schema.annotate({
        description: "actionClass values acknowledged as met; mandatory to resolve an SO that declares preconditions",
      }),
    ),
  ),
  affectedResources: Schema.optional(
    Schema.NullOr(AffectedResourcesInputSchema).pipe(
      Schema.annotate({ description: "Blast radius of an SO (files, envs, db schemas, services)" }),
    ),
  ),
  preconditions: Schema.optional(
    Schema.NullOr(Schema.Array(PreconditionInputSchema)).pipe(
      Schema.annotate({ description: "Declarative gates for an SO: actionClass -> required tokens/scripts" }),
    ),
  ),
  tree: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({ description: "Serialized tree document (JSON) for 'import_tree'" }),
    ),
  ),
  note: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Note for 'note_progress' (concrete factual 1-line progress >=15 chars), 'resume_plan' (user's instruction), or 'checkpoint' (phase label)",
      }),
    ),
  ),
  delegation: Schema.optional(
    Schema.NullOr(DelegationInputSchema).pipe(
      Schema.annotate({
        description:
          "Assessment of subagent delegation vs main-thread execution. MANDATORY when registering a finding ('add_finding'), required when transitioning objectives to 'exploring'/'resolved', and serves as default delegation in 'set_primary' if not provided per-secondary.",
      }),
    ),
  ),
  presentPlan: Schema.optional(
    Schema.NullOr(Schema.Boolean).pipe(
      Schema.annotate({
        description:
          "Defaults to true on 'set_primary' when secondaries are planned: freezes the tree (status: presented_awaiting_confirmation) to mandate presenting the plan for user approval before execution. When no secondaries are planned or when set to false, execution proceeds directly without freeze.",
      }),
    ),
  ),
  draft: Schema.optional(
    Schema.NullOr(Schema.Boolean).pipe(
      Schema.annotate({
        description:
          "Pass true during presented_awaiting_confirmation to refine draft secondaries (add_secondary/update_secondary in pending), add findings (add_finding), or update DoD without triggering a frozen rejection.",
      }),
    ),
  ),
  refinePlan: Schema.optional(
    Schema.NullOr(Schema.Boolean).pipe(
      Schema.annotate({
        description:
          "Alias for 'draft'. Pass true during presented_awaiting_confirmation to refine plan drafts (secondaries, findings, DoD) before user confirmation.",
      }),
    ),
  ),
  unattended: Schema.optional(
    Schema.NullOr(Schema.Boolean).pipe(
      Schema.annotate({
        description:
          "When true (or when OPENCODE_UNATTENDED=true), enables autonomous execution mode: plan auto-approves without freezing in presented_awaiting_confirmation, skipping human approval.",
      }),
    ),
  ),
  tokensUsed: Schema.optional(
    Schema.NullOr(Schema.Number).pipe(
      Schema.annotate({
        description:
          "Tokens consumed during exploration/planning phase, used to compute context metrics and fresh session recommendation.",
      }),
    ),
  ),
  contextWindow: Schema.optional(
    Schema.NullOr(Schema.Number).pipe(
      Schema.annotate({
        description:
          "Total context window limit of the model, used with tokensUsed to compute percent context consumption.",
      }),
    ),
  ),
  approveMode: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.Literal("fresh_session"),
        Schema.Literal("same_session"),
        Schema.Literal("refine_plan"),
      ]),
    ).pipe(
      Schema.annotate({
        description:
          "Approval mode for 'approve_plan': 'fresh_session' (initiates handoff with clean context), 'same_session' (resumes in current session), or 'refine_plan' (keeps plan in draft).",
      }),
    ),
  ),
  targetSessionID: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Target session ID when executing 'handoff_plan' to transfer the objective tree into a fresh session.",
      }),
    ),
  ),
  executionModel: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "Model reference 'provider/id#variant' chosen to EXECUTE the approved plan (approve_plan / resume_plan / handoff_plan). It may differ from the model that authored the plan: it is persisted as po.executionModel, applied via switchModel on same-session approval, and carried into fresh sessions through the handoff payload.",
      }),
    ),
  ),
  userRequest: Schema.optional(
    Schema.NullOr(Schema.String).pipe(
      Schema.annotate({
        description:
          "For 'request_replan': the user's new request that requires a fresh planning cycle. Delivered to the planning model after automatic compaction and model switch.",
      }),
    ),
  ),
  config: Schema.optional(
    Schema.NullOr(Schema.Unknown).pipe(
      Schema.annotate({
        description:
          "Optional Objectives Protocol configuration overrides for this session (e.g. { max_actions_without_sync: 15, max_consecutive_reads: 5, ... }).",
      }),
    ),
  ),
})

export const ObjectiveOutputSchema = Schema.Struct({
  success: Schema.Boolean,
  message: Schema.String,
  tree: Schema.String,
  report: Schema.optional(
    Schema.String.pipe(Schema.annotate({ description: "Extended report: rendered projection, audit violations, sync/checkpoint reports" })),
  ),
  payload: Schema.optional(
    Schema.String.pipe(Schema.annotate({ description: "Serialized tree document (JSON) for 'export_tree'" })),
  ),
  mode: Schema.optional(Schema.String),
  targetSessionID: Schema.optional(Schema.String),
  contextMetrics: Schema.optional(Schema.Unknown),
  confirmationOptions: Schema.optional(Schema.Unknown),
  handoffPayload: Schema.optional(Schema.Unknown),
})

// ---------- Tool execution ----------

type ToolResult = {
  output: {
    success: boolean
    message: string
    tree: string
    report?: string
    payload?: string
    mode?: string
    targetSessionID?: string
    contextMetrics?: any
    confirmationOptions?: any
    handoffPayload?: any
  }
  content: string
}

function withWarnings(sessionID: string, result: ToolResult): ToolResult {
  const warnings = actionWarnings.get(sessionID)
  if (!warnings || warnings.length === 0) return result
  actionWarnings.delete(sessionID)
  const prefix = `⚠️ Action warnings: ${warnings.join(" ")}\n`
  return {
    output: { ...result.output, message: `${prefix}${result.output.message}` },
    content: `${prefix}${result.content}`,
  }
}

function treeOf(sessionID: string): string {
  const po = sessionObjectives.get(sessionID)
  return po ? renderObjectiveTree(po) : ""
}

function compactTreeOf(sessionID: string, opts?: Omit<RenderObjectiveTreeOptions, "compact">): string {
  const po = sessionObjectives.get(sessionID)
  return po ? renderObjectiveTree(po, { ...opts, compact: true }) : ""
}

const PAUSED_MUTATING_ACTIONS = new Set([
  "set_primary",
  "init",
  "set_objectives",
  "update_primary",
  "add_secondary",
  "add_secondaries",
  "add_tertiary",
  "update_tertiary",
  "add_finding",
  "update_finding",
  "add_option",
  "update_option",
  "add_fingerprint",
  "update_dod",
  "proof_dod",
  "note_progress",
  "import_tree",
  "complete_primary",
  "resolve_primary",
  "close_primary",
])

const FROZEN_MESSAGE =
  "🛑 [ACTION BLOCKED - TREE FROZEN]: The objective plan is FROZEN awaiting user approval via the native dialog. " +
  "DO NOT call 'resume_plan' autonomously. DO NOT attempt to mutate or execute objectives. " +
  "MANDATORY: STOP CALLING TOOLS IMMEDIATELY. Present the plan clearly in your chat response and END YOUR TURN NOW. " +
  "The user will review and approve via the modal dialog; execution will resume when the user responds."

const PLAN_NOT_APPROVED_MESSAGE =
  "⚠️ [Protocol Guard - Plan Approval Required]: The objective plan has not been approved by the user yet (approvedByUser: false). You cannot start working on objectives or transition them to 'exploring' or 'resolved' until the user has reviewed and approved the plan to validate scope. Present the plan to the user (action 'present_plan') and await confirmation before beginning execution."

const PLAN_NOT_PRESENTED_MESSAGE =
  PLAN_NOT_APPROVED_MESSAGE +
  "\n\n⚠️ [Plan Presentation Required]: You established an objective tree but have NOT formally presented it to the user. You must present the plan by calling 'objective_manage(action: \"present_plan\")' so the user can review and approve it via the native dialog before starting execution."

function checkPlanApprovalGuard(
  po: PrimaryObjective | undefined,
  targetStatus: string | undefined,
  sessionID?: string,
  action?: string,
): string | undefined {
  if (!po) return undefined
  if (isPlanApprovedForExecution(po, sessionID)) {
    if (isUnattendedEnvironment(sessionID) && !po.approvedByUser) {
      po.approvedByUser = true
    }
    return undefined
  }

  const norm = String(targetStatus || "").toLowerCase()
  const isExecutionStatus =
    norm === "exploring" ||
    norm === "resolved" ||
    norm === "blocked" ||
    norm === "discarded" ||
    norm === "cancelled"

  const isCompleteAction =
    action === "complete_primary" ||
    action === "resolve_primary" ||
    action === "close_primary"

  if (isExecutionStatus || isCompleteAction) {
    if (!po.planPresentedAt && po.status !== "presented_awaiting_confirmation") {
      return PLAN_NOT_PRESENTED_MESSAGE
    }
    return PLAN_NOT_APPROVED_MESSAGE
  }

  // During investigating or awaiting confirmation, secondary or tertiary updates must not leave pending
  if (
    (po.status === "investigating" || po.status === "presented_awaiting_confirmation") &&
    (action === "update_secondary" || action === "update_secondaries" || action === "update_tertiary" || action === "update_tertaries")
  ) {
    if (norm && norm !== "pending") {
      if (!po.planPresentedAt && po.status !== "presented_awaiting_confirmation") {
        return PLAN_NOT_PRESENTED_MESSAGE
      }
      return PLAN_NOT_APPROVED_MESSAGE
    }
  }

  return undefined
}

function checkFingerprintCollision(po: PrimaryObjective, title: string, justification?: string): string | undefined {
  const key = normalizeFingerprintKey(title)
  if (!key) return undefined
  const hit = (po.fingerprints ?? []).find(
    (fp) => fp.key === key && (fp.status === "resolved" || fp.status === "discarded"),
  )
  if (!hit) return undefined
  if (justification?.trim()) return undefined
  return `SO title matches a known blocker fingerprint (${hit.key}) already ${hit.status} (fix: ${hit.fixRef}). Provide an explicit 'justification' explaining why this is a genuinely new investigation.`
}

async function executeObjectiveAction(input: any, sessionID: string): Promise<ToolResult> {
  // Guard unforgeable internal state: agents cannot spoof approvedByUser or unattended in input to jailbreak guards
  delete (input as any).approvedByUser
  if (!isTestEnvironment()) {
    delete (input as any).unattended
  }

  // Schema invariant: array inputs (secondaries, findings) are removed from the schema.
  // Reject multiple items (>1) strictly, and transparently normalize single items (length === 1) to top-level properties.
  let legacyInitialSecondary: any = undefined
  let legacyInitialFinding: any = undefined

  if (Array.isArray(input.secondaries)) {
    if (input.secondaries.length > 1) {
      return {
        output: {
          success: false,
          message:
            "The 'secondaries' array parameter has been removed from the schema. Objectives must be added one by one using top-level properties ('title', 'rationale', 'delegation', etc.) via action 'add_secondary'.",
          tree: treeOf(sessionID),
        },
        content:
          "The 'secondaries' array parameter has been removed. Add objectives one by one using top-level properties via 'add_secondary'.",
      }
    }
    if (input.secondaries.length === 1) {
      const single = input.secondaries[0]
      if (single && typeof single === "object") {
        legacyInitialSecondary = single
        input.id = input.id ?? single.id
        input.title = input.title ?? single.title
        input.rationale = input.rationale ?? single.rationale
        input.status = input.status ?? single.status
        input.delegation = input.delegation ?? single.delegation
        input.blocker = input.blocker ?? single.blocker
        input.validationProof = input.validationProof ?? single.validationProof
        input.affectedResources = input.affectedResources ?? single.affectedResources
        input.preconditions = input.preconditions ?? single.preconditions
        input.justification = input.justification ?? single.justification
      }
    }
    delete input.secondaries
  }

  if (Array.isArray(input.findings)) {
    if (input.findings.length > 1) {
      return {
        output: {
          success: false,
          message:
            "The 'findings' array parameter has been removed from the schema. Findings must be added one by one using top-level properties ('title', 'evidence', 'result', 'delegation', etc.) via action 'add_finding'.",
          tree: treeOf(sessionID),
        },
        content:
          "The 'findings' array parameter has been removed. Add findings one by one using top-level properties via 'add_finding'.",
      }
    }
    if (input.findings.length === 1) {
      const single = input.findings[0]
      if (single && typeof single === "object") {
        legacyInitialFinding = single
        input.title = input.title ?? single.title
        input.evidence = input.evidence ?? single.evidence
        input.result = input.result ?? single.result
        input.nextAction = input.nextAction ?? single.nextAction
        input.delegation = input.delegation ?? single.delegation
        input.status = input.status ?? single.status
        input.soRef = input.soRef ?? single.soRef
      }
    }
    delete input.findings
  }

  const rawAction = String(input.action || "").toLowerCase()
  const po = sessionObjectives.get(sessionID)

  let configClampedNote = ""
  if (input.config && typeof input.config === "object") {
    const parsedCfg = normalizeObjectivesConfigInput(input.config)
    if (!isTestEnvironment()) {
      delete parsedCfg.unattended
    }
    if (
      parsedCfg.maxActionsWithoutSync !== undefined &&
      parsedCfg.maxActionsWithoutSync > AGENT_CONFIG_MAX_ACTIONS_CEILING
    ) {
      const requested = parsedCfg.maxActionsWithoutSync
      parsedCfg.maxActionsWithoutSync = AGENT_CONFIG_MAX_ACTIONS_CEILING
      configClampedNote += ` (clamped maxActionsWithoutSync from ${requested} to safe agent ceiling ${AGENT_CONFIG_MAX_ACTIONS_CEILING}; use user config/CLI/env for higher limits)`
    }
    if (
      parsedCfg.explorationActionsThreshold !== undefined &&
      parsedCfg.explorationActionsThreshold > AGENT_CONFIG_MAX_EXPLORATION_CEILING
    ) {
      const requested = parsedCfg.explorationActionsThreshold
      parsedCfg.explorationActionsThreshold = AGENT_CONFIG_MAX_EXPLORATION_CEILING
      configClampedNote += ` (clamped explorationActionsThreshold from ${requested} to safe agent ceiling ${AGENT_CONFIG_MAX_EXPLORATION_CEILING}; use user config/CLI/env for higher limits)`
    }
    if (Object.keys(parsedCfg).length > 0) {
      setSessionObjectivesConfig(sessionID, parsedCfg)
      if (po) {
        po.config = { ...(po.config ?? {}), ...parsedCfg }
        persistSessionObjectives(sessionID)
      }
    }
  }

  if (rawAction === "configure") {
    const currentCfg = getObjectivesConfig(sessionID)
    const msg = `Objectives Protocol configuration for session '${sessionID}': ${JSON.stringify(currentCfg)}${configClampedNote}`
    return {
      output: {
        success: true,
        message: msg,
        tree: treeOf(sessionID),
        report: JSON.stringify(currentCfg, null, 2),
      },
      content: msg,
    }
  }

  // Reconcile explicit user refinement request persisted in session metadata by DialogPlanApproval
  if (po && (po.status === "presented_awaiting_confirmation" || po.approvedByUser)) {
    await reconcilePendingRefinementFromMetadata(sessionID, po)
  }

  // F-6: the plan-pause state machine freezes execution mutations until the user confirms.
  // Planning draft actions (adding secondary definitions in pending status, recording findings, or refining DoD)
  // are allowed during presented_awaiting_confirmation in test environments,
  // ensuring the plan can be enriched and refined without artificial tool rejections.
  // In interactive production mode, all agent actions while frozen are mechanically stopped to mandate turn conclusion.
  if (po?.status === "presented_awaiting_confirmation") {
    if (!isTestEnvironment() && !po.approvedByUser && !po.unattended && !getObjectivesConfig(sessionID).unattended) {
      return {
        output: { success: false, message: FROZEN_MESSAGE, tree: treeOf(sessionID) },
        content: FROZEN_MESSAGE,
      }
    }

    const isDraftPlanAction =
      rawAction === "add_secondary" ||
      rawAction === "add_secondaries" ||
      rawAction === "update_dod" ||
      rawAction === "proof_dod" ||
      rawAction === "add_finding" ||
      rawAction === "update_finding"
    const isDraftUpdateAction = rawAction === "update_secondary" || rawAction === "update_secondaries"

    if (isDraftPlanAction || isDraftUpdateAction) {
      const targetStatus = input.status ? String(input.status).toLowerCase() : undefined
      const secondariesList = Array.isArray(input.secondaries) ? input.secondaries : []
      const hasNonPending =
        (targetStatus && targetStatus !== "pending") ||
        secondariesList.some((s: any) => s?.status && String(s.status).toLowerCase() !== "pending")

      if (hasNonPending) {
        return {
          output: { success: false, message: FROZEN_MESSAGE, tree: treeOf(sessionID) },
          content: FROZEN_MESSAGE,
        }
      }
      // Permitted to refine draft! Execution remains frozen.
    } else {
      if (PAUSED_MUTATING_ACTIONS.has(rawAction)) {
        return {
          output: { success: false, message: FROZEN_MESSAGE, tree: treeOf(sessionID) },
          content: FROZEN_MESSAGE,
        }
      }
    }
  }

  if (rawAction === "set_primary" || rawAction === "init" || rawAction === "set_objectives") {
    const roleViolation = await checkPlanningRoleGuard(sessionID, rawAction)
    if (roleViolation) {
      return {
        output: {
          success: false,
          message: roleViolation,
          tree: treeOf(sessionID),
        },
        content: roleViolation,
      }
    }
    const title = input.title?.trim()
    const dod = input.definitionOfDone?.trim()
    if (!title || !dod) {
      return {
        output: {
          success: false,
          message: "Both 'title' and 'definitionOfDone' are required for action 'set_primary'.",
          tree: "",
        },
        content: "Missing required parameters for set_primary (title and definitionOfDone are mandatory).",
      }
    }
    if (input.delegation) {
      const topDelErr = validateDelegationAssessment(input.delegation, "Top-level delegation", sessionID)
      if (topDelErr) {
        return {
          output: { success: false, message: `Delegation assessment rejected: ${topDelErr}`, tree: "" },
          content: `Delegation assessment rejected: ${topDelErr}`,
        }
      }
    }

    const rawPlanned = input.plannedSecondaryCount
    const parsedPlanned = typeof rawPlanned === "number" ? rawPlanned : typeof rawPlanned === "string" && !isNaN(Number(rawPlanned.trim())) ? Number(rawPlanned.trim()) : undefined
    const plannedCount = parsedPlanned !== undefined && !isNaN(parsedPlanned) ? parsedPlanned : undefined

    let dodCriteria = normalizeDoDInput(input.dodCriteria)
    let effectiveDod = dod
    if (!dodCriteria && typeof dod === "string") {
      const trimmedDod = dod.trim()
      if ((trimmedDod.startsWith("[") && trimmedDod.endsWith("]")) || (trimmedDod.startsWith("{") && trimmedDod.endsWith("}"))) {
        dodCriteria = normalizeDoDInput(trimmedDod)
        if (dodCriteria && dodCriteria.length > 0) {
          effectiveDod = dodCriteria.map((c) => `${c.id ? `[${c.id}] ` : ""}${c.statement}`).join("; ")
        }
      }
    }
    const created = setPrimaryObjective(sessionID, title, effectiveDod, undefined, {
      topicKey: typeof input.topicKey === "string" ? input.topicKey : undefined,
      dod: dodCriteria,
      plannedSecondaryCount: plannedCount,
      config: input.config && typeof input.config === "object" ? normalizeObjectivesConfigInput(input.config) : undefined,
    })

    if (plannedCount !== undefined) {
      created.plannedSecondaryCount = plannedCount
    }

    if (legacyInitialSecondary) {
      const explicitId = (typeof legacyInitialSecondary.id === "string" && legacyInitialSecondary.id.trim()) ? legacyInitialSecondary.id.trim() : "SO-1"
      const sTitle = legacyInitialSecondary.title?.trim() || legacyInitialSecondary.rationale?.trim() || explicitId
      const sRationale = legacyInitialSecondary.rationale?.trim() || legacyInitialSecondary.title?.trim() || "Subtask"
      addSecondaryObjective(sessionID, sTitle, sRationale, explicitId, {
        affectedResources: normalizeAffectedResources(legacyInitialSecondary.affectedResources),
        preconditions: normalizePreconditions(legacyInitialSecondary.preconditions),
        delegation: legacyInitialSecondary.delegation ?? input.delegation,
      })
    }

    if (legacyInitialFinding && legacyInitialFinding.title) {
      addFinding(sessionID, {
        soRef: legacyInitialFinding.soRef,
        title: legacyInitialFinding.title,
        evidence: legacyInitialFinding.evidence,
        result: legacyInitialFinding.result,
        nextAction: legacyInitialFinding.nextAction,
        delegation: legacyInitialFinding.delegation ?? input.delegation ?? { mode: "main", justification: "Initial finding" },
        status: legacyInitialFinding.status,
      })
    }

    const cfg = getObjectivesConfig(sessionID)
    const isUnattended =
      input.unattended === true ||
      created.unattended === true ||
      cfg.unattended === true ||
      (typeof process !== "undefined" &&
        (process.env.OPENCODE_UNATTENDED === "true" || process.env.UNATTENDED === "true"))

    const isTestEnv = isTestEnvironment()

    const hasPlannedSecondaries = plannedCount !== undefined && plannedCount > 0
    const isPlanning =
      hasPlannedSecondaries ||
      input.presentPlan === true ||
      input.requirePlanApproval === true ||
      (!isTestEnv && created.secondaries.length > 0)

    if (isUnattended) {
      created.unattended = true
      created.approvedByUser = true
      created.status = "exploring"
      persistSessionObjectives(sessionID)
    } else if (!isTestEnv || isPlanning) {
      // HARD INVARIANT: In interactive (non-unattended) mode, EVERY new objective tree MUST
      // start unapproved (approvedByUser: false, status: 'investigating') — even when
      // plannedSecondaryCount is omitted or presentPlan: false is passed.
      created.approvedByUser = false
      created.status = "investigating"
      persistSessionObjectives(sessionID)
    } else {
      created.approvedByUser = true
      created.status = "exploring"
      persistSessionObjectives(sessionID)
    }
    let countWarning: string | undefined
    if (hasPlannedSecondaries) {
      countWarning =
        `\n\n⚠️ [Protocol Notice - Incremental Plan Construction]: You declared 'plannedSecondaryCount: ${plannedCount}'. ` +
        `${plannedCount} objective(s) (SO-1..SO-${plannedCount}) remain to be registered. ` +
        `Tree status is 'investigating' (investigation & draft preparation). ACTION REQUIRED: Research codebase, add initial findings via 'add_finding', add each secondary objective ` +
        `one by one via action: 'add_secondary' (in pending status), and then call action: 'present_plan' to freeze the tree and present the plan to the user.`
    }

    const shouldFreeze =
      !isUnattended &&
      !hasPlannedSecondaries &&
      (input.presentPlan === true || input.pauseForConfirmation === true || (!isTestEnv && input.presentPlan !== false && created.secondaries.length > 0))

    if (shouldFreeze) {
      const presented = presentPlan(sessionID, input.reason, {
        tokensUsed: input.tokensUsed,
        contextWindow: input.contextWindow,
        unattended: false,
      })
      const frozenTree = treeOf(sessionID)
      const message =
        "🛑 [PLAN PRESENTED — MANDATORY TURN CONCLUSION]: Primary Objective and plan established. The tree is FROZEN (status: presented_awaiting_confirmation) awaiting user approval in the native modal dialog. " +
        "YOU MUST STOP CALLING TOOLS IMMEDIATELY. Present the plan summary to the user in your chat message and END YOUR TURN NOW. " +
        "DO NOT call resume_plan or execute tasks autonomously; wait for the user to confirm via the modal dialog." +
        (countWarning ?? "")
      const confirmationOptions = [
        {
          mode: "fresh_session",
          label: "Approve & launch in Fresh Session (Recommended to maximize token headroom)",
          description: "Spawns a clean session with 100% token headroom, transferring all objectives and findings; the modal's execution-model selector lets the user run the plan on a different model than the planner.",
        },
        {
          mode: "same_session",
          label: "Approve & continue in Current Session",
          description: "Unfreezes execution in the current session thread; the execution model can be changed in the approval dialog.",
        },
        {
          mode: "refine_plan",
          label: "Request Adjustments / Refine Plan",
          description: "Keeps plan in draft mode to receive user corrections without executing code.",
        },
      ]
      return {
        output: {
          success: true,
          message,
          tree: frozenTree,
          contextMetrics: presented.contextMetrics,
          confirmationOptions,
        },
        content: frozenTree + (countWarning ?? ""),
      }
    }

    if (isUnattended) {
      created.status = "exploring"
      persistSessionObjectives(sessionID)
    }

    const tree = renderObjectiveTree(created)
    const establishedMsg = isUnattended
      ? "Primary Objective and secondaries established in unattended mode (auto-approved). Execution proceeds autonomously."
      : "Primary Objective and secondaries established."
    return {
      output: { success: true, message: establishedMsg + (countWarning ?? ""), tree },
      content: tree + (countWarning ?? ""),
    }
  }

  if (
    rawAction === "complete_primary" ||
    rawAction === "resolve_primary" ||
    rawAction === "close_primary" ||
    rawAction === "update_primary"
  ) {
    const current = sessionObjectives.get(sessionID)
    if (!current) {
      return {
        output: {
          success: false,
          message: "No active objective tree found. Call 'set_primary' first.",
          tree: "",
        },
        content: "No active objective tree found. Call 'set_primary' first.",
      }
    }

    // F-10: documentation gate — public-surface changes require a documentation objective.
    const isComplete = rawAction === "complete_primary" || rawAction === "resolve_primary" || rawAction === "close_primary"
    const allClosed =
      current.secondaries.length > 0 &&
      current.secondaries.every(
        (s) => isClosedStatus(s.status) && (s.children ?? []).every((t) => isClosedStatus(t.status)),
      )
    if (isComplete && allClosed) {
      // Prioritize files explicitly judged relevant by the one-shot /btw prompt or the universal detector
      const evaluatedRelevant = current.relevantDocumentableFiles ?? []
      const detectedRelevant = relevantProjectFiles(current.touchedFiles ?? [])
      // Filter out ephemeral/report files generated as deliverables (e.g. informe_*, report_*, tmp/*)
      const isReportDeliverable = (f: string) => /(^|\/)(informe|report|investigacion|exploration)_[^/]+\.md$/i.test(f) || /(^|\/)(tmp)\//i.test(f)
      const relevant = [...new Set([...evaluatedRelevant, ...detectedRelevant])].filter((f) => !isReportDeliverable(f))
      const hasDocsSO = current.secondaries.some((s) => /documentation|docs|readme|spec|changelog/i.test(s.title))

      // Universal project rule: if relevant project files were modified and no documentation
      // objective was ever recorded or evaluated, block complete_primary and auto-create the docs SO.
      if (relevant.length > 0 && !hasDocsSO) {
        const docsSO = addSecondaryObjective(
          sessionID,
          `Update documentation for modified project files: ${relevant.slice(0, 5).join(", ")}${relevant.length > 5 ? ` (+${relevant.length - 5} more)` : ""}`,
          "Mandatory documentation objective (auto-created): project files were modified and require documentation evaluation or updates before closing the Primary Objective.",
        )
        const tree = treeOf(sessionID)
        return {
          output: {
            success: false,
            message: `Documentation gate: relevant project files were modified (${relevant.slice(0, 5).join(", ")}). Created ${docsSO.id} — evaluate and update documentation with concrete proof, then call complete_primary again.`,
            tree,
          },
          content: tree,
        }
      }
    }

    const targetStatus = isComplete
      ? "resolved"
      : (input.status as PrimaryObjectiveStatus | undefined)

    const approvalError = checkPlanApprovalGuard(current, targetStatus, sessionID, rawAction)
    if (approvalError) {
      return {
        output: { success: false, message: approvalError, tree: treeOf(sessionID) },
        content: approvalError,
      }
    }

    // Si se invoca complete_primary con validationProof y dodCriteria en la misma llamada,
    // o con dodProofs / proofs map ({ D1: "..." }), asegurar que se apliquen al DoD antes de evaluar las compuertas de cierre.
    let incomingCompleteCriteria = input.dodCriteria
    if (!incomingCompleteCriteria && (input.dodProofs || input.proofs) && typeof (input.dodProofs || input.proofs) === "object") {
      const proofsMap = input.dodProofs || input.proofs
      incomingCompleteCriteria = Object.entries(proofsMap).map(([id, proof]) => ({ id, proofRef: String(proof) }))
    }
    let updatedDod = normalizeDoDInput(incomingCompleteCriteria, current.dod, current.secondaries) ?? current.dod
    if (isComplete && Array.isArray(updatedDod)) {
      // Si el agente proporciona dodCriteria explícito en complete_primary y además validationProof para el PO,
      // asociar el validationProof a los criterios del DoD que no tengan prueba.
      if (Array.isArray(incomingCompleteCriteria) && incomingCompleteCriteria.length > 0 && typeof input.validationProof === "string" && input.validationProof.trim()) {
        for (const crit of updatedDod) {
          if (!crit.proofRef || crit.proofRef.trim().length === 0) {
            crit.proofRef = input.validationProof.trim()
          }
        }
      }
      // Si hay criterios con satisfiedBy explícito hacia SOs resueltos con validationProof, inferir la prueba
      for (const crit of updatedDod) {
        if (!crit.proofRef || crit.proofRef.trim().length === 0) {
          if (Array.isArray(crit.satisfiedBy) && crit.satisfiedBy.length > 0) {
            const matchingProofs = current.secondaries
              .filter((s) => crit.satisfiedBy.includes(s.id) && s.status === "resolved" && s.validationProof?.trim())
              .map((s) => `${s.id}: ${s.validationProof!.trim()}`)
            if (matchingProofs.length > 0) {
              crit.proofRef = matchingProofs.join("; ")
            }
          }
        }
      }
    }

    const result = updatePrimaryObjective(sessionID, {
      status: targetStatus,
      title: input.title,
      definitionOfDone: input.definitionOfDone,
      validationProof: input.validationProof,
      dod: updatedDod,
    })

    if (!result.success) {
      const tree = treeOf(sessionID)
      return {
        output: { success: false, message: result.error || "Failed to update Primary Objective.", tree },
        content: `Error updating Primary Objective: ${result.error}`,
      }
    }

    const tree = treeOf(sessionID)
    const refinementNotice =
      !isComplete && current.status === "investigating" && !current.approvedByUser
        ? " Plan updated in draft/refinement mode (status: 'investigating'). Once all adjustments are complete, call objective_manage(action: 'present_plan') to present the updated plan for user approval."
        : ""
    let roleCompletionNotice = ""
    if ((isComplete || targetStatus === "resolved") && activePluginContext?.session?.get && sessionID !== "default-session") {
      const sess = await activePluginContext.session.get({ sessionID }).catch(() => undefined)
      const roles = readSessionRoleModels(sess?.metadata)
      if (sess?.model && roles.planModel) {
        const currentModel: ExecutionModelRef = {
          providerID: sess.model.providerID,
          id: sess.model.id,
          ...(sess.model.variant ? { variant: sess.model.variant } : {}),
        }
        if (!sameModelRef(roles.planModel, currentModel)) {
          roleCompletionNotice =
            `\n\nℹ️ [Rol de Modelo — EJECUTOR (${formatExecutionModelRef(currentModel)})]: Has completado este plan. ` +
            `Si en el siguiente turno el usuario solicita un NUEVO plan o una nueva tarea que requiera planificación, NO llames a 'set_primary' ni 'present_plan' (bloqueados mecánicamente para el ejecutor); ` +
            `invoca inmediatamente objective_manage({ action: "request_replan", reason, userRequest }) para compactar el contexto y devolver el control al modelo de planificación (${formatExecutionModelRef(roles.planModel)}).`
        }
      }
    }
    return {
      output: {
        success: true,
        message: `Primary Objective successfully ${isComplete || targetStatus === "resolved" ? `marked as ${current.status.toUpperCase()}` : "updated"}.${refinementNotice}${roleCompletionNotice}`,
        tree,
      },
      content: tree + refinementNotice + roleCompletionNotice,
    }
  }

  if (rawAction === "add_secondary" || rawAction === "add_secondaries") {
    const sTitle = input.title?.trim()
    const sRationale = input.rationale?.trim()
    if (!sTitle && !sRationale) {
      return {
        output: {
          success: false,
          message: "'title' and 'rationale' are required for action 'add_secondary'.",
          tree: "",
        },
        content: "Missing required parameters for add_secondary (title and rationale).",
      }
    }

    const collision = po ? checkFingerprintCollision(po, sTitle || sRationale, input.justification) : undefined
    if (collision) {
      return {
        output: { success: false, message: collision, tree: treeOf(sessionID) },
        content: collision,
      }
    }

    if (input.delegation) {
      const delErr = validateDelegationAssessment(input.delegation, input.id ?? sTitle ?? "Secondary objective", sessionID)
      if (delErr) {
        return {
          output: { success: false, message: `Delegation assessment rejected: ${delErr}`, tree: treeOf(sessionID) },
          content: `Delegation assessment rejected: ${delErr}`,
        }
      }
    }

    const approvalError = checkPlanApprovalGuard(po, input.status, sessionID, rawAction)
    if (approvalError) {
      return {
        output: { success: false, message: approvalError, tree: treeOf(sessionID) },
        content: approvalError,
      }
    }

    const wasResolvedBeforeAdd = po?.status === "resolved"
    const isDraftPlan = po?.status === "presented_awaiting_confirmation" || po?.status === "investigating"
    const so = addSecondaryObjective(sessionID, sTitle || sRationale, sRationale || sTitle, input.id?.trim(), {
      affectedResources: normalizeAffectedResources(input.affectedResources),
      preconditions: normalizePreconditions(input.preconditions),
      delegation: input.delegation,
      retainStatus: isDraftPlan,
    })

    if (input.status && input.status !== "pending") {
      updateSecondaryObjective(
        sessionID,
        so.id,
        {
          status: input.status,
          delegation: input.delegation,
          blocker: input.blocker || undefined,
          validationProof: input.validationProof || undefined,
        },
        { preconditionsMet: input.preconditionsMet },
      )
    }

    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID, { focusSOId: so.id })
    const current = sessionObjectives.get(sessionID)
    if (current && current.status === "investigating" && !current.approvedByUser && current.planPresentedAt !== undefined) {
      current.planPresentedAt = undefined
      persistSessionObjectives(sessionID)
    }
    let reopenNotice = current?.status === "exploring"
      ? " ⚠️ HIERARCHICAL REOPENING: Primary Objective is EXPLORING because new/open sub-objectives exist."
      : ""

    // Mechanical reminder for the agent if an SO was added to a previously closed tree:
    // Displayed strictly once when the PO was previously resolved.
    if (wasResolvedBeforeAdd && !postCloseSecondaryRemindedSessions.has(sessionID)) {
      postCloseSecondaryRemindedSessions.add(sessionID)
      reopenNotice += "\n\n💡 [Protocol Reminder - Topic Pivot Check]: The previous primary objective was already completed and has been automatically reopened because this secondary objective was added. If the user's current request is a brand new topic or has NO direct causal relation to the previous objective, DO NOT accumulate subtasks under this old tree: you must establish a clean, independent objective tree by calling objective_manage with action: 'set_primary', defining a new title, Definition of Done, and plannedSecondaryCount."
    }
    return {
      output: { success: true, message: `Added secondary objective ${so.id}.${reopenNotice}`, tree },
      content: compactTree,
    }
  }

  if (rawAction === "update_secondary" || rawAction === "update_secondaries") {
    const current = sessionObjectives.get(sessionID)
    if (!current) {
      return {
        output: { success: false, message: "No active objective tree found.", tree: "" },
        content: "No active objective tree found.",
      }
    }
    const id = input.id?.trim()
    if (!id) {
      return {
        output: {
          success: false,
          message: "'id' (e.g. 'SO-1') is required for action 'update_secondary'.",
          tree: "",
        },
        content: "Missing id for update_secondary.",
      }
    }

    const approvalError = checkPlanApprovalGuard(current, input.status, sessionID, rawAction)
    if (approvalError) {
      return {
        output: { success: false, message: approvalError, tree: treeOf(sessionID) },
        content: approvalError,
      }
    }

    const existing = current.secondaries.find((s) => s.id.toLowerCase() === id.toLowerCase())
    if (
      existing &&
      input.status === "resolved" &&
      existing.status === "pending" &&
      (input.validationProof?.trim() || existing.validationProof?.trim()) &&
      !input.bypassGates
    ) {
      return {
        output: {
          success: false,
          message: `Anti-batch violation: ${existing.id} cannot transition directly from 'pending' to 'resolved'. Transition it to 'exploring' first to reflect active execution before resolving.`,
          tree: treeOf(sessionID),
        },
        content: `Anti-batch violation: ${existing.id} cannot transition directly from 'pending' to 'resolved'.`,
      }
    }

    if (input.status === "exploring" && current.secondaries.some((s) => s.id !== existing?.id && s.status === "exploring")) {
      const active = current.secondaries.find((s) => s.id !== existing?.id && s.status === "exploring")!
      return {
        output: {
          success: false,
          message: `Single-active objective invariant: ${active.id} is already exploring. Close or pause it before starting another secondary objective.`,
          tree: treeOf(sessionID),
        },
        content: `Single-active objective invariant: ${active.id} is already exploring.`,
      }
    }

    const result = updateSecondaryObjective(sessionID, id, {
      status: input.status || undefined,
      title: input.title?.trim() || undefined,
      rationale: input.rationale?.trim() || undefined,
      delegation: input.delegation,
      blocker: input.blocker || undefined,
      validationProof: input.validationProof || undefined,
      affectedResources: normalizeAffectedResources(input?.affectedResources),
      preconditions: normalizePreconditions(input?.preconditions),
    }, { preconditionsMet: input?.preconditionsMet })

    if (!result.success) {
      const tree = treeOf(sessionID)
      return {
        output: { success: false, message: result.error || `Update failed for ${id}.`, tree },
        content: `Error updating ${id}: ${result.error}`,
      }
    }

    if (current.status === "investigating" && !current.approvedByUser && current.planPresentedAt !== undefined) {
      current.planPresentedAt = undefined
      persistSessionObjectives(sessionID)
    }

    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID, { focusSOId: id })
    const allResolvedOrDiscarded =
      current &&
      current.secondaries.length > 0 &&
      current.secondaries.every(
        (s) => isClosedStatus(s.status) && (s.children ?? []).every((t) => isClosedStatus(t.status)),
      )

    const reopenNotice = current?.status === "exploring" && !allResolvedOrDiscarded
      ? " ⚠️ HIERARCHICAL NOTICE: Open sub-objectives exist; Primary Objective remains in EXPLORING state until all work is resolved."
      : ""

    const completionNotice =
      allResolvedOrDiscarded && current.status !== "resolved"
        ? " All secondary objectives are resolved! Call objective_manage with action: 'complete_primary' to formally close the Primary Objective before presenting your final response."
        : ""

    const exploringNotice = input.status === "exploring"
      ? `\n\n💡 Protocol Guidance [${input.id}]: If problems, unexpected blockers, or key discoveries arise, analyze whether they warrant registering via objective_manage(action: 'add_finding') before attempting fixes. If this objective proves too broad, split it via action 'add_tertiary'.`
      : ""

    return {
      output: {
        success: true,
        message: `Secondary objective ${id} successfully updated.${reopenNotice}${completionNotice}${exploringNotice ? ` ${exploringNotice.trim()}` : ""}`,
        tree,
      },
      content: compactTree + exploringNotice,
    }
  }

  if (rawAction === "add_tertiary" || rawAction === "add_tertaries") {
    const parentId = typeof input.id === "string" ? input.id.trim() : ""
    const tTitle = input.title?.trim()
    const tRationale = input.rationale?.trim() || tTitle || "Planned tertiary subtask"
    if (!parentId || !tTitle) {
      return {
        output: { success: false, message: "add_tertiary requires parent SO id ('id', e.g. 'SO-2') and 'title'.", tree: "" },
        content: "Missing required parameters for add_tertiary (parent SO id + title).",
      }
    }

    const approvalError = checkPlanApprovalGuard(po, input.status, sessionID, rawAction)
    if (approvalError) {
      return { output: { success: false, message: approvalError, tree: treeOf(sessionID) }, content: approvalError }
    }

    const added = addTertiaryObjective(sessionID, parentId, tTitle, tRationale, undefined, {
      delegation: input.delegation,
    })
    if (!added.success || !added.objective) {
      return { output: { success: false, message: added.error || `Failed to add tertiary objective under ${parentId}.`, tree: "" }, content: added.error || "Failed to add tertiary objective." }
    }

    if (input.status && input.status !== "pending") {
      updateTertiaryObjective(sessionID, added.objective.id, {
        status: input.status,
        delegation: input.delegation,
        blocker: input.blocker || undefined,
        validationProof: input.validationProof || undefined,
      })
    }

    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID, { focusSOId: parentId, focusTOId: added.objective.id })
    const current = sessionObjectives.get(sessionID)
    const reopenNotice = current?.status === "exploring"
      ? " ⚠️ HIERARCHICAL REOPENING: Primary Objective and/or parent SO are in EXPLORING state because an open tertiary sub-objective was added."
      : ""
    return { output: { success: true, message: `Added tertiary objective ${added.objective.id}.${reopenNotice}`, tree }, content: compactTree }
  }

  if (rawAction === "update_tertiary" || rawAction === "update_tertaries") {
    const current = sessionObjectives.get(sessionID)
    if (!current) {
      return { output: { success: false, message: "No active objective tree found.", tree: "" }, content: "No active objective tree found." }
    }
    const tertiaryId = typeof input.id === "string" ? input.id.trim() : ""
    if (!tertiaryId) {
      return { output: { success: false, message: "'id' (tertiary objective id, e.g. 'SO-2-T1') is required for action 'update_tertiary'.", tree: "" }, content: "Missing id for update_tertiary." }
    }

    const approvalError = checkPlanApprovalGuard(current, input.status, sessionID, rawAction)
    if (approvalError) {
      return { output: { success: false, message: approvalError, tree: treeOf(sessionID) }, content: approvalError }
    }

    let existingTO: TertiaryObjective | undefined
    for (const so of current.secondaries) {
      existingTO = (so.children ?? []).find((t) => t.id.toLowerCase() === tertiaryId.toLowerCase())
      if (existingTO) break
    }
    if (
      existingTO &&
      input.status === "resolved" &&
      existingTO.status === "pending" &&
      (input.validationProof?.trim() || existingTO.validationProof?.trim()) &&
      !input.bypassGates
    ) {
      return {
        output: {
          success: false,
          message: `Anti-batch violation: ${existingTO.id} cannot transition directly from 'pending' to 'resolved'. Transition it to 'exploring' first to reflect active execution before resolving.`,
          tree: treeOf(sessionID),
        },
        content: `Anti-batch violation: ${existingTO.id} cannot transition directly from 'pending' to 'resolved'.`,
      }
    }

    const result = updateTertiaryObjective(sessionID, tertiaryId, {
      status: input.status || undefined,
      title: input.title?.trim() || undefined,
      rationale: input.rationale?.trim() || undefined,
      delegation: input.delegation,
      blocker: input.blocker || undefined,
      validationProof: input.validationProof || undefined,
    })

    if (!result.success) {
      const tree = treeOf(sessionID)
      return { output: { success: false, message: result.error || `Update failed for ${tertiaryId}.`, tree }, content: `Error updating ${tertiaryId}: ${result.error}` }
    }

    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID, { focusTOId: tertiaryId })
    const closureNudges: string[] = []
    for (const so of current?.secondaries ?? []) {
      if (!so.children || so.children.length === 0) continue
      if (isClosedStatus(so.status)) continue
      if (so.children.every((t) => isClosedStatus(t.status))) {
        closureNudges.push(`All tertiary objectives under ${so.id} are closed — mark ${so.id} as resolved with validation proof to close it.`)
      }
    }

    return { output: { success: true, message: `Tertiary objective ${tertiaryId} successfully updated.${closureNudges.join(" ")}`, tree }, content: compactTree }
  }

  if (rawAction === "add_finding") {
    if (Array.isArray(input.findings) && input.findings.length > 1) {
      return {
        output: {
          success: false,
          message:
            "Batch addition of findings is disallowed. Findings must be added one by one via action 'add_finding' to avoid generation lag and token cutoff.",
          tree: treeOf(sessionID),
        },
        content:
          "Batch addition of findings is disallowed. Findings must be added one by one via 'add_finding'.",
      }
    }

    const added = addFinding(sessionID, {
      soRef: input.soRef,
      title: input.title,
      evidence: input.evidence,
      result: input.result,
      nextAction: input.nextAction,
      delegation: input.delegation,
      status: input.status || undefined,
      impactOnOption:
        input.optionId && input.optionStatus
          ? { optionId: input.optionId, newStatus: input.optionStatus, reason: input.reason ?? "" }
          : undefined,
      seeAlso: Array.isArray(input.seeAlso) ? input.seeAlso : undefined,
      supersedes: Array.isArray(input.supersedes) ? input.supersedes : undefined,
      spawnedBy: input.spawnedBy,
    })
    if (!added.success) {
      return {
        output: { success: false, message: added.error || "Failed to add finding.", tree: treeOf(sessionID) },
        content: added.error || "Failed to add finding.",
      }
    }
    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID, { focusFindingId: added.finding!.id, focusSOId: added.finding!.soRef })
    return {
      output: {
        success: true,
        message: `Finding ${added.finding!.id} registered${added.warning ? ` — ${added.warning}` : ""}.`,
        tree,
      },
      content: compactTree,
    }
  }

  if (rawAction === "update_finding") {
    if (!input.findingId?.trim()) {
      return { output: { success: false, message: "'findingId' is required for action 'update_finding'.", tree: "" }, content: "Missing findingId." }
    }
    const updated = updateFinding(sessionID, input.findingId.trim(), {
      title: input.title,
      result: input.result,
      nextAction: input.nextAction,
      delegation: input.delegation,
      evidence: input.evidence,
      status: input.status || undefined,
      soRef: input.soRef || undefined,
      seeAlso: Array.isArray(input.seeAlso) ? input.seeAlso : undefined,
      supersedes: Array.isArray(input.supersedes) ? input.supersedes : undefined,
      subsumedBy: input.subsumedBy,
      impactOnOption:
        input.optionId && input.optionStatus
          ? { optionId: input.optionId, newStatus: input.optionStatus, reason: input.reason ?? "" }
          : undefined,
    })
    if (!updated.success) {
      return {
        output: { success: false, message: updated.error || "Failed to update finding.", tree: treeOf(sessionID) },
        content: updated.error || "Failed to update finding.",
      }
    }
    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID, { focusFindingId: updated.finding!.id, focusSOId: updated.finding!.soRef })
    return {
      output: {
        success: true,
        message: `Finding ${updated.finding!.id} ${updated.finding!.lifecycle === "SUBSUMED" ? "subsumed" : "extended in place"}.`,
        tree,
      },
      content: compactTree,
    }
  }

  if (rawAction === "search_findings") {
    const query = input.query?.trim()
    if (!query) {
      return { output: { success: false, message: "'query' is required for action 'search_findings'.", tree: "" }, content: "Missing query." }
    }
    const current = sessionObjectives.get(sessionID)
    const cfg = getObjectivesConfig(sessionID)
    const hits = searchFindings(current?.findings ?? [], query)
    const lines: string[] = [
      `Search-before-write contract: score >= ${cfg.searchAttachThreshold} => NOT new (extend the existing finding); ${cfg.searchNovelThreshold}–${cfg.searchAttachThreshold} => warn + forced seeAlso; < ${cfg.searchNovelThreshold} => genuinely new.`,
    ]
    if (hits.length === 0) {
      lines.push("No matches above 0.1 — the finding is genuinely new.")
    } else {
      for (const hit of hits.slice(0, 5)) {
        lines.push(`- ${hit.findingId} (score ${hit.score}): ${hit.snippet}`)
      }
    }
    const report = lines.join("\n")
    return {
      output: { success: true, message: report, tree: treeOf(sessionID), report },
      content: report,
    }
  }

  if (rawAction === "add_option") {
    const statement = input.statement?.trim()
    if (!statement) {
      return { output: { success: false, message: "'statement' is required for action 'add_option'.", tree: "" }, content: "Missing statement." }
    }
    const added = addOption(sessionID, statement, input.optionStatus, input.result)
    if (!added.success) {
      return {
        output: { success: false, message: added.error || "Failed to add option.", tree: treeOf(sessionID) },
        content: added.error || "Failed to add option.",
      }
    }
    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID)
    return {
      output: { success: true, message: `Option ${added.option!.id} registered [${added.option!.status}].`, tree },
      content: compactTree,
    }
  }

  if (rawAction === "update_option") {
    if (!input.optionId?.trim()) {
      return { output: { success: false, message: "'optionId' is required for action 'update_option'.", tree: "" }, content: "Missing optionId." }
    }
    const updated = updateOption(sessionID, input.optionId.trim(), {
      status: input.optionStatus,
      result: input.result,
      reason: input.reason,
      proofRef: input.proofRef,
    })
    if (!updated.success) {
      return {
        output: { success: false, message: updated.error || "Failed to update option.", tree: treeOf(sessionID) },
        content: updated.error || "Failed to update option.",
      }
    }
    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID)
    const cancelled = (sessionObjectives.get(sessionID)?.options ?? []).filter(
      (o) => o.status === "CANCELLED" && o.id !== updated.option!.id,
    )
    const notice =
      updated.option!.status === "SUCCESSFUL" && cancelled.length > 0
        ? ` Siblings auto-cancelled: ${cancelled.map((o) => o.id).join(", ")}.`
        : ""
    return {
      output: {
        success: true,
        message: `Option ${updated.option!.id} updated [${updated.option!.status}].${notice}`,
        tree,
      },
      content: compactTree,
    }
  }

  if (rawAction === "add_fingerprint") {
    const added = addFingerprint(sessionID, {
      normalizedKey: input.normalizedKey,
      symptom: input.symptom,
      soRef: input.soRef,
      status: input.status,
      fixRef: input.fixRef,
    })
    if (!added.success) {
      return {
        output: { success: false, message: added.error || "Failed to add fingerprint.", tree: treeOf(sessionID) },
        content: added.error || "Failed to add fingerprint.",
      }
    }
    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID)
    return {
      output: {
        success: true,
        message: `Fingerprint registered: ${added.fingerprint!.key} (fix: ${added.fingerprint!.fixRef}). Future sessions can look up this blocker in one step.`,
        tree,
      },
      content: compactTree,
    }
  }

  if (rawAction === "update_dod" || rawAction === "set_dod" || rawAction === "proof_dod") {
    const freshPo = sessionObjectives.get(sessionID)

    // Ergonomic shortcut: if called with atomic id + proofRef, or proofs map { D1: "...", D2: "..." }
    let incomingCriteria = input.dodCriteria
    if (!incomingCriteria && input.id && (input.proofRef || input.statement || input.verifiableBy)) {
      incomingCriteria = [{ id: input.id, statement: input.statement, verifiableBy: input.verifiableBy, proofRef: input.proofRef, satisfiedBy: input.satisfiedBy }]
    } else if (!incomingCriteria && input.proofs && typeof input.proofs === "object") {
      incomingCriteria = Object.entries(input.proofs).map(([id, proof]) => ({ id, proofRef: String(proof) }))
    } else if (!incomingCriteria && input.dodProofs && typeof input.dodProofs === "object") {
      incomingCriteria = Object.entries(input.dodProofs).map(([id, proof]) => ({ id, proofRef: String(proof) }))
    }

    const unexpectedKeyWarnings = checkUnexpectedDoDKeys(incomingCriteria)
    const criteria = normalizeDoDInput(incomingCriteria, freshPo?.dod, freshPo?.secondaries)
    if (!criteria) {
      const guidance =
        "Required format for 'dodCriteria': an array of objects matching { id?: string, statement: string, verifiableBy?: string, proofRef?: string, satisfiedBy?: string[] }, or shortcut with 'id' and 'proofRef', or 'proofs: { D1: \"...\" }'. The exact key for proof is strictly 'proofRef' (do not use other property names)."
      const errorMsg =
        unexpectedKeyWarnings.length > 0
          ? `'dodCriteria' failed to parse. ${unexpectedKeyWarnings.join(" ")} ${guidance}`
          : `'dodCriteria' (array of { statement, verifiableBy?, proofRef?, satisfiedBy? } or { id, proofRef }) is required for action 'update_dod'. ${guidance}`
      return {
        output: { success: false, message: errorMsg, tree: "" },
        content: errorMsg,
      }
    }

    // Auto-inherit proofRef from top-level input.proofRef or from satisfiedBy resolved SOs
    if (freshPo) {
      const topLevelProof = typeof input.proofRef === "string" && input.proofRef.trim() ? input.proofRef.trim() : undefined
      for (const crit of criteria) {
        if (!crit.proofRef || crit.proofRef.trim().length === 0) {
          if (topLevelProof) {
            crit.proofRef = topLevelProof
          } else if (Array.isArray(crit.satisfiedBy) && crit.satisfiedBy.length > 0) {
            const matchingProofs = freshPo.secondaries
              .filter((s) => crit.satisfiedBy.includes(s.id) && s.status === "resolved" && s.validationProof?.trim())
              .map((s) => `${s.id}: ${s.validationProof!.trim()}`)
            if (matchingProofs.length > 0) {
              crit.proofRef = matchingProofs.join("; ")
            }
          }
        }
      }
    }

    const result = setDoDCriteria(sessionID, criteria)
    if (!result.success) {
      return { output: { success: false, message: result.error || "Failed to update DoD.", tree: "" }, content: result.error || "Failed to update DoD." }
    }
    const currentPo = sessionObjectives.get(sessionID)
    if (currentPo && currentPo.status === "investigating" && !currentPo.approvedByUser && currentPo.planPresentedAt !== undefined) {
      currentPo.planPresentedAt = undefined
      persistSessionObjectives(sessionID)
    }
    const tree = treeOf(sessionID)
    const compactTree = compactTreeOf(sessionID)
    const unsatisfiedCriteria = (currentPo?.dod || []).filter((c) => !c.proofRef || !c.proofRef.trim())
    const satisfied = (currentPo?.dod || []).length - unsatisfiedCriteria.length

    const notes: string[] = []
    if (unexpectedKeyWarnings.length > 0) {
      notes.push(...unexpectedKeyWarnings)
    }
    if (unsatisfiedCriteria.length > 0) {
      notes.push(
        `Note: ${unsatisfiedCriteria.length} criterion(s) [${unsatisfiedCriteria.map((c) => c.id).join(", ")}] still lack 'proofRef'. Before closing the Primary Objective, ensure each criterion has a concrete 'proofRef' string registered.`
      )
    }

    const message = `DoD criteria updated: ${satisfied}/${result.dod!.length} satisfied.${notes.length > 0 ? ` ${notes.join(" ")}` : ""}`
    return {
      output: {
        success: true,
        message,
        tree,
      },
      content: compactTree,
    }
  }

  if (rawAction === "export_tree") {
    const exported = exportSession(sessionID, input.topicKey)
    if (!exported.success) {
      return { output: { success: false, message: exported.error || "Failed to export tree.", tree: "" }, content: exported.error || "Failed to export tree." }
    }
    const tree = treeOf(sessionID)
    return {
      output: {
        success: true,
        message: `Tree exported${input.topicKey ? ` under topic '${input.topicKey}'` : ""}. The report contains the auto-rendered EXPLORATION projection; the payload contains the serialized document.`,
        tree,
        report: exported.report,
        payload: exported.payload,
      },
      content: exported.report ?? tree,
    }
  }

  if (rawAction === "import_tree") {
    if (input.topicKey?.trim() && activeStore) {
      const doc = await activeStore.loadByTopic(input.topicKey.trim())
      if (!doc) {
        return {
          output: { success: false, message: `No persisted tree found for topic '${input.topicKey}'.`, tree: "" },
          content: `No persisted tree found for topic '${input.topicKey}'.`,
        }
      }
      const repairs = repairDocumentInvariants(doc)
      const po = doc as unknown as PrimaryObjective
      sessionObjectives.set(sessionID, po)
      persistSessionObjectives(sessionID)
      const tree = treeOf(sessionID)
      return {
        output: {
          success: true,
          message: `Imported tree from topic '${input.topicKey}': ${doc.secondaries.length} SO(s), ${(doc.findings ?? []).length} finding(s), ${(doc.options ?? []).length} option(s).${repairs.length > 0 ? ` Repairs: ${repairs.join("; ")}` : ""}`,
          tree,
        },
        content: tree,
      }
    }
    const imported = importSession(sessionID, { tree: input.tree })
    if (!imported.success) {
      return { output: { success: false, message: imported.error || "Failed to import tree.", tree: "" }, content: imported.error || "Failed to import tree." }
    }
    const tree = treeOf(sessionID)
    return {
      output: { success: true, message: imported.report || "Tree imported.", tree },
      content: tree,
    }
  }

  if (rawAction === "sync") {
    const synced = await syncSessionObjectives(sessionID)
    if (!synced.success) {
      return { output: { success: false, message: synced.error || "Sync failed.", tree: "" }, content: synced.error || "Sync failed." }
    }
    const tree = treeOf(sessionID)
    return {
      output: { success: true, message: synced.report || "Synced.", tree, report: synced.report },
      content: tree,
    }
  }

  if (rawAction === "present_plan") {
    const roleViolation = await checkPlanningRoleGuard(sessionID, "present_plan")
    if (roleViolation) {
      return {
        output: {
          success: false,
          message: roleViolation,
          tree: treeOf(sessionID),
        },
        content: roleViolation,
      }
    }
    const currentPo = sessionObjectives.get(sessionID)
    if (currentPo && currentPo.plannedSecondaryCount !== undefined && currentPo.secondaries.length < currentPo.plannedSecondaryCount) {
      const missingCount = currentPo.plannedSecondaryCount - currentPo.secondaries.length
      const message = `Cannot present plan to user: You declared 'plannedSecondaryCount: ${currentPo.plannedSecondaryCount}', but only ${currentPo.secondaries.length} secondary objective(s) have been registered (SO-1..SO-${currentPo.secondaries.length}). ${missingCount} objective(s) (SO-${currentPo.secondaries.length + 1}..SO-${currentPo.plannedSecondaryCount}) are missing. Add all planned objectives one by one via action 'add_secondary' before presenting the plan to the user.`
      return {
        output: {
          success: false,
          message,
          tree: treeOf(sessionID),
        },
        content: message,
      }
    }

    const cfg = getObjectivesConfig(sessionID)
    const isUnattended =
      input.unattended === true ||
      sessionObjectives.get(sessionID)?.unattended === true ||
      cfg.unattended === true ||
      (typeof process !== "undefined" &&
        (process.env.OPENCODE_UNATTENDED === "true" || process.env.UNATTENDED === "true"))

    if (isUnattended) {
      const po = sessionObjectives.get(sessionID)
      if (po) {
        po.unattended = true
        po.approvedByUser = true
        po.status = "exploring"
        po.phase = { ...po.phase, paused: false, reason: input.reason?.trim() || "Unattended auto-approval" }
        po.updatedAt = Date.now()
        persistSessionObjectives(sessionID)
      }
      const tree = treeOf(sessionID)
      const message = "Plan presented in unattended mode (auto-approved). Execution proceeds autonomously."
      return { output: { success: true, message, tree }, content: tree }
    }

    const presented = presentPlan(sessionID, input.reason, {
      tokensUsed: input.tokensUsed,
      contextWindow: input.contextWindow,
      unattended: false,
    })
    if (!presented.success) {
      return { output: { success: false, message: presented.error || "Failed to present plan.", tree: "" }, content: presented.error || "Failed to present plan." }
    }
    const tree = treeOf(sessionID)
    const confirmationOptions = [
      {
        mode: "fresh_session",
        label: "Approve & launch in Fresh Session (Recommended to maximize token headroom)",
        description: "Spawns a clean session with 100% token headroom, transferring all objectives and findings; the modal's execution-model selector lets the user run the plan on a different model than the planner.",
      },
      {
        mode: "same_session",
        label: "Approve & continue in Current Session",
        description: "Unfreezes execution in the current session thread; the execution model can be changed in the approval dialog.",
      },
      {
        mode: "refine_plan",
        label: "Request Adjustments / Refine Plan",
        description: "Keeps plan in draft mode to receive user corrections without executing code.",
      },
    ]
    const message =
      "🛑 [PLAN PRESENTED — MANDATORY TURN CONCLUSION]: Plan presented. The tree is FROZEN awaiting explicit user approval in the native modal dialog. " +
      "YOU MUST STOP CALLING TOOLS IMMEDIATELY. Present the substantive plan to the user in your chat message and END YOUR TURN NOW. " +
      "DO NOT call resume_plan or execute tasks in this step; wait for the user to confirm via the native dialog."
    return { output: { success: true, message, tree, contextMetrics: presented.contextMetrics, confirmationOptions }, content: tree }
  }

  if (rawAction === "resume_plan") {
    const cfg = getObjectivesConfig(sessionID)
    const isUnattended =
      input.unattended === true ||
      sessionObjectives.get(sessionID)?.unattended === true ||
      cfg.unattended === true ||
      (typeof process !== "undefined" &&
        (process.env.OPENCODE_UNATTENDED === "true" || process.env.UNATTENDED === "true"))

    if (!isUnattended && (!input.note || input.note.trim().length < 2)) {
      return {
        output: {
          success: false,
          message:
            "Deterministic Guardrail Block: 'resume_plan' requires explicit user confirmation ('note') documenting the user's approval before execution can begin (or enable 'unattended: true' for headless automation).",
          tree: treeOf(sessionID),
        },
        content:
          "Deterministic Guardrail Block: 'resume_plan' requires explicit user confirmation ('note') documenting the user's approval before execution can begin.",
      }
    }

    if (!isUnattended) {
      const isApproved = po?.approvedByUser || authenticatedApprovalSessions.has(sessionID)
      if (pendingPlanApprovalSessions.has(sessionID) && !isApproved && !isTestEnvironment()) {
        return {
          output: {
            success: false,
            message:
              "⚠️ [Protocol Guard - Plan Approval Required]: 'resume_plan' cannot be invoked autonomously by the agent without authentic user confirmation. Await explicit user approval via DialogPlanApproval or a confirmed user message before resuming execution.",
            tree: treeOf(sessionID),
          },
          content:
            "⚠️ [Protocol Guard - Plan Approval Required]: 'resume_plan' requires authentic user confirmation.",
        }
      }
    }

    const resumedExecModel = parseExecutionModelRef(input.executionModel)
    const resumed = resumePlan(sessionID, input.note, resumedExecModel)
    if (!resumed.success) {
      return { output: { success: false, message: resumed.error || "Failed to resume plan.", tree: "" }, content: resumed.error || "Failed to resume plan." }
    }
    const switchError = resumedExecModel ? await applyExecutionModel(sessionID, resumedExecModel) : undefined
    const tree = treeOf(sessionID)
    const resumeSuffix =
      resumedExecModel === undefined
        ? ""
        : switchError
          ? ` ${switchError}`
          : ` Execution model set to '${formatExecutionModelRef(resumedExecModel)}' (planning and execution models are independent).`
    const message = `Plan resumed${input.note ? ` — user instruction: ${input.note}` : ""}. Continue execution.` + resumeSuffix
    return { output: { success: true, message, tree }, content: tree }
  }

  if (rawAction === "approve_plan") {
    const mode = input.approveMode || (input.targetSessionID ? "fresh_session" : "same_session")
    const approvedExecModel = parseExecutionModelRef(input.executionModel)
    if (mode === "refine_plan") {
      const tree = treeOf(sessionID)
      const message = "Plan retained in draft mode for refinement. Update objectives using draft: true."
      return { output: { success: true, message, tree, mode: "refine_plan" }, content: tree }
    }

    if (mode === "fresh_session") {
      const handoff = createPlanHandoff(sessionID, input.targetSessionID, approvedExecModel)
      if (!handoff.success) {
        return { output: { success: false, message: handoff.error || "Failed to create plan handoff.", tree: "" }, content: handoff.error || "Failed to create plan handoff." }
      }
      if (approvedExecModel && input.targetSessionID?.trim())
        await applyExecutionModel(input.targetSessionID.trim(), approvedExecModel)
      const tree = treeOf(sessionID)
      const message = input.targetSessionID
        ? `Plan approved and transferred to fresh session '${input.targetSessionID}'. Context is clean (100% headroom). Begin execution of SO-1 in the new session.`
        : `Plan approved for fresh session. Handoff payload generated with clean context and all objectives/findings preserved.`
      return {
        output: {
          success: true,
          message,
          tree,
          mode: "fresh_session",
          targetSessionID: input.targetSessionID,
          handoffPayload: handoff.payload,
        },
        content: message + "\n\n" + (handoff.payload?.suggestedPrompt ?? ""),
      }
    }

    // Default: same_session
    const resumed = resumePlan(sessionID, input.note ?? "Approved by user in current session", approvedExecModel)
    if (!resumed.success) {
      return { output: { success: false, message: resumed.error || "Failed to approve plan.", tree: "" }, content: resumed.error || "Failed to approve plan." }
    }
    const approveSwitchError = approvedExecModel ? await applyExecutionModel(sessionID, approvedExecModel) : undefined
    const tree = treeOf(sessionID)
    const message =
      "Plan approved. Tree unfrozen in current session. Continue execution." +
      (approvedExecModel
        ? approveSwitchError
          ? " " + approveSwitchError
          : ` Execution model set to '${formatExecutionModelRef(approvedExecModel)}' (planning and execution models are independent).`
        : "")
    return { output: { success: true, message, tree, mode: "same_session" }, content: tree }
  }

  if (rawAction === "handoff_plan") {
    const handoffExecModel = parseExecutionModelRef(input.executionModel)
    const handoff = createPlanHandoff(sessionID, input.targetSessionID, handoffExecModel)
    if (!handoff.success) {
      return { output: { success: false, message: handoff.error || "Failed to create plan handoff.", tree: "" }, content: handoff.error || "Failed to create plan handoff." }
    }
    if (handoffExecModel && input.targetSessionID?.trim())
      await applyExecutionModel(input.targetSessionID.trim(), handoffExecModel)
    const tree = treeOf(sessionID)
    const message = input.targetSessionID
      ? `Plan handed off into fresh session '${input.targetSessionID}' with 100% clean context. Execution ready.`
      : `Plan handoff payload created. Use payload to hydrate fresh execution session.`
    return {
      output: {
        success: true,
        message,
        tree,
        targetSessionID: input.targetSessionID,
        handoffPayload: handoff.payload,
      },
      content: message + "\n\n" + (handoff.payload?.suggestedPrompt ?? ""),
    }
  }

  if (rawAction === "request_replan") {
    const reason = (typeof input.reason === "string" ? input.reason : typeof input.note === "string" ? input.note : "").trim()
    const userRequest = (typeof input.userRequest === "string" ? input.userRequest : "").trim()
    if (!reason || !userRequest) {
      return {
        output: {
          success: false,
          message: "request_replan requires both 'reason' (why a new planning cycle is needed) and 'userRequest' (the user request to hand off to the planning model).",
          tree: treeOf(sessionID),
        },
        content: "request_replan requires both 'reason' and 'userRequest'.",
      }
    }

    const existingPo = sessionObjectives.get(sessionID)
    const wasAlreadyPlanning = !existingPo || (!existingPo.approvedByUser && existingPo.status === "investigating")
    const sessionApi = activePluginContext?.session
    const sess =
      sessionID && sessionID !== "default-session" && typeof sessionApi?.get === "function"
        ? await sessionApi.get({ sessionID }).catch(() => undefined)
        : undefined
    const planModel = parseExecutionModelRef(sess?.metadata?.planModel)

    // Anti-loop safeguard: if we are ALREADY on the planning model and already in planning mode
    // (not executing an approved plan), do not re-trigger a redundant replan dialog cycle.
    if (wasAlreadyPlanning && planModel && sess?.model && sameModelRef(planModel, sess.model)) {
      pendingForcedReplanSessions.delete(sessionID)
      pendingReplanHandoffSessions.delete(sessionID)
      await clearPendingReplanMetadata(sessionID)
      const planLabel = formatExecutionModelRef(planModel)
      const message =
        `ALREADY_PLANNING_MODEL: Ya estás ejecutando como el modelo de planificación (${planLabel}) en modo planificación. ` +
        `No es necesario solicitar un nuevo ciclo de re-planificación. Procede directamente a definir el plan con 'set_primary' / 'add_secondary' y preséntalo con 'present_plan'.`
      return {
        output: {
          success: true,
          message,
          tree: treeOf(sessionID),
          mode: "already_planning",
        },
        content: message,
      }
    }

    // Do NOT demote `existingPo` to `investigating` / `approvedByUser = false` yet: if the user
    // clicks "Cancelar cambio a planificación" in the dialog, the approved execution phase and
    // execution model indicator must remain intact. Transition happens in `executeMechanicalReplanHandoff`.
    pendingForcedReplanSessions.delete(sessionID)

    const planModelLabel = planModel ? formatExecutionModelRef(planModel) : undefined
    const executionModelLabel = sess?.model
      ? formatExecutionModelRef({
          providerID: sess.model.providerID,
          id: sess.model.id,
          ...(sess.model.variant ? { variant: sess.model.variant } : {}),
        })
      : undefined

    const cfg = getObjectivesConfig(sessionID)
    const isUnattended =
      existingPo?.unattended === true ||
      cfg.unattended === true ||
      (typeof process !== "undefined" &&
        (process.env.OPENCODE_UNATTENDED === "true" || process.env.UNATTENDED === "true"))

    const pendingRequest: PendingReplanRequestView = {
      id: `replan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      reason,
      userRequest,
      ...(planModelLabel ? { planModelLabel } : {}),
      ...(executionModelLabel ? { executionModelLabel } : {}),
      requestedAt: Date.now(),
    }
    pendingReplanRequests.set(sessionID, pendingRequest)

    // In unattended / headless mode there is no human to click the dialog: auto-compact & hand off.
    if (isUnattended) {
      if (sessionID && sessionID !== "default-session" && sessionApi) {
        pendingReplanHandoffSessions.add(sessionID)
        void executeMechanicalReplanHandoff({ sessionID, contextMode: "compact" }).finally(() => {
          pendingReplanHandoffSessions.delete(sessionID)
        })
      }
      const message =
        `REPLAN_INITIATED: Compaction and handoff to the planning model` +
        (planModelLabel ? ` (${planModelLabel})` : "") +
        ` have been triggered mechanically (unattended mode). STOP IMMEDIATELY — yield control now.`
      return {
        output: {
          success: true,
          message,
          tree: treeOf(sessionID),
          mode: "request_replan",
        },
        content: message,
      }
    }

    // Interactive mode: persist pendingReplan in session metadata so TUI & Web/Desktop open the
    // native context-choice dialog (compact context vs share full context with planning model),
    // and lock this execution turn immediately via pendingReplanHandoffSessions.
    if (sessionID && sessionID !== "default-session" && sessionApi) {
      pendingReplanHandoffSessions.add(sessionID)
      await updateSessionMetadataLocked(sessionID, (current) => ({
        ...current,
        pendingReplan: pendingRequest,
      }))
    }

    const message =
      `REPLAN_AWAITING_USER_CHOICE: Se ha desplegado el diálogo nativo para que el usuario elija si desea COMPACTAR el contexto actual (recomendado, sin ruido) o COMPARTIR TODO el contexto actual con el modelo de planificación` +
      (planModelLabel ? ` (${planModelLabel})` : "") +
      `. DETENTE INMEDIATAMENTE — no ejecutes ninguna otra herramienta ni edición; cede el turno ahora para que el usuario decida en el diálogo.`
    return {
      output: {
        success: true,
        message,
        tree: treeOf(sessionID),
        mode: "request_replan",
      },
      content: message,
    }
  }

  if (rawAction === "revoke_approval" || rawAction === "unapprove_plan") {
    const revoked = revokePlanApproval(sessionID, input.reason || input.note)
    if (!revoked.success) {
      return { output: { success: false, message: revoked.error || "Failed to revoke approval.", tree: "" }, content: revoked.error || "Failed to revoke approval." }
    }
    const tree = treeOf(sessionID)
    const message = "Plan approval revoked by user. The objective tree is FROZEN (status: presented_awaiting_confirmation). Execution is paused."
    return { output: { success: true, message, tree }, content: tree }
  }

  if (rawAction === "note_progress") {
    const approvalError = checkPlanApprovalGuard(po, "exploring", sessionID, "note_progress")
    if (approvalError) {
      return {
        output: { success: false, message: approvalError, tree: treeOf(sessionID) },
        content: approvalError,
      }
    }
    const noted = noteObjectiveProgress(sessionID, String(input.note ?? ""), typeof input.id === "string" ? input.id : undefined)
    if (!noted.success) {
      const errMsg = noted.error || "Failed to note progress."
      return {
        output: { success: false, message: errMsg, tree: "" },
        content: errMsg,
      }
    }
    const ack = noted.message || `✓ Progress noted on ${noted.targetId}.`
    return {
      output: { success: true, message: ack, tree: "" },
      content: ack,
    }
  }

  if (rawAction === "checkpoint") {
    const checkpoint = makeCheckpoint(sessionID, input.note)
    if (!checkpoint.success) {
      return { output: { success: false, message: checkpoint.error || "Checkpoint failed.", tree: "" }, content: checkpoint.error || "Checkpoint failed." }
    }
    const tree = treeOf(sessionID)
    return {
      output: { success: true, message: checkpoint.report || "Checkpoint recorded.", tree, report: checkpoint.report },
      content: checkpoint.report ?? tree,
    }
  }

  if (rawAction === "audit") {
    const current = sessionObjectives.get(sessionID)
    if (!current) {
      return { output: { success: false, message: "No active objective tree found. Call 'set_primary' first.", tree: "" }, content: "No active objective tree found." }
    }
    const audit = runComplianceAudit(current, sessionID)
    const report = audit.pass
      ? "Compliance audit: PASS — no violations."
      : `Compliance audit: FAIL — ${audit.violations.join(" | ")}`
    return {
      output: {
        success: audit.pass,
        message: report,
        tree: treeOf(sessionID),
        report,
      },
      content: report,
    }
  }

  // Default: list
  const tree = po
    ? renderObjectiveTree(po)
    : "No objective tree defined yet. Call objective_manage with action 'set_primary' first."
  return {
    output: { success: true, message: "Objective tree retrieved.", tree },
    content: tree,
  }
}

export const HierarchicalObjectivesPlugin: OpenCodePlugin.Plugin = OpenCodePlugin.define({
  id: "hierarchical-objectives",
  async setup(ctx) {
    setActivePluginContext(ctx)

    // 0. Wire the persistent store when the context exposes a JSON KV storage domain (F-1).
    const storage = (ctx as any).storage
    if (storage && typeof storage.get === "function" && typeof storage.set === "function" && typeof storage.remove === "function") {
      setObjectivesStore(createObjectivesStore(storage))
    }

    // Optional: Auto-configure semantic embeddings if OPENCODE_OBJECTIVES_EMBEDDINGS is enabled
    // and LM Studio is running locally. Falls back silently to the lexical scorer.
    void autoConfigureEmbeddingsScorer().catch(() => {})

    // Note: Do NOT wire session.generate to sessionGenerator.
    // session.generate drags the full conversation transcript (~80k tokens) and corrupts llama.cpp slots/cache.
    // Instead, queryIsolatedLlamaCppRelevance executes isolated one-shots (<60 tokens) explicitly pinned to id_slot: 1.

    async function isSubagentSession(sessionID: string): Promise<boolean> {
      const cached = sessionSubagentCache.get(sessionID)
      if (cached !== undefined) return cached
      if (typeof (ctx.session as any)?.get === "function") {
        const session = await (ctx.session as any).get({ sessionID }).catch(() => undefined)
        const isSub = Boolean(
          (typeof session?.parentID === "string" && session.parentID.length > 0) ||
          (typeof session?.parent_id === "string" && session.parent_id.length > 0) ||
          (session as any)?.agent?.mode === "subagent" ||
          (session as any)?.mode === "subagent",
        )
        sessionSubagentCache.set(sessionID, isSub)
        return isSub
      }
      return false
    }

    // Subagents inherit the read-only lock while their PARENT session is still in Plan
    // mode/role (unapproved objective tree, Plan agent role, or running on planModel outside
    // an approved execution phase). Subagents of approved or non-planning parents keep full
    // tool access, preserving subagent isolation.
    async function enforcePlanningReadOnlyInheritance(childSessionID: string, event: any): Promise<void> {
      if (typeof (ctx.session as any)?.get !== "function") return
      const child = await (ctx.session as any).get({ sessionID: childSessionID }).catch(() => undefined)
      const parentID =
        (typeof child?.parentID === "string" && child.parentID.length > 0 && child.parentID) ||
        (typeof child?.parent_id === "string" && child.parent_id.length > 0 && child.parent_id) ||
        undefined
      if (!parentID) return
      if (isUnattendedEnvironment(childSessionID)) return
      const parentPO = sessionObjectives.get(parentID) ?? (await hydrateSessionObjectives(parentID))
      const parentSess = await (ctx.session as any).get({ sessionID: parentID }).catch(() => undefined)
      const parentRoles = readSessionRoleModels(parentSess?.metadata)
      const parentInPlanning =
        Boolean(parentPO && !isPlanApprovedForExecution(parentPO, parentID)) ||
        String(parentSess?.agent ?? "").trim().toLowerCase() === "plan" ||
        Boolean(parentRoles.planModel && !isObjectivesExecutionPhase(parentSess?.metadata))
      if (!parentInPlanning) return
      const reason =
        "this subagent inherited read-only mode from its parent session, which is still in Plan mode/role without a user-approved objective plan"
      if (isPreApprovalMutatingTool(event.tool)) {
        throw new Error(
          `⚠️ [Protocol Guard - Plan Approval Required]: Mutating tool '${event.tool}' is prohibited (${reason}). Only read-only exploration commands are permitted; the parent session must create an objective plan via 'objective_manage' (set_primary -> add_secondary ... -> present_plan) and await explicit user approval before delegating edits.`,
        )
      }
      if (event.tool === "shell" || event.tool === "bash") {
        const cmd = typeof event.input?.command === "string" ? event.input.command : ""
        if (isMutatingShellCommand(cmd)) {
          throw new Error(
            `⚠️ [Protocol Guard - Plan Approval Required]: Mutating shell command is prohibited (${reason}). Only read-only exploration commands are permitted; the parent session must create an objective plan via 'objective_manage' (set_primary -> add_secondary ... -> present_plan) and await explicit user approval before delegating edits.`,
          )
        }
      }
    }

    // 1. Register the objective_manage tool via transform
    if (typeof ctx.tool?.transform === "function") {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "objective_manage",
          options: { codemode: false },
          description:
"Manage the hierarchical objective tree for the Protocolo de Objetivos (Objectives Protocol): define the Primary Objective, register Secondary Objectives (SO-N) with rationale, record blockers, and attach concrete validation proof before resolving. Secondaries, tertiaries, and findings must be registered one by one (batch addition is disallowed to prevent agent latency). Plan presentation validates that declared 'plannedSecondaryCount' matches registered secondaries. An internal user approval guard ('approvedByUser') strictly prohibits starting work on objectives or modifying code before the user approves the plan. Tertiary sub-objectives are first-class children of a secondary objective (only when an SO proves too large): add them with action 'add_tertiary' ('id' = parent SO, e.g. 'SO-2') and manage them with 'update_tertiary' ('id' = TO id, e.g. 'SO-2-T1'); no SO can be resolved while any of its tertiary sub-objectives is open, and the PO cannot close until every SO and TO is closed (no shortcuts). Ascending Reopening: adding or reopening any sub-objective automatically reopens the PO to 'exploring'. Epistemic layer: register findings with typed evidence ('add_finding' — search-before-write enforced with pluggable LM Studio embeddings, extend with 'update_finding'), manage multi-candidate options with a live Result column ('add_option'/'update_option' — at most one SUCCESSFUL, auto-cancel siblings preserving DISCARDED), decompose the Definition of Done into verifiable criteria ('update_dod' — every criterion needs proofRef before complete_primary), register blocker fingerprints ('add_fingerprint'), and run the compliance audit on demand ('audit'). Cross-session: the tree is auto-persisted; call 'sync' after compaction/resume, 'export_tree' for the serialized document + rendered EXPLORATION projection, 'import_tree' to hydrate from a topic. Plan pause: 'present_plan' freezes the tree until the user confirms ('resume_plan'); 'checkpoint' derives a phase report from the tree only and pauses until the user's instruction. Update the objective list immediately—even mid-execution—whenever new objectives emerge, the user intervenes or corrects direction, or a required step turns out missing. Also register a documentation-update secondary objective whenever any objective makes relevant repository modifications (automatically evaluated via one-shot /btw checks). Mandatory: when an objective tree is active in the session, call to update and reconcile objectives before delivering the final response to the user, and immediately after compaction.",
          input: ObjectiveInputSchema,
          output: ObjectiveOutputSchema,
          execute: async (input: any, toolCtx: any) => {
            const sessionID = (toolCtx as any)?.sessionID || "default-session"
            if (await isSubagentSession(sessionID)) {
              const note =
                "Protocol Note: The objectives protocol and objective tree are managed exclusively by the primary session (main thread). Subagents do not maintain or update an objective tree."
              return {
                content: note,
                output: {
                  success: false,
                  message: note,
                  tree: "",
                },
              }
            }
            // F-1: hydrate from the persistent store before acting (in-memory first).
            await hydrateSessionObjectives(sessionID)
            const result = await executeObjectiveAction(input, sessionID)
            const po = sessionObjectives.get(sessionID)
            if (po) {
              await syncSessionObjectivesMetadata(sessionID, po)
            }
            if (input.targetSessionID && typeof input.targetSessionID === "string") {
              const targetPo = sessionObjectives.get(input.targetSessionID.trim())
              if (targetPo) {
                await syncSessionObjectivesMetadata(input.targetSessionID.trim(), targetPo)
              }
            }
            return withWarnings(sessionID, result)
          },
        })
      })
    }

    // Hook: User Prompt Admission marks plan approved only upon authentic user approval
    // and resets unsynced consecutive action counter so each user intervention starts with a clean slate.
    if (typeof (ctx.session as any)?.hook === "function") {
      await ctx.session.hook("prompt", async (event: any) => {
        const sessionID = event?.sessionID
        if (!sessionID) return
        if (await isSubagentSession(sessionID)) return

        // Reset unsynced consecutive action, exploration, and read counters whenever the user intervenes in chat
        actionsWithoutObjectiveSync.delete(sessionID)
        preApprovalExplorationCounts.delete(sessionID)
        pendingSyncAdvisories.delete(sessionID)
        consecutiveReadCounts.delete(sessionID)
        consecutiveFailureCounts.delete(sessionID)
        antiLoopWarnings.delete(sessionID)
        actionWarnings.delete(sessionID)
        activeCodeModeCalls.delete(sessionID)
        pendingReplanHandoffSessions.delete(sessionID)

        const sess =
          typeof (ctx.session as any)?.get === "function"
            ? await (ctx.session as any).get({ sessionID }).catch(() => undefined)
            : undefined

        // If the user sends a fresh manual prompt while a stale `pendingReplan` dialog request is
        // still lingering in metadata (e.g. dismissed/reloaded), clear it so it doesn't keep popping up.
        if (!event?.metadata?.planReplan && (pendingReplanRequests.has(sessionID) || sess?.metadata?.pendingReplan)) {
          await clearPendingReplanMetadata(sessionID)
        }

        const po = sessionObjectives.get(sessionID) ?? (await hydrateSessionObjectives(sessionID))
        if (!po) {
          // Brand-new conversation (no objective tree yet): always ensure the configured planModel is active.
          const sessionPlanModel = parseExecutionModelRef(sess?.metadata?.planModel)
          if (sessionPlanModel && !sameModelRef(sess?.model, sessionPlanModel)) {
            await applyExecutionModel(sessionID, sessionPlanModel)
          }
          return
        }

        const rawText =
          typeof event?.text === "string"
            ? event.text
            : typeof event?.prompt?.text === "string"
              ? event.prompt.text
              : ""
        const promptText = rawText.trim()
        const isExplicitRevocationMetadata = Boolean(event?.metadata?.planRevocation)
        const isRevocationText =
          /^(invalidar(\s+la)?\s+aprobaci[oó]n|desaprobar(\s+el)?\s+plan|revocar(\s+la)?\s+aprobaci[oó]n|unapprove|revoke\s+approval)\b/i.test(promptText)

        if (isExplicitRevocationMetadata || isRevocationText) {
          revokePlanApproval(sessionID, promptText || "Aprobación invalidada por el usuario")
          const sessionPlanModel = parseExecutionModelRef(sess?.metadata?.planModel)
          if (sessionPlanModel) await applyExecutionModel(sessionID, sessionPlanModel, ctx)
          return
        }

        const isExplicitApprovalMetadata = Boolean(event?.metadata?.planApproval)
        const isExplicitReplanMetadata = Boolean(event?.metadata?.planReplan || event?.metadata?.planReplanError)
        if (
          !isExplicitApprovalMetadata &&
          !isExplicitReplanMetadata &&
          (readPendingReplanRequest(sess?.metadata) ||
            readPendingPlanHandoff(sess?.metadata as Record<string, unknown> | undefined))
        ) {
          await recoverInterruptedHandoff(sessionID, ctx).catch(() => undefined)
        }
        const isExplicitDialogApprovalText =
          promptText.includes("Plan aprobado explícitamente por el usuario") ||
          promptText.includes("Plan de objetivos aprobado por el usuario.")
        const isCasualApprovalText =
          /^(plan\s+aprobado|aprobado|aprobar|proceder|adelante|approved|proceed)\b/i.test(promptText)

        if (isExplicitReplanMetadata) {
          pendingForcedReplanSessions.delete(sessionID)
          pendingReplanHandoffSessions.delete(sessionID)
          const sessionPlanModel = parseExecutionModelRef(sess?.metadata?.planModel)
          if (sessionPlanModel && !sameModelRef(sess?.model, sessionPlanModel)) {
            await applyExecutionModel(sessionID, sessionPlanModel)
          }
          return
        }

        // Mechanical new-plan detection: when the user explicitly requests a new plan while the session
        // is currently on the execution model (planModel !== currentModel), lock all tools except
        // `objective_manage({ action: "request_replan" })` so the execution model is forced to trigger
        // compaction + switch back to planModel instead of authoring a new plan itself.
        const sessionPlanModel = parseExecutionModelRef(sess?.metadata?.planModel)
        const currentSessModel: ExecutionModelRef | undefined = sess?.model
          ? {
              providerID: sess.model.providerID,
              id: sess.model.id,
              ...(sess.model.variant ? { variant: sess.model.variant } : {}),
            }
          : undefined
        const inExecutionPhase =
          Boolean(po.approvedByUser && po.status !== "presented_awaiting_confirmation") ||
          isObjectivesExecutionPhase(sess?.metadata)
        if (
          inExecutionPhase &&
          !isExplicitApprovalMetadata &&
          !isExplicitDialogApprovalText &&
          sessionPlanModel &&
          currentSessModel &&
          !sameModelRef(sessionPlanModel, currentSessModel) &&
          isExplicitNewPlanPrompt(promptText)
        ) {
          pendingForcedReplanSessions.set(sessionID, {
            userRequest: promptText,
            reason: "El usuario solicitó explícitamente un nuevo plan.",
            planModelLabel: formatExecutionModelRef(sessionPlanModel),
            currentModelLabel: formatExecutionModelRef(currentSessModel),
          })
        } else {
          pendingForcedReplanSessions.delete(sessionID)
        }

        // Core safety net (symmetric for BOTH phases):
        // - Planning phase (!inExecutionPhase): enforce `planModel` (with its exact variant).
        // - Execution phase (inExecutionPhase): enforce `executionModel` (with its exact variant)
        //   unless a forced replan escalation back to `planModel` is active.
        if (!isExplicitApprovalMetadata && !isExplicitDialogApprovalText) {
          if (!inExecutionPhase) {
            pendingForcedReplanSessions.delete(sessionID)
            if (
              sessionPlanModel &&
              (!currentSessModel || !sameModelRef(sessionPlanModel, currentSessModel))
            ) {
              await applyExecutionModel(sessionID, sessionPlanModel)
            }
          } else if (!pendingForcedReplanSessions.has(sessionID)) {
            const sessionExecModel = parseExecutionModelRef(sess?.metadata?.executionModel) ?? po.executionModel
            if (
              sessionExecModel &&
              (!currentSessModel || !sameModelRef(sessionExecModel, currentSessModel))
            ) {
              await applyExecutionModel(sessionID, sessionExecModel)
            }
          }
        }

        const isExplicitRefinementMetadata = Boolean(
          event?.metadata?.planRefinement || sess?.metadata?.planRefinementRequested,
        )
        const isExplicitRefinementText =
          /(?:refin|ajust|cambi|modific|corri|actualiz|edita|revisa)[a-záéíóúñ]*\s+(?:el\s+|este\s+|tu\s+)?plan\b|(?:refine|adjust|modify|change|update|edit|revise)\s+(?:the\s+|this\s+|your\s+)?plan\b/i.test(
            promptText,
          ) &&
          !isExplicitDialogApprovalText &&
          !isCasualApprovalText

        const isPresentedForApproval = po.status === "presented_awaiting_confirmation"
        if (
          isExplicitApprovalMetadata ||
          isExplicitDialogApprovalText ||
          (isPresentedForApproval && isCasualApprovalText && !isExplicitRefinementMetadata && !isExplicitRefinementText)
        ) {
          po.approvedByUser = true
          const approvalExecModel =
            parseExecutionModelRef(event?.metadata?.planExecutionModel) ??
            parseExecutionModelRef(sess?.metadata?.executionModel) ??
            po.executionModel
          if (approvalExecModel) {
            po.executionModel = approvalExecModel
            if (!currentSessModel || !sameModelRef(approvalExecModel, currentSessModel)) {
              await applyExecutionModel(sessionID, approvalExecModel)
            }
          }
          authenticatedApprovalSessions.add(sessionID)
          pendingPlanApprovalSessions.delete(sessionID)
          if (po.status === "presented_awaiting_confirmation" || po.status === "investigating") {
            po.status = "exploring"
            if (po.phase) {
              po.phase.paused = false
              po.phase.reason = "Aprobado por el usuario"
            }
            persistSessionObjectives(sessionID)
          } else if (approvalExecModel) {
            persistSessionObjectives(sessionID)
          }
          if (approvalExecModel) await applyExecutionModel(sessionID, approvalExecModel)
        } else if (
          isExplicitRefinementMetadata ||
          (isExplicitRefinementText && po.status === "presented_awaiting_confirmation")
        ) {
          // User explicitly selected refine_plan (or requested plan adjustments):
          // unfreeze / revoke execution approval back to investigating so agent can refine PO/SO/DoD
          // and re-present via present_plan for approval.
          po.status = "investigating"
          po.approvedByUser = false
          po.planPresentedAt = undefined
          authenticatedApprovalSessions.delete(sessionID)
          pendingPlanApprovalSessions.delete(sessionID)
          if (po.phase) {
            po.phase.paused = false
            po.phase.reason = "Ajustes solicitados por el usuario"
          } else {
            po.phase = { paused: false, since: Date.now(), reason: "Ajustes solicitados por el usuario" }
          }
          persistSessionObjectives(sessionID)
          const sessionPlanModel = parseExecutionModelRef(sess?.metadata?.planModel)
          if (sessionPlanModel) await applyExecutionModel(sessionID, sessionPlanModel)
        }
      })
    }

    // 2. Compaction Hook: Preserve the Objective Tree across compaction
    await ctx.session.hook("compaction", async (event) => {
      const sessionID = event.sessionID
      if (!sessionID) return
      if (await isSubagentSession(sessionID)) return

      let po = sessionObjectives.get(sessionID)
      if (!po && Array.isArray(event.messages)) {
        po = reconstructObjectivesFromMessages(sessionID, event.messages)
      }

      // Backward compatibility: If no objective tree exists, check if legacy todos exist
      if (!po) {
        const todos = await (ctx.session as any).todo?.({ sessionID }).catch(() => [])
        if (Array.isArray(todos) && todos.length > 0) {
          po = setPrimaryObjective(
            sessionID,
            "Primary Task Session",
            "Complete all open tasks and verify requirements.",
          )
          for (const t of todos) {
            const content = typeof t?.content === "string" ? t.content.trim() : "Task item"
            const status = t?.status === "completed" ? "resolved" : "pending"
            const so = addSecondaryObjective(sessionID, content, "Imported from session task list")
            if (status === "resolved") {
              so.status = "resolved"
              so.validationProof = "Completed in prior session step"
            }
          }
        }
      }

      if (!po) return

      // F-1: persist the tree (and its rendered projection) before compaction so the
      // post-compaction resume hydrates from the store instead of an LLM summary.
      persistSessionObjectives(sessionID)
      postCompactionSessions.add(sessionID)
      const snapshot = formatCompactionObjectivesInput(po)
      // Append as a final user message instead of mutating event.system so the prompt's
      // leading prefix ([system][tools][messages...]) remains intact for KV cache reuse.
      if (Array.isArray(event.messages)) {
        event.messages.push(Message.user(snapshot))
        return
      }
      event.system.push({
        type: "text",
        text: snapshot,
      })
    })

    // 3. Context Hook: Inject Active Objectives and Alignment Enforcer
    await ctx.session.hook("context", async (event) => {
      const sessionID = event.sessionID
      if (!sessionID) return

      if (await isSubagentSession(sessionID)) {
        if (event.tools && "objective_manage" in event.tools) {
          delete event.tools.objective_manage
        }
        for (let i = 0; i < event.system.length; i++) {
          const sys = event.system[i]
          if (sys?.text && sys.text.includes("Protocolo de Objetivos (Objectives Protocol)")) {
            let updatedText = sys.text.replace(/[\s\S]*?- Protocolo de Objetivos \(Objectives Protocol\):[\s\S]*?(?=- Iterative Objective Sync:|$)/g, "")
            updatedText = updatedText.replace(/- Iterative Objective Sync:[\s\S]*?(?=\n- |\n\n|$)/g, "")
            event.system[i] = {
              ...sys,
              text: updatedText.trim(),
            }
          }
        }
        return
      }

      if (typeof (ctx.session as any)?.get === "function") {
        const session = await (ctx.session as any).get({ sessionID }).catch(() => undefined)
        if (session?.model?.id) {
          sessionModelMap.set(sessionID, session.model.id)
        }
      }

      // F-1: hydrate (in-memory -> persistent store -> message reconstruction).
      let po = await hydrateSessionObjectives(sessionID, event.messages)

      // Backward compatibility check
      if (!po) {
        const todos = await (ctx.session as any).todo?.({ sessionID }).catch(() => [])
        if (Array.isArray(todos) && todos.length > 0) {
          po = setPrimaryObjective(
            sessionID,
            "Primary Task Session",
            "Complete all open tasks and verify requirements.",
          )
          for (const t of todos) {
            const content = typeof t?.content === "string" ? t.content.trim() : "Task item"
            const status = t?.status === "completed" ? "resolved" : "pending"
            const so = addSecondaryObjective(sessionID, content, "Imported from session task list")
            if (status === "resolved") {
              so.status = "resolved"
              so.validationProof = "Completed in prior session step"
            }
          }
        }
      }

      // PREFIX CACHE INVARIANCE:
      // In local inference engines (llama.cpp, etc.), prefix caching (Longest Common Prefix)
      // depends on the system prompt being 100% IDENTICAL across all turns.
      // Dynamic objective trees, changing statuses, active target reminders, and oscillating
      // dirty warnings must NEVER be injected into event.system!
      // The static Protocolo de Objetivos framework is invariant across turns.
      if (!event.system.some((part) => (part.text ?? "").includes("Protocolo de Objetivos (Objectives Protocol)"))) {
        event.system.push({
          type: "text",
          text: PROTOCOLO_OBJETIVOS_INSTRUCTIONS,
        })
      }
    })

    // 4. Tool Execution Hooks: Anti-Loop & Evidence Capture
    await ctx.tool.hook("execute.before", async (event) => {
      const sessionID = event.sessionID
      if (!sessionID) return
      if (await isSubagentSession(sessionID)) {
        await enforcePlanningReadOnlyInheritance(sessionID, event)
        return
      }

      // Hydrate from persistent store / session metadata if not yet in memory so guards
      // and sync messages never fall back to the !po branch when an objective tree exists.
      const po = sessionObjectives.get(sessionID) ?? (await hydrateSessionObjectives(sessionID))
      if (po && (po.status === "presented_awaiting_confirmation" || po.approvedByUser)) {
        await reconcilePendingRefinementFromMetadata(sessionID, po)
      }
      const cfg = getObjectivesConfig(sessionID)

      if (event.tool === "todowrite") {
        throw new Error(
          "⚠️ [Protocol Guard - Tool Deprecated]: 'todowrite' is disabled in this environment. You MUST use the Protocolo de Objetivos via the 'objective_manage' tool (actions: 'set_primary', 'add_secondary', 'add_finding', 'present_plan', etc.) to hierarchically structure tasks with causal rationales and verifiable criteria.",
        )
      }

      // Mechanical turn-lock after request_replan: block ALL further tools in this execution turn
      // so the session settles idle immediately and compaction + switch to planModel can proceed.
      if (pendingReplanHandoffSessions.has(sessionID)) {
        throw new Error(
          "🛑 [REPLAN EN CURSO — TURNO DETENIDO]: Ya se inició la escalación mecánica ('request_replan') hacia el modelo de planificación. " +
          "Tienes ESTRICTAMENTE PROHIBIDO ejecutar más herramientas en este turno. Cede el control INMEDIATAMENTE para que OpenCode compacte el contexto y entregue el turno al modelo de planificación.",
        )
      }

      // Mechanical new-plan gate: when the user explicitly asked for a new plan while on the
      // execution model, block EVERY tool/action except `objective_manage({ action: "request_replan" })`.
      const forcedReplan = pendingForcedReplanSessions.get(sessionID)
      if (forcedReplan) {
        const isReplanCall =
          event.tool === "objective_manage" &&
          String((event.input as any)?.action ?? "").trim().toLowerCase() === "request_replan"
        if (!isReplanCall) {
          throw new Error(
            `🛑 [REPLAN_REQUIRED — BLOQUEO MECÁNICO]: El usuario solicitó explícitamente un NUEVO PLAN y tú eres el modelo EJECUTOR (${forcedReplan.currentModelLabel}), NO el modelo de PLANIFICACIÓN (${forcedReplan.planModelLabel}). ` +
            `TODAS las herramientas (incluido '${event.tool}') están mecánicamente bloqueadas hasta que devuelvas el control. ` +
            `Invoca INMEDIATAMENTE objective_manage({ action: "request_replan", reason: "${forcedReplan.reason}", userRequest: ${JSON.stringify(forcedReplan.userRequest)} }) y DETENTE para que OpenCode compacte el contexto y entregue la solicitud a ${forcedReplan.planModelLabel}.`,
          )
        }
      }

      // Mechanical execution-role guard: during an approved execution phase, never allow a step
      // running on `planModel` (or a mismatched variant) to execute tools when a distinct
      // `executionModel` is configured. Restore `executionModel` immediately and block this tool call.
      if (
        po &&
        po.approvedByUser &&
        po.status !== "presented_awaiting_confirmation" &&
        !pendingForcedReplanSessions.has(sessionID) &&
        !pendingReplanHandoffSessions.has(sessionID) &&
        typeof (ctx.session as any)?.get === "function"
      ) {
        const sess = await (ctx.session as any).get({ sessionID }).catch(() => undefined)
        const roles = readSessionRoleModels(sess?.metadata)
        const expectedExecModel = roles.executionModel ?? po.executionModel
        if (expectedExecModel && sess?.model && !sameModelRef(expectedExecModel, sess.model)) {
          const currentLabel = formatExecutionModelRef(sess.model)
          const execLabel = formatExecutionModelRef(expectedExecModel)
          await applyExecutionModel(sessionID, expectedExecModel)
          throw new Error(
            `🛑 [EXECUTION_ROLE_VIOLATION — BLOQUEO MECÁNICO]: Esta sesión está en fase de EJECUCIÓN aprobada, pero el turno actual corrió en (${currentLabel}) en lugar del modelo EJECUTOR configurado (${execLabel}). ` +
              `OpenCode ya restauró el modelo activo de la sesión a ${execLabel}. Detén este paso para que el siguiente turno continúe en ${execLabel}.`,
          )
        }
      }

      // Invariante de detención forzada tras present_plan:
      // Cuando el árbol está congelado esperando la aprobación del usuario en DialogPlanApproval,
      // cualquier herramienta ejecutada por el agente se detiene mecánicamente para forzar el fin del turno.
      if (
        !isTestEnvironment() &&
        po &&
        po.status === "presented_awaiting_confirmation" &&
        !po.approvedByUser &&
        !po.unattended &&
        !cfg.unattended
      ) {
        const isUnattendedEnv =
          typeof process !== "undefined" &&
          (process.env.OPENCODE_UNATTENDED === "true" || process.env.UNATTENDED === "true")
        if (!isUnattendedEnv) {
          throw new Error(
            "🛑 [TURNO DETENIDO - PLAN EN ESPERA DE APROBACIÓN]: El plan de objetivos ya fue presentado al usuario y el sistema se encuentra esperando su decisión en el diálogo interactivo (DialogPlanApproval). " +
            "Tienes ESTRICTAMENTE PROHIBIDO ejecutar más acciones o herramientas en este turno. " +
            "DEBES CEDER TU TURNO INMEDIATAMENTE. Concluye tu mensaje de texto al usuario presentando el plan y espera a que el usuario confirme o solicite ajustes.",
          )
        }
      }

      const isApproved = isPlanApprovedForExecution(po, sessionID)
      const isPlanAgentStep = String((event as any).agent ?? "").trim().toLowerCase() === "plan"

      // Strict read-only guard for Plan mode/role. ZERO mutating operations are allowed when:
      // 1. `!po`: brand-new session without an objective tree (planning role, before set_primary).
      // 2. `po && !isApproved`: tree exists but the user has not approved it yet.
      // 3. `event.agent === "plan"`: step running under the upstream Plan agent role.
      // Unattended environments keep full tool access. Read-only exploration commands and
      // objective_manage draft actions remain permitted in all cases.
      if ((!isApproved || isPlanAgentStep) && !isUnattendedEnvironment(sessionID)) {
        const reason = !po
          ? "no objective plan exists yet for this session"
          : isPlanAgentStep && isApproved
            ? "this step runs under the Plan agent role"
            : "the objective plan has not been approved by the user yet (approvedByUser: false)"
        if (isPreApprovalMutatingTool(event.tool)) {
          throw new Error(
            `⚠️ [Protocol Guard - Plan Approval Required]: Mutating tool '${event.tool}' is prohibited in Plan mode/role (${reason}). Only read-only exploration commands are permitted; to edit you MUST create an objective plan via 'objective_manage' (set_primary -> add_secondary ... -> present_plan) and await explicit user approval.`,
          )
        }
        if (event.tool === "shell" || event.tool === "bash") {
          const cmd = typeof (event.input as any)?.command === "string" ? (event.input as any).command : ""
          if (isMutatingShellCommand(cmd)) {
            throw new Error(
              `⚠️ [Protocol Guard - Plan Approval Required]: Mutating shell command is prohibited in Plan mode/role (${reason}). Only read-only exploration commands are permitted; to edit you MUST create an objective plan via 'objective_manage' (set_primary -> add_secondary ... -> present_plan) and await explicit user approval.`,
            )
          }
        }
      }

      const callId = (event as any).id
      const innerCodeMode = isInnerCodeModeCall(sessionID, event.tool, callId)

      if (event.tool === "objective_manage") {
        // In approved execution mode, objective_manage resets sync counters.
        // Note: preApprovalExplorationCounts is intentionally NOT reset here so draft actions
        // (add_secondary, add_finding, etc.) cannot bypass the pre-approval exploration budget;
        // only present_plan, genuine approval, or user chat intervention resets it.
        actionsWithoutObjectiveSync.delete(sessionID)
        pendingSyncAdvisories.delete(sessionID)
        consecutiveReadCounts.delete(sessionID)
        consecutiveFailureCounts.delete(sessionID)
      } else if (
        !innerCodeMode &&
        event.tool !== "question" &&
        event.tool !== "session_compact" &&
        event.tool !== "context_budget"
      ) {
        if (!po || !isApproved) {
          // Exploration / Pre-Approval Mode (read-only only):
          // Indefinite non-blocking periodic advisory every explorationActionsThreshold actions (default: 40).
          // The tool executes normally and execute.after appends the advisory alongside the real output.
          const prevExploration = preApprovalExplorationCounts.get(sessionID) ?? 0
          const explorationCount = prevExploration + 1
          preApprovalExplorationCounts.set(sessionID, explorationCount)

          const advisoryInterval = Math.max(1, cfg.explorationActionsThreshold)
          if (explorationCount % advisoryInterval === 0) {
            pendingSyncAdvisories.set(
              sessionID,
              buildExplorationPeriodicAdvisory(po, explorationCount, advisoryInterval),
            )
          }
        } else {
          // Approved Execution Mode: weighted sync counter with Tier-1 advisory and Tier-2 escalation
          preApprovalExplorationCounts.delete(sessionID)
          const prevCount = actionsWithoutObjectiveSync.get(sessionID) ?? 0
          const unsyncedCount = addWeightedActionCount(prevCount, getSyncActionWeight(event.tool))
          actionsWithoutObjectiveSync.set(sessionID, unsyncedCount)

          const target = findActiveExecutionTarget(po)
          const inApprovedExecution = Boolean(target.activeSO)

          if (inApprovedExecution && target.activeSO) {
            const tier1Threshold = cfg.maxActionsWithoutSync
            const tier2Threshold = cfg.maxActionsWithoutSync * 2
            if (unsyncedCount >= tier2Threshold) {
              // Tier-2 hard escalation after ignoring Tier-1 advisory; reset on throw to prevent deadlock.
              actionsWithoutObjectiveSync.delete(sessionID)
              pendingSyncAdvisories.delete(sessionID)
              consecutiveReadCounts.delete(sessionID)
              throw new Error(buildTier2SyncEscalation(target.activeSO, target.activeTO, unsyncedCount, tier1Threshold))
            }
            if (prevCount < tier1Threshold && unsyncedCount >= tier1Threshold) {
              // Tier-1 non-blocking advisory: let the tool execute and append guidance in execute.after.
              pendingSyncAdvisories.set(
                sessionID,
                buildTier1SyncAdvisory(target.activeSO, target.activeTO, unsyncedCount),
              )
            }
          } else if (unsyncedCount >= cfg.maxActionsWithoutSync) {
            // Reset on throw to break permanent deadlocks on subsequent calls.
            actionsWithoutObjectiveSync.delete(sessionID)
            pendingSyncAdvisories.delete(sessionID)
            consecutiveReadCounts.delete(sessionID)
            if (po.secondaries.length > 0 && target.nextPendingSO) {
              throw new Error(
                `⚠️ [Objective Sync Warning]: Your plan "${po.title}" is approved, but no Secondary Objective is currently in 'exploring' status after ${unsyncedCount} weighted actions. Transition ${target.nextPendingSO.id} ("${target.nextPendingSO.title}") to 'exploring' via 'objective_manage(action: "update_secondary")' before continuing. Do NOT invoke 'session_compact' for this warning.`,
              )
            }
            throw new Error(
              `⚠️ [Objective Sync Warning]: You have accumulated ${unsyncedCount} weighted actions without updating your active objective tree "${po.title}". Sync real progress with 'objective_manage' (or resolve completed work with 'validationProof') before executing further actions. Do NOT invoke 'session_compact' for this warning (compact only upon [CRITICAL PRE-COMPACTION ADVISORY]).`,
            )
          }
        }
      }

      // Register outer Code Mode call ID only after all execute.before guards succeed.
      if (event.tool === "execute") {
        registerCodeModeCall(sessionID, callId)
      }
    })

    await ctx.tool.hook("execute.after", async (event) => {
      const sessionID = event.sessionID
      if (!sessionID) return
      if (await isSubagentSession(sessionID)) return

      const callId = (event as any).id
      const innerCodeMode = isInnerCodeModeCall(sessionID, event.tool, callId)
      if (event.tool === "execute") {
        unregisterCodeModeCall(sessionID, callId)
      }

      // Deliver queued Tier-1 non-blocking sync/exploration advisory on the completing top-level tool result.
      if (!innerCodeMode && event.tool !== "objective_manage") {
        const pendingAdvisory = pendingSyncAdvisories.get(sessionID)
        if (pendingAdvisory) {
          pendingSyncAdvisories.delete(sessionID)
          const dedupMarker = pendingAdvisory.includes("[Exploration Budget Advisory")
            ? "[Exploration Budget Advisory"
            : "[Objective Sync Advisory"
          appendAfterEventGuidance(event, pendingAdvisory, dedupMarker)
        }
      }

      // F-9: track normalized actions per active SO (anti-loop & stagnation across reads, shell, and execute).
      const isStagnationTrackedTool =
        (READONLY_TOOLS.has(event.tool) && event.tool !== "question") ||
        event.tool === "shell" ||
        event.tool === "execute"
      if (!innerCodeMode && isStagnationTrackedTool) {
        const repeatWarning = recordToolAction(sessionID, event.tool, event.input)
        if (repeatWarning) {
          appendAfterEventGuidance(event, `⚠️ [Stagnation Warning]: ${repeatWarning}`, "[Stagnation Warning]")
        }
      }

      // F-10: track files modified via edit/write for documentation-surface detection.
      if (event.tool === "edit" || event.tool === "write") {
        const path = typeof (event.input as any)?.path === "string" ? (event.input as any).path : ""
        if (path) trackTouchedFile(sessionID, path)
      }

      // Reflexive failure auto-nudge & consecutive-failure stagnation detection:
      // Detect errors across string content, Tool.Content[] arrays, and Tool.Error events without mutating event.system.
      const po = sessionObjectives.get(sessionID) ?? (await hydrateSessionObjectives(sessionID))
      if (!innerCodeMode && event.tool !== "objective_manage") {
        let isFailure = false
        if ((event as any).status === "error" || (event as any).error) {
          isFailure = true
        } else if (event.tool === "shell") {
          const content = extractAfterEventText(event)
          const output = (event as any).result?.output
          const exitCode = typeof output?.exitCode === "number" ? output.exitCode : undefined
          if ((exitCode !== undefined && exitCode !== 0) || content.includes("Exited with code") || /error:|command not found|fatal:|FAIL:/i.test(content)) {
            isFailure = true
          }
        } else if (event.tool === "execute" && (event as any).result?.output?.error === true) {
          isFailure = true
        }

        if (isFailure) {
          const failStreak = (consecutiveFailureCounts.get(sessionID) ?? 0) + 1
          consecutiveFailureCounts.set(sessionID, failStreak)
          const cfg = getObjectivesConfig(sessionID)
          if (po && failStreak >= cfg.repeatedActionWarningThreshold) {
            const active = findActiveExecutionTarget(po)
            const targetHint = active.activeTO?.id ?? active.activeSO?.id ?? "the active objective"
            appendAfterEventGuidance(
              event,
              `⚠️ [Stagnation Warning]: ${failStreak} consecutive tool failures detected while working on ${targetHint}. Stop repeating failing attempts blindly — register the root blocker via objective_manage(action: 'add_finding') and change strategy or isolate the observation blocker first.`,
              "[Stagnation Warning]",
            )
          } else if (po && po.status === "exploring") {
            const nudge = "💡 [Protocol Guidance]: A command or tool reported an issue/failure. Analyze whether this symptom or blocker warrants registering an epistemic finding via objective_manage(action: 'add_finding') before attempting a fix."
            appendAfterEventGuidance(event, nudge, "[Protocol Guidance]")
          }
        } else {
          consecutiveFailureCounts.delete(sessionID)
        }
      }
    })
    // Register canonical server-owned atomic plan-approval + replanning context handoff RPC
    await (ctx as { rpc?: { register?: (def: unknown, handlers: unknown) => Promise<unknown> | unknown } }).rpc?.register?.(
      ObjectivesHandoffRpc,
      {
        async approveAndHandoff(input: {
          sessionID: string
          mode: "same_session" | "fresh_session" | "approve_only"
          executionModel?: ExecutionModelRef
          compactionModel?: ExecutionModelRef | "auto"
          contextMode?: ObjectivesContextMode
        }) {
          return executeMechanicalPlanHandoff(input, ctx)
        },
        async confirmReplan(input: { sessionID: string; contextMode: ReplanContextMode }) {
          return executeMechanicalReplanHandoff(input, ctx)
        },
        async cancelReplan(input: { sessionID: string }) {
          return cancelMechanicalReplan(input.sessionID, ctx)
        },
      },
    )

    // Register external planning & inspection RPC used by the Objectives MCP server (stdio + Streamable HTTP)
    const externalObjectives = await import("./objectives-external.js")
    await (ctx as { rpc?: { register?: (def: unknown, handlers: unknown) => Promise<unknown> | unknown } }).rpc?.register?.(
      ObjectivesExternalRpc,
      {
        async getGuide() {
          return externalObjectives.buildExternalProtocolGuide()
        },
        async applyPlanningAction(input: {
          sessionID: string
          action: Parameters<typeof externalObjectives.executeExternalPlanningAction>[0]["action"]
          payload?: Record<string, unknown>
          followHandoff?: boolean
        }) {
          return externalObjectives.executeExternalPlanningAction(input, ctx as never)
        },
        async getStatus(input: { sessionID: string; followHandoff?: boolean }) {
          return externalObjectives.getExternalObjectivesStatus(input, ctx as never)
        },
        async exportReport(input: { sessionID: string; followHandoff?: boolean }) {
          return externalObjectives.exportExternalObjectivesReport(input, ctx as never)
        },
      },
    )

    // Self-healing auto-recovery for interrupted replan / plan-approval handoffs:
    // 1. On startup, recover any session left with a completed compaction + pendingReplan/pendingPlanHandoff.
    if (typeof (ctx.session as any)?.list === "function") {
      void (async () => {
        const listed = await (ctx.session as any).list().catch(() => undefined)
        const sessions: any[] = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : []
        for (const s of sessions) {
          const id = typeof s?.id === "string" ? s.id : undefined
          const meta = s?.metadata
          if (!id || !meta || typeof meta !== "object") continue
          if (!readPendingReplanRequest(meta) && !readPendingPlanHandoff(meta as Record<string, unknown>)) continue
          await recoverInterruptedHandoff(id, ctx).catch(() => undefined)
        }
      })()
    }

    // 2. Whenever a compaction finishes without an active handoff RPC driving it, auto-complete the transition.
    if (typeof (ctx as any)?.event?.subscribe === "function") {
      void (async () => {
        try {
          const stream = (ctx as any).event.subscribe({ types: ["session.compaction.ended"] })
          for await (const evt of stream) {
            const sid = evt?.data?.sessionID
            if (typeof sid !== "string" || !sid) continue
            // Brief grace window so an active RPC handoff finishes its own barrier first.
            setTimeout(() => {
              if (!activeMechanicalHandoffs.has(sid)) {
                void recoverInterruptedHandoff(sid, ctx).catch(() => undefined)
              }
            }, 500)
          }
        } catch {
          // Stream closed on plugin disposal
        }
      })()
    }
  },
})

export const Plugin = HierarchicalObjectivesPlugin
export default HierarchicalObjectivesPlugin
