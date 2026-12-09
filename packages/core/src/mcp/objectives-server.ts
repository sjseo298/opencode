import type {
  CallToolResult,
  ReadResourceResult,
  Resource,
  Tool,
} from "@modelcontextprotocol/server"
import type {
  ObjectivesExternalAction,
  ObjectivesExternalActionInput,
  ObjectivesExternalActionOutput,
  ObjectivesExternalGuideOutput,
  ObjectivesExternalReportOutput,
  ObjectivesExternalStatusInput,
  ObjectivesExternalStatusOutput,
} from "@opencode/schema/objectives"

export const OBJECTIVES_PROTOCOL_RESOURCE_URI = "objectives://protocol/guide"
export const OPENCODE_INSTRUCTIONS_RESOURCE_URI = "opencode://instructions"
export const OPENCODE_SKILL_RESOURCE_PREFIX = "opencode://skills/"

const SELF_MCP_NAMES = new Set(["opencode-objectives", "opencode_objectives"])

export type ObjectivesMcpSessionPlanEligibility =
  | "no_plan"
  | "previous_plan_resolved"
  | "unapproved_draft"
  | "active_approved_plan"

export type ObjectivesMcpSessionFilter = "all" | "eligible" | "active" | "no_plan" | "resolved"

export interface ObjectivesMcpSessionSummary {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly updatedAt?: number
  readonly objectivesStatus?: string
  readonly objectivesTitle?: string
  readonly approvedByUser?: boolean
  readonly originSessionID?: string
  readonly isBusy?: boolean
  readonly hasActivePlan?: boolean
  readonly canStartNewPlan?: boolean
  readonly planEligibility?: ObjectivesMcpSessionPlanEligibility
}

export interface ObjectivesMcpSkillSummary {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly source?: string
}

export interface ObjectivesMcpInstructionEntry {
  readonly path: string
  readonly content: string
}

export interface ObjectivesMcpDownstreamServer {
  readonly name: string
  readonly status: string
  readonly error?: string
  readonly toolCount?: number
  readonly resourceCount?: number
}

export interface ObjectivesMcpDownstreamTool {
  readonly server: string
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
}

export interface ObjectivesMcpDownstreamResource {
  readonly server: string
  readonly uri: string
  readonly name?: string
  readonly description?: string
  readonly mimeType?: string
}

export interface ObjectivesMcpPostMessageInput {
  readonly sessionID: string
  readonly text: string
  readonly agent?: string
  readonly model?: {
    readonly providerID: string
    readonly id: string
    readonly variant?: string
  }
  readonly followHandoff?: boolean
}

export interface ObjectivesMcpPostMessageOutput {
  readonly ok: boolean
  readonly sessionID: string
  readonly messageID?: string
  readonly agent?: string
  readonly model?: {
    readonly providerID: string
    readonly id: string
    readonly variant?: string
  }
  readonly message: string
  readonly error?: string
}

export interface ObjectivesMcpAdapter {
  readonly defaultDirectory?: string
  readonly getGuide: (directory: string) => Promise<ObjectivesExternalGuideOutput>
  readonly listSessions: (directory: string, limit?: number) => Promise<readonly ObjectivesMcpSessionSummary[]>
  readonly createSession: (directory: string, title?: string) => Promise<ObjectivesMcpSessionSummary>
  readonly applyPlanningAction: (
    directory: string,
    input: ObjectivesExternalActionInput,
  ) => Promise<ObjectivesExternalActionOutput>
  readonly getStatus: (
    directory: string,
    input: ObjectivesExternalStatusInput,
  ) => Promise<ObjectivesExternalStatusOutput>
  readonly exportReport: (
    directory: string,
    input: ObjectivesExternalStatusInput,
  ) => Promise<ObjectivesExternalReportOutput>
  readonly postMessage?: (
    directory: string,
    input: ObjectivesMcpPostMessageInput,
  ) => Promise<ObjectivesMcpPostMessageOutput>
  // Optional gateway proxy capabilities (Skills, Instructions, and Downstream MCPs)
  readonly listSkills?: (directory: string) => Promise<readonly ObjectivesMcpSkillSummary[]>
  readonly readSkill?: (
    directory: string,
    skillID: string,
    file?: string,
  ) => Promise<{ readonly skillID: string; readonly file: string; readonly content: string }>
  readonly listInstructions?: (directory: string) => Promise<readonly ObjectivesMcpInstructionEntry[]>
  readonly listMcpServers?: (directory: string) => Promise<readonly ObjectivesMcpDownstreamServer[]>
  readonly listMcpTools?: (directory: string) => Promise<readonly ObjectivesMcpDownstreamTool[]>
  readonly callMcpTool?: (
    directory: string,
    input: { readonly server: string; readonly name: string; readonly args?: Record<string, unknown> },
  ) => Promise<unknown>
  readonly listMcpResources?: (directory: string) => Promise<readonly ObjectivesMcpDownstreamResource[]>
  readonly readMcpResource?: (
    directory: string,
    input: { readonly server: string; readonly uri: string },
  ) => Promise<unknown>
}

export interface ObjectivesMcpOptions {
  /**
   * When true (default for stdio), reading the guide once on this Server instance unlocks writes
   * for the lifetime of the connection without needing to pass `protocolHash` on every write.
   * Passing the current `protocolHash` ALWAYS satisfies the read-before-write gate (for stateless HTTP).
   */
  readonly statefulReadGate?: boolean
  /**
   * When true, transparently re-exposes all downstream MCP tools discovered by OpenCode directly
   * in `tools/list` as `mcp_<server>__<tool>` and proxies `tools/call` through OpenCode.
   * On-demand proxy meta-tools (`opencode_mcp_*`) remain available in both modes.
   */
  readonly exposeMcpTools?: boolean
  /** Optional shared per-client read-gate acknowledgement store (for stdio-to-HTTP bridges). */
  readonly clientId?: string
  readonly acknowledgedClients?: Map<string, string>
}

