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

export interface ObjectivesMcpSessionSummary {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly updatedAt?: number
  readonly objectivesStatus?: string
  readonly objectivesTitle?: string
  readonly approvedByUser?: boolean
  readonly originSessionID?: string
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
}

export interface ObjectivesMcpOptions {
  /**
   * When true (default for stdio), reading the guide once on this Server instance unlocks writes
   * for the lifetime of the connection without needing to pass `protocolHash` on every write.
   * Passing the current `protocolHash` ALWAYS satisfies the read-before-write gate (for stateless HTTP).
   */
  readonly statefulReadGate?: boolean
}

const MCP_INSTRUCTIONS = [
  "OpenCode Objectives Protocol MCP Server.",
  "1. ALWAYS call `objectives_get_protocol_guide` (or read resource `objectives://protocol/guide`) FIRST before creating or modifying any objective plan.",
  "2. Pass the returned `protocolHash` on planning write tools (required for stateless HTTP; recommended for stdio).",
  "3. You are an external research & planning client: you may build and freeze a draft plan (`objectives_set_primary` -> `objectives_add_secondary` -> `objectives_add_finding` -> `objectives_present_plan`), after which the user approves and executes it inside OpenCode.",
  "4. External clients CANNOT approve plans or transition objectives to execution/completion states.",
  "5. After OpenCode executes the plan, call `objectives_get_status` or `objectives_export_report` with your original `sessionID` (Fresh Session handoffs are followed automatically) to review the implemented plan and validation proofs.",
].join("\n")

const PROTOCOL_RESOURCES: readonly Resource[] = [
  {
    uri: OBJECTIVES_PROTOCOL_RESOURCE_URI,
    name: "Protocolo de Objetivos — Live Specification",
    description:
      "Authoritative, live specification of OpenCode's Objectives Protocol (concepts, rules, states, schemas, and external planning workflow).",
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
      "List OpenCode sessions for a project directory along with their current Objectives Protocol status, title, and handoff lineage.",
    inputSchema: {
      type: "object",
      properties: {
        directory: DIRECTORY_PROP,
        limit: { type: "number", description: "Maximum number of recent sessions to return (default: 20)." },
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
      "Initialize the Primary Objective (PO) in 'investigating' status (approvedByUser: false). Requires reading the protocol guide first.",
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
      "Refine a draft Secondary Objective (title, rationale, delegation, affectedResources) while in 'pending' status. Cannot transition to execution states.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        id: { type: "string", description: "Secondary Objective ID (e.g. SO-1)." },
        title: { type: "string" },
        rationale: { type: "string" },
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
    description: "Refine a draft Tertiary Sub-Objective while in 'pending' status.",
    inputSchema: {
      type: "object",
      properties: {
        sessionID: { type: "string" },
        directory: DIRECTORY_PROP,
        protocolHash: PROTOCOL_HASH_PROP,
        id: { type: "string", description: "Tertiary Objective ID (e.g. SO-2-T1)." },
        title: { type: "string" },
        rationale: { type: "string" },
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
      "Freeze the completed plan in 'presented_awaiting_confirmation' (approvedByUser: false) so the user can review, approve, and execute it inside OpenCode.",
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

export async function createObjectivesMcpServer(
  adapter: ObjectivesMcpAdapter,
  options: ObjectivesMcpOptions = {},
) {
  const { Server } = await import("@modelcontextprotocol/server")
  const statefulReadGate = options.statefulReadGate ?? true
  let acknowledgedHash: string | undefined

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

  server.setRequestHandler("resources/list", async () => ({
    resources: [...PROTOCOL_RESOURCES],
  }))

  server.setRequestHandler("resources/read", async (request): Promise<ReadResourceResult> => {
    if (request.params.uri !== OBJECTIVES_PROTOCOL_RESOURCE_URI) {
      throw new Error(`Unknown objectives resource URI: ${request.params.uri}`)
    }
    const guide = await adapter.getGuide(resolveDirectory())
    if (statefulReadGate) acknowledgedHash = guide.protocolHash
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
  })

  server.setRequestHandler("tools/list", async () => ({
    tools: [...PROTOCOL_TOOLS],
  }))

  server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
    const name = request.params.name
    const args = (request.params.arguments ?? {}) as Record<string, unknown>
    const directory = resolveDirectory(args)

    if (name === "objectives_get_protocol_guide") {
      const guide = await adapter.getGuide(directory)
      if (statefulReadGate) acknowledgedHash = guide.protocolHash
      return jsonToolResult(guide)
    }

    if (name === "objectives_list_sessions") {
      const limit = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 20
      const sessions = await adapter.listSessions(directory, limit)
      return jsonToolResult({ directory, count: sessions.length, sessions })
    }

    if (name === "objectives_create_session") {
      const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined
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

    const action = WRITE_TOOL_TO_ACTION[name]
    if (!action) {
      return errorToolResult("UNKNOWN_TOOL", `Unknown Objectives MCP tool: ${name}`)
    }

    const sessionID = requireSessionID(args)
    if (!sessionID) return errorToolResult("INVALID_SESSION_ID", "'sessionID' is required.")

    // Mechanical read-before-write gate: ensures external clients have read the live protocol spec.
    const guide = await adapter.getGuide(directory)
    const providedHash = typeof args.protocolHash === "string" ? args.protocolHash.trim() : ""
    const hashMatches = providedHash === guide.protocolHash || (statefulReadGate && acknowledgedHash === guide.protocolHash)
    if (!hashMatches) {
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
    const result = await adapter.applyPlanningAction(directory, { sessionID, action, payload })
    return jsonToolResult(result, !result.ok)
  })

  return server
}

/**
 * Web-standard Streamable HTTP MCP handler (`(request: Request) => Promise<Response>`)
 * for mounting on OpenCode's HTTP server (`/api/experimental/mcp/objectives`).
 */
export async function createObjectivesMcpWebHandler(adapter: ObjectivesMcpAdapter) {
  const { createMcpHandler } = await import("@modelcontextprotocol/server")
  return createMcpHandler(async () => createObjectivesMcpServer(adapter, { statefulReadGate: false }))
}

/**
 * Stdio MCP server runner for `opencode mcp serve`.
 */
export async function serveObjectivesMcpStdio(adapter: ObjectivesMcpAdapter) {
  const { StdioServerTransport } = await import("@modelcontextprotocol/server/stdio")
  const server = await createObjectivesMcpServer(adapter, { statefulReadGate: true })
  const transport = new StdioServerTransport()
  await server.connect(transport)
  return { server, transport }
}

function requireSessionID(args: Record<string, unknown>): string | undefined {
  if (typeof args.sessionID !== "string") return undefined
  const trimmed = args.sessionID.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractPlanningPayload(args: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (key === "sessionID" || key === "directory" || key === "protocolHash") continue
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
