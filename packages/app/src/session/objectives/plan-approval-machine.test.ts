import { describe, expect, test } from "bun:test"
import {
  PLAN_APPROVAL_TIMEOUT_MS,
  createPlanApprovalState,
  selectPlanApprovalView,
  transitionPlanApproval,
} from "./plan-approval-machine"

describe("plan-approval-machine", () => {
  test("refine_plan submits refine.run effect and closes with refine=true on refine.succeeded", () => {
    const initial = createPlanApprovalState()

    const selected = transitionPlanApproval(initial, {
      type: "action.selected",
      action: "refine_plan",
      sessionID: "ses_1",
    })

    expect(selected.state).toEqual({
      status: "submitting",
      attempt: 1,
      activeIndex: 0,
      step: "main",
      action: "refine_plan",
      sessionID: "ses_1",
    })
    expect(selectPlanApprovalView(selected.state)).toEqual({
      busy: true,
      pendingAction: "refine_plan",
      pendingContextMode: undefined,
      activeIndex: 0,
      step: "main",
    })
    expect(selected.effects).toEqual([
      { type: "refine.run", attempt: 1, sessionID: "ses_1", timeoutMs: PLAN_APPROVAL_TIMEOUT_MS },
    ])

    const succeeded = transitionPlanApproval(selected.state, {
      type: "refine.succeeded",
      attempt: 1,
    })

    expect(succeeded.state).toEqual({ status: "closed", attempt: 1, activeIndex: 0 })
    expect(succeeded.effects).toEqual([
      { type: "dialog.close", refine: true },
      { type: "toast.show", kind: "refine" },
    ])
  })

  test("ignores stale refine.succeeded attempts and recovers to idle on failure", () => {
    const initial = createPlanApprovalState()

    const submitting = transitionPlanApproval(initial, {
      type: "action.selected",
      action: "refine_plan",
      sessionID: "ses_1",
    }).state

    const stale = transitionPlanApproval(submitting, { type: "refine.succeeded", attempt: 99 })

    expect(stale.state).toBe(submitting)
    expect(stale.effects).toEqual([])

    const failed = transitionPlanApproval(submitting, {
      type: "action.failed",
      attempt: 1,
      message: "network error",
    })

    expect(failed.state).toEqual({ status: "idle", attempt: 1, activeIndex: 0, step: "main" })
    expect(failed.effects).toEqual([{ type: "toast.error", message: "network error" }])
  })

  test("approve_only submits approve_only.run without context sub-step and closes with approve_only toast", () => {
    const initial = createPlanApprovalState()
    const model = { providerID: "anthropic", id: "claude-sonnet-4-5" }

    const selected = transitionPlanApproval(initial, {
      type: "action.selected",
      action: "approve_only",
      sessionID: "ses_1",
      model,
    })

    expect(selected.state).toEqual({
      status: "submitting",
      attempt: 1,
      activeIndex: 0,
      step: "main",
      action: "approve_only",
      sessionID: "ses_1",
    })
    expect(selected.effects).toEqual([
      {
        type: "approve_only.run",
        attempt: 1,
        sessionID: "ses_1",
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        model,
      },
    ])

    const done = transitionPlanApproval(selected.state, {
      type: "approve_only.succeeded",
      attempt: 1,
    })

    expect(done.state).toEqual({ status: "closed", attempt: 1, activeIndex: 0 })
    expect(done.effects).toEqual([
      { type: "dialog.close" },
      { type: "toast.show", kind: "approve_only" },
    ])

    const notified = transitionPlanApproval(selected.state, {
      type: "approve_only.succeeded",
      attempt: 1,
      notifiedAgy: true,
    })

    expect(notified.state.status).toBe("closed")
    expect(notified.effects).toEqual([
      { type: "dialog.close" },
      { type: "toast.show", kind: "approve_only_notified_agy" },
    ])
  })

  test("same_session enters context sub-step defaulting to compact, supports keep_full and back, and preserves execution model", () => {
    const initial = createPlanApprovalState()
    const model = { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "high" }

    const subStep = transitionPlanApproval(initial, {
      type: "action.selected",
      action: "same_session",
      sessionID: "ses_1",
      model,
    })

    expect(subStep.state).toEqual({
      status: "idle",
      attempt: 0,
      activeIndex: 0,
      step: "same_session_context",
    })
    expect(subStep.effects).toEqual([])

    const compact = transitionPlanApproval(subStep.state, {
      type: "action.selected",
      action: "same_session_compact",
      sessionID: "ses_1",
      model,
      compactionModel: { providerID: "openai", id: "gpt-4.1-mini" },
    })

    expect(compact.effects).toEqual([
      {
        type: "same.run",
        attempt: 1,
        sessionID: "ses_1",
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        model,
        compactionModel: { providerID: "openai", id: "gpt-4.1-mini" },
        contextMode: "compact",
      },
    ])

    const compactDone = transitionPlanApproval(compact.state, {
      type: "same.succeeded",
      attempt: 1,
      compacted: true,
    })

    expect(compactDone.effects).toEqual([
      { type: "dialog.close" },
      { type: "toast.show", kind: "same_compacted" },
    ])

    const keepFull = transitionPlanApproval(subStep.state, {
      type: "action.selected",
      action: "same_session_keep_full",
      sessionID: "ses_1",
    })

    expect(keepFull.effects).toEqual([
      {
        type: "same.run",
        attempt: 1,
        sessionID: "ses_1",
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        contextMode: "keep_full",
      },
    ])

    const keepFullDone = transitionPlanApproval(keepFull.state, {
      type: "same.succeeded",
      attempt: 1,
      compacted: false,
    })

    expect(keepFullDone.effects).toEqual([
      { type: "dialog.close" },
      { type: "toast.show", kind: "same" },
    ])

    const back = transitionPlanApproval(subStep.state, {
      type: "action.selected",
      action: "back",
      sessionID: "ses_1",
    })

    expect(back.state).toEqual({
      status: "idle",
      attempt: 0,
      activeIndex: 1,
      step: "main",
    })
    expect(back.effects).toEqual([])

    const freshSubStep = transitionPlanApproval(createPlanApprovalState(), {
      type: "action.selected",
      action: "fresh_session",
      sessionID: "ses_1",
      model: { providerID: "openai", id: "gpt-5" },
    })

    expect(freshSubStep.state).toEqual({
      status: "idle",
      attempt: 0,
      activeIndex: 0,
      step: "fresh_session_origin",
    })
    expect(freshSubStep.effects).toEqual([])

    const freshDelete = transitionPlanApproval(freshSubStep.state, {
      type: "action.selected",
      action: "fresh_session_delete_previous",
      sessionID: "ses_1",
      model: { providerID: "openai", id: "gpt-5" },
    })

    expect(freshDelete.effects).toEqual([
      {
        type: "fresh.run",
        attempt: 1,
        sessionID: "ses_1",
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        model: { providerID: "openai", id: "gpt-5" },
        deletePrevious: true,
      },
    ])

    const freshKeep = transitionPlanApproval(freshSubStep.state, {
      type: "action.selected",
      action: "fresh_session_keep_previous",
      sessionID: "ses_1",
    })

    expect(freshKeep.effects).toEqual([
      {
        type: "fresh.run",
        attempt: 1,
        sessionID: "ses_1",
        timeoutMs: PLAN_APPROVAL_TIMEOUT_MS,
        deletePrevious: false,
      },
    ])

    const freshBack = transitionPlanApproval(freshSubStep.state, {
      type: "action.selected",
      action: "back",
      sessionID: "ses_1",
    })

    expect(freshBack.state).toEqual({
      status: "idle",
      attempt: 0,
      activeIndex: 0,
      step: "main",
    })
  })

  test("close action emits close.notify_agy and closes dialog without setting refine flag", () => {
    const initial = createPlanApprovalState()

    const closed = transitionPlanApproval(initial, {
      type: "action.selected",
      action: "close",
      sessionID: "ses_1",
    })

    expect(closed.state).toEqual({ status: "closed", attempt: 0, activeIndex: 0 })
    expect(closed.effects).toEqual([
      { type: "close.notify_agy", sessionID: "ses_1" },
      { type: "dialog.close" },
    ])
  })
})