const MCP_INSTRUCTIONS = [
  "OpenCode Objectives Protocol & Gateway MCP Server.",
  "1. OBJECTIVES PROTOCOL: ALWAYS call `objectives_get_protocol_guide` (or read `objectives://protocol/guide`) FIRST before creating or modifying any objective plan. Pass the returned `protocolHash` on planning/execution write tools.",
  "2. SESSION SELECTION & EXTERNAL BOUNDARY: Before creating a new session, call `objectives_list_sessions(directory, query?, filter?)` to inspect existing sessions (`planEligibility`, `hasActivePlan`, `canStartNewPlan`, `isBusy`) and let the user pick an existing session (by list, by name via `query`, or by `sessionID`), create a new session, or start a new plan on an existing session (checking whether an active unfinished plan exists first; only pass `replaceActivePlan: true` on `objectives_set_primary` after explicit user confirmation). Build and freeze draft plans (`objectives_set_primary` -> `objectives_add_secondary` -> `objectives_add_finding` -> `objectives_present_plan`). Human approval inside OpenCode is mandatory; once approved by the user (e.g. via 'Approve without launching agent'), you may update SO/TO progress (`exploring`/`blocked`/`resolved`/`discarded`/`cancelled` with `validationProof`), attach DoD `proofRef`, close the plan via `objectives_complete_primary`, and publish visible assistant updates in the session via `objectives_post_message`.",
  "3. SKILLS PROXY (ON-DEMAND): Call `opencode_skills_list(query?)` to discover skills by name/short description without loading full bodies, then `opencode_skill_read(skillID, file?)` only when needed.",
  "4. INSTRUCTIONS PROXY: Call `opencode_instructions_list()` to inspect discovered project/global instructions (pass `includeContent: true` or read `opencode://instructions` to load full text).",
  "5. DOWNSTREAM MCP PROXY: OpenCode proxies all MCP servers it has connected (keeping credentials and control inside OpenCode). Use `opencode_mcp_list_servers`, `opencode_mcp_list_tools(server?, query?, includeSchema?)`, `opencode_mcp_call_tool(server, tool, arguments?)`, `opencode_mcp_list_resources`, and `opencode_mcp_read_resource`.",
].join("\n")

const PROTOCOL_RESOURCES: readonly Resource[] = [
  {
    uri: OBJECTIVES_PROTOCOL_RESOURCE_URI,
    name: "Protocolo de Objetivos — Live Specification",
    description:
      "Authoritative, live specification of OpenCode's Objectives Protocol (concepts, rules, states, schemas, and external planning workflow).",
    mimeType: "text/markdown",
  },
  {
    uri: OPENCODE_INSTRUCTIONS_RESOURCE_URI,
    name: "OpenCode Discovered Instructions",
    description: "Live project and global instructions discovered by OpenCode for the active directory.",
    mimeType: "text/markdown",
  },
]

const PROTOCOL_RESOURCE_TEMPLATES = [
  {
    uriTemplate: `${OPENCODE_SKILL_RESOURCE_PREFIX}{skillID}`,
    name: "OpenCode Skill (SKILL.md)",
    description: "On-demand SKILL.md content for a skill discovered by OpenCode.",
    mimeType: "text/markdown",
  },
]

const WRITE_TOOL_TO_ACTION: Readonly<Record<string, Exclude<ObjectivesExternalAction, "audit">>> = {
  objectives_set_primary: "set_primary",
  objectives_update_primary: "update_primary",
  objectives_add_secondary: "add_secondary",
  objectives_update_secondary: "update_secondary",
  objectives_add_tertiary: "add_tertiary",
  objectives_update_tertiary: "update_tertiary",
  objectives_add_finding: "add_finding",
  objectives_update_finding: "update_finding",
  objectives_add_option: "add_option",
  objectives_update_option: "update_option",
  objectives_update_dod: "update_dod",
  objectives_present_plan: "present_plan",
  objectives_complete_primary: "complete_primary",
}

const DELEGATION_SCHEMA = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["main", "subagent"] },
    justification: { type: "string", description: "Concrete justification (>= 10 non-placeholder chars)." },
  },
  required: ["mode", "justification"],
}

const DOD_CRITERION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "Criterion ID (e.g. D1, D2)." },
    statement: { type: "string", description: "Concrete verifiable requirement." },
    verifiableBy: { type: "string", description: "Specific command, test, or check that proves this criterion." },
    satisfiedBy: {
      type: "array",
      items: { type: "string" },
      description: "Secondary Objective IDs (e.g. ['SO-1']) that discharge this criterion.",
    },
    proofRef: {
      type: "string",
      description: "Observed verification proof reference (command output, test result, finding ID) required before closing.",
    },
  },
  required: ["statement"],
}

const AFFECTED_RESOURCES_SCHEMA = {
  type: "object",
  properties: {
    files: { type: "array", items: { type: "string" } },
    services: { type: "array", items: { type: "string" } },
    envs: { type: "array", items: { type: "string" } },
    dbSchemas: { type: "array", items: { type: "string" } },
  },
}

const DIRECTORY_PROP = {
  type: "string",
  description: "Absolute project directory path for OpenCode Location scoping (defaults to server/CLI working directory).",
}

const PROTOCOL_HASH_PROP = {
  type: "string",
  description:
    "The `protocolHash` returned by `objectives_get_protocol_guide` (required on stateless HTTP to prove the live specification was read).",
}

