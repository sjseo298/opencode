import { afterEach, describe, expect, test } from "bun:test"
import {
  createObjectivesMcpWebHandler,
  formatProxyToolName,
  OBJECTIVES_PROTOCOL_RESOURCE_URI,
  OPENCODE_INSTRUCTIONS_RESOURCE_URI,
  OPENCODE_SKILL_RESOURCE_PREFIX,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpGetConversationInput,
  type ObjectivesMcpGetConversationOutput,
  type ObjectivesMcpSessionSummary,
} from "../../src/mcp/objectives-server"
import {
  clearSessionObjectives,
  executeMechanicalPlanHandoff,
  getObjectives,
  PROTOCOLO_OBJETIVOS_INSTRUCTIONS,
} from "../../src/plugin/builtin/hierarchical-objectives"
import {
  buildExternalProtocolGuide,
  executeExternalPlanningAction,
  exportExternalObjectivesReport,
  getExternalObjectivesStatus,
  type ExternalObjectivesSessionContext,
} from "../../src/plugin/builtin/objectives-external"

interface FakeSession {
  id: string
  title: string
  directory: string
  metadata: Record<string, unknown>
}

function createHarness() {
  const sessions = new Map<string, FakeSession>()
  let counter = 0

  const ctx: ExternalObjectivesSessionContext = {
    session: {
      async get({ sessionID }) {
        const found = sessions.get(sessionID)
        return found ? { id: found.id, title: found.title, metadata: found.metadata } : undefined
      },
      async list() {
        return Array.from(sessions.values()).map((s) => ({
          id: s.id,
          title: s.title,
          metadata: s.metadata,
        }))
      },
      async update({ sessionID, metadata }) {
        const found = sessions.get(sessionID)
        if (found) found.metadata = metadata
      },
    },
  }

  const adapter: ObjectivesMcpAdapter = {
    defaultDirectory: "/tmp/objectives-mcp-test",
    async getGuide() {
      return buildExternalProtocolGuide()
    },
    async listSessions(directory) {
      return Array.from(sessions.values())
        .filter((s) => s.directory === directory)
        .map((s): ObjectivesMcpSessionSummary => {
          const obj = s.metadata.objectives as Record<string, unknown> | undefined
          return {
            id: s.id,
            title: s.title,
            directory: s.directory,
            objectivesStatus: typeof obj?.status === "string" ? obj.status : undefined,
            objectivesTitle: typeof obj?.title === "string" ? obj.title : undefined,
            approvedByUser: typeof obj?.approvedByUser === "boolean" ? obj.approvedByUser : undefined,
            originSessionID: typeof obj?.originSessionID === "string" ? obj.originSessionID : undefined,
          }
        })
    },
    async createSession(directory, title) {
      counter += 1
      const id = `sess-ext-${counter}`
      const created: FakeSession = {
        id,
        title: title ?? `External Session ${counter}`,
        directory,
        metadata: {},
      }
      sessions.set(id, created)
      return { id: created.id, title: created.title, directory: created.directory }
    },
    applyPlanningAction: (_directory, input) => executeExternalPlanningAction(input, ctx),
    getStatus: (_directory, input) => getExternalObjectivesStatus(input, ctx),
    exportReport: (_directory, input) => exportExternalObjectivesReport(input, ctx),
  }

  return { sessions, ctx, adapter }
}

async function callMcpJsonRpc(
  handler: Awaited<ReturnType<typeof createObjectivesMcpWebHandler>>,
  method: string,
  params?: Record<string, unknown>,
  id = 1,
) {
  const response = await handler.fetch(
    new Request("http://opencode.local/api/experimental/mcp/objectives", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }),
    }),
  )
  expect(response.status).toBe(200)
  const text = await response.text()
  const contentType = response.headers.get("content-type") ?? ""
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("data:"))
    expect(dataLine).toBeDefined()
    return JSON.parse(dataLine!.slice(5).trim()) as { result?: any; error?: any }
  }
  return JSON.parse(text) as { result?: any; error?: any }
}

const createdSessionIDs: string[] = []

afterEach(() => {
  for (const id of createdSessionIDs.splice(0)) {
    clearSessionObjectives(id)
  }
})

