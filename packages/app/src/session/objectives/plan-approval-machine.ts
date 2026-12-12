import type { SessionInfo } from "@opencode/client/promise"
import type { ObjectivesContextMode } from "@opencode/schema/objectives"

export const PLAN_APPROVAL_TIMEOUT_MS = 30 * 60_000

export type PlanApprovalStep = "main" | "same_session_context" | "fresh_session_origin"

export type PlanApprovalAction =
  | "fresh_session"
  | "fresh_session_delete_previous"
  | "fresh_session_keep_previous"
  | "same_session"
  | "same_session_compact"
  | "same_session_keep_full"
  | "approve_only"
  | "back"
  | "refine_plan"
  | "revoke_approval"
  | "close"

// Model chosen in the approval dialog to execute the plan; it may differ from the
// model that authored it. Undefined means "keep the current session model".
export type PlanApprovalExecutionModel = {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export type PlanApprovalCompactionModel = PlanApprovalExecutionModel | "auto"

export type PlanApprovalState =
  | {
      readonly status: "idle"
      readonly attempt: number
      readonly activeIndex: number
      readonly step: PlanApprovalStep
    }
  | {
      readonly status: "submitting"
      readonly attempt: number
      readonly activeIndex: number
      readonly step: PlanApprovalStep
      readonly action: PlanApprovalAction
      readonly sessionID: string
      readonly contextMode?: ObjectivesContextMode
    }
  | {
      readonly status: "closed"
      readonly attempt: number
      readonly activeIndex: number
    }

export type PlanApprovalEvent =
  | { readonly type: "index.changed"; readonly index: number; readonly count: number }
  | { readonly type: "index.moved"; readonly delta: -1 | 1; readonly count: number }
  | {
      readonly type: "action.selected"
      readonly action: PlanApprovalAction
      readonly sessionID: string
      readonly model?: PlanApprovalExecutionModel
      readonly compactionModel?: PlanApprovalCompactionModel
    }
  | {
      readonly type: "fresh.succeeded"
      readonly attempt: number
      readonly oldSessionID: string
      readonly newSession: SessionInfo
      readonly deletePrevious: boolean
    }
  | {
      readonly type: "same.succeeded"
      readonly attempt: number
      readonly compacted?: boolean
    }
  | {
      readonly type: "approve_only.succeeded"
      readonly attempt: number
      readonly notifiedAgy?: boolean
    }
  | {
      readonly type: "revoke.succeeded"
      readonly attempt: number
    }
  | {
      readonly type: "refine.succeeded"
      readonly attempt: number
    }
  | {
      readonly type: "action.failed"
      readonly attempt: number
      readonly message: string
    }
  | {
      readonly type: "action.timed-out"
      readonly attempt: number
    }
  | { readonly type: "session.changed" }
  | { readonly type: "disposed" }

export type PlanApprovalEffect =
  | {
      readonly type: "fresh.run"
      readonly attempt: number
      readonly sessionID: string
      readonly timeoutMs: number
      readonly model?: PlanApprovalExecutionModel
      readonly compactionModel?: PlanApprovalCompactionModel
      readonly deletePrevious: boolean
    }
  | {
      readonly type: "same.run"
      readonly attempt: number
      readonly sessionID: string
      readonly timeoutMs: number
      readonly model?: PlanApprovalExecutionModel
      readonly compactionModel?: PlanApprovalCompactionModel
      readonly contextMode: ObjectivesContextMode
    }
  | {
      readonly type: "approve_only.run"
      readonly attempt: number
      readonly sessionID: string
      readonly timeoutMs: number
      readonly model?: PlanApprovalExecutionModel
    }
  | {
      readonly type: "revoke.run"
      readonly attempt: number
      readonly sessionID: string
      readonly timeoutMs: number
    }
  | {
      readonly type: "refine.run"
      readonly attempt: number
      readonly sessionID: string
      readonly timeoutMs: number
    }
  | {
      readonly type: "fresh.open"
      readonly attempt: number
      readonly oldSessionID: string
      readonly newSession: SessionInfo
      readonly deletePrevious: boolean
    }
  | { readonly type: "cancel"; readonly attempt: number }
  | { readonly type: "close.notify_agy"; readonly sessionID: string }
  | { readonly type: "dialog.close"; readonly refine?: boolean }
  | {
      readonly type: "toast.show"
      readonly kind:
        | "same"
        | "same_compacted"
        | "approve_only"
        | "approve_only_notified_agy"
        | "fresh"
        | "fresh_kept"
        | "revoked"
        | "refine"
    }
  | { readonly type: "toast.error"; readonly message?: string }

export type PlanApprovalTransition = {
  readonly state: PlanApprovalState
  readonly effects: readonly PlanApprovalEffect[]
}

const NO_EFFECTS: readonly PlanApprovalEffect[] = []

export function createPlanApprovalState(): PlanApprovalState {
  return { status: "idle", attempt: 0, activeIndex: 0, step: "main" }
}

export function selectPlanApprovalView(state: PlanApprovalState) {
  return {
    busy: state.status === "submitting",
    pendingAction: state.status === "submitting" ? state.action : undefined,
    pendingContextMode: state.status === "submitting" ? state.contextMode : undefined,
    activeIndex: state.activeIndex,
    step: state.status === "closed" ? ("main" as const) : state.step,
  }
}

export function transitionPlanApproval(
  state: PlanApprovalState,
  event: PlanApprovalEvent,
): PlanApprovalTransition {
  if (state.status === "closed") return { state, effects: NO_EFFECTS }

  if (event.type === "disposed") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: state.status === "submitting" ? [{ type: "cancel", attempt: state.attempt }] : NO_EFFECTS,
    }
  }

  if (event.type === "session.changed") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: [
        ...(state.status === "submitting" ? [{ type: "cancel" as const, attempt: state.attempt }] : []),
        { type: "dialog.close" },
      ],
    }
  }

  if (event.type === "index.changed") {
    if (state.status !== "idle" || event.count <= 0) return { state, effects: NO_EFFECTS }
    const clamped = Math.max(0, Math.min(event.count - 1, event.index))

    if (clamped === state.activeIndex) return { state, effects: NO_EFFECTS }

    return { state: { ...state, activeIndex: clamped }, effects: NO_EFFECTS }
  }

  if (event.type === "index.moved") {
    if (state.status !== "idle" || event.count <= 0) return { state, effects: NO_EFFECTS }
    const clamped = Math.max(0, Math.min(event.count - 1, state.activeIndex + event.delta))

    if (clamped === state.activeIndex) return { state, effects: NO_EFFECTS }

    return { state: { ...state, activeIndex: clamped }, effects: NO_EFFECTS }
  }

  if (event.type === "action.selected") {
    if (state.status !== "idle") return { state, effects: NO_EFFECTS }

    if (event.action === "fresh_session") {
      return {
        state: { status: "idle", attempt: state.attempt, activeIndex: 0, step: "fresh_session_origin" },
        effects: NO_EFFECTS,
      }
    }

    if (event.action === "same_session") {
      return {
        state: { status: "idle", attempt: state.attempt, activeIndex: 0, step: "same_session_context" },
        effects: NO_EFFECTS,
      }
    }

    if (event.action === "back") {
      return {
        state: {
          status: "idle",
          attempt: state.attempt,
          activeIndex: state.step === "fresh_session_origin" ? 0 : 1,
          step: "main",
        },
        effects: NO_EFFECTS,
      }
    }

    if (event.action === "close") {
      return {
        state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
        effects: [{ type: "close.notify_agy", sessionID: event.sessionID }, { type: "dialog.close" }],
      }
    }

    const attempt = state.attempt + 1

    const nextBase = {
      status: "submitting" as const,
      attempt,
      activeIndex: state.activeIndex,
      step: state.step,
      action: event.action,
      sessionID: event.sessionID,
    }

    if (event.action === "refine_plan") {
      return {
        state: nextBase,
        effects: [{ type: "refine.run", attempt, sessionID: event.sessionID, timeoutMs: PLAN_APPROVAL_TIMEOUT_MS }],
      }
    }

    if (event.action === "fresh_session_delete_previous" || event.action === "fresh_session_keep_previous") {
      const freshEffect: PlanApprovalEffect = {
        type: "fresh.run",
        attempt,
        sessionID: event.sessionID,
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        model: event.model,
        compactionModel: event.compactionModel,
        deletePrevious: event.action === "fresh_session_delete_previous",
      }

      return {
        state: nextBase,
        effects: [freshEffect],
      }
    }

    if (event.action === "approve_only") {
      return {
        state: nextBase,
        effects: [
          {
            type: "approve_only.run",
            attempt,
            sessionID: event.sessionID,
            timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
            model: event.model,
          },
        ],
      }
    }

    if (event.action === "same_session_compact" || event.action === "same_session_keep_full") {
      const contextMode: ObjectivesContextMode =
        event.action === "same_session_compact" ? "compact" : "keep_full"

      const sameEffect: PlanApprovalEffect = {
        type: "same.run",
        attempt,
        sessionID: event.sessionID,
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        model: event.model,
        compactionModel: event.compactionModel,
        contextMode,
      }

      return {
        state: { ...nextBase, contextMode },
        effects: [sameEffect],
      }
    }

    return {
      state: nextBase,
      effects: [{ type: "revoke.run", attempt, sessionID: event.sessionID, timeoutMs: PLAN_APPROVAL_TIMEOUT_MS }],
    }
  }

  if (state.status !== "submitting" || event.attempt !== state.attempt) {
    return { state, effects: NO_EFFECTS }
  }

  if (event.type === "fresh.succeeded") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: [
        {
          type: "fresh.open",
          attempt: state.attempt,
          oldSessionID: event.oldSessionID,
          newSession: event.newSession,
          deletePrevious: event.deletePrevious,
        },
        { type: "dialog.close" },
        { type: "toast.show", kind: event.deletePrevious ? "fresh" : "fresh_kept" },
      ],
    }
  }

  if (event.type === "same.succeeded") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: [
        { type: "dialog.close" },
        { type: "toast.show", kind: event.compacted ? "same_compacted" : "same" },
      ],
    }
  }

  if (event.type === "approve_only.succeeded") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: [
        { type: "dialog.close" },
        { type: "toast.show", kind: event.notifiedAgy ? "approve_only_notified_agy" : "approve_only" },
      ],
    }
  }

  if (event.type === "revoke.succeeded") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: [
        { type: "dialog.close" },
        { type: "toast.show", kind: "revoked" },
      ],
    }
  }

  if (event.type === "refine.succeeded") {
    return {
      state: { status: "closed", attempt: state.attempt, activeIndex: state.activeIndex },
      effects: [
        { type: "dialog.close", refine: true },
        { type: "toast.show", kind: "refine" },
      ],
    }
  }

  return {
    state: { status: "idle", attempt: state.attempt, activeIndex: state.activeIndex, step: state.step },
    effects: [{ type: "toast.error", message: event.type === "action.failed" ? event.message : undefined }],
  }
}