const PROTOCOL_TOOLS: readonly Tool[] = [
  {
    name: "objectives_get_protocol_guide",
    description:
      "READ THIS FIRST. Returns the live, authoritative specification of OpenCode's Objectives Protocol (concepts, rules, states, schemas, and protocolHash required for planning writes).",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "objectives_list_sessions",
    description:
      "List OpenCode sessions for a project directory along with their current Objectives Protocol status, title, busy state, plan eligibility, and handoff lineage. Supports searching by name/ID (`query`) and filtering by state (`filter`).",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        query: {
          type: "string",
          description: "Optional case-insensitive search query matching session title, objectivesTitle, or session ID.",
        },
        filter: {
          type: "string",
          enum: ["all", "eligible", "active", "no_plan", "resolved"],
          description:
            "Optional session filter (default: 'all'). 'eligible' returns idle sessions ready for a new plan or draft; 'active' returns sessions with an unfinished plan; 'no_plan' returns sessions without a plan; 'resolved' returns sessions whose last plan is resolved.",
        },
        limit: { type: "number", description: "Maximum number of matching sessions to return (default: 20)." },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "objectives_create_session",
    description:
      "Create a new OpenCode session in the target project directory so you can populate it with an Objectives Protocol plan.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        title: { type: "string", description: "Optional human-readable title for the new session." },
      },
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_set_primary",
    description:
      "Initialize the Primary Objective (PO) in 'investigating' status (approvedByUser: false) on a new or existing OpenCode session. Blocks overwriting an approved unfinished plan by default (PLAN_ALREADY_APPROVED) unless replaceActivePlan: true is passed after explicit user confirmation. Requires reading the protocol guide first.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string", description: "Target OpenCode session ID." },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        title: { type: "string", description: "Primary Objective title." },
        definitionOfDone: { type: "string", description: "Verifiable end-to-end Definition of Done." },
        plannedSecondaryCount: {
          type: "number",
          description: "Declared count of initial Secondary Objectives you will register one by one before present_plan.",
        },
        dodCriteria: { type: "array", items: DOD_CRITERION_SCHEMA },
        topicKey: { type: "string", description: "Optional stable topic key for cross-session persistence." },
        delegation: DELEGATION_SCHEMA,
        replaceActivePlan: {
          type: "boolean",
          description:
            "Optional (default: false). Set to true ONLY after explicit user confirmation to replace an approved unfinished plan in this session with a fresh draft plan.",
        },
      },
      required: ["sessionID", "title", "definitionOfDone"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_update_primary",
    description: "Update draft Primary Objective fields (title, definitionOfDone, dodCriteria) prior to approval.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        title: { type: "string" },
        definitionOfDone: { type: "string" },
        dodCriteria: { type: "array", items: DOD_CRITERION_SCHEMA },
      },
      required: ["sessionID"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_add_secondary",
    description:
      "Register one Secondary Objective (SO-N) in 'pending' status with mandatory dependency rationale. Register planned secondaries one by one.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        title: { type: "string" },
        rationale: { type: "string", description: "Why this SO is necessary to unblock or achieve the PO." },
        id: { type: "string", description: "Optional explicit ID (e.g. SO-1)." },
        delegation: DELEGATION_SCHEMA,
        affectedResources: AFFECTED_RESOURCES_SCHEMA,
      },
      required: ["sessionID", "title", "rationale"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_update_secondary",
    description:
      "Update a Secondary Objective (SO-N). Before user approval, only 'pending' draft edits are allowed; after user approval in OpenCode, status transitions ('exploring', 'blocked', 'resolved', 'discarded', 'cancelled'), blocker notes, and mandatory validationProof are allowed.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        followHandoff: { type: "boolean" },
        id: { type: "string", description: "Secondary Objective ID (e.g. SO-1)." },
        status: {
          type: "string",
          enum: ["pending", "exploring", "blocked", "resolved", "discarded", "cancelled"],
          description: "Target status (execution/closure states require approvedByUser: true in OpenCode).",
        },
        title: { type: "string" },
        rationale: { type: "string" },
        blocker: { type: "string", description: "Concrete blocker description when status is 'blocked'." },
        validationProof: {
          type: "string",
          description: "Concrete observed validation proof (test/command output) required when resolving.",
        },
        delegation: DELEGATION_SCHEMA,
        affectedResources: AFFECTED_RESOURCES_SCHEMA,
      },
      required: ["sessionID", "id"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_add_tertiary",
    description:
      "Decompose a large Secondary Objective into a Level-3 Tertiary Sub-Objective (SO-N-TM) in 'pending' status.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        id: { type: "string", description: "Parent Secondary Objective ID (e.g. SO-2)." },
        title: { type: "string" },
        rationale: { type: "string" },
        tertiaryId: { type: "string" },
        delegation: DELEGATION_SCHEMA,
      },
      required: ["sessionID", "id", "title", "rationale"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_update_tertiary",
    description:
      "Update a Tertiary Sub-Objective (SO-N-TM). Before user approval, only 'pending' draft edits are allowed; after user approval in OpenCode, execution/closure status transitions with blocker and validationProof are allowed.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        followHandoff: { type: "boolean" },
        id: { type: "string", description: "Tertiary Objective ID (e.g. SO-2-T1)." },
        status: {
          type: "string",
          enum: ["pending", "exploring", "blocked", "resolved", "discarded", "cancelled"],
        },
        title: { type: "string" },
        rationale: { type: "string" },
        blocker: { type: "string" },
        validationProof: { type: "string" },
        delegation: DELEGATION_SCHEMA,
      },
      required: ["sessionID", "id"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_add_finding",
    description:
      "Register a concrete reconnaissance finding (F-NNN) with typed evidence, literal result, and executable nextAction.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        soRef: { type: "string", description: "Owning objective ID (e.g. 'SO-1' or 'PO')." },
        title: { type: "string" },
        evidence: {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: ["COMMAND_OUTPUT", "QUERY_RESULT", "LOG_EXCERPT", "FILE_READ", "SCREENSHOT"],
            },
            source: { type: "string", description: "Exact file+lines, command, query, or log excerpt." },
          },
          required: ["type", "source"],
        },
        result: { type: "string", description: "Literal observed output without speculation." },
        nextAction: { type: "string", description: "Concrete next executable step." },
        delegation: DELEGATION_SCHEMA,
        seeAlso: { type: "array", items: { type: "string" } },
        supersedes: { type: "array", items: { type: "string" } },
      },
      required: ["sessionID", "title", "evidence"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_update_finding",
    description: "Extend or update an existing finding (F-NNN) during planning.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        findingId: { type: "string", description: "Finding ID (e.g. F-001)." },
        title: { type: "string" },
        result: { type: "string" },
        nextAction: { type: "string" },
        status: { type: "string", enum: ["open", "closed", "deferred", "out_of_scope"] },
        evidence: { type: "object" },
        delegation: DELEGATION_SCHEMA,
        seeAlso: { type: "array", items: { type: "string" } },
        supersedes: { type: "array", items: { type: "string" } },
      },
      required: ["sessionID", "findingId"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_add_option",
    description: "Record a candidate architectural option (OPT-N) in the Options Matrix.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        statement: { type: "string" },
        status: { type: "string", enum: ["PENDING", "EXPLORING", "DISCARDED", "SUCCESSFUL", "CANCELLED"] },
        result: { type: "string" },
      },
      required: ["sessionID", "statement"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_update_option",
    description: "Update an existing candidate option (OPT-N) during planning.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        optionId: { type: "string", description: "Option ID (e.g. OPT-1)." },
        status: { type: "string", enum: ["PENDING", "EXPLORING", "DISCARDED", "SUCCESSFUL", "CANCELLED"] },
        result: { type: "string" },
        reason: { type: "string" },
        proofRef: { type: "string" },
      },
      required: ["sessionID", "optionId"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_update_dod",
    description: "Set or update the structured Definition of Done criteria (D1, D2, ...).",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        dodCriteria: { type: "array", items: DOD_CRITERION_SCHEMA },
      },
      required: ["sessionID", "dodCriteria"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_present_plan",
    description:
      "Freeze the completed plan in 'presented_awaiting_confirmation' (approvedByUser: false) so the user can review, approve, and execute it inside OpenCode (or approve without launching OpenCode's agent).",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        reason: { type: "string", description: "Short summary note explaining the plan is ready for OpenCode review." },
      },
      required: ["sessionID"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_complete_primary",
    description:
      "Formally resolve and close an approved Primary Objective (PO) once all Secondary/Tertiary objectives, findings, options, DoD proofRefs, and mechanical compliance audit pass. Requires prior user approval in OpenCode (approvedByUser: true).",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        followHandoff: { type: "boolean" },
        validationProof: {
          type: "string",
          description: "End-to-end verification proof demonstrating the Definition of Done was met.",
        },
        dodCriteria: { type: "array", items: DOD_CRITERION_SCHEMA },
        dodProofs: {
          type: "object",
          description: "Map of DoD criterion ID to proofRef string, e.g. { 'D1': 'bun test -> PASS' }.",
        },
        title: { type: "string" },
        definitionOfDone: { type: "string" },
      },
      required: ["sessionID"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_post_message",
    description:
      "Publish an assistant/agent message (NEVER a user message) into the target OpenCode session so a user watching that session in TUI or Web/Desktop sees live updates from the external AI without triggering OpenCode's LLM runner. Rejects with SESSION_BUSY if OpenCode is actively streaming.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string", description: "Target OpenCode session ID." },
        directory: DIRECTORY_PROP,
        text: { type: "string", description: "Markdown message body authored by the external agent." },
        agent: {
          type: "string",
          description: "Optional agent label shown in the message footer (default: 'external').",
        },
        model: {
          type: "object",
          description: "Optional model badge shown in the message footer (default: { providerID: 'mcp', id: 'external-agent' }).",
          properties: {
            providerID: { type: "string" },
            id: { type: "string" },
            variant: { type: "string" },
          },
          required: ["providerID", "id"],
        },
        followHandoff: {
          type: "boolean",
          description: "When true (default), follows Fresh Session handoffs via originSessionID.",
        },
      },
      required: ["sessionID", "text"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "objectives_audit",
    description: "Run the mechanical Objectives Protocol compliance audit on a session's objective tree.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
      },
      required: ["sessionID"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "objectives_get_status",
    description:
      "Inspect the live execution status of an objective plan (PO, SOs, TOs, findings, options, DoD proofs, audit). Automatically follows Fresh Session handoffs via originSessionID.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string", description: "Original planning session ID or execution session ID." },
        directory: DIRECTORY_PROP,
        followHandoff: {
          type: "boolean",
          description: "When true (default), automatically resolves child Fresh Session handoffs via originSessionID.",
        },
      },
      required: ["sessionID"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "objectives_export_report",
    description:
      "Export the full canonical EXPLORATION-style markdown report plus structured JSON tree and audit for post-execution review.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        followHandoff: { type: "boolean" },
      },
      required: ["sessionID"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
]

