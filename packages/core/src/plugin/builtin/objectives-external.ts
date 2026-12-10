import { createHash } from "node:crypto"
import {
  formatTreeSummary,
  normalizePrimaryObjectiveView,
  type ObjectivesExternalAction,
  type ObjectivesExternalActionInput,
  type ObjectivesExternalActionOutput,
  type ObjectivesExternalGuideOutput,
  type ObjectivesExternalReportOutput,
  type ObjectivesExternalStatusInput,
  type ObjectivesExternalStatusOutput,
} from "@opencode/schema/objectives"
import {
  FINDING_EVIDENCE_TYPES,
  FINDING_STATUSES,
  OPTION_STATUSES,
  renderProjection,
  runComplianceAudit,
  type AffectedResources,
  type AuditDocLike,
  type DoDCriterion,
  type OptionStatus,
  type ProjectionDocLike,
} from "./objectives-model.js"
import {
  addFinding,
  addOption,
  addSecondaryObjective,
  addTertiaryObjective,
  getObjectives,
  hydrateSessionObjectives,
  presentPlan,
  PROTOCOLO_OBJETIVOS_INSTRUCTIONS,
  setDoDCriteria,
  setPrimaryObjective,
  syncSessionObjectivesMetadata,
  updateFinding,
  updateOption,
  updatePrimaryObjective,
  updateSecondaryObjective,
  updateTertiaryObjective,
  type DelegationAssessment,
  type PrimaryObjective,
} from "./hierarchical-objectives.js"

export const EXTERNAL_PROTOCOL_VERSION = "2.0"

export const ALLOWED_EXTERNAL_PLANNING_ACTIONS = [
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
] as const satisfies readonly ObjectivesExternalAction[]

export const BLOCKED_EXTERNAL_EXECUTION_ACTIONS = [
  "resume_plan",
  "approve_plan",
  "handoff_plan",
  "request_replan",
  "checkpoint",
  "import_tree",
] as const

interface SessionListEntry {
  readonly id?: string
  readonly title?: string
  readonly metadata?: Record<string, unknown>
}

export interface ExternalObjectivesSessionContext {
  readonly session?: {
    readonly get?: (input: { sessionID: string }) => Promise<SessionListEntry | undefined>
    readonly list?: () => Promise<unknown>
    readonly update?: (input: { sessionID: string; metadata: Record<string, unknown> }) => Promise<unknown>
  }
}

