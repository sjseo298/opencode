import { afterEach, describe, expect, test } from "bun:test"
import {
  createObjectivesMcpWebHandler,
  OBJECTIVES_PROTOCOL_RESOURCE_URI,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpSessionSummary,
} from "../../src/mcp/objectives-server"
import {
  clearSessionObjectives,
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
    // Execution-only actions must never be exposed to external MCP clients
    expect(toolNames).not.toContain("objectives_resume_plan")
    expect(toolNames).not.toContain("objectives_approve_plan")
    expect(toolNames).not.toContain("objectives_complete_primary")

    const resources = await callMcpJsonRpc(handler, "resources/list")
    expect(resources.result.resources.map((r: { uri: string }) => r.uri)).toContain(OBJECTIVES_PROTOCOL_RESOURCE_URI)

    const created = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_create_session",
      arguments: { title: "External Research Plan" },
    })
    const createdPayload = JSON.parse(created.result.content[0].text)
    const sessionID = createdPayload.session.id as string
    createdSessionIDs.push(sessionID)

    // Attempt write BEFORE reading guide -> must be rejected mechanically
    const blocked = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID,
        title: "Add MCP Objectives endpoint",
        definitionOfDone: "All tests pass and endpoint serves live docs",
      },
    })
    expect(blocked.result.isError).toBe(true)
    const blockedBody = JSON.parse(blocked.result.content[0].text)
    expect(blockedBody.error).toBe("READ_BEFORE_WRITE_REQUIRED")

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

    // Now write WITH protocolHash -> succeeds in investigating (approvedByUser: false)
    const setPrimary = await callMcpJsonRpc(handler, "tools/call", {
      name: "objectives_set_primary",
      arguments: {
        sessionID,
        protocolHash: guide.protocolHash,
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

    // Also mark origin approved to verify mutation lock once execution owns the session
    originPo.approvedByUser = true
    originPo.status = "exploring"
    const lockedWrite = await adapter.applyPlanningAction("/tmp/objectives-mcp-test", {
      sessionID: originID,
      action: "add_secondary",
      payload: { title: "Late mutation", rationale: "Should be rejected once OpenCode owns execution" },
    })
    expect(lockedWrite.ok).toBe(false)
    expect(lockedWrite.error).toBe("EXECUTION_OWNED_BY_OPENCODE")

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
})