const GATEWAY_TOOLS: readonly Tool[] = [
  {
    name: "opencode_skills_list",
    description:
      "Progressive skill discovery: lists skills discovered by OpenCode with compact metadata only (id, name, short description — no full SKILL.md bodies). Supports keyword search via `query`.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        query: {
          type: "string",
          description: "Optional keyword search matched across skill id, name, and description.",
        },
        limit: { type: "number", description: "Max skills to return (default: 50)." },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "opencode_skill_read",
    description:
      "Load a skill's `SKILL.md` (default) or a nested reference file strictly on demand via OpenCode.",
    inputSchema: {
      type: "object",
      properties: {
        skillID: { type: "string", description: "Skill ID returned by `opencode_skills_list`." },
        file: {
          type: "string",
          description: "Optional relative file inside the skill directory (defaults to 'SKILL.md').",
        },
        directory: DIRECTORY_PROP,
      },
      required: ["skillID"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "opencode_instructions_list",
    description:
      "Discover project and global instructions loaded by OpenCode (AGENTS.md, CLAUDE.md, configured remotes). Defaults to compact previews (`includeContent: false`); pass `includeContent: true` or `path` to load full text on demand.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        query: { type: "string", description: "Optional keyword filter across path and content." },
        path: { type: "string", description: "Optional exact path to load a single instruction file in full." },
        includeContent: {
          type: "boolean",
          description: "When true, returns full markdown content instead of compact previews (default: false).",
        },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "opencode_mcp_list_servers",
    description:
      "List downstream MCP servers managed by OpenCode (name, status, toolCount, resourceCount) without dumping tool schemas.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "opencode_mcp_list_tools",
    description:
      "Search and list tools from OpenCode's downstream MCP servers. Defaults to compact `{ server, name, description }` (`includeSchema: false`) to minimize context; set `includeSchema: true` or filter by `server`/`query` to fetch full `inputSchema` on demand.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        server: { type: "string", description: "Optional downstream MCP server name filter." },
        query: { type: "string", description: "Optional keyword search across server, tool name, and description." },
        includeSchema: {
          type: "boolean",
          description: "When true, includes full JSON `inputSchema` for matched tools (default: false).",
        },
        limit: { type: "number", description: "Max tools to return (default: 50)." },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "opencode_mcp_call_tool",
    description:
      "Invoke a tool on any downstream MCP server proxied through OpenCode (OpenCode retains credentials, OAuth, and connection control).",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Downstream MCP server name from `opencode_mcp_list_servers`." },
        tool: { type: "string", description: "Tool name from `opencode_mcp_list_tools`." },
        arguments: { type: "object", description: "Arguments object matching the downstream tool's inputSchema." },
        directory: DIRECTORY_PROP,
      },
      required: ["server", "tool"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "opencode_mcp_list_resources",
    description: "List and search resources exposed by OpenCode's downstream MCP servers.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        server: { type: "string", description: "Optional downstream MCP server name filter." },
        query: { type: "string", description: "Optional keyword search across uri, name, and description." },
        limit: { type: "number", description: "Max resources to return (default: 50)." },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: "opencode_mcp_read_resource",
    description: "Read a resource from a downstream MCP server proxied through OpenCode.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Downstream MCP server name." },
        uri: { type: "string", description: "Resource URI from `opencode_mcp_list_resources`." },
        directory: DIRECTORY_PROP,
      },
      required: ["server", "uri"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
]

export function formatProxyToolName(server: string, tool: string): string {
  const safeServer = server.replace(/[^a-zA-Z0-9_-]/g, "_")
  const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, "_")
  return `mcp_${safeServer}__${safeTool}`
}