describe("Objectives Protocol MCP Server", () => {
  test("serves live authoritative guide and enforces mechanical read-before-write gate", async () => {
    const { adapter } = createHarness()
    const handler = await createObjectivesMcpWebHandler(adapter)

    const listedTools = await callMcpJsonRpc(handler, "tools/list")
    const toolNames = (listedTools.result.tools as Array<{ name: string }>).map((t) => t.name)
    expect(toolNames).toContain("objectives_get_protocol_guide")
    expect(toolNames).toContain("objectives_set_primary")
    expect(toolNames).toContain("objectives_present_plan")
    expect(toolNames).toContain("objectives_get_status")
    expect(toolNames).toContain("objectives_export_report")
    expect(toolNames).toContain("objectives_complete_primary")
    expect(toolNames).toContain("objectives_post_message")
    expect(toolNames).toContain("objectives_get_conversation")
    // Approval itself stays strictly human-owned inside OpenCode
    expect(toolNames).not.toContain("objectives_resume_plan")
    expect(toolNames).not.toContain("objectives_approve_plan")

    const resources = await callMcpJsonRpc(handler, "resources/list")
    expect(resources.result.resources.map((r: { uri: string }) => r.uri)).toContain(OBJECTIVES_PROTOCOL_RESOURCE_URI)

    // Attempt create_session BEFORE reading the guide -> mechanically rejected (read-before-write covers creation)
    const blockedCreate = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: { title: "Premature Session" },
    })
    expect(blockedCreate.result.isError).toBe(true)
    expect(JSON.parse(blockedCreate.result.content[0].text).error).toBe("READ_BEFORE_WRITE_REQUIRED")

    // Read live protocol guide
    const guideRes = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_protocol_guide",
      arguments: {},
    })
    expect(guideRes.result.isError).toBeUndefined()
    const guide = JSON.parse(guideRes.result.content[0].text)
    expect(guide.protocolHash).toBeString()
    expect(guide.guideMarkdown).toContain(PROTOCOLO_OBJETIVOS_INSTRUCTIONS.slice(0, 80))

    // Also verify resource read returns live spec
    const resourceRead = await callMcpJsonRpc(handler, "resources/read", {
      uri: OBJECTIVES_PROTOCOL_RESOURCE_URI,
    })
    expect(resourceRead.result.contents[0].text).toContain(guide.protocolHash)

    // Attempt create_session AFTER guide but WITHOUT listing sessions -> SESSION_LIST_REQUIRED
    const unlistedCreate = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: { title: "Unlisted Session", protocolHash: guide.protocolHash },
    })
    expect(unlistedCreate.result.isError).toBe(true)
    expect(JSON.parse(unlistedCreate.result.content[0].text).error).toBe("SESSION_LIST_REQUIRED")

    // List sessions first (empty directory -> eligibleCount 0, token issued)
    const listFirst = JSON.parse(
      (await callMcpJsonRpc(handler, "tools/call", { name: "objectives_list_sessions", arguments: {} })).result
        .content[0].text,
    )
    expect(listFirst.sessionSelectionToken).toBeString()
    expect(listFirst.eligibleCount).toBe(0)

    // Create session with valid token -> allowed (no eligible sessions, no user confirmation needed)
    const created = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: {
        title: "External Research Plan",
        protocolHash: guide.protocolHash,
        sessionSelectionToken: listFirst.sessionSelectionToken,
      },
    })
    const createdPayload = JSON.parse(created.result.content[0].text)
    const sessionID = createdPayload.session.id as string
    createdSessionIDs.push(sessionID)

    // Attempt set_primary on a DIFFERENT session without any plan-init listing -> SESSION_LIST_REQUIRED
    // (create_session consumed the token; each new plan requires a fresh objectives_list_sessions)
    const unlistedPlan = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID: "sess-unlisted",
        protocolHash: guide.protocolHash,
        title: "Plan sin listar",
        definitionOfDone: "Debe rechazarse por SESSION_LIST_REQUIRED.",
      },
    })
    expect(unlistedPlan.result.isError).toBe(true)
    expect(JSON.parse(unlistedPlan.result.content[0].text).error).toBe("SESSION_LIST_REQUIRED")

    // Re-list to re-arm the token for plan initialization
    const listAgain = JSON.parse(
      (await callMcpJsonRpc(handler, "tools/call", { name: "objectives_list_sessions", arguments: {} })).result
        .content[0].text,
    )

    // Attempt write WITHOUT protocolHash -> must still be rejected mechanically
    const blocked = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID,
        sessionSelectionToken: listAgain.sessionSelectionToken,
        title: "Add MCP Objectives endpoint",
        definitionOfDone: "All tests pass and endpoint serves live docs",
      },
    })
    expect(blocked.result.isError).toBe(true)
    const blockedBody = JSON.parse(blocked.result.content[0].text)
    expect(blockedBody.error).toBe("READ_BEFORE_WRITE_REQUIRED")

    // Now write WITH protocolHash + sessionSelectionToken -> succeeds in investigating (approvedByUser: false)
    const setPrimary = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        sessionSelectionToken: listAgain.sessionSelectionToken,
        title: "Implement feature X",
        definitionOfDone: "Feature X implemented and verified by bun test",
        plannedSecondaryCount: 1,
      },
    })
    expect(setPrimary.result.isError).toBeUndefined()
    const poRes = JSON.parse(setPrimary.result.content[0].text)
    expect(poRes.ok).toBe(true)
    expect(poRes.status).toBe("investigating")
    expect(poRes.approvedByUser).toBe(false)

    // Add SO-1
    const addSo = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_add_secondary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        title: "Create schema and core handler",
        rationale: "Required foundation before exposing transport layers",
        delegation: { mode: "main", justification: "Small tightly coupled schema definition" },
      },
    })
    expect(JSON.parse(addSo.result.content[0].text).ok).toBe(true)

    // Present plan -> freezes in presented_awaiting_confirmation with approvedByUser: false
    const presented = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_present_plan",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        reason: "Research complete; ready for OpenCode execution",
      },
    })
    const presentedBody = JSON.parse(presented.result.content[0].text)
    expect(presentedBody.ok).toBe(true)
    expect(presentedBody.status).toBe("presented_awaiting_confirmation")
    expect(presentedBody.approvedByUser).toBe(false)
  })

  test("blocks execution transitions and follows Fresh Session handoff lineage on status/report", async () => {
    const { sessions, adapter } = createHarness()
    const handler = await createObjectivesMcpWebHandler(adapter)

    const guide = buildExternalProtocolGuide()
    const created = await adapter.createSession("/tmp/objectives-mcp-test", "Original Planning Session")
    const originID = created.id
    createdSessionIDs.push(originID)

    await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID: originID,
      action: "set_primary",
      payload: {
        title: "Refactor billing pipeline",
        definitionOfDone: "Unit tests green and projection exported",
        plannedSecondaryCount: 1,
      },
    })
    await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID: originID,
      action: "add_secondary",
      payload: {
        title: "Implement retry queue",
        rationale: "Prevents lost billing events on transient failures",
      },
    })

    // External client cannot transition SO-1 to exploring or resolved
    const illegalTransition = await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID: originID,
      action: "update_secondary",
      payload: { id: "SO-1", status: "exploring" },
    })
    expect(illegalTransition.ok).toBe(false)
    expect(illegalTransition.error).toBe("EXECUTION_TRANSITION_BLOCKED")

    // External client cannot complete_primary before user approval
    const illegalClose = await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID: originID,
      action: "complete_primary",
      payload: { validationProof: "Should fail without user approval" },
    })
    expect(illegalClose.ok).toBe(false)
    expect(illegalClose.error).toBe("PLAN_APPROVAL_REQUIRED")

    // Simulate OpenCode approving in a Fresh Session (child session with originSessionID)
    const childID = "sess-exec-fresh-1"
    createdSessionIDs.push(childID)
    const originPo = getObjectives(originID)!
    const childPo = {
      ...JSON.parse(JSON.stringify(originPo)),
      status: "resolved",
      approvedByUser: true,
      originSessionID: originID,
      secondaries: [
        {
          ...originPo.secondaries[0],
          status: "resolved",
          validationProof: "bun test packages/core/test/billing.test.ts -> 12 pass, 0 fail",
        },
      ],
    }
    sessions.set(childID, {
      id: childID,
      title: "Execution Fresh Session",
      directory: "/tmp/objectives-mcp-test",
      metadata: { objectives: childPo },
    })

    // Once approved, re-presenting the plan is blocked with PLAN_ALREADY_APPROVED
    originPo.approvedByUser = true
    originPo.status = "exploring"
    const lockedPresent = await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID: originID,
      action: "present_plan",
      followHandoff: false,
      payload: { reason: "Should not re-present an already approved plan" },
    })
    expect(lockedPresent.ok).toBe(false)
    expect(lockedPresent.error).toBe("PLAN_ALREADY_APPROVED")

    // External client queries status using the ORIGINAL planning sessionID -> resolves child session automatically
    const statusRes = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_status",
      arguments: { sessionID: originID },
    })
    const statusBody = JSON.parse(statusRes.result.content[0].text)
    expect(statusBody.found).toBe(true)
    expect(statusBody.requestedSessionID).toBe(originID)
    expect(statusBody.resolvedSessionID).toBe(childID)
    expect(statusBody.handedOffToSessionID).toBe(childID)
    expect(statusBody.lineage).toEqual([originID, childID])
    expect(statusBody.status).toBe("resolved")
    expect(statusBody.tree.secondaries[0].validationProof).toContain("12 pass, 0 fail")

    // External client exports markdown report -> follows lineage and includes projection
    const reportRes = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_export_report",
      arguments: { sessionID: originID },
    })
    const reportBody = JSON.parse(reportRes.result.content[0].text)
    expect(reportBody.found).toBe(true)
    expect(reportBody.resolvedSessionID).toBe(childID)
    expect(reportBody.projectionMarkdown).toContain("Refactor billing pipeline")
    expect(reportBody.projectionMarkdown).toContain("Implement retry queue")
    expect(guide.protocolVersion).toBe("2.0")
  })

  test("supports approve_only (no auto-prompt) followed by MCP progress updates and complete_primary", async () => {
    const { sessions, adapter } = createHarness()
    const handler = await createObjectivesMcpWebHandler(adapter)
    const guide = buildExternalProtocolGuide()

    const created = await adapter.createSession("/tmp/objectives-mcp-test", "External Approved Lifecycle")
    const sessionID = created.id
    createdSessionIDs.push(sessionID)

    await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID,
      action: "set_primary",
      payload: {
        title: "Ship external lifecycle",
        definitionOfDone: "SO-1 resolved with proof and PO closed cleanly",
        plannedSecondaryCount: 1,
        dodCriteria: [
          {
            id: "D1",
            statement: "External updates and closure verified",
            verifiableBy: "bun test",
            satisfiedBy: ["SO-1"],
          },
        ],
      },
    })
    await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID,
      action: "add_secondary",
      payload: {
        title: "Implement approved-plan updates",
        rationale: "Allows external MCP clients to update and close plans after human approval",
        delegation: { mode: "main", justification: "Cohesive change across external objectives handler" },
      },
    })
    await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID,
      action: "present_plan",
      payload: { reason: "Ready for human approve_only" },
    })

    // User approves inside OpenCode with mode: "approve_only" -> MUST NOT call session.prompt,
    // and notifies an active /terminalAgy PTY when available.
    let promptCalled = false
    const agyNotices: Array<{ sessionID: string; text: string }> = []
    const handoffRes = await executeMechanicalPlanHandoff(
      { sessionID, mode: "approve_only" },
      {
        session: {
          async get({ sessionID: sid }: { sessionID: string }) {
            return sessions.get(sid)
          },
          async update({ sessionID: sid, metadata }: { sessionID: string; metadata: Record<string, unknown> }) {
            const target = sessions.get(sid)
            if (target) target.metadata = { ...target.metadata, ...metadata }
          },
          async prompt() {
            promptCalled = true
          },
        },
        experimental: {
          terminal: {
            async notifyAgy(input: { sessionID: string; text: string }) {
              agyNotices.push(input)
              return { notified: true, ptyID: "pty_persistent_1" }
            },
          },
        },
      },
    )
    expect(handoffRes.ok).toBe(true)
    expect(handoffRes.compacted).toBe(false)
    expect(promptCalled).toBe(false)
    expect(handoffRes.notifiedAgy).toEqual({ notified: true, ptyID: "pty_persistent_1" })
    expect(agyNotices).toHaveLength(1)
    expect(agyNotices[0]?.sessionID).toBe(sessionID)
    expect(agyNotices[0]?.text).not.toContain("\n")
    expect(agyNotices[0]?.text).toContain("objectives_update_secondary")
    expect(agyNotices[0]?.text).toContain("objectives_complete_primary")
    expect(getObjectives(sessionID)?.approvedByUser).toBe(true)
    expect(getObjectives(sessionID)?.status).toBe("exploring")

    // Now external MCP client can transition SO-1 -> exploring -> resolved (still requiring validationProof!)
    const exploring = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_update_secondary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        id: "SO-1",
        status: "exploring",
      },
    })
    expect(JSON.parse(exploring.result.content[0].text).ok).toBe(true)

    const missingProof = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_update_secondary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        id: "SO-1",
        status: "resolved",
      },
    })
    expect(missingProof.result.isError).toBe(true)

    const resolvedSo = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_update_secondary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        id: "SO-1",
        status: "resolved",
        validationProof: "bun test packages/core/test/mcp/objectives-mcp-server.test.ts -> PASS",
      },
    })
    expect(JSON.parse(resolvedSo.result.content[0].text).ok).toBe(true)

    // Close PO via MCP -> infers D1 proofRef from SO-1 and passes compliance audit
    const closedPo = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_complete_primary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
        validationProof: "All tests pass and audit clean",
      },
    })
    const closedBody = JSON.parse(closedPo.result.content[0].text)
    expect(closedBody.ok).toBe(true)
    expect(closedBody.status).toBe("resolved")
  })

  test("proxies Skills (on-demand + search), Instructions, and Downstream MCPs (on-demand + transparent prefixed)", async () => {
    const { adapter } = createHarness()
    const calledTools: Array<{ server: string; name: string; args?: Record<string, unknown> }> = []

    const gatewayAdapter: ObjectivesMcpAdapter = {
      ...adapter,
      async listSkills() {
        return [
          {
            id: "unit-tests",
            name: "unit-tests",
            description: "Fast reliable Bun unit tests without flaky sleeps",
            source: "/repo/.opencode/skills/unit-tests/SKILL.md",
          },
          {
            id: "pull-request",
            name: "pull-request",
            description: "Prepare clean conventional pull requests",
            source: "/repo/.opencode/skills/pull-request/SKILL.md",
          },
        ]
      },
      async readSkill(_dir, skillID, file) {
        return {
          skillID,
          file: file ?? "SKILL.md",
          content: `# Full body for ${skillID} (${file ?? "SKILL.md"})`,
        }
      },
      async listInstructions() {
        return [
          { path: "/repo/AGENTS.md", content: "Always run bun run check before finishing." },
          { path: "/home/.config/AGENTS.md", content: "Global user rules." },
        ]
      },
      async listMcpServers() {
        return [
          { name: "github", status: "connected", toolCount: 2, resourceCount: 1 },
          { name: "opencode-objectives", status: "connected", toolCount: 18, resourceCount: 2 },
        ]
      },
      async listMcpTools() {
        return [
          {
            server: "github",
            name: "search_code",
            description: "Search source code across GitHub repositories",
            inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
          },
          {
            server: "github",
            name: "get_issue",
            description: "Fetch issue details by number",
            inputSchema: { type: "object", properties: { number: { type: "number" } } },
          },
          {
            server: "opencode-objectives",
            name: "objectives_set_primary",
            description: "Must be filtered out to prevent recursion",
          },
        ]
      },
      async callMcpTool(_dir, input) {
        calledTools.push(input)
        return { content: [{ type: "text", text: `proxied:${input.server}:${input.name}` }] }
      },
      async listMcpResources() {
        return [
          { server: "github", uri: "github://repo/readme", name: "README", description: "Repo readme" },
          { server: "opencode-objectives", uri: "objectives://protocol/guide", name: "Self" },
        ]
      },
      async readMcpResource(_dir, input) {
        return { uri: input.uri, text: `resource:${input.server}:${input.uri}` }
      },
    }

    // 1. Default mode (on-demand proxy tools, no transparent prefixed tools in tools/list)
    const onDemandHandler = await createObjectivesMcpWebHandler(gatewayAdapter)
    const defaultTools = (await callMcpJsonRpc(onDemandHandler, "tools/list")).result.tools as Array<{ name: string }>
    const defaultNames = defaultTools.map((t) => t.name)
    expect(defaultNames).toContain("opencode_skills_list")
    expect(defaultNames).toContain("opencode_skill_read")
    expect(defaultNames).toContain("opencode_instructions_list")
    expect(defaultNames).toContain("opencode_mcp_list_servers")
    expect(defaultNames).toContain("opencode_mcp_list_tools")
    expect(defaultNames).toContain("opencode_mcp_call_tool")
    expect(defaultNames).not.toContain(formatProxyToolName("github", "search_code"))

    // Skills progressive search (no full body in list)
    const skillsRes = await callMcpJsonRpc(onDemandHandler, "tools/call", {
      name: "opencode_skills_list",
      arguments: { query: "bun unit" },
    })
    const skillsBody = JSON.parse(skillsRes.result.content[0].text)
    expect(skillsBody.total).toBe(2)
    expect(skillsBody.returned).toBe(1)
    expect(skillsBody.skills[0].id).toBe("unit-tests")
    expect(skillsBody.skills[0].content).toBeUndefined()

    // On-demand skill read via tool and via resource template
    const skillRead = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_skill_read",
          arguments: { skillID: "unit-tests" },
        })
      ).result.content[0].text,
    )
    expect(skillRead.content).toContain("Full body for unit-tests")

    const skillResource = await callMcpJsonRpc(onDemandHandler, "resources/read", {
      uri: `${OPENCODE_SKILL_RESOURCE_PREFIX}unit-tests`,
    })
    expect(skillResource.result.contents[0].text).toContain("Full body for unit-tests")

    // Instructions compact preview by default, full content on demand + resource
    const instrPreview = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_instructions_list",
          arguments: {},
        })
      ).result.content[0].text,
    )
    expect(instrPreview.instructions[0].content).toBeUndefined()
    expect(instrPreview.instructions[0].preview).toContain("bun run check")

    const instrResource = await callMcpJsonRpc(onDemandHandler, "resources/read", {
      uri: OPENCODE_INSTRUCTIONS_RESOURCE_URI,
    })
    expect(instrResource.result.contents[0].text).toContain("Always run bun run check")

    // Downstream MCP servers list filters self-recursion
    const serversBody = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_mcp_list_servers",
          arguments: {},
        })
      ).result.content[0].text,
    )
    expect(serversBody.servers.map((s: { name: string }) => s.name)).toEqual(["github"])

    // Downstream MCP tools search: compact by default (no inputSchema), schema on demand
    const toolsCompact = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_mcp_list_tools",
          arguments: { query: "search" },
        })
      ).result.content[0].text,
    )
    expect(toolsCompact.returned).toBe(1)
    expect(toolsCompact.tools[0].name).toBe("search_code")
    expect(toolsCompact.tools[0].inputSchema).toBeUndefined()

    const toolsWithSchema = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_mcp_list_tools",
          arguments: { server: "github", query: "search", includeSchema: true },
        })
      ).result.content[0].text,
    )
    expect(toolsWithSchema.tools[0].inputSchema.required).toEqual(["q"])

    // On-demand proxy call + self-recursion block
    const callRes = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_mcp_call_tool",
          arguments: { server: "github", tool: "search_code", arguments: { q: "opencode" } },
        })
      ).result.content[0].text,
    )
    expect(callRes.result.content[0].text).toBe("proxied:github:search_code")

    const selfBlocked = await callMcpJsonRpc(onDemandHandler, "tools/call", {
      name: "opencode_mcp_call_tool",
      arguments: { server: "opencode-objectives", tool: "objectives_set_primary" },
    })
    expect(selfBlocked.result.isError).toBe(true)
    expect(JSON.parse(selfBlocked.result.content[0].text).error).toBe("RECURSIVE_MCP_BLOCKED")

    // Resources proxy
    const resList = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_mcp_list_resources",
          arguments: {},
        })
      ).result.content[0].text,
    )
    expect(resList.resources.map((r: { uri: string }) => r.uri)).toEqual(["github://repo/readme"])

    const resRead = JSON.parse(
      (
        await callMcpJsonRpc(onDemandHandler, "tools/call", {
          name: "opencode_mcp_read_resource",
          arguments: { server: "github", uri: "github://repo/readme" },
        })
      ).result.content[0].text,
    )
    expect(resRead.result.text).toBe("resource:github:github://repo/readme")

    // 2. Transparent prefixed mode (`exposeMcpTools: true`)
    const transparentHandler = await createObjectivesMcpWebHandler(gatewayAdapter, { exposeMcpTools: true })
    const transparentTools = (await callMcpJsonRpc(transparentHandler, "tools/list")).result.tools as Array<{
      name: string
    }>
    const transparentNames = transparentTools.map((t) => t.name)
    expect(transparentNames).toContain("mcp_github__search_code")
    expect(transparentNames).toContain("mcp_github__get_issue")
    expect(transparentNames).not.toContain("mcp_opencode-objectives__objectives_set_primary")

    const directProxyCall = JSON.parse(
      (
        await callMcpJsonRpc(transparentHandler, "tools/call", {
          name: "mcp_github__search_code",
          arguments: { q: "transparent" },
        })
      ).result.content[0].text,
    )
    expect(directProxyCall.server).toBe("github")
    expect(directProxyCall.tool).toBe("search_code")
    expect(calledTools.at(-1)).toEqual({ server: "github", name: "search_code", args: { q: "transparent" } })
  })

  test("lists sessions with query, filter, eligibility, busy state, and supports safe new-plan creation on existing sessions", async () => {
    const mockSessions: Array<{
      id: string
      title?: string
      directory?: string
      updatedAt?: number
      objectivesStatus?: string
      objectivesTitle?: string
      approvedByUser?: boolean
      isBusy?: boolean
    }> = [
      { id: "ses_no_plan", title: "Historia tecnica GCRS_RV", directory: "/repo/test", updatedAt: 400 },
      {
        id: "ses_resolved",
        title: "Migracion OIPA",
        directory: "/repo/test",
        updatedAt: 300,
        objectivesStatus: "resolved",
        objectivesTitle: "Plan resuelto previo",
        approvedByUser: true,
      },
      {
        id: "ses_draft",
        title: "Borrador pendiente",
        directory: "/repo/test",
        updatedAt: 200,
        objectivesStatus: "presented_awaiting_confirmation",
        objectivesTitle: "Plan borrador",
        approvedByUser: false,
      },
      {
        id: "ses_active",
        title: "Feature en ejecucion",
        directory: "/repo/test",
        updatedAt: 150,
        objectivesStatus: "exploring",
        objectivesTitle: "Plan activo sin terminar",
        approvedByUser: true,
      },
      {
        id: "ses_busy",
        title: "Sesion streameando",
        directory: "/repo/test",
        updatedAt: 100,
        isBusy: true,
      },
    ]

    const busyIds = new Set(["ses_busy"])
    const customAdapter: ObjectivesMcpAdapter = {
      defaultDirectory: "/repo/test",
      getGuide: async () => buildExternalProtocolGuide(),
      listSessions: async (_directory, limit = 20) => mockSessions.slice(0, limit),
      createSession: async (directory, title) => ({ id: "ses_new", title, directory, updatedAt: 500 }),
      applyPlanningAction: async (_directory, input) => {
        if (input.action !== "audit" && busyIds.has(input.sessionID)) {
          return {
            ok: false,
            sessionID: input.sessionID,
            message: `Session ${input.sessionID} is currently executing in OpenCode.`,
            error: "SESSION_BUSY",
          }
        }
        return executeExternalPlanningAction(input)
      },
      getStatus: async (_directory, input) => getExternalObjectivesStatus(input),
      exportReport: async (_directory, input) => exportExternalObjectivesReport(input),
    }

    const handler = await createObjectivesMcpWebHandler(customAdapter)

    // 1. Guide documents session selection (Options A-D + Create new plan) and replaceActivePlan
    const guideRes = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_protocol_guide",
      arguments: {},
    })
    const guide = JSON.parse(guideRes.result.content[0].text)
    expect(guide.guideMarkdown).toContain("Option A")
    expect(guide.guideMarkdown).toContain("Option B")
    expect(guide.guideMarkdown).toContain("Option C")
    expect(guide.guideMarkdown).toContain("Option D")
    expect(guide.guideMarkdown).toContain("replaceActivePlan")
    const protocolHash = guide.protocolHash as string
    const reList = async () =>
      JSON.parse(
        (await callMcpJsonRpc(handler, "tools/call", { name: "objectives_list_sessions", arguments: {} })).result
          .content[0].text,
      )

    // 2. List all sessions with derived eligibility fields
    const allList = JSON.parse(
      (await callMcpJsonRpc(handler, "tools/call", { name: "objectives_list_sessions", arguments: {} })).result
        .content[0].text,
    )
    expect(allList.count).toBe(5)
    const byId = new Map<string, Record<string, unknown>>(
      allList.sessions.map((s: Record<string, unknown>) => [String(s.id), s]),
    )
    expect(byId.get("ses_no_plan")?.planEligibility).toBe("no_plan")
    expect(byId.get("ses_no_plan")?.canStartNewPlan).toBe(true)
    expect(byId.get("ses_no_plan")?.hasActivePlan).toBe(false)

    expect(byId.get("ses_resolved")?.planEligibility).toBe("previous_plan_resolved")
    expect(byId.get("ses_resolved")?.canStartNewPlan).toBe(true)
    expect(byId.get("ses_resolved")?.hasActivePlan).toBe(false)

    expect(byId.get("ses_draft")?.planEligibility).toBe("unapproved_draft")
    expect(byId.get("ses_draft")?.canStartNewPlan).toBe(true)
    expect(byId.get("ses_draft")?.hasActivePlan).toBe(true)

    expect(byId.get("ses_active")?.planEligibility).toBe("active_approved_plan")
    expect(byId.get("ses_active")?.canStartNewPlan).toBe(false)
    expect(byId.get("ses_active")?.hasActivePlan).toBe(true)

    expect(byId.get("ses_busy")?.isBusy).toBe(true)
    expect(byId.get("ses_busy")?.canStartNewPlan).toBe(false)

    // 3. Filter eligible + search by name (query)
    const eligibleList = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_list_sessions",
          arguments: { filter: "eligible" },
        })
      ).result.content[0].text,
    )
    expect(eligibleList.sessions.map((s: { id: string }) => s.id)).toEqual([
      "ses_no_plan",
      "ses_resolved",
      "ses_draft",
    ])

    const queryList = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_list_sessions",
          arguments: { query: "gcrs_rv" },
        })
      ).result.content[0].text,
    )
    expect(queryList.sessions.map((s: { id: string }) => s.id)).toEqual(["ses_no_plan"])

    // 3b. Mechanical session-selection gate on objectives_create_session
    expect(allList.eligibleCount).toBe(3)
    expect(allList.sessionSelectionToken).toBeString()

    // Stale token (from an earlier listing) is rejected with SESSION_LIST_REQUIRED
    const staleCreate = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: { title: "Stale", protocolHash, sessionSelectionToken: allList.sessionSelectionToken + "f" },
    })
    expect(staleCreate.result.isError).toBe(true)
    expect(JSON.parse(staleCreate.result.content[0].text).error).toBe("SESSION_LIST_REQUIRED")

    // Fresh listing + eligible sessions exist -> creating without user confirmation is blocked
    const freshList = await reList()
    const unconfirmedCreate = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: {
        title: "Unconfirmed",
        protocolHash,
        sessionSelectionToken: freshList.sessionSelectionToken,
      },
    })
    expect(unconfirmedCreate.result.isError).toBe(true)
    const unconfirmedBody = JSON.parse(unconfirmedCreate.result.content[0].text)
    expect(unconfirmedBody.error).toBe("USER_SESSION_CHOICE_REQUIRED")
    expect(unconfirmedBody.eligibleCount).toBe(3)

    // Placeholder evidence is rejected even with userConfirmedNewSession: true
    const placeholderCreate = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: {
        title: "Placeholder",
        protocolHash,
        sessionSelectionToken: (await reList()).sessionSelectionToken,
        userConfirmedNewSession: true,
        userDecisionEvidence: "ok",
      },
    })
    expect(placeholderCreate.result.isError).toBe(true)
    expect(JSON.parse(placeholderCreate.result.content[0].text).error).toBe("USER_SESSION_CHOICE_REQUIRED")

    // Explicit non-placeholder user decision -> allowed
    const confirmedCreate = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: {
        title: "Confirmed",
        protocolHash,
        sessionSelectionToken: (await reList()).sessionSelectionToken,
        userConfirmedNewSession: true,
        userDecisionEvidence:
          "User said: none of the listed sessions fit this task, please create a brand new session for it.",
      },
    })
    expect(confirmedCreate.result.isError).toBeUndefined()
    expect(JSON.parse(confirmedCreate.result.content[0].text).session.id).toBe("ses_new")

    // 4. Busy session guard
    const busyRes = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID: "ses_busy",
        protocolHash,
        sessionSelectionToken: (await reList()).sessionSelectionToken,
        title: "Plan en sesion ocupada",
        definitionOfDone: "Debe rechazarse por SESSION_BUSY.",
      },
    })
    expect(busyRes.result.isError).toBe(true)
    expect(JSON.parse(busyRes.result.content[0].text).error).toBe("SESSION_BUSY")

    // 5. Existing session with no plan -> previousPlanState: 'none', then replace draft -> 'unapproved_draft'
    const reuseSid = `ses-reuse-${Date.now()}`
    const firstPlan = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_set_primary",
          arguments: {
            sessionID: reuseSid,
            protocolHash,
            sessionSelectionToken: (await reList()).sessionSelectionToken,
            title: "Plan inicial",
            definitionOfDone: "Completar plan inicial.",
            plannedSecondaryCount: 1,
          },
        })
      ).result.content[0].text,
    )
    expect(firstPlan.ok).toBe(true)
    expect(firstPlan.previousPlanState).toBe("none")

    const replacedDraft = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_set_primary",
          arguments: {
            sessionID: reuseSid,
            protocolHash,
            sessionSelectionToken: (await reList()).sessionSelectionToken,
            title: "Plan inicial revisado",
            definitionOfDone: "Completar plan revisado.",
            plannedSecondaryCount: 1,
          },
        })
      ).result.content[0].text,
    )
    expect(replacedDraft.ok).toBe(true)
    expect(replacedDraft.previousPlanState).toBe("unapproved_draft")
    expect(replacedDraft.previousPlanTitle).toBe("Plan inicial")

    // 6. Approved active unfinished plan: blocked by default, allowed with replaceActivePlan: true
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_add_secondary",
      arguments: {
        sessionID: reuseSid,
        protocolHash,
        title: "SO activo",
        rationale: "Tarea pendiente del plan activo.",
        delegation: { mode: "main", justification: "Ejecucion directa en hilo principal." },
      },
    })
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_present_plan",
      arguments: { sessionID: reuseSid, protocolHash },
    })
    const fakeSession = { id: reuseSid, title: "Sesion reutilizada", directory: "/repo/test", metadata: {} as Record<string, unknown> }
    const approveSession = () =>
      executeMechanicalPlanHandoff(
        { sessionID: reuseSid, mode: "approve_only" },
        {
          session: {
            async get() {
              return fakeSession
            },
            async update({ metadata }: { sessionID: string; metadata: Record<string, unknown> }) {
              fakeSession.metadata = { ...fakeSession.metadata, ...metadata }
              return fakeSession
            },
          },
        },
      )
    await approveSession()

    const blockedActive = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID: reuseSid,
        protocolHash,
        sessionSelectionToken: (await reList()).sessionSelectionToken,
        title: "Nuevo plan sin confirmacion",
        definitionOfDone: "Debe bloquearse por defecto.",
      },
    })
    expect(blockedActive.result.isError).toBe(true)
    const blockedBody = JSON.parse(blockedActive.result.content[0].text)
    expect(blockedBody.error).toBe("PLAN_ALREADY_APPROVED")
    expect(blockedBody.previousPlanTitle).toBe("Plan inicial revisado")

    const forcedNewPlan = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_set_primary",
          arguments: {
            sessionID: reuseSid,
            protocolHash,
            sessionSelectionToken: (await reList()).sessionSelectionToken,
            title: "Plan inicial revisado",
            definitionOfDone: "Plan completamente nuevo tras confirmacion explicita.",
            plannedSecondaryCount: 1,
            replaceActivePlan: true,
          },
        })
      ).result.content[0].text,
    )
    expect(forcedNewPlan.ok).toBe(true)
    expect(forcedNewPlan.status).toBe("investigating")
    expect(forcedNewPlan.approvedByUser).toBe(false)
    expect(forcedNewPlan.previousPlanState).toBe("active_replaced")
    expect(forcedNewPlan.previousPlanTitle).toBe("Plan inicial revisado")
    expect(forcedNewPlan.tree.secondaries).toEqual([])

    // 7. Resolved plan -> new plan starts cleanly with previousPlanState: 'resolved'
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_add_secondary",
      arguments: {
        sessionID: reuseSid,
        protocolHash,
        title: "SO unico",
        rationale: "Tarea para cerrar el plan.",
        delegation: { mode: "main", justification: "Ejecucion directa en hilo principal." },
      },
    })
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_present_plan",
      arguments: { sessionID: reuseSid, protocolHash },
    })
    await approveSession()
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_update_secondary",
      arguments: {
        sessionID: reuseSid,
        protocolHash,
        id: "SO-1",
        status: "exploring",
        delegation: { mode: "main", justification: "Ejecucion directa en hilo principal." },
      },
    })
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_update_secondary",
      arguments: {
        sessionID: reuseSid,
        protocolHash,
        id: "SO-1",
        status: "resolved",
        validationProof: "bun test -> 1 pass, 0 fail",
      },
    })
    const completed = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_complete_primary",
          arguments: {
            sessionID: reuseSid,
            protocolHash,
            validationProof: "Plan cerrado con pruebas verificadas.",
          },
        })
      ).result.content[0].text,
    )
    expect(completed.ok).toBe(true)
    expect(completed.status).toBe("resolved")

    const afterResolved = JSON.parse(
      (
        await callMcpJsonRpc(handler, "tools/call", {
          name: "objectives_set_primary",
          arguments: {
            sessionID: reuseSid,
            protocolHash,
            sessionSelectionToken: (await reList()).sessionSelectionToken,
            title: "Plan inicial revisado",
            definitionOfDone: "Nuevo ciclo tras plan resuelto.",
            plannedSecondaryCount: 1,
          },
        })
      ).result.content[0].text,
    )
    expect(afterResolved.ok).toBe(true)
    expect(afterResolved.status).toBe("investigating")
    expect(afterResolved.approvedByUser).toBe(false)
    expect(afterResolved.previousPlanState).toBe("resolved")
    expect(afterResolved.previousPlanTitle).toBe("Plan inicial revisado")
    expect(afterResolved.tree.secondaries).toEqual([])
    clearSessionObjectives(reuseSid)
  })
})