export function buildExternalProtocolGuide(): ObjectivesExternalGuideOutput {
  const guideMarkdown = [
    "# Protocolo de Objetivos (Objectives Protocol) — Live Authoritative Specification",
    "",
    "> **Source of Truth**: Generated live from OpenCode Core. External clients MUST follow this specification",
    "> instead of maintaining separate skills, prompts, or local documentation copies.",
    "",
    "## External Client Role & Control Boundary",
    "",
    "You are operating as an **external research & planning client** connected to OpenCode via MCP.",
    "",
    "1. **Read-Before-Write Contract**: You MUST read this guide (`objectives_get_protocol_guide` or resource `objectives://protocol/guide`) before creating or modifying any objective plan.",
    "2. **Draft Planning Phase (`approvedByUser: false`)**: Perform read-only investigation and construct a complete, grounded, evidence-backed plan inside an OpenCode session, then freeze it with `objectives_present_plan`. While `approvedByUser` is `false`, you CANNOT approve the plan, transition objectives to `exploring`/`resolved`/`discarded`/`cancelled`, or call `objectives_complete_primary`.",
    "3. **Mandatory Human Approval Gate**: Plan approval is strictly human-owned inside OpenCode (TUI or Web/Desktop). The user may approve and launch OpenCode's agent, OR choose **Approve without launching agent (external execution)** so you can update and close the approved plan via MCP while they monitor live progress and can take over inside OpenCode at any moment.",
    "4. **Approved Plan Updates, Closure & Agent Visibility (`approvedByUser: true`)**: Once approved by the user, you may transition SOs/TOs (`exploring`, `blocked`, `resolved`, `discarded`, `cancelled`) with concrete `validationProof`, update DoD `proofRef`, close the plan via `objectives_complete_primary` (all Done-means-Done and compliance audit gates remain enforced), and publish visible assistant messages in the session via `objectives_post_message` (rejected with `SESSION_BUSY` if OpenCode is actively streaming).",
    "5. **Inspection & Reporting**: Use `objectives_get_status` and `objectives_export_report` with the original `sessionID` (Fresh Session handoffs via `originSessionID` are followed automatically) to inspect every `validationProof`, `dodCriteria.proofRef`, finding, and audit result. To read the session transcript itself efficiently, use `objectives_get_conversation(sessionID, scope?, tools?, toolNames?, includeReasoning?, includeSystem?, limit?, offset?, order?, maxCharsPerMessage?, maxToolOutputChars?, maxTotalChars?, followHandoff?)`: `scope` is `'since_compaction'` (default, the post-compaction model context) or `'full'` (entire durable history); `tools` is `none|summary|bash|all` (default `summary`); `includeReasoning`/`includeSystem` default to `false`; pagination uses `limit` (default 40, max 200), `offset` (default 0) and `order` (`latest`|`oldest`, default `latest`, output always chronological); char budgets default to `maxCharsPerMessage: 4000`, `maxToolOutputChars: 1200`, `maxTotalChars: 24000`; `followHandoff` (default true) resolves Fresh Session handoffs via `originSessionID`. Clients running inside an OpenCode terminal (e.g. Antigravity) can read their own `sessionID` from the `OPENCODE_SESSION_ID` environment variable.",
    "",
    "## Recommended External Planning Workflow",
    "",
    "1. Read this guide (`objectives_get_protocol_guide`).",
    "2. **Select the target OpenCode session (mechanically gated; always offer existing sessions before defaulting to a new one)**:",
    "   Call `objectives_list_sessions(directory, filter?)` FIRST: it returns a directory-scoped `sessionSelectionToken` (valid 15 minutes) plus each session's `planEligibility` (`no_plan` | `previous_plan_resolved` | `unapproved_draft` | `active_approved_plan`), `hasActivePlan`, `canStartNewPlan`, and `isBusy` flags, and an `eligibleCount`. Present simple choices to the user:",
    "   - **Option A — Pick an active/recent existing session**: show the top recent sessions with their title and current plan state so the user can continue there with one choice.",
    "   - **Option B — Search / specify by session name**: use `objectives_list_sessions(directory, query: '<name>')` to resolve by title/`objectivesTitle` (if 1 eligible match → use it; if multiple → disambiguate; if 0 → offer creating a new session with that title).",
    "   - **Option C — Direct `sessionID`**: accept an explicit `ses_...` ID and validate its current state.",
    "   - **Option D — Create a new session**: call `objectives_create_session(directory, title, protocolHash, sessionSelectionToken)` when the user wants a fresh conversation. This is mechanically gated: without a valid `sessionSelectionToken` it fails with `SESSION_LIST_REQUIRED`, and when `eligibleCount > 0` it additionally requires `userConfirmedNewSession: true` plus non-placeholder `userDecisionEvidence` quoting the user's explicit choice (otherwise `USER_SESSION_CHOICE_REQUIRED`). Prefer reusing an eligible existing session; ask the user rather than guessing.",
    "   - **Option 'Create new plan' on an existing session**: check `planEligibility` and `hasActivePlan` first. If the session has `no_plan`, `previous_plan_resolved`, or `unapproved_draft` (and `isBusy: false`), call `objectives_set_primary` directly to start the new draft plan. If the session has an **unfinished active approved plan** (`active_approved_plan`), inform the user clearly and ask whether to: (1) add SOs to the active plan, (2) create a new session, or (3) explicitly replace the unfinished plan by calling `objectives_set_primary` with `replaceActivePlan: true` (ONLY after explicit user confirmation; never pass `replaceActivePlan: true` silently). Never mutate a session while `isBusy: true` (`SESSION_BUSY`).",
    "3. Initialize the Primary Objective (`objectives_set_primary`) with `title`, `definitionOfDone`, optional structured `dodCriteria`, `plannedSecondaryCount: N`, and the same `sessionSelectionToken` from your latest `objectives_list_sessions` (missing/stale token fails with `SESSION_LIST_REQUIRED`; status starts in `investigating`, `approvedByUser: false`; response includes `previousPlanState` and `previousPlanTitle`).",
    "4. Register initial Secondary Objectives **one by one** (`objectives_add_secondary`) with explicit `rationale`, `delegation: { mode: 'main' | 'subagent', justification }` (>= 10 non-placeholder chars), and optional `affectedResources`.",
    "5. Register concrete reconnaissance discoveries **one by one** (`objectives_add_finding`) using typed evidence (`" +
      FINDING_EVIDENCE_TYPES.join(" | ") +
      "`), literal `result`, and concrete `nextAction`. Finding statuses: `" +
      FINDING_STATUSES.join(" | ") +
      "`.",
    "6. If multiple architectural approaches exist, record them via `objectives_add_option` / `objectives_update_option` (statuses: `" +
      OPTION_STATUSES.join(" | ") +
      "`).",
    "7. Refine structured Definition of Done criteria via `objectives_update_dod` (`{ id, statement, verifiableBy, satisfiedBy }`).",
    "8. Run `objectives_audit` to check compliance, then call `objectives_present_plan` to freeze the plan in `presented_awaiting_confirmation` ready for the user in OpenCode.",
    "",
    "## Allowed vs. Blocked Actions via External MCP",
    "",
    `- **Allowed (Planning & Audit)**: ${ALLOWED_EXTERNAL_PLANNING_ACTIONS.map((a) => `\`${a}\``).join(", ")}`,
    `- **Blocked (OpenCode Execution-Only)**: ${BLOCKED_EXTERNAL_EXECUTION_ACTIONS.map((a) => `\`${a}\``).join(", ")}`,
    "",
    "---",
    "",
    "## Canonical OpenCode Protocol Rules (Verbatim from Core)",
    "",
    PROTOCOLO_OBJETIVOS_INSTRUCTIONS,
  ].join("\n")

  const protocolHash = createHash("sha256").update(guideMarkdown).digest("hex").slice(0, 16)

  return {
    protocolVersion: EXTERNAL_PROTOCOL_VERSION,
    protocolHash,
    title: "Protocolo de Objetivos (Objectives Protocol)",
    summary:
      "Authoritative live specification of OpenCode's Hierarchical Objectives Protocol for external planning clients and post-execution reviewers.",
    guideMarkdown,
    allowedPlanningActions: [...ALLOWED_EXTERNAL_PLANNING_ACTIONS],
    blockedExecutionActions: [...BLOCKED_EXTERNAL_EXECUTION_ACTIONS],
  }
}

export async function executeExternalPlanningAction(
  input: ObjectivesExternalActionInput,
  ctx?: ExternalObjectivesSessionContext,
): Promise<ObjectivesExternalActionOutput> {
  const sessionID = input.sessionID.trim()
  if (!sessionID) {
    return {
      ok: false,
      sessionID: input.sessionID,
      message: "sessionID is required.",
      error: "INVALID_SESSION_ID",
    }
  }

  const payload = input.payload ?? {}
  const resolved = await resolveObjectiveForSession(sessionID, input.followHandoff !== false, ctx)
  const targetSessionID = resolved.resolvedSessionID
  const existing = resolved.po ?? (await hydrateSessionObjectives(targetSessionID))

  if (input.action === "audit") {
    if (!existing) {
      return {
        ok: false,
        sessionID: targetSessionID,
        message: `No objective tree found for session ${targetSessionID}.`,
        error: "NOT_FOUND",
      }
    }
    const audit = runComplianceAudit(existing as unknown as AuditDocLike, targetSessionID)
    return {
      ok: true,
      sessionID: targetSessionID,
      status: existing.status,
      approvedByUser: existing.approvedByUser,
      message: audit.pass
        ? "Compliance audit passed with zero violations."
        : `Compliance audit found ${audit.violations.length} violation(s).`,
      tree: toPlainRecord(existing),
      audit: toPlainRecord(audit),
    }
  }

  const approved = Boolean(existing?.approvedByUser)
  const replaceActivePlan = payload.replaceActivePlan === true
  if (approved && input.action === "set_primary" && existing?.status !== "resolved" && !replaceActivePlan) {
    return {
      ok: false,
      sessionID: targetSessionID,
      status: existing?.status,
      approvedByUser: true,
      ...(existing?.title ? { previousPlanTitle: existing.title } : {}),
      message:
        `Session ${targetSessionID} already has an approved unfinished plan ("${existing?.title ?? "untitled"}", status: '${existing?.status}'). ` +
        "Update or complete the existing plan, create a new session, or — ONLY after explicit user confirmation — retry with replaceActivePlan: true to start a fresh draft plan.",
      error: "PLAN_ALREADY_APPROVED",
    }
  }
  if (approved && input.action === "present_plan") {
    return {
      ok: false,
      sessionID: targetSessionID,
      status: existing?.status,
      approvedByUser: true,
      message:
        `Session ${targetSessionID} is already approved by the user (status: '${existing?.status}'). ` +
        "Revoke approval inside OpenCode first if you need to present a revised draft plan.",
      error: "PLAN_ALREADY_APPROVED",
    }
  }

  const previousPlanState =
    input.action === "set_primary"
      ? !existing
        ? ("none" as const)
        : existing.status === "resolved"
          ? ("resolved" as const)
          : approved
            ? ("active_replaced" as const)
            : ("unapproved_draft" as const)
      : undefined
  const previousPlanTitle = input.action === "set_primary" ? existing?.title : undefined

  const result = runExternalAction(targetSessionID, input.action, payload, approved, existing)
  if (!result.ok) return result

  const updated = getObjectives(targetSessionID)
  if (updated) {
    await syncSessionObjectivesMetadata(targetSessionID, updated, ctx)
  }

  const audit = updated ? runComplianceAudit(updated as unknown as AuditDocLike, targetSessionID) : undefined
  return {
    ...result,
    status: updated?.status,
    approvedByUser: updated?.approvedByUser ?? false,
    ...(previousPlanState ? { previousPlanState } : {}),
    ...(previousPlanTitle ? { previousPlanTitle } : {}),
    tree: updated ? toPlainRecord(updated) : undefined,
    audit: audit ? toPlainRecord(audit) : undefined,
  }
}

export async function getExternalObjectivesStatus(
  input: ObjectivesExternalStatusInput,
  ctx?: ExternalObjectivesSessionContext,
): Promise<ObjectivesExternalStatusOutput> {
  const resolved = await resolveObjectiveForSession(input.sessionID, input.followHandoff !== false, ctx)
  if (!resolved.po) {
    return {
      found: false,
      requestedSessionID: input.sessionID,
      resolvedSessionID: resolved.resolvedSessionID,
      handedOffToSessionID: resolved.handedOffToSessionID,
      lineage: resolved.lineage,
      sessionTitle: resolved.sessionTitle,
      summary: `No objective tree found for session ${resolved.resolvedSessionID}.`,
    }
  }

  const audit = runComplianceAudit(resolved.po as unknown as AuditDocLike, resolved.resolvedSessionID)
  return {
    found: true,
    requestedSessionID: input.sessionID,
    resolvedSessionID: resolved.resolvedSessionID,
    handedOffToSessionID: resolved.handedOffToSessionID,
    lineage: resolved.lineage,
    sessionTitle: resolved.sessionTitle,
    status: resolved.po.status,
    approvedByUser: resolved.po.approvedByUser,
    tree: toPlainRecord(resolved.po),
    audit: toPlainRecord(audit),
    summary: formatTreeSummary(normalizePrimaryObjectiveView(resolved.po)),
  }
}

export async function exportExternalObjectivesReport(
  input: ObjectivesExternalStatusInput,
  ctx?: ExternalObjectivesSessionContext,
): Promise<ObjectivesExternalReportOutput> {
  const resolved = await resolveObjectiveForSession(input.sessionID, input.followHandoff !== false, ctx)
  if (!resolved.po) {
    return {
      found: false,
      requestedSessionID: input.sessionID,
      resolvedSessionID: resolved.resolvedSessionID,
      handedOffToSessionID: resolved.handedOffToSessionID,
      lineage: resolved.lineage,
      sessionTitle: resolved.sessionTitle,
      projectionMarkdown: `# Objectives Report\n\nNo objective tree found for session \`${resolved.resolvedSessionID}\`.`,
    }
  }

  const audit = runComplianceAudit(resolved.po as unknown as AuditDocLike, resolved.resolvedSessionID)
  const projectionMarkdown = renderProjection(resolved.po as unknown as ProjectionDocLike)
  return {
    found: true,
    requestedSessionID: input.sessionID,
    resolvedSessionID: resolved.resolvedSessionID,
    handedOffToSessionID: resolved.handedOffToSessionID,
    lineage: resolved.lineage,
    sessionTitle: resolved.sessionTitle,
    status: resolved.po.status,
    approvedByUser: resolved.po.approvedByUser,
    projectionMarkdown,
    tree: toPlainRecord(resolved.po),
    audit: toPlainRecord(audit),
  }
}