export async function createObjectivesMcpServer(
  adapter: ObjectivesMcpAdapter,
  options: ObjectivesMcpOptions = {},
) {
  const { Server } = await import("@modelcontextprotocol/server")
  const statefulReadGate = options.statefulReadGate ?? true
  const exposeMcpTools = options.exposeMcpTools ?? false
  let acknowledgedHash: string | undefined

  const recordAcknowledged = (hash: string) => {
    if (statefulReadGate) acknowledgedHash = hash
    if (options.clientId && options.acknowledgedClients) {
      options.acknowledgedClients.set(options.clientId, hash)
    }
  }

  const isAcknowledged = (providedHash: string, expectedHash: string) => {
    if (providedHash === expectedHash) return true
    if (statefulReadGate && acknowledgedHash === expectedHash) return true
    if (options.clientId && options.acknowledgedClients?.get(options.clientId) === expectedHash) return true
    return false
  }

  const server = new Server(
    { name: "opencode-objectives", version: "1.0.0" },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: MCP_INSTRUCTIONS,
    },
  )

  const resolveDirectory = (args?: Record<string, unknown>) => {
    const requested = typeof args?.directory === "string" ? args.directory.trim() : ""
    return requested || adapter.defaultDirectory || process.cwd()
  }

  const hasGateway = Boolean(
    adapter.listSkills || adapter.listInstructions || adapter.listMcpServers || adapter.listMcpTools,
  )

  // Cache dynamic proxy name -> original { server, name } mapping for transparent mode.
  const proxyToolIndex = new Map<string, { readonly server: string; readonly name: string }>()

  const loadTransparentProxyTools = async (directory: string): Promise<Tool[]> => {
    if (!exposeMcpTools || !adapter.listMcpTools) return []
    const downstream = (await adapter.listMcpTools(directory)).filter((t) => !isSelfMcpServer(t.server))
    proxyToolIndex.clear()
    return downstream.map((t) => {
      const proxyName = formatProxyToolName(t.server, t.name)
      proxyToolIndex.set(proxyName, { server: t.server, name: t.name })
      return {
        name: proxyName,
        description: `[OpenCode MCP Proxy: ${t.server}] ${t.description ?? t.name}`,
        inputSchema: normalizeToolInputSchema(t.inputSchema),
        annotations: { readOnlyHint: false },
      }
    })
  }

  server.setRequestHandler("resources/list", async () => ({
    resources: hasGateway ? [...PROTOCOL_RESOURCES] : [PROTOCOL_RESOURCES[0]],
  }))

  server.setRequestHandler("resources/templates/list", async () => ({
    resourceTemplates: adapter.readSkill ? [...PROTOCOL_RESOURCE_TEMPLATES] : [],
  }))

  server.setRequestHandler("resources/read", async (request): Promise<ReadResourceResult> => {
    const uri = request.params.uri
    const directory = resolveDirectory()

    if (uri === OBJECTIVES_PROTOCOL_RESOURCE_URI) {
      const guide = await adapter.getGuide(directory)
      recordAcknowledged(guide.protocolHash)
      const header = `<!-- protocolVersion: ${guide.protocolVersion} | protocolHash: ${guide.protocolHash} -->\n\n`
      return {
        contents: [
          {
            uri: OBJECTIVES_PROTOCOL_RESOURCE_URI,
            mimeType: "text/markdown",
            text: header + guide.guideMarkdown,
          },
        ],
      }
    }

    if (uri === OPENCODE_INSTRUCTIONS_RESOURCE_URI && adapter.listInstructions) {
      const files = await adapter.listInstructions(directory)
      const body =
        files.length === 0
          ? "# OpenCode Instructions\n\nNo instructions discovered for this directory."
          : files.map((file) => `## ${file.path}\n\n${file.content}`).join("\n\n---\n\n")
      return {
        contents: [{ uri, mimeType: "text/markdown", text: body }],
      }
    }

    if (uri.startsWith(OPENCODE_SKILL_RESOURCE_PREFIX) && adapter.readSkill) {
      const skillID = decodeURIComponent(uri.slice(OPENCODE_SKILL_RESOURCE_PREFIX.length)).trim()
      if (!skillID) throw new Error(`Invalid skill resource URI: ${uri}`)
      const loaded = await adapter.readSkill(directory, skillID, "SKILL.md")
      return {
        contents: [{ uri, mimeType: "text/markdown", text: loaded.content }],
      }
    }

    throw new Error(`Unknown objectives resource URI: ${uri}`)
  })

  server.setRequestHandler("tools/list", async () => {
    const base: Tool[] = [...PROTOCOL_TOOLS]
    if (hasGateway) base.push(...GATEWAY_TOOLS)
    if (exposeMcpTools) {
      const dynamicTools = await loadTransparentProxyTools(resolveDirectory())
      base.push(...dynamicTools)
    }
    return { tools: base }
  })

  server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
    const name = request.params.name
    const args = (request.params.arguments ?? {}) as Record<string, unknown>
    const directory = resolveDirectory(args)

    // --- Objectives Protocol Read & Session Tools ---
    if (name === "objectives_get_protocol_guide") {
      const guide = await adapter.getGuide(directory)
      recordAcknowledged(guide.protocolHash)
      return jsonToolResult(guide)
    }

    if (name === "objectives_list_sessions") {
      const limit = readPositiveInt(args.limit) ?? 20
      const query = readNonEmptyString(args.query)
      const filter = readSessionFilter(args.filter)
      const fetchLimit = query || filter !== "all" ? Math.max(limit * 4, 100) : limit
      const rawSessions = await adapter.listSessions(directory, fetchLimit)
      const enriched = rawSessions.map(enrichSessionSummary)
      const byFilter = enriched.filter((session) => matchesSessionFilter(session, filter))
      const matched = filterAndRank(byFilter, query, (session) => [
        session.title ?? "",
        session.objectivesTitle ?? "",
        session.id,
      ]).slice(0, limit)
      return jsonToolResult({
        directory,
        total: enriched.length,
        count: matched.length,
        ...(query ? { query } : {}),
        filter,
        sessions: matched,
      })
    }

    if (name === "objectives_create_session") {
      const title = readNonEmptyString(args.title)
      const session = await adapter.createSession(directory, title)
      return jsonToolResult({
        directory,
        session,
        nextStep:
          "Call `objectives_set_primary` with this `session.id` (after reading `objectives_get_protocol_guide`) to start constructing the plan.",
      })
    }

    if (name === "objectives_audit") {
      const sessionID = requireSessionID(args)
      if (!sessionID) return errorToolResult("INVALID_SESSION_ID", "'sessionID' is required.")
      const result = await adapter.applyPlanningAction(directory, { sessionID, action: "audit" })
      return jsonToolResult(result, !result.ok)
    }

    if (name === "objectives_get_status") {
      const sessionID = requireSessionID(args)
      if (!sessionID) return errorToolResult("INVALID_SESSION_ID", "'sessionID' is required.")
      const followHandoff = typeof args.followHandoff === "boolean" ? args.followHandoff : true
      const status = await adapter.getStatus(directory, { sessionID, followHandoff })
      return jsonToolResult(status, !status.found)
    }

    if (name === "objectives_export_report") {
      const sessionID = requireSessionID(args)
      if (!sessionID) return errorToolResult("INVALID_SESSION_ID", "'sessionID' is required.")
      const followHandoff = typeof args.followHandoff === "boolean" ? args.followHandoff : true
      const report = await adapter.exportReport(directory, { sessionID, followHandoff })
      return jsonToolResult(report, !report.found)
    }

    if (name === "objectives_post_message") {
      if (!adapter.postMessage) {
        return errorToolResult("UNAVAILABLE", "Posting assistant messages is not available on this server.")
      }
      const sessionID = requireSessionID(args)
      if (!sessionID) return errorToolResult("INVALID_SESSION_ID", "'sessionID' is required.")
      const text = readNonEmptyString(args.text)
      if (!text) return errorToolResult("INVALID_ARGUMENT", "'text' is required and must be non-empty.")
      const agent = readNonEmptyString(args.agent)
      const rawModel =
        args.model && typeof args.model === "object" && !Array.isArray(args.model)
          ? (args.model as Record<string, unknown>)
          : undefined
      const providerID = readNonEmptyString(rawModel?.providerID)
      const modelId = readNonEmptyString(rawModel?.id)
      const variant = readNonEmptyString(rawModel?.variant)
      const model = providerID && modelId ? { providerID, id: modelId, ...(variant ? { variant } : {}) } : undefined
      const followHandoff = typeof args.followHandoff === "boolean" ? args.followHandoff : true
      const posted = await adapter.postMessage(directory, {
        sessionID,
        text,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        followHandoff,
      })
      return jsonToolResult(posted, !posted.ok)
    }

    // --- Gateway Proxy Tools: Skills, Instructions, Downstream MCPs ---
    if (name === "opencode_skills_list") {
      if (!adapter.listSkills) return errorToolResult("UNAVAILABLE", "Skills proxy is not available on this server.")
      const query = readNonEmptyString(args.query)
      const limit = readPositiveInt(args.limit) ?? 50
      const all = await adapter.listSkills(directory)
      const matched = filterAndRank(all, query, (s) => [s.id, s.name, s.description]).slice(0, limit)
      return jsonToolResult({
        directory,
        total: all.length,
        returned: matched.length,
        ...(query ? { query } : {}),
        skills: matched.map((s) => ({
          id: s.id,
          name: s.name,
          description: truncateText(s.description, 220),
          ...(s.source ? { source: s.source } : {}),
        })),
      })
    }

    if (name === "opencode_skill_read") {
      if (!adapter.readSkill) return errorToolResult("UNAVAILABLE", "Skills proxy is not available on this server.")
      const skillID = readNonEmptyString(args.skillID)
      if (!skillID) return errorToolResult("INVALID_ARGUMENT", "'skillID' is required.")
      const file = readNonEmptyString(args.file) ?? "SKILL.md"
      const loaded = await adapter.readSkill(directory, skillID, file)
      return jsonToolResult({ directory, ...loaded })
    }

    if (name === "opencode_instructions_list") {
      if (!adapter.listInstructions) {
        return errorToolResult("UNAVAILABLE", "Instructions proxy is not available on this server.")
      }
      const query = readNonEmptyString(args.query)
      const exactPath = readNonEmptyString(args.path)
      const includeContent = args.includeContent === true || Boolean(exactPath)
      const all = await adapter.listInstructions(directory)
      const filtered = exactPath
        ? all.filter((item) => item.path === exactPath)
        : filterAndRank(all, query, (item) => [item.path, item.content])
      return jsonToolResult({
        directory,
        total: all.length,
        returned: filtered.length,
        instructions: filtered.map((item) => ({
          path: item.path,
          size: item.content.length,
          preview: truncateText(item.content.replace(/\s+/g, " ").trim(), 160),
          ...(includeContent ? { content: item.content } : {}),
        })),
      })
    }

    if (name === "opencode_mcp_list_servers") {
      if (!adapter.listMcpServers) {
        return errorToolResult("UNAVAILABLE", "Downstream MCP proxy is not available on this server.")
      }
      const servers = (await adapter.listMcpServers(directory)).filter((s) => !isSelfMcpServer(s.name))
      return jsonToolResult({ directory, count: servers.length, servers })
    }

    if (name === "opencode_mcp_list_tools") {
      if (!adapter.listMcpTools) {
        return errorToolResult("UNAVAILABLE", "Downstream MCP proxy is not available on this server.")
      }
      const serverFilter = readNonEmptyString(args.server)
      const query = readNonEmptyString(args.query)
      const includeSchema = args.includeSchema === true
      const limit = readPositiveInt(args.limit) ?? 50
      const all = (await adapter.listMcpTools(directory)).filter((t) => !isSelfMcpServer(t.server))
      const byServer = serverFilter ? all.filter((t) => t.server === serverFilter) : all
      const matched = filterAndRank(byServer, query, (t) => [t.server, t.name, t.description ?? ""]).slice(0, limit)
      return jsonToolResult({
        directory,
        total: byServer.length,
        returned: matched.length,
        ...(serverFilter ? { server: serverFilter } : {}),
        ...(query ? { query } : {}),
        tools: matched.map((t) => ({
          server: t.server,
          name: t.name,
          description: truncateText(t.description ?? "", 220),
          ...(includeSchema ? { inputSchema: t.inputSchema ?? { type: "object", properties: {} } } : {}),
        })),
      })
    }

    if (name === "opencode_mcp_call_tool") {
      if (!adapter.callMcpTool) {
        return errorToolResult("UNAVAILABLE", "Downstream MCP proxy is not available on this server.")
      }
      const targetServer = readNonEmptyString(args.server)
      const targetTool = readNonEmptyString(args.tool)
      if (!targetServer || !targetTool) {
        return errorToolResult("INVALID_ARGUMENT", "'server' and 'tool' are required.")
      }
      if (isSelfMcpServer(targetServer)) {
        return errorToolResult("RECURSIVE_MCP_BLOCKED", `Cannot proxy calls back into '${targetServer}'.`)
      }
      const toolArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : undefined
      const result = await adapter.callMcpTool(directory, {
        server: targetServer,
        name: targetTool,
        args: toolArgs,
      })
      return jsonToolResult({ server: targetServer, tool: targetTool, result })
    }

    if (name === "opencode_mcp_list_resources") {
      if (!adapter.listMcpResources) {
        return errorToolResult("UNAVAILABLE", "Downstream MCP resources proxy is not available on this server.")
      }
      const serverFilter = readNonEmptyString(args.server)
      const query = readNonEmptyString(args.query)
      const limit = readPositiveInt(args.limit) ?? 50
      const all = (await adapter.listMcpResources(directory)).filter((r) => !isSelfMcpServer(r.server))
      const byServer = serverFilter ? all.filter((r) => r.server === serverFilter) : all
      const matched = filterAndRank(byServer, query, (r) => [
        r.server,
        r.uri,
        r.name ?? "",
        r.description ?? "",
      ]).slice(0, limit)
      return jsonToolResult({ directory, total: byServer.length, returned: matched.length, resources: matched })
    }

    if (name === "opencode_mcp_read_resource") {
      if (!adapter.readMcpResource) {
        return errorToolResult("UNAVAILABLE", "Downstream MCP resources proxy is not available on this server.")
      }
      const targetServer = readNonEmptyString(args.server)
      const uri = readNonEmptyString(args.uri)
      if (!targetServer || !uri) {
        return errorToolResult("INVALID_ARGUMENT", "'server' and 'uri' are required.")
      }
      if (isSelfMcpServer(targetServer)) {
        return errorToolResult("RECURSIVE_MCP_BLOCKED", `Cannot proxy resource reads back into '${targetServer}'.`)
      }
      const result = await adapter.readMcpResource(directory, { server: targetServer, uri })
      return jsonToolResult({ server: targetServer, uri, result })
    }

    // --- Transparent Prefixed Downstream MCP Tool Proxy (`mcp_<server>__<tool>`) ---
    if (exposeMcpTools && name.startsWith("mcp_") && adapter.callMcpTool) {
      let target = proxyToolIndex.get(name)
      if (!target && adapter.listMcpTools) {
        await loadTransparentProxyTools(directory)
        target = proxyToolIndex.get(name)
      }
      if (!target) {
        return errorToolResult("UNKNOWN_PROXY_TOOL", `Downstream MCP tool not found: ${name}`)
      }
      if (isSelfMcpServer(target.server)) {
        return errorToolResult("RECURSIVE_MCP_BLOCKED", `Cannot proxy calls back into '${target.server}'.`)
      }
      const result = await adapter.callMcpTool(directory, {
        server: target.server,
        name: target.name,
        args,
      })
      return jsonToolResult({ server: target.server, tool: target.name, result })
    }

    // --- Objectives Protocol Planning Write Tools (Read-Before-Write Gated) ---
    const action = WRITE_TOOL_TO_ACTION[name]
    if (!action) {
      return errorToolResult("UNKNOWN_TOOL", `Unknown Objectives MCP tool: ${name}`)
    }

    const sessionID = requireSessionID(args)
    if (!sessionID) return errorToolResult("INVALID_SESSION_ID", "'sessionID' is required.")

    // Mechanical read-before-write gate: ensures external clients have read the live protocol spec.
    const guide = await adapter.getGuide(directory)
    const providedHash = readNonEmptyString(args.protocolHash) ?? ""
    if (!isAcknowledged(providedHash, guide.protocolHash)) {
      return errorToolResult(
        "READ_BEFORE_WRITE_REQUIRED",
        "You must read OpenCode's live Objectives Protocol specification before creating or modifying a plan. " +
          "Call `objectives_get_protocol_guide` (or read resource `objectives://protocol/guide`) first, then retry with the returned `protocolHash`.",
        {
          requiredAction: "objectives_get_protocol_guide",
          resourceUri: OBJECTIVES_PROTOCOL_RESOURCE_URI,
          protocolVersion: guide.protocolVersion,
        },
      )
    }

    const payload = extractPlanningPayload(args)
    const followHandoff = typeof args.followHandoff === "boolean" ? args.followHandoff : undefined
    const result = await adapter.applyPlanningAction(directory, {
      sessionID,
      action,
      payload,
      ...(followHandoff !== undefined ? { followHandoff } : {}),
    })
    return jsonToolResult(result, !result.ok)
  })

  return server
}