describe("objectives_get_conversation tool", () => {
  test("is registered in tools/list with sessionID required and env-var tip", async () => {
    const { adapter } = createHarness()
    const handler = await createObjectivesMcpWebHandler(adapter)
    const listedTools = await callMcpJsonRpc(handler, "tools/list")
    const tools = listedTools.result.tools as Array<{
      name: string
      description?: string
      inputSchema?: { required?: string[]; properties?: Record<string, unknown> }
    }>
    const conversationTool = tools.find((t) => t.name === "objectives_get_conversation")
    expect(conversationTool).toBeDefined()
    expect(conversationTool!.inputSchema?.required).toEqual(["sessionID"])
    expect(conversationTool!.inputSchema?.properties).toHaveProperty("scope")
    expect(conversationTool!.description).toContain("OPENCODE_SESSION_ID")
  })

  test("rejects missing sessionID and reports UNAVAILABLE without adapter capability", async () => {
    const { adapter } = createHarness()
    const handler = await createObjectivesMcpWebHandler(adapter)

    // createHarness adapter intentionally has no getConversation (same capability gate as postMessage).
    const unavailable = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_conversation",
      arguments: {},
    })
    expect(unavailable.result.isError).toBe(true)
    expect(JSON.parse(unavailable.result.content[0].text).error).toBe("UNAVAILABLE")

    const spyAdapter: ObjectivesMcpAdapter = {
      ...adapter,
      getConversation: async (_directory, input): Promise<ObjectivesMcpGetConversationOutput> => ({
        ok: true,
        sessionID: input.sessionID,
        messages: [],
        meta: { compacted: false, totalMessages: 0, returnedMessages: 0, truncated: false, hasMore: false },
      }),
    }
    const capableHandler = await createObjectivesMcpWebHandler(spyAdapter)
    const missing = await callMcpJsonRpc(capableHandler, "tools/call", {
      name: "objectives_get_conversation",
      arguments: {},
    })
    expect(missing.result.isError).toBe(true)
    expect(JSON.parse(missing.result.content[0].text).error).toBe("INVALID_SESSION_ID")
  })

  test("maps contract defaults, forwards explicit options, and drops invalid values before the adapter", async () => {
    const { adapter } = createHarness()
    const calls: Array<{ directory: string; input: ObjectivesMcpGetConversationInput }> = []
    const spyAdapter: ObjectivesMcpAdapter = {
      ...adapter,
      getConversation: async (directory, input): Promise<ObjectivesMcpGetConversationOutput> => {
        calls.push({ directory, input })
        return {
          ok: true,
          sessionID: input.sessionID,
          messages: [],
          meta: { compacted: false, totalMessages: 0, returnedMessages: 0, truncated: false, hasMore: false },
        }
      },
    }
    const handler = await createObjectivesMcpWebHandler(spyAdapter)

    // Defaults: scope since_compaction, followHandoff true; formatting options left undefined so the
    // single source of truth for their defaults stays in ConversationFormat.formatConversation.
    const defaultCall = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_conversation",
      arguments: { sessionID: "ses_default" },
    })
    expect(defaultCall.result.isError).toBeUndefined()
    expect(defaultCall.result.content[0].text).toContain("\"messages\"")
    expect(calls[0].directory).toBe("/tmp/objectives-mcp-test")
    expect(calls[0].input).toEqual({ sessionID: "ses_default", scope: "since_compaction", followHandoff: true })

    // Explicit values pass through unchanged, including directory scoping.
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_conversation",
      arguments: {
        sessionID: "ses_full",
        directory: "/custom/dir",
        scope: "full",
        tools: "bash",
        toolNames: ["shell", "read", 42, ""],
        includeReasoning: true,
        includeSystem: true,
        limit: 5,
        offset: 3,
        order: "oldest",
        maxCharsPerMessage: 100,
        maxToolOutputChars: 50,
        maxTotalChars: 500,
        followHandoff: false,
      },
    })
    expect(calls[1].directory).toBe("/custom/dir")
    expect(calls[1].input).toEqual({
      sessionID: "ses_full",
      scope: "full",
      followHandoff: false,
      tools: "bash",
      toolNames: ["shell", "read"],
      includeReasoning: true,
      includeSystem: true,
      limit: 5,
      offset: 3,
      order: "oldest",
      maxCharsPerMessage: 100,
      maxToolOutputChars: 50,
      maxTotalChars: 500,
    })

    // Invalid enum/number values are dropped instead of forwarded.
    await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_get_conversation",
      arguments: {
        sessionID: "ses_garbage",
        scope: "everything",
        tools: "verbose",
        limit: 0,
        offset: -2,
        order: "random",
      },
    })
    expect(calls[2].input).toEqual({ sessionID: "ses_garbage", scope: "since_compaction", followHandoff: true })

    // Adapter-level failures (ok: false) surface as tool errors with the structured payload.
    const failingAdapter: ObjectivesMcpAdapter = {
      ...adapter,
      getConversation: async (_directory, input): Promise<ObjectivesMcpGetConversationOutput> => ({
        ok: false,
        sessionID: input.sessionID,
        error: "NOT_FOUND",
        message: `Session ${input.sessionID} was not found.`,
      }),
    }
    const failingHandler = await createObjectivesMcpWebHandler(failingAdapter)
    const notFound = await callMcpJsonRpc(failingHandler, "tools/call", {
      name: "objectives_get_conversation",
      arguments: { sessionID: "ses_missing" },
    })
    expect(notFound.result.isError).toBe(true)
    expect(JSON.parse(notFound.result.content[0].text).error).toBe("NOT_FOUND")
  })

  test("live protocol guide documents objectives_get_conversation with defaults and OPENCODE_SESSION_ID", () => {
    const guide = buildExternalProtocolGuide()
    expect(guide.guideMarkdown).toContain("objectives_get_conversation")
    expect(guide.guideMarkdown).toContain("OPENCODE_SESSION_ID")
    expect(guide.guideMarkdown).toContain("since_compaction")
    expect(guide.guideMarkdown).toContain("maxTotalChars")
  })
})