function runExternalAction(
  sessionID: string,
  action: Exclude<ObjectivesExternalAction, "audit">,
  payload: Record<string, unknown>,
  approved: boolean,
  existing?: PrimaryObjective,
): ObjectivesExternalActionOutput {
  switch (action) {
    case "set_primary": {
      const title = readNonEmptyString(payload.title)
      const definitionOfDone = readNonEmptyString(payload.definitionOfDone)
      if (!title || !definitionOfDone) {
        return {
          ok: false,
          sessionID,
          message: "'set_primary' requires non-empty 'title' and 'definitionOfDone'.",
          error: "INVALID_PAYLOAD",
        }
      }
      const plannedSecondaryCount = readPositiveInt(payload.plannedSecondaryCount)
      const topicKey = readNonEmptyString(payload.topicKey)
      const dod = readDoDCriteria(payload.dodCriteria ?? payload.dod)
      const delegation = readDelegation(payload.delegation)
      const reset = existing?.status === "resolved" || payload.replaceActivePlan === true
      const po = setPrimaryObjective(sessionID, title, definitionOfDone, undefined, {
        ...(topicKey ? { topicKey } : {}),
        ...(dod ? { dod } : {}),
        ...(plannedSecondaryCount !== undefined ? { plannedSecondaryCount } : {}),
        ...(delegation ? { delegation } : {}),
        ...(reset ? { reset: true } : {}),
        // External clients can NEVER auto-approve or bypass OpenCode's approval gate.
        approvedByUser: false,
        unattended: false,
      })
      return {
        ok: true,
        sessionID,
        message: `Primary Objective initialized in 'investigating' status: "${po.title}". Register planned secondaries one by one via add_secondary, then call present_plan.`,
      }
    }

    case "update_primary": {
      if (payload.status !== undefined) {
        return {
          ok: false,
          sessionID,
          message:
            "External clients cannot directly change Primary Objective status. Use 'present_plan' to freeze for user approval; OpenCode owns execution transitions.",
          error: "EXECUTION_TRANSITION_BLOCKED",
        }
      }
      const title = readNonEmptyString(payload.title)
      const definitionOfDone = readNonEmptyString(payload.definitionOfDone)
      const dod = readDoDCriteria(payload.dodCriteria ?? payload.dod)
      const updated = updatePrimaryObjective(sessionID, {
        ...(title ? { title } : {}),
        ...(definitionOfDone ? { definitionOfDone } : {}),
        ...(dod ? { dod } : {}),
      })
      if (!updated.success) {
        return {
          ok: false,
          sessionID,
          message: updated.error ?? "Failed to update Primary Objective.",
          error: "UPDATE_PRIMARY_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: "Primary Objective updated.",
      }
    }

    case "add_secondary": {
      const title = readNonEmptyString(payload.title)
      const rationale = readNonEmptyString(payload.rationale)
      if (!title || !rationale) {
        return {
          ok: false,
          sessionID,
          message: "'add_secondary' requires non-empty 'title' and 'rationale'.",
          error: "INVALID_PAYLOAD",
        }
      }
      const explicitId = readNonEmptyString(payload.id)
      const delegation = readDelegation(payload.delegation)
      const affectedResources = readAffectedResources(payload.affectedResources)
      const so = addSecondaryObjective(sessionID, title, rationale, explicitId, {
        ...(delegation ? { delegation } : {}),
        ...(affectedResources ? { affectedResources } : {}),
      })
      return {
        ok: true,
        sessionID,
        message: `Secondary Objective ${so.id} added in 'pending' status: "${so.title}".`,
      }
    }

    case "update_secondary": {
      const id = readNonEmptyString(payload.id)
      if (!id) {
        return {
          ok: false,
          sessionID,
          message: "'update_secondary' requires 'id' (e.g. 'SO-1').",
          error: "INVALID_PAYLOAD",
        }
      }
      const requestedStatus = readObjectiveStatus(payload.status)
      if (payload.status !== undefined && !requestedStatus) {
        return {
          ok: false,
          sessionID,
          message: `Invalid status '${String(payload.status)}' for ${id}. Expected one of: pending, exploring, blocked, resolved, discarded, cancelled.`,
          error: "INVALID_PAYLOAD",
        }
      }
      if (requestedStatus && requestedStatus !== "pending" && !approved) {
        return {
          ok: false,
          sessionID,
          message: `Cannot transition ${id} to '${requestedStatus}' while the plan is not approved by the user (approvedByUser: false). Present the plan via 'present_plan' and wait for user approval in OpenCode.`,
          error: "EXECUTION_TRANSITION_BLOCKED",
        }
      }
      const title = readNonEmptyString(payload.title)
      const rationale = readNonEmptyString(payload.rationale)
      const delegation = readDelegation(payload.delegation)
      const affectedResources = readAffectedResources(payload.affectedResources)
      const blocker = readNonEmptyString(payload.blocker)
      const validationProof = readNonEmptyString(payload.validationProof)
      const updated = updateSecondaryObjective(sessionID, id, {
        ...(requestedStatus ? { status: requestedStatus } : {}),
        ...(title ? { title } : {}),
        ...(rationale ? { rationale } : {}),
        ...(delegation ? { delegation } : {}),
        ...(affectedResources ? { affectedResources } : {}),
        ...(blocker ? { blocker } : {}),
        ...(validationProof ? { validationProof } : {}),
      })
      if (!updated.success) {
        return {
          ok: false,
          sessionID,
          message: updated.error ?? `Failed to update ${id}.`,
          error: "UPDATE_SECONDARY_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Secondary Objective ${id} updated${requestedStatus ? ` (status: '${requestedStatus}')` : ""}.`,
      }
    }

    case "add_tertiary": {
      const parentId = readNonEmptyString(payload.id ?? payload.parentId)
      const title = readNonEmptyString(payload.title)
      const rationale = readNonEmptyString(payload.rationale)
      if (!parentId || !title || !rationale) {
        return {
          ok: false,
          sessionID,
          message: "'add_tertiary' requires 'id' (parent SO id, e.g. 'SO-1'), 'title', and 'rationale'.",
          error: "INVALID_PAYLOAD",
        }
      }
      const explicitId = readNonEmptyString(payload.tertiaryId)
      const delegation = readDelegation(payload.delegation)
      const added = addTertiaryObjective(sessionID, parentId, title, rationale, explicitId, {
        ...(delegation ? { delegation } : {}),
      })
      if (!added.success) {
        return {
          ok: false,
          sessionID,
          message: added.error ?? `Failed to add tertiary objective under ${parentId}.`,
          error: "ADD_TERTIARY_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Tertiary Objective ${added.objective?.id ?? ""} added under ${parentId}.`,
      }
    }

    case "update_tertiary": {
      const id = readNonEmptyString(payload.id)
      if (!id) {
        return {
          ok: false,
          sessionID,
          message: "'update_tertiary' requires 'id' (e.g. 'SO-1-T1').",
          error: "INVALID_PAYLOAD",
        }
      }
      const requestedStatus = readObjectiveStatus(payload.status)
      if (payload.status !== undefined && !requestedStatus) {
        return {
          ok: false,
          sessionID,
          message: `Invalid status '${String(payload.status)}' for ${id}. Expected one of: pending, exploring, blocked, resolved, discarded, cancelled.`,
          error: "INVALID_PAYLOAD",
        }
      }
      if (requestedStatus && requestedStatus !== "pending" && !approved) {
        return {
          ok: false,
          sessionID,
          message: `Cannot transition ${id} to '${requestedStatus}' while the plan is not approved by the user (approvedByUser: false). Present the plan via 'present_plan' and wait for user approval in OpenCode.`,
          error: "EXECUTION_TRANSITION_BLOCKED",
        }
      }
      const title = readNonEmptyString(payload.title)
      const rationale = readNonEmptyString(payload.rationale)
      const delegation = readDelegation(payload.delegation)
      const blocker = readNonEmptyString(payload.blocker)
      const validationProof = readNonEmptyString(payload.validationProof)
      const updated = updateTertiaryObjective(sessionID, id, {
        ...(requestedStatus ? { status: requestedStatus } : {}),
        ...(title ? { title } : {}),
        ...(rationale ? { rationale } : {}),
        ...(delegation ? { delegation } : {}),
        ...(blocker ? { blocker } : {}),
        ...(validationProof ? { validationProof } : {}),
      })
      if (!updated.success) {
        return {
          ok: false,
          sessionID,
          message: updated.error ?? `Failed to update ${id}.`,
          error: "UPDATE_TERTIARY_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Tertiary Objective ${id} updated${requestedStatus ? ` (status: '${requestedStatus}')` : ""}.`,
      }
    }

    case "add_finding": {
      const added = addFinding(sessionID, {
        soRef: readNonEmptyString(payload.soRef),
        title: readNonEmptyString(payload.title),
        evidence: payload.evidence,
        result: readNonEmptyString(payload.result),
        nextAction: readNonEmptyString(payload.nextAction),
        delegation: readDelegation(payload.delegation),
        seeAlso: readStringArray(payload.seeAlso),
        supersedes: readStringArray(payload.supersedes),
      })
      if (!added.success) {
        return {
          ok: false,
          sessionID,
          message: added.error ?? "Failed to add finding.",
          error: "ADD_FINDING_FAILED",
        }
      }
      const warningSuffix = added.warning ? ` (${added.warning})` : ""
      return {
        ok: true,
        sessionID,
        message: `Finding ${added.finding?.id ?? ""} registered.${warningSuffix}`,
      }
    }

    case "update_finding": {
      const findingId = readNonEmptyString(payload.findingId ?? payload.id)
      if (!findingId) {
        return {
          ok: false,
          sessionID,
          message: "'update_finding' requires 'findingId' (e.g. 'F-001').",
          error: "INVALID_PAYLOAD",
        }
      }
      const updated = updateFinding(sessionID, findingId, {
        title: readNonEmptyString(payload.title),
        result: readNonEmptyString(payload.result),
        nextAction: readNonEmptyString(payload.nextAction),
        delegation: readDelegation(payload.delegation),
        evidence: payload.evidence,
        seeAlso: readStringArray(payload.seeAlso),
        supersedes: readStringArray(payload.supersedes),
        status: readFindingStatus(payload.status),
      })
      if (!updated.success) {
        return {
          ok: false,
          sessionID,
          message: updated.error ?? `Failed to update finding ${findingId}.`,
          error: "UPDATE_FINDING_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Finding ${findingId} updated.`,
      }
    }

    case "add_option": {
      const statement = readNonEmptyString(payload.statement)
      if (!statement) {
        return {
          ok: false,
          sessionID,
          message: "'add_option' requires non-empty 'statement'.",
          error: "INVALID_PAYLOAD",
        }
      }
      const status = readOptionStatus(payload.status)
      const result = readNonEmptyString(payload.result)
      const added = addOption(sessionID, statement, status, result)
      if (!added.success) {
        return {
          ok: false,
          sessionID,
          message: added.error ?? "Failed to add option.",
          error: "ADD_OPTION_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Option ${added.option?.id ?? ""} added.`,
      }
    }

    case "update_option": {
      const optionId = readNonEmptyString(payload.optionId ?? payload.id)
      if (!optionId) {
        return {
          ok: false,
          sessionID,
          message: "'update_option' requires 'optionId' (e.g. 'OPT-1').",
          error: "INVALID_PAYLOAD",
        }
      }
      const updated = updateOption(sessionID, optionId, {
        status: readOptionStatus(payload.status),
        result: readNonEmptyString(payload.result),
        reason: readNonEmptyString(payload.reason),
        proofRef: readNonEmptyString(payload.proofRef),
      })
      if (!updated.success) {
        return {
          ok: false,
          sessionID,
          message: updated.error ?? `Failed to update option ${optionId}.`,
          error: "UPDATE_OPTION_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Option ${optionId} updated.`,
      }
    }

    case "update_dod": {
      const rawCriteria = payload.dodCriteria ?? payload.criteria ?? payload.dod
      if (!Array.isArray(rawCriteria) || rawCriteria.length === 0) {
        return {
          ok: false,
          sessionID,
          message: "'update_dod' requires a non-empty 'dodCriteria' array.",
          error: "INVALID_PAYLOAD",
        }
      }
      const criteria = rawCriteria
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          id: readNonEmptyString(item.id),
          statement: readNonEmptyString(item.statement),
          verifiableBy: readNonEmptyString(item.verifiableBy),
          satisfiedBy: readStringArray(item.satisfiedBy),
          proofRef: readNonEmptyString(item.proofRef),
        }))
      const updated = setDoDCriteria(sessionID, criteria)
      if (!updated.success) {
        return {
          ok: false,
          sessionID,
          message: updated.error ?? "Failed to update DoD criteria.",
          error: "UPDATE_DOD_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Updated ${updated.dod?.length ?? criteria.length} Definition of Done criterion(s).`,
      }
    }

    case "present_plan": {
      const reason =
        readNonEmptyString(payload.reason) ?? "Plan authored via external MCP client — ready for user approval in OpenCode"
      const presented = presentPlan(sessionID, reason, { unattended: false })
      if (!presented.success) {
        return {
          ok: false,
          sessionID,
          message: presented.error ?? "Failed to present plan.",
          error: "PRESENT_PLAN_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message:
          `Plan frozen in 'presented_awaiting_confirmation' for session ${sessionID}. ` +
          "Open this session in OpenCode (TUI or Web/Desktop) to review, approve (with or without launching OpenCode's agent), and proceed.",
      }
    }

    case "complete_primary": {
      if (!approved) {
        return {
          ok: false,
          sessionID,
          message:
            "Cannot complete Primary Objective before explicit user approval in OpenCode (approvedByUser: false). Present the plan via 'present_plan' and await user confirmation.",
          error: "PLAN_APPROVAL_REQUIRED",
        }
      }
      const validationProof = readNonEmptyString(payload.validationProof)
      const rawDodCriteria = payload.dodCriteria ?? payload.criteria ?? payload.dod
      const rawDodProofs =
        payload.dodProofs && typeof payload.dodProofs === "object" && !Array.isArray(payload.dodProofs)
          ? (payload.dodProofs as Record<string, unknown>)
          : payload.proofs && typeof payload.proofs === "object" && !Array.isArray(payload.proofs)
            ? (payload.proofs as Record<string, unknown>)
            : undefined

      if (Array.isArray(rawDodCriteria) && rawDodCriteria.length > 0) {
        const criteria = rawDodCriteria
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => ({
            id: readNonEmptyString(item.id),
            statement: readNonEmptyString(item.statement),
            verifiableBy: readNonEmptyString(item.verifiableBy),
            satisfiedBy: readStringArray(item.satisfiedBy),
            proofRef: readNonEmptyString(item.proofRef) ?? validationProof,
          }))
        const dodRes = setDoDCriteria(sessionID, criteria)
        if (!dodRes.success) {
          return {
            ok: false,
            sessionID,
            message: dodRes.error ?? "Failed to update DoD criteria before closing Primary Objective.",
            error: "COMPLETE_PRIMARY_FAILED",
          }
        }
      } else if (rawDodProofs) {
        const criteria = Object.entries(rawDodProofs)
          .map(([id, proof]) => ({ id: id.trim(), proofRef: readNonEmptyString(proof) }))
          .filter((item) => item.id.length > 0 && Boolean(item.proofRef))
        if (criteria.length > 0) {
          const dodRes = setDoDCriteria(sessionID, criteria)
          if (!dodRes.success) {
            return {
              ok: false,
              sessionID,
              message: dodRes.error ?? "Failed to apply DoD proofs before closing Primary Objective.",
              error: "COMPLETE_PRIMARY_FAILED",
            }
          }
        }
      }

      const currentPo = getObjectives(sessionID)
      if (currentPo?.dod && currentPo.dod.length > 0) {
        const inferred = currentPo.dod
          .filter((crit) => !crit.proofRef?.trim())
          .map((crit) => {
            const matchingProofs = currentPo.secondaries
              .filter(
                (s) =>
                  Array.isArray(crit.satisfiedBy) &&
                  crit.satisfiedBy.includes(s.id) &&
                  s.status === "resolved" &&
                  s.validationProof?.trim(),
              )
              .map((s) => `${s.id}: ${s.validationProof!.trim()}`)
            return matchingProofs.length > 0 ? { id: crit.id, proofRef: matchingProofs.join("; ") } : undefined
          })
          .filter((item): item is { id: string; proofRef: string } => Boolean(item))
        if (inferred.length > 0) {
          setDoDCriteria(sessionID, inferred)
        }
      }

      const title = readNonEmptyString(payload.title)
      const definitionOfDone = readNonEmptyString(payload.definitionOfDone)
      const completed = updatePrimaryObjective(sessionID, {
        status: "resolved",
        ...(title ? { title } : {}),
        ...(definitionOfDone ? { definitionOfDone } : {}),
        ...(validationProof ? { validationProof } : {}),
      })
      if (!completed.success) {
        return {
          ok: false,
          sessionID,
          message: completed.error ?? "Failed to complete Primary Objective.",
          error: "COMPLETE_PRIMARY_FAILED",
        }
      }
      return {
        ok: true,
        sessionID,
        message: `Primary Objective resolved and closed for session ${sessionID}.`,
      }
    }
  }
}

async function resolveObjectiveForSession(
  requestedSessionID: string,
  followHandoff: boolean,
  ctx?: ExternalObjectivesSessionContext,
): Promise<{
  resolvedSessionID: string
  handedOffToSessionID?: string
  lineage: string[]
  sessionTitle?: string
  po?: PrimaryObjective
}> {
  const lineage = [requestedSessionID]
  let resolvedSessionID = requestedSessionID
  let sessionTitle: string | undefined

  const listed = typeof ctx?.session?.list === "function" ? await ctx.session.list().catch(() => undefined) : undefined
  const sessions = extractSessionEntries(listed)
  const byId = new Map<string, SessionListEntry>()
  for (const s of sessions) {
    if (s.id) byId.set(s.id, s)
  }

  if (followHandoff && sessions.length > 0) {
    const visited = new Set<string>([requestedSessionID])
    let cursor = requestedSessionID
    while (true) {
      const child = sessions.find((s) => {
        if (!s.id || visited.has(s.id)) return false
        const obj = s.metadata?.objectives
        if (!obj || typeof obj !== "object") return false
        return (obj as Record<string, unknown>).originSessionID === cursor
      })
      if (!child?.id) break
      visited.add(child.id)
      lineage.push(child.id)
      cursor = child.id
      resolvedSessionID = child.id
    }
  }

  const matchedSession =
    byId.get(resolvedSessionID) ??
    (typeof ctx?.session?.get === "function"
      ? await ctx.session.get({ sessionID: resolvedSessionID }).catch(() => undefined)
      : undefined)
  sessionTitle = matchedSession?.title

  const hydrated = await hydrateSessionObjectives(resolvedSessionID)
  const po =
    hydrated ??
    (matchedSession?.metadata?.objectives && typeof matchedSession.metadata.objectives === "object"
      ? (matchedSession.metadata.objectives as PrimaryObjective)
      : undefined)

  return {
    resolvedSessionID,
    handedOffToSessionID: resolvedSessionID !== requestedSessionID ? resolvedSessionID : undefined,
    lineage,
    sessionTitle,
    po,
  }
}

function extractSessionEntries(raw: unknown): SessionListEntry[] {
  if (Array.isArray(raw)) return raw as SessionListEntry[]
  if (raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).data)) {
    return (raw as { data: SessionListEntry[] }).data
  }
  return []
}

function toPlainRecord(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined
  return value
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
  return items.length > 0 ? items : undefined
}

function readDelegation(value: unknown): DelegationAssessment | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  if (record.mode !== "main" && record.mode !== "subagent") return undefined
  const justification = readNonEmptyString(record.justification)
  if (!justification) return undefined
  return { mode: record.mode, justification }
}

function readAffectedResources(value: unknown): AffectedResources | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  return {
    files: readStringArray(record.files) ?? [],
    envs: readStringArray(record.envs) ?? [],
    services: readStringArray(record.services) ?? [],
    dbSchemas: readStringArray(record.dbSchemas) ?? [],
  }
}

function readDoDCriteria(value: unknown): DoDCriterion[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: DoDCriterion[] = []
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== "object") continue
    const record = entry as Record<string, unknown>
    const statement = readNonEmptyString(record.statement)
    if (!statement) continue
    items.push({
      id: readNonEmptyString(record.id) ?? `D${index + 1}`,
      statement,
      verifiableBy: readNonEmptyString(record.verifiableBy) ?? "Targeted test or command output",
      satisfiedBy: readStringArray(record.satisfiedBy) ?? [],
    })
  }
  return items.length > 0 ? items : undefined
}

function readObjectiveStatus(
  value: unknown,
): "pending" | "exploring" | "blocked" | "resolved" | "discarded" | "cancelled" | undefined {
  if (
    value === "pending" ||
    value === "exploring" ||
    value === "blocked" ||
    value === "resolved" ||
    value === "discarded" ||
    value === "cancelled"
  ) {
    return value
  }
  return undefined
}

function readFindingStatus(value: unknown): "open" | "closed" | "deferred" | "out_of_scope" | undefined {
  if (value === "open" || value === "closed" || value === "deferred" || value === "out_of_scope") return value
  return undefined
}

function readOptionStatus(value: unknown): OptionStatus | undefined {
  if (
    value === "PENDING" ||
    value === "EXPLORING" ||
    value === "DISCARDED" ||
    value === "SUCCESSFUL" ||
    value === "CANCELLED"
  ) {
    return value
  }
  return undefined
}