/**
 * Web-standard Streamable HTTP MCP handler (`(request: Request) => Promise<Response>`)
 * for mounting on OpenCode's HTTP server (`/api/experimental/mcp/objectives`).
 */
export async function createObjectivesMcpWebHandler(
  adapter: ObjectivesMcpAdapter,
  options: ObjectivesMcpOptions = {},
) {
  const { createMcpHandler } = await import("@modelcontextprotocol/server")
  return createMcpHandler(async () =>
    createObjectivesMcpServer(adapter, {
      ...options,
      statefulReadGate: options.statefulReadGate ?? false,
    }),
  )
}

/**
 * Stdio MCP server runner for `opencode mcp serve`.
 */
export async function serveObjectivesMcpStdio(
  adapter: ObjectivesMcpAdapter,
  options: ObjectivesMcpOptions = {},
) {
  const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio")
  const server = await createObjectivesMcpServer(adapter, {
    ...options,
    statefulReadGate: options.statefulReadGate ?? true,
  })
  const transport = new StdioServerTransport()
  await server.connect(transport)
  return { server, transport }
}

function readSessionFilter(value: unknown): ObjectivesMcpSessionFilter {
  if (value === "eligible" || value === "active" || value === "no_plan" || value === "resolved") return value
  return "all"
}

function classifyPlanEligibility(session: ObjectivesMcpSessionSummary): {
  readonly planEligibility: ObjectivesMcpSessionPlanEligibility
  readonly hasActivePlan: boolean
  readonly canStartNewPlan: boolean
} {
  const busy = session.isBusy === true
  if (!session.objectivesStatus) {
    return { planEligibility: "no_plan", hasActivePlan: false, canStartNewPlan: !busy }
  }
  if (session.objectivesStatus === "resolved") {
    return { planEligibility: "previous_plan_resolved", hasActivePlan: false, canStartNewPlan: !busy }
  }
  if (session.approvedByUser === true) {
    return { planEligibility: "active_approved_plan", hasActivePlan: true, canStartNewPlan: false }
  }
  return { planEligibility: "unapproved_draft", hasActivePlan: true, canStartNewPlan: !busy }
}

function enrichSessionSummary(session: ObjectivesMcpSessionSummary): ObjectivesMcpSessionSummary {
  const derived = classifyPlanEligibility(session)
  return {
    ...session,
    isBusy: session.isBusy ?? false,
    hasActivePlan: session.hasActivePlan ?? derived.hasActivePlan,
    canStartNewPlan: session.canStartNewPlan ?? derived.canStartNewPlan,
    planEligibility: session.planEligibility ?? derived.planEligibility,
  }
}

function matchesSessionFilter(session: ObjectivesMcpSessionSummary, filter: ObjectivesMcpSessionFilter): boolean {
  if (filter === "all") return true
  if (filter === "eligible") return session.canStartNewPlan === true
  if (filter === "active") return session.hasActivePlan === true
  if (filter === "no_plan") return session.planEligibility === "no_plan"
  if (filter === "resolved") return session.planEligibility === "previous_plan_resolved"
  return true
}

function isSelfMcpServer(name: string): boolean {
  return SELF_MCP_NAMES.has(name.trim().toLowerCase())
}

function normalizeToolInputSchema(schema: Record<string, unknown> | undefined): Tool["inputSchema"] {
  if (schema && schema.type === "object") return schema as Tool["inputSchema"]
  return { type: "object", properties: {} }
}

function filterAndRank<T>(
  items: readonly T[],
  query: string | undefined,
  fields: (item: T) => readonly string[],
): T[] {
  if (!query) return [...items]
  const normalized = query.toLowerCase()
  const tokens = normalized.split(/\s+/).filter(Boolean)
  const scored: Array<{ item: T; score: number }> = []

  for (const item of items) {
    const values = fields(item).map((v) => v.toLowerCase())
    const combined = values.join(" ")
    const primary = values[0] ?? ""
    const secondary = values[1] ?? ""

    let score = 0
    if (primary === normalized || secondary === normalized) score += 100
    if (primary.startsWith(normalized) || secondary.startsWith(normalized)) score += 60
    if (combined.includes(normalized)) score += 40

    let tokenHits = 0
    for (const token of tokens) {
      if (combined.includes(token)) tokenHits += 1
    }
    if (tokens.length > 0 && tokenHits === tokens.length) score += 25 + tokenHits * 5
    if (score === 0 && tokenHits > 0) score += tokenHits * 5

    if (score > 0) scored.push({ item, score })
  }

  return scored.toSorted((a, b) => b.score - a.score).map((entry) => entry.item)
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1)}…`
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

function requireSessionID(args: Record<string, unknown>): string | undefined {
  return readNonEmptyString(args.sessionID)
}

function extractPlanningPayload(args: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (key === "sessionID" || key === "directory" || key === "protocolHash" || key === "followHandoff") continue
    if (value !== undefined) payload[key] = value
  }
  return payload
}

function jsonToolResult(data: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

function errorToolResult(code: string, message: string, extra?: Record<string, unknown>): CallToolResult {
  return jsonToolResult({ ok: false, error: code, message, ...(extra ?? {}) }, true)
}
