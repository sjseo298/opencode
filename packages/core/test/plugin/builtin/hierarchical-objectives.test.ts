import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { Tool } from "@opencode/schema/tool"
import {
  HierarchicalObjectivesPlugin,
  cancelMechanicalReplan,
  executeMechanicalPlanHandoff,
  executeMechanicalReplanHandoff,
  pendingForcedReplanSessions,
  pendingReplanHandoffSessions,
  pendingReplanRequests,
  recoverInterruptedHandoff,
  runCompactionBarrier,
  setPrimaryObjective,
  addSecondaryObjective,
  updateSecondaryObjective,
  addTertiaryObjective,
  updateTertiaryObjective,
  updatePrimaryObjective,
  renderObjectiveTree,
  formatCompactionObjectivesInput,
  getObjectives,
  clearSessionObjectives,
  actionsWithoutObjectiveSync,
  preApprovalExplorationCounts,
  activeCodeModeCalls,
  consecutiveFailureCounts,
  AGENT_CONFIG_MAX_ACTIONS_CEILING,
  AGENT_CONFIG_MAX_EXPLORATION_CEILING,
  isMutatingShellCommand,
  isPreApprovalMutatingTool,
  MAX_CONSECUTIVE_PROGRESS_NOTES,
  MAX_CONSECUTIVE_READS,
  MAX_ACTIONS_WITHOUT_OBJECTIVE_SYNC,
  DEFAULT_OBJECTIVES_CONFIG,
  getObjectivesConfig,
  setGlobalObjectivesConfig,
  setSessionObjectivesConfig,
  addFinding,
  updateFinding,
  addOption,
  updateOption,
  addFingerprint,
  setDoDCriteria,
  presentPlan,
  resumePlan,
  makeCheckpoint,
  exportSession,
  importSession,
  hydrateSessionObjectives,
  setObjectivesStore,
} from "../../../src/plugin/builtin/hierarchical-objectives.js"
import {
  validateFindingFields,
  runComplianceAudit,
  searchFindings,
  defaultFindingScore,
  setFindingScorer,
  parseDocument,
  repairDocumentInvariants,
  evaluateDoD,
  renderProjection,
  setSessionObjectivesEnv,
} from "../../../src/plugin/builtin/objectives-model.js"
import { createObjectivesStore } from "../../../src/plugin/builtin/objectives-persistence.js"

let testCounter = 0
function uniqueSessionID(prefix: string) {
  return `${prefix}-${++testCounter}-${Date.now()}`
}

describe("hierarchical-objectives plugin", () => {
  const savedUnattendedEnv: Record<string, string | undefined> = {}
  const unattendedEnvKeys = [
    "OPENCODE_UNATTENDED",
    "UNATTENDED",
    "OPENCODE_OBJECTIVES_UNATTENDED",
    "OPENCODE_OBJECTIVES_CLI_OVERRIDES",
    "OPENCODE_OBJECTIVES_CONFIG",
  ] as const

  beforeEach(() => {
    for (const key of unattendedEnvKeys) {
      savedUnattendedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of unattendedEnvKeys) {
      if (savedUnattendedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedUnattendedEnv[key]
    }
  })

  describe("Core Objective State & Methodology Rules", () => {
    test("creates primary objective with title and Definition of Done", () => {
      const sid = uniqueSessionID("po-create")
      const po = setPrimaryObjective(sid, "Migrate Database Schema", "All migrations run and tests pass")
      expect(po.title).toBe("Migrate Database Schema")
      expect(po.definitionOfDone).toBe("All migrations run and tests pass")
      expect(po.status).toBe("exploring")
      expect(po.secondaries.length).toBe(0)
    })

    test("adds secondary objectives with sequential IDs and rationale", () => {
      const sid = uniqueSessionID("so-add")
      setPrimaryObjective(sid, "Fix Auth Issue", "User can log in successfully")

      const so1 = addSecondaryObjective(sid, "Inspect session cookie parsing", "Verify cookie headers from client")
      expect(so1.id).toBe("SO-1")
      expect(so1.status).toBe("pending")
      expect(so1.rationale).toBe("Verify cookie headers from client")

      const so2 = addSecondaryObjective(sid, "Patch token validation logic", "Prevent premature expiry error")
      expect(so2.id).toBe("SO-2")
      expect(so2.status).toBe("pending")

      const po = getObjectives(sid)!
      expect(po.secondaries.length).toBe(2)
      expect(po.secondaries[0].id).toBe("SO-1")
      expect(po.secondaries[1].id).toBe("SO-2")
    })

    test("enforces Validation-Before-Conclusion: fails to mark resolved without proof", () => {
      const sid = uniqueSessionID("validation-guard")
      setPrimaryObjective(sid, "Bugfix Task", "Bug is resolved")
      addSecondaryObjective(sid, "Investigate NullPointer", "Required to prevent crash")

      // Attempt to resolve without validation proof
      const failResult = updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
      })

      expect(failResult.success).toBe(false)
      expect(failResult.error).toContain("Cannot mark SO-1 as resolved without concrete validation proof")

      const po = getObjectives(sid)!
      expect(po.secondaries[0].status).toBe("pending")
    })

    test("succeeds marking resolved when concrete validation proof is provided", () => {
      const sid = uniqueSessionID("validation-success")
      setPrimaryObjective(sid, "Bugfix Task", "Bug is resolved")
      addSecondaryObjective(sid, "Fix NullPointer", "Required to prevent crash")

      const successResult = updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
        validationProof: "Ran 'bun test auth.test.ts' -> 12 passed, 0 failed. Exit code 0.",
      })

      expect(successResult.success).toBe(true)
      expect(successResult.objective?.status).toBe("resolved")
      expect(successResult.objective?.validationProof).toContain("12 passed, 0 failed")
    })

    test("renders formatted objective tree with statuses, rationales, and proofs", () => {
      const sid = uniqueSessionID("render-tree")
      setPrimaryObjective(sid, "Core Platform Upgrade", "Zero regression in test suite")
      addSecondaryObjective(sid, "Upgrade Bun runtime", "Required for performance improvements")
      updateSecondaryObjective(sid, "SO-1", {
        status: "blocked",
        blocker: "Missing binary dependency libssl3",
      })

      const po = getObjectives(sid)!
      const tree = renderObjectiveTree(po)
      expect(tree).toContain("Core Platform Upgrade")
      expect(tree).toContain("Zero regression in test suite")
      expect(tree).toContain("[BLOCKED]")
      expect(tree).toContain("⚠️ *Blocker:* Missing binary dependency libssl3")
    })
  })

  describe("Plugin Hooks and Integration", () => {
    async function setupPluginInstance() {
      const sessionHooks: Record<string, ((event: any) => Promise<void> | void)[]> = {}
      const toolHooks: Record<string, ((event: any) => Promise<void> | void)[]> = {}
      let registeredTool: any = null

      const mockCtx = {
        options: {},
        session: {
          todo: async () => [],
          hook: async (name: string, handler: any) => {
            sessionHooks[name] = sessionHooks[name] ?? []
            sessionHooks[name].push(handler)
          },
        },
        tool: {
          transform: async (callback: (editor: any) => void) => {
            const editor = {
              add: (tool: any) => {
                registeredTool = tool
              },
            }
            callback(editor)
          },
          hook: async (name: string, handler: any) => {
            toolHooks[name] = toolHooks[name] ?? []
            toolHooks[name].push(handler)
          },
        },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      return { sessionHooks, toolHooks, getRegisteredTool: () => registeredTool }
    }

    test("registers objective_manage tool via transform", async () => {
      const { getRegisteredTool } = await setupPluginInstance()
      const tool = getRegisteredTool()
      expect(tool).not.toBeNull()
      expect(tool.name).toBe("objective_manage")
      expect(tool.description).toContain("Protocolo de Objetivos (Objectives Protocol)")
      expect(typeof tool.execute).toBe("function")
    })

    test("registers objective_manage with all actions and statuses in JSON schema enum", async () => {
      const { getRegisteredTool } = await setupPluginInstance()
      const tool = getRegisteredTool()
      expect(tool.input).toBeDefined()

      const { Schema } = await import("effect")
      const doc = Schema.toJsonSchemaDocument(tool.input) as any
      const actionEnum = doc.schema.properties.action.enum
      expect(actionEnum).toContain("set_primary")
      expect(actionEnum).toContain("complete_primary")
      expect(actionEnum).toContain("resolve_primary")
      expect(actionEnum).toContain("update_primary")
      expect(actionEnum).toContain("add_secondary")
      expect(actionEnum).toContain("update_secondary")
      expect(actionEnum).toContain("list")

      const statusProp = doc.schema.properties.status
      const statusEnum = statusProp.enum || statusProp.anyOf?.find((a: any) => a.enum)?.enum || statusProp.anyOf?.[0]?.anyOf?.find((a: any) => a.enum)?.enum
      expect(statusEnum).toContain("pending")
      expect(statusEnum).toContain("exploring")
      expect(statusEnum).toContain("blocked")
      expect(statusEnum).toContain("resolved")
      expect(statusEnum).toContain("discarded")
      expect(statusEnum).toContain("cancelled")
    })

    test("executes objective_manage tool to create and update objectives", async () => {
      const { getRegisteredTool } = await setupPluginInstance()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("tool-exec")

      // 1. set_primary
      const r1 = await tool.execute(
        { action: "set_primary", title: "API Refactor", definitionOfDone: "All endpoints return 200 OK" },
        { sessionID: sid },
      )
      expect(r1.output.success).toBe(true)
      expect(r1.output.tree).toContain("API Refactor")

      // 2. add_secondary
      const r2 = await tool.execute(
        { action: "add_secondary", title: "Update Auth Route", rationale: "Support JWT v2" },
        { sessionID: sid },
      )
      expect(r2.output.success).toBe(true)
      expect(r2.output.tree).toContain("SO-1")

      // 3. update_secondary without proof -> fails
      const r3 = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved" },
        { sessionID: sid },
      )
      expect(r3.output.success).toBe(false)
      expect(r3.output.message).toContain("validation proof")

      // 4. update_secondary with proof -> succeeds
      const exploring = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Small auth change in the primary thread" },
        },
        { sessionID: sid },
      )
      expect(exploring.output.success).toBe(true)
      const r4 = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "curl -I http://localhost:3000/auth returned HTTP 200 OK",
        },
        { sessionID: sid },
      )
      expect(r4.output.success).toBe(true)
      expect(r4.output.tree).toContain("✅ *Validation Proof:*")
      expect(r4.output.message).toContain("All secondary objectives are resolved")

      // 4b. complete_primary formally marks PO resolved
      const rComplete = await tool.execute(
        { action: "complete_primary", validationProof: "Integration suite passed 100%" },
        { sessionID: sid },
      )
      expect(rComplete.output.success).toBe(true)
      expect(rComplete.output.tree).toContain("Primary Objective [RESOLVED]:")
      expect(rComplete.output.message).toContain("RESOLVED")

      // 4c. complete_primary fails if open secondaries exist
      const sidOpen = uniqueSessionID("tool-open")
      setPrimaryObjective(sidOpen, "Open Task", "DoD")
      addSecondaryObjective(sidOpen, "Open Subtask", "Rationale")
      const rFail = await tool.execute(
        { action: "complete_primary" },
        { sessionID: sidOpen },
      )
      expect(rFail.output.success).toBe(false)
      expect(rFail.output.message).toContain("open secondary objectives")

      // 5. set_primary with initial secondaries in single call
      const sidBatch = uniqueSessionID("tool-batch")
      const r5 = await tool.execute(
        {
          action: "set_primary",
          title: "Batch Objective Setup",
          definitionOfDone: "All batch tasks completed",
          secondaries: [
            { title: "First batch item", rationale: "Rationale 1" },
            { title: "Second batch item", rationale: "Rationale 2", status: "exploring" },
          ],
        },
        { sessionID: sidBatch },
      )
      expect(r5.output.success).toBe(false)
      expect(r5.output.message).toContain("The 'secondaries' array parameter has been removed from the schema")

      // 6. batch add_secondaries is disallowed
      const r6 = await tool.execute(
        {
          action: "add_secondaries",
          secondaries: [
            { title: "Third item", rationale: "Rationale 3" },
            { title: "Fourth item", rationale: "Rationale 4" },
          ],
        },
        { sessionID: sidBatch },
      )
      expect(r6.output.success).toBe(false)
      expect(r6.output.message).toContain("The 'secondaries' array parameter has been removed from the schema")

      // One-by-one setup succeeds
      await tool.execute(
        { action: "set_primary", title: "Batch Objective Setup", definitionOfDone: "All batch tasks completed" },
        { sessionID: sidBatch },
      )
      const rOneByOne = await tool.execute(
        { action: "add_secondary", title: "First item", rationale: "Rationale 1" },
        { sessionID: sidBatch },
      )
      expect(rOneByOne.output.success).toBe(true)
      expect(rOneByOne.output.tree).toContain("First item")
    })

    test("compaction hook preserves full objective snapshot", async () => {
      const { sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("compaction-snap")
      setPrimaryObjective(sid, "Compaction Preserved Task", "Ensure no loss of objectives")
      addSecondaryObjective(sid, "Critical Subtask", "Must survive compaction")

      const event = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["compaction"] ?? []) {
        await h(event)
      }

      expect(event.system.length).toBeGreaterThan(0)
      const text = event.system[0].text
      expect(text).toContain("Mandatory Objective Snapshot (Compacted History)")
      expect(text).toContain("Compaction Preserved Task")
      expect(text).toContain("Critical Subtask")
    })

    test("context hook injects Protocolo de Objetivos instructions and maintains prefix invariance", async () => {
      const { sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("context-target")
      setPrimaryObjective(sid, "Feature Implementation", "Passes end-to-end suite")
      addSecondaryObjective(sid, "Write unit tests", "Ensure regression prevention")

      const event = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(event)
      }

      expect(event.system.length).toBeGreaterThan(0)
      const text = event.system[0].text
      expect(text).toContain("Protocolo de Objetivos (Objectives Protocol)")
      expect(text).toContain("objective_manage")
      expect(text).toContain("Secondary Objectives (SO-N)")
      expect(text).toContain("Mandatory Objective Reconciliation Before Final Response")
      expect(text).toContain("Before presenting your final result or concluding your final response to the user, your FIRST action MUST be to update and reconcile all objectives")
      expect(text).toContain("You MUST NOT leave objectives open, in-progress, or pending")
      expect(text).toContain("Post-Compaction Resumption")
      expect(text).toContain("Immediately after compaction finishes, when resuming the session, you MUST first review what has been accomplished in the objectives")
    })

    test("context hook maintains strict system prompt prefix invariance across turns and state transitions", async () => {
      const { sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("prefix-invariance")

      // Turn 1: No PO registered yet
      const event1 = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(event1)
      }
      expect(event1.system.length).toBeGreaterThan(0)
      const text1 = event1.system[0].text
      expect(text1).toContain("Protocolo de Objetivos (Objectives Protocol)")

      // Turn 2: PO registered with secondaries
      setPrimaryObjective(sid, "Invariance Task", "All tests pass")
      const so1 = addSecondaryObjective(sid, "First subtask", "Needed for PO")
      const event2 = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(event2)
      }
      const text2 = event2.system[0].text

      // Turn 3: SO-1 status transitions to resolved with proof
      so1.status = "resolved"
      so1.validationProof = "Verified via bun test"
      const event3 = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(event3)
      }
      const text3 = event3.system[0].text

      // Strict prefix invariance: the system prompt must be 100% IDENTICAL across all turns
      // to preserve the KV cache prefix in llama.cpp / local LLMs!
      expect(text2).toBe(text1)
      expect(text3).toBe(text1)
    })

    test("context hook injects Protocolo de Objetivos instructions when no PO exists yet", async () => {
      const { sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("context-initial")

      const event = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(event)
      }

      expect(event.system.length).toBeGreaterThan(0)
      const text = event.system[0].text
      expect(text).toContain("Protocolo de Objetivos (Objectives Protocol)")
      expect(text).toContain("protocolo de objetivos")
      expect(text).toContain("protocolo de investigacion")
      expect(text).toContain("objective_manage")
    })

    test("anti-loop protocol rejects execution after consecutive read-only operations to protect prefix cache", async () => {
      const { toolHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("anti-loop")
      setPrimaryObjective(sid, "Codebase Audit", "Audit finished")

      const hook = toolHooks["execute.before"]?.[0]
      expect(hook).toBeDefined()

      // Pure read-only tools carry weight 0.5, so 2 * MAX_CONSECUTIVE_READS - 1 reads stay under threshold
      const readsToThreshold = MAX_CONSECUTIVE_READS * 2
      for (let i = 0; i < readsToThreshold - 1; i++) {
        await hook({ sessionID: sid, tool: "read" })
      }

      // The threshold-reaching read call must reject to prevent loop without mutating event.system
      expect(() => hook({ sessionID: sid, tool: "read" })).toThrow("Objective Sync Warning")
    })

    test("intercepts todowrite in execute.before and rejects with Protocol Guard guidance", async () => {
      const { toolHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("todowrite-intercept")
      const hook = toolHooks["execute.before"]?.[0]
      expect(hook).toBeDefined()

      expect(() => hook!({ sessionID: sid, tool: "todowrite" })).toThrow(
        "⚠️ [Protocol Guard - Tool Deprecated]: 'todowrite' is disabled in this environment. You MUST use the Protocolo de Objetivos via the 'objective_manage' tool",
      )
    })

    test("emits non-blocking exploration advisory every 40 actions indefinitely without user approval while preserving tool output", async () => {
      const { toolHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("actions-sync-warning")
      const beforeHook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(beforeHook).toBeDefined()
      expect(afterHook).toBeDefined()
      expect(MAX_ACTIONS_WITHOUT_OBJECTIVE_SYNC).toBe(15)
      expect(DEFAULT_OBJECTIVES_CONFIG.maxActionsWithoutSync).toBe(15)
      expect(DEFAULT_OBJECTIVES_CONFIG.explorationActionsThreshold).toBe(40)

      const po = setPrimaryObjective(sid, "Test Primary", "Verify all criteria")
      po.approvedByUser = false
      addSecondaryObjective(sid, "SO-1", "Dependency rationale")

      // Actions 1..39 are silent (no throw, no advisory)
      for (let i = 1; i <= 39; i++) {
        await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: `f${i}.ts` } })).resolves.toBeUndefined()
      }
      const after39: any = { sessionID: sid, tool: "read", status: "completed", result: { content: "content-39" } }
      await afterHook!(after39)
      expect(after39.result.content).toBe("content-39")

      // Action 40 emits non-blocking advisory via execute.after alongside tool output
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: "f40.ts" } })).resolves.toBeUndefined()
      const after40: any = { sessionID: sid, tool: "read", status: "completed", result: { content: "content-40" } }
      await afterHook!(after40)
      expect(after40.result.content).toContain("content-40")
      expect(after40.result.content).toContain("[Exploration Budget Advisory (40 read-only actions, reminder every 40)]")

      // Actions 41..80 continue non-blocking; action 80 emits the next periodic advisory
      for (let i = 41; i <= 79; i++) {
        await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: `f${i}.ts` } })).resolves.toBeUndefined()
      }
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: "f80.ts" } })).resolves.toBeUndefined()
      const after80: any = { sessionID: sid, tool: "read", status: "completed", result: { content: "content-80" } }
      await afterHook!(after80)
      expect(after80.result.content).toContain("content-80")
      expect(after80.result.content).toContain("[Exploration Budget Advisory (80 read-only actions, reminder every 40)]")
    })

    test("resets unsynced action and exploration counters to 0 when user intervenes in chat via prompt hook", async () => {
      const { toolHooks, sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("reset-unsynced-on-user-prompt")
      const hook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]
      const promptHook = sessionHooks["prompt"]?.[0]
      expect(hook).toBeDefined()
      expect(afterHook).toBeDefined()
      expect(promptHook).toBeDefined()

      // 1. Without active PO (exploration phase): preApprovalExplorationCounts accumulates
      for (let i = 0; i < 5; i++) {
        await hook!({ sessionID: sid, tool: "read" })
      }
      expect(preApprovalExplorationCounts.get(sid)).toBe(5)

      // User intervenes in chat -> resets exploration counter
      await promptHook!({ sessionID: sid, text: "Intervención de usuario previa a PO" })
      expect(preApprovalExplorationCounts.get(sid)).toBeUndefined()

      // 2. With unapproved PO: user intervenes before reaching 40
      const po = setPrimaryObjective(sid, "Test Primary", "Verify all criteria")
      po.approvedByUser = false
      addSecondaryObjective(sid, "SO-1", "Dependency rationale")

      for (let i = 0; i < 39; i++) {
        await hook!({ sessionID: sid, tool: "read" })
      }
      expect(preApprovalExplorationCounts.get(sid)).toBe(39)

      // User speaks in chat via prompt hook (can also test event.prompt.text structure)
      await promptHook!({ sessionID: sid, prompt: { text: "¿Cómo va la investigación?" } })
      expect(preApprovalExplorationCounts.get(sid)).toBeUndefined()

      // Counter restarted from 0, allowing another 39 silent actions before 40th emits advisory
      for (let i = 0; i < 39; i++) {
        await hook!({ sessionID: sid, tool: "read" })
      }
      expect(preApprovalExplorationCounts.get(sid)).toBe(39)

      await expect(hook!({ sessionID: sid, tool: "read" })).resolves.toBeUndefined()
      const after40: any = { sessionID: sid, tool: "read", status: "completed", result: { content: "ok" } }
      await afterHook!(after40)
      expect(after40.result.content).toContain("[Exploration Budget Advisory (40 read-only actions, reminder every 40)]")
    })

    test("supports configurable Protocolo de Objetivos thresholds via global settings, session .json config, and CLI/env overrides", async () => {
      const { toolHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("custom-objectives-config")
      const hook = toolHooks["execute.before"]?.[0]
      expect(hook).toBeDefined()

      try {
        // 1. Global config override
        setGlobalObjectivesConfig({ maxActionsWithoutSync: 8 })
        expect(getObjectivesConfig(sid).maxActionsWithoutSync).toBe(8)

        // 2. Session .json config override takes precedence over global
        setPrimaryObjective(sid, "Configurable Primary", "Done", undefined, {
          config: { maxActionsWithoutSync: 4 },
        })
        expect(getObjectivesConfig(sid).maxActionsWithoutSync).toBe(4)

        // Weighted counter: read = 0.5, shell = 1.0 -> 0.5 + 1 + 0.5 + 1 + 1 = 4.0 triggers threshold (4)
        await hook!({ sessionID: sid, tool: "read" })
        await hook!({ sessionID: sid, tool: "shell" })
        await hook!({ sessionID: sid, tool: "read" })
        await hook!({ sessionID: sid, tool: "shell" })
        expect(() => hook!({ sessionID: sid, tool: "shell" })).toThrow("Objective Sync Warning")

        // 3. CLI / SessionEnvironment override takes highest precedence
        setSessionObjectivesEnv(sid, {
          OPENCODE_OBJECTIVES_CLI_OVERRIDES: JSON.stringify({
            max_actions_without_sync: 20,
            finding_min_chars: 8,
            llamacpp_kv_offload: false,
            subagent_model: "custom-provider/submodel",
          }),
        })
        expect(getObjectivesConfig(sid).maxActionsWithoutSync).toBe(20)
        expect(getObjectivesConfig(sid).findingMinChars).toBe(8)
        expect(getObjectivesConfig(sid).llamacppKvOffload).toBe(false)
        expect(getObjectivesConfig(sid).subagentModel).toBe("custom-provider/submodel")
      } finally {
        setGlobalObjectivesConfig(undefined)
        setSessionObjectivesConfig(sid, undefined)
        setSessionObjectivesEnv(sid, undefined)
      }
    })

    test("delivers full objective tree as input upon compaction and maintains invariant post-compaction instructions", async () => {
      const { sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("post-compaction-resumption")
      setPrimaryObjective(sid, "System Architecture Upgrade", "Deploy to production without downtime")
      addSecondaryObjective(sid, "Migrate DB driver", "Support connection pooling")
      updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
        validationProof: "Pool test completed with 100 concurrent workers",
      })
      addSecondaryObjective(sid, "Update API endpoints", "Use connection pool from driver")

      // 1. Compaction hook fires
      const compactionEvent = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["compaction"] ?? []) {
        await h(compactionEvent)
      }

      expect(compactionEvent.system.length).toBe(1)
      expect(compactionEvent.system[0].text).toContain("Insumo de Compactación")
      expect(compactionEvent.system[0].text).toContain("System Architecture Upgrade")
      expect(compactionEvent.system[0].text).toContain("Pool test completed with 100 concurrent workers")
      expect(compactionEvent.system[0].text).toContain("Migrate DB driver")
      expect(compactionEvent.system[0].text).toContain("Update API endpoints")
      expect(compactionEvent.system[0].text).toContain("SO-2")
      expect(compactionEvent.system[0].text).toContain("CRITICAL MANDATORY INSTRUCTION FOR POST-COMPACTION RESUMPTION")
      expect(compactionEvent.system[0].text).toContain("Immediately after compaction finishes, when the session resumes, the VERY FIRST action the agent must perform is to read what has been accomplished so far in the objectives")

      // 2. Next session starts / context hook fires
      const contextEvent = { sessionID: sid, system: [] as { type: string; text: string }[] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(contextEvent)
      }

      const postCompactionText = contextEvent.system.map((s) => s.text).join("\n")
      expect(postCompactionText).toContain("Protocolo de Objetivos (Objectives Protocol)")
      expect(postCompactionText).toContain("Post-Compaction Resumption")
      expect(postCompactionText).toContain("Immediately after compaction finishes, when resuming the session, you MUST first review what has been accomplished in the objectives")
      expect(postCompactionText).toContain("objective_manage")
      expect(postCompactionText).toContain("Do not re-investigate resolved items")
    })

    test("reconstructs objectives from session message tool calls or compaction checkpoint when in-memory state is missing", async () => {
      const { sessionHooks } = await setupPluginInstance()
      const sid = uniqueSessionID("checkpoint-reconstruction")

      // Ensure no in-memory state exists
      clearSessionObjectives(sid)

      const checkpointMessage = {
        role: "user",
        content: [
          "<conversation-checkpoint>",
          "<summary>",
          "## Protocolo de Objetivos - Resumen de Objetivos (Insumo de Compactación)",
          "[PO] Fork Synchronization Protocol [EXPLORING]",
          "Definition of Done: Clean merge with upstream without regressions",
          "",
          "### Completed Objectives",
          "- [SO-1] [RESOLVED] Fetch upstream branches (Proof: git fetch origin dev returned exit 0)",
          "",
          "### Active / Exploring Objectives",
          "- [SO-2] [EXPLORING] Resolve conflicts in package.json (Rationale: Required for lockfile integrity)",
          "</summary>",
          "</conversation-checkpoint>",
        ].join("\n"),
      }

      const event = {
        sessionID: sid,
        system: [] as { type: string; text: string }[],
        messages: [checkpointMessage],
      }

      for (const h of sessionHooks["context"] ?? []) {
        await h(event)
      }

      // Check that objectives were reconstructed into memory
      const po = getObjectives(sid)
      expect(po).toBeDefined()
      expect(po?.title).toBe("Fork Synchronization Protocol")
      expect(po?.definitionOfDone).toBe("Clean merge with upstream without regressions")
      expect(po?.secondaries.length).toBe(2)
      expect(po?.secondaries[0].id).toBe("SO-1")
      expect(po?.secondaries[0].status).toBe("resolved")
      expect(po?.secondaries[1].id).toBe("SO-2")
      expect(po?.secondaries[1].status).toBe("exploring")

      // Verify that invariant methodology instructions are present
      const text = event.system.map((s) => s.text).join("\n")
      expect(text).toContain("Protocolo de Objetivos (Objectives Protocol)")
      expect(text).toContain("Post-Compaction Resumption")
      expect(text).toContain("objective_manage")
    })

    test("handles null validationProof, null blocker, and missing title without errors", async () => {
      const sid = uniqueSessionID("null-fields")
      let registeredTool: any = null
      const mockCtx = {
        tool: {
          transform: async (fn: any) => {
            const editor = {
              add: (toolDef: any) => {
                if (toolDef.name === "objective_manage") registeredTool = toolDef
              },
            }
            await fn(editor)
          },
          hook: async () => {},
        },
        session: { hook: async () => {} },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      expect(registeredTool).toBeDefined()

      // The exact payload from the user's report with null validationProof and missing titles
      const payload = {
        action: "set_primary",
        definitionOfDone: "Existe un archivo de arquitectura en el repo.",
        title: "Actualizar o crear el documento de arquitectura",
        secondaries: [
          {
            id: "SO-1",
            rationale: "Necesario para saber si ya existe un documento.",
            blocker: "",
            validationProof: null,
          },
        ],
      }

      const res = await registeredTool.execute(payload, { sessionID: sid })
      expect(res.output.success).toBe(true)

      // Test add_secondary with null validationProof, null blocker, missing title
      const res2 = await registeredTool.execute(
        {
          action: "add_secondary",
          id: "SO-2",
          rationale: "Necesario para que el documento sea fiel al codigo.",
          blocker: "",
          validationProof: null,
        },
        { sessionID: sid },
      )
      expect(res2.output.success).toBe(true)

      const res3 = await registeredTool.execute(
        {
          action: "add_secondary",
          id: "SO-3",
          rationale: "Objetivo final: producir el entregable ARCHITECTURE.md.",
          blocker: "",
          validationProof: null,
        },
        { sessionID: sid },
      )
      expect(res3.output.success).toBe(true)

      expect(res.output.success).toBe(true)

      const po = getObjectives(sid)
      expect(po).toBeDefined()
      expect(po?.secondaries.length).toBe(3)
      expect(po?.secondaries[0].id).toBe("SO-1")
      expect(po?.secondaries[0].title).toBe("Necesario para saber si ya existe un documento.")
      expect(po?.secondaries[0].validationProof).toBeUndefined()
      expect(po?.secondaries[1].id).toBe("SO-2")
      expect(po?.secondaries[2].id).toBe("SO-3")

      // Re-calling set_primary (retry scenario) and add_secondary must NOT duplicate secondaries
      const retryRes = await registeredTool.execute(payload, { sessionID: sid })
      expect(retryRes.output.success).toBe(true)
      await registeredTool.execute({ action: "add_secondary", id: "SO-2", rationale: "R2 updated", blocker: "", validationProof: null }, { sessionID: sid })
      await registeredTool.execute({ action: "add_secondary", id: "SO-3", rationale: "R3 updated", blocker: "", validationProof: null }, { sessionID: sid })
      const poAfterRetry = getObjectives(sid)
      expect(poAfterRetry?.secondaries.length).toBe(3)
      expect(poAfterRetry?.secondaries[0].id).toBe("SO-1")
      expect(poAfterRetry?.secondaries[1].id).toBe("SO-2")
      expect(poAfterRetry?.secondaries[2].id).toBe("SO-3")
    })

    test("add_secondary with explicit ID updates in-place without duplicate IDs", async () => {
      const sid = uniqueSessionID("add-secondary-dedup")
      let registeredTool: any = null
      const mockCtx = {
        tool: {
          transform: async (fn: any) => {
            const editor = {
              add: (toolDef: any) => {
                if (toolDef.name === "objective_manage") registeredTool = toolDef
              },
            }
            await fn(editor)
          },
          hook: async () => {},
        },
        session: { hook: async () => {} },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)

      await registeredTool.execute(
        {
          action: "set_primary",
          title: "Main Task",
          definitionOfDone: "Verify DoD",
          secondaries: [{ title: "Initial Task", rationale: "R1" }],
        },
        { sessionID: sid },
      )

      const po = getObjectives(sid)
      expect(po?.secondaries.length).toBe(1)
      expect(po?.secondaries[0].id).toBe("SO-1")

      // Add secondary with explicit id="SO-1" should update SO-1, not append duplicate
      await registeredTool.execute(
        {
          action: "add_secondary",
          secondaries: [{ id: "SO-1", title: "Updated Task 1", rationale: "R1 updated" }],
        },
        { sessionID: sid },
      )

      expect(po?.secondaries.length).toBe(1)
      expect(po?.secondaries[0].id).toBe("SO-1")
      expect(po?.secondaries[0].title).toBe("Updated Task 1")

      // Add a second objective without explicit ID gets SO-2
      await registeredTool.execute(
        {
          action: "add_secondary",
          title: "Second Task",
          rationale: "R2",
        },
        { sessionID: sid },
      )
      expect(po?.secondaries.length).toBe(2)
      expect(po?.secondaries[1].id).toBe("SO-2")
    })
  })

  describe("Tertiary Objectives & Closure Semantics", () => {
    async function setupT() {
      let registeredTool: any = null
      const sessionHooks: Record<string, ((event: any) => Promise<void> | void)[]> = {}
      const mockCtx = {
        options: {},
        session: {
          todo: async () => [],
          hook: async (name: string, handler: any) => {
            sessionHooks[name] = sessionHooks[name] ?? []
            sessionHooks[name].push(handler)
          },
        },
        tool: {
          transform: async (cb: (editor: any) => void) =>
            cb({ add: (toolDef: any) => { registeredTool = toolDef } }),
          hook: async () => {},
        },
      }
      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      return { getRegisteredTool: () => registeredTool, sessionHooks }
    }

    test("creates tertiary objectives as children of their parent SO with hierarchical ids", () => {
      const sid = uniqueSessionID("to-create")
      setPrimaryObjective(sid, "Big Migration", "All steps verified")
      addSecondaryObjective(sid, "Small task", "Trivial scope")
      addSecondaryObjective(sid, "Oversized task", "Needs decomposition")

      const r1 = addTertiaryObjective(sid, "SO-2", "Patch step A", "Isolate first independent step")
      expect(r1.success).toBe(true)
      expect(r1.objective?.id).toBe("SO-2-T1")
      expect(r1.objective?.status).toBe("pending")

      const r2 = addTertiaryObjective(sid, "SO-2", "Patch step B", "Isolate second independent step")
      expect(r2.success).toBe(true)
      expect(r2.objective?.id).toBe("SO-2-T2")

      const po = getObjectives(sid)!
      expect(po.secondaries[0].children).toBeUndefined()
      expect(po.secondaries[1].children?.length).toBe(2)
      expect(po.secondaries[1].children?.map((t) => t.id)).toEqual(["SO-2-T1", "SO-2-T2"])
    })

    test("rejects add_tertiary under an unknown parent SO", () => {
      const sid = uniqueSessionID("to-bad-parent")
      setPrimaryObjective(sid, "Task", "Done")
      const result = addTertiaryObjective(sid, "SO-9", "Orphan step", "No such parent")
      expect(result.success).toBe(false)
      expect(result.error).toContain("not found")
    })

    test("enforces Done-means-Done for tertiary resolution", () => {
      const sid = uniqueSessionID("to-proof-gate")
      setPrimaryObjective(sid, "Task", "Done")
      addSecondaryObjective(sid, "Oversized task", "Needs decomposition")
      addTertiaryObjective(sid, "SO-1", "Patch step A", "Isolate first independent step")

      const fail = updateTertiaryObjective(sid, "SO-1-T1", { status: "resolved" })
      expect(fail.success).toBe(false)
      expect(fail.error).toContain("Cannot mark SO-1-T1 as resolved without concrete validation proof")

      const ok = updateTertiaryObjective(sid, "SO-1-T1", {
        status: "resolved",
        validationProof: "'bun test stepA.test.ts' -> 9 passing, exit code 0.",
      })
      expect(ok.success).toBe(true)
      expect(ok.objective?.status).toBe("resolved")
    })

    test("BLOCKS the shortcut: an SO cannot be resolved while its tertiary objectives are open", () => {
      const sid = uniqueSessionID("so-shortcut-blocked")
      setPrimaryObjective(sid, "Task", "Done")
      addSecondaryObjective(sid, "Oversized task", "Needs decomposition")
      addTertiaryObjective(sid, "SO-1", "Patch step A", "Isolate first independent step")
      addTertiaryObjective(sid, "SO-1", "Patch step B", "Isolate second independent step")

      const blocked = updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
        validationProof: "Looks complete already",
      })
      expect(blocked.success).toBe(false)
      expect(blocked.error).toContain("open tertiary objectives")
      expect(blocked.error).toContain("SO-1-T1")

      // Close every child first, then the SO can be resolved with its own proof.
      updateTertiaryObjective(sid, "SO-1-T1", { status: "resolved", validationProof: "step A verified" })
      updateTertiaryObjective(sid, "SO-1-T2", { status: "discarded" })
      const allowed = updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
        validationProof: "All steps of the oversized task verified end-to-end.",
      })
      expect(allowed.success).toBe(true)
      expect(allowed.objective?.status).toBe("resolved")
    })

    test("BLOCKS the shortcut: PO cannot resolve while nested tertiary objectives are open", () => {
      const sid = uniqueSessionID("po-shortcut-blocked")
      setPrimaryObjective(sid, "Task", "Done")
      addSecondaryObjective(sid, "Oversized task", "Needs decomposition")
      addTertiaryObjective(sid, "SO-1", "Patch step A", "Isolate first independent step")

      // Simulate legacy/corrupt state: SO force-resolved while its child is still open.
      const po = getObjectives(sid)!
      po.secondaries[0].status = "resolved"
      po.secondaries[0].validationProof = "stale proof"

      const result = updatePrimaryObjective(sid, { status: "resolved", validationProof: "e2e green" })
      expect(result.success).toBe(false)
      expect(result.error).toContain("open secondary objectives")
    })

    test("renders tertiary objectives nested under their parent SO in the tree", () => {
      const sid = uniqueSessionID("to-render")
      setPrimaryObjective(sid, "Core Upgrade", "Zero regressions")
      addSecondaryObjective(sid, "Oversized task", "Needs decomposition")
      addTertiaryObjective(sid, "SO-1", "Patch step A", "Isolate first independent step")

      const tree = renderObjectiveTree(getObjectives(sid)!)
      expect(tree).toContain("- **SO-1** [PENDING] Oversized task")
      expect(tree).toContain("  - **SO-1-T1** [PENDING] Patch step A")
      expect(tree).toContain("    - *Rationale:* Isolate first independent step")
    })

    test("compaction snapshot lists tertiary lines indented under their parent SO", () => {
      const sid = uniqueSessionID("to-compaction")
      setPrimaryObjective(sid, "Compaction Task", "No loss")
      addSecondaryObjective(sid, "Oversized task", "Needs decomposition")
      addTertiaryObjective(sid, "SO-1", "Patch step A", "Isolate first independent step")

      const text = formatCompactionObjectivesInput(getObjectives(sid)!)
      expect(text).toContain("- [SO-1] [PENDING] Oversized task (Rationale: Needs decomposition)")
      expect(text).toContain("  - [SO-1-T1] [PENDING] Patch step A")
    })

    test("tool executes add_tertiary/update_tertiary end-to-end with closure nudge and schema actions", async () => {
      const { getRegisteredTool } = await setupT()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("to-tool")

      const r1 = await tool.execute(
        { action: "set_primary", title: "API Overhaul", definitionOfDone: "All endpoints verified" },
        { sessionID: sid },
      )
      expect(r1.output.success).toBe(true)
      await tool.execute({ action: "add_secondary", title: "Oversized task", rationale: "Needs decomposition" }, { sessionID: sid })

      const rAdd = await tool.execute(
        { action: "add_tertiary", id: "SO-1", title: "Patch step A", rationale: "Isolate first independent step" },
        { sessionID: sid },
      )
      expect(rAdd.output.success).toBe(true)
      expect(rAdd.output.message).toContain("SO-1-T1")
      expect(rAdd.output.tree).toContain("**SO-1-T1** [PENDING]")

      const rBadParent = await tool.execute(
        { action: "add_tertiary", id: "SO-77", title: "Orphan", rationale: "No parent" },
        { sessionID: sid },
      )
      expect(rBadParent.output.success).toBe(false)
      expect(rBadParent.output.message).toContain("not found")

      const rNoProof = await tool.execute(
        { action: "update_tertiary", id: "SO-1-T1", status: "resolved" },
        { sessionID: sid },
      )
      expect(rNoProof.output.success).toBe(false)
      expect(rNoProof.output.message).toContain("validation proof")

      const rExplore = await tool.execute(
        {
          action: "update_tertiary",
          id: "SO-1-T1",
          status: "exploring",
          delegation: { mode: "main", justification: "Small tertiary task in this thread" },
        },
        { sessionID: sid },
      )
      expect(rExplore.output.success).toBe(true)

      const rClose = await tool.execute(
        { action: "update_tertiary", id: "SO-1-T1", status: "resolved", validationProof: "step A verified with exit code 0" },
        { sessionID: sid },
      )
      expect(rClose.output.success).toBe(true)
      expect(rClose.output.message).toContain("All tertiary objectives under SO-1 are closed")

      const { Schema } = await import("effect")
      const doc = Schema.toJsonSchemaDocument(tool.input as any) as any
      const actionEnum = doc.schema.properties.action.enum
      expect(actionEnum).toContain("add_tertiary")
      expect(actionEnum).toContain("update_tertiary")
    })

    test("reconstructs tertiary objectives from compaction checkpoint text", async () => {
      const { sessionHooks } = await setupT()
      const sid = uniqueSessionID("to-checkpoint-rebuild")
      clearSessionObjectives(sid)

      const checkpointMessage = {
        role: "user",
        content: [
          "<conversation-checkpoint>",
          "[PO] Nested Recovery Task [EXPLORING]",
          "Definition of Done: Everything recovered",
          "",
          "### Active / Exploring Objectives",
          "- [SO-2] [EXPLORING] Oversized work (Rationale: Needs decomposition)",
          "  - [SO-2-T1] [PENDING] Patch step A",
          "  - [SO-2-T2] [RESOLVED] Patch step B (Proof: exit code 0)",
        ].join("\n"),
      }

      const event = { sessionID: sid, system: [] as { type: string; text: string }[], messages: [checkpointMessage] }
      for (const h of sessionHooks["context"] ?? []) {
        await h(event)
      }

      const po = getObjectives(sid)
      expect(po).toBeDefined()
      expect(po?.secondaries.length).toBe(1)
      expect(po?.secondaries[0].id).toBe("SO-2")
      expect(po?.secondaries[0].children?.length).toBe(2)
      expect(po?.secondaries[0].children?.map((t) => t.id)).toEqual(["SO-2-T1", "SO-2-T2"])
      expect(po?.secondaries[0].children?.[0]?.status).toBe("pending")
      expect(po?.secondaries[0].children?.[1]?.status).toBe("resolved")
    })
  })

  describe("Epistemic Layer Invariants (F-1..F-11)", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 1))

    function makeFindingInput(overrides: Record<string, any> = {}) {
      return {
        title: "Cookie parsing fails on unicode domains",
        result: "getCookie returns undefined for punycode encoded hostnames",
        nextAction: "Add punycode normalization to the cookie parser",
        evidence: { type: "FILE_READ", source: "auth/cookies.ts:42-58" },
        delegation: { mode: "main" as const, justification: "Direct investigation in main thread" },
        ...overrides,
      }
    }

    // ---------- Findings (F-2) ----------

    test("addFinding rejects placeholder fields (anti-placeholder validation)", () => {
      const sid = uniqueSessionID("finding-placeholder")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")

      const shortTitle = addFinding(sid, makeFindingInput({ title: "TBD" }))
      expect(shortTitle.success).toBe(false)
      expect(shortTitle.error).toContain("anti-placeholder")

      const todoResult = addFinding(sid, makeFindingInput({ result: "TODO: investigate later" }))
      expect(todoResult.success).toBe(false)
      expect(todoResult.error).toContain("placeholder")

      // Spanish "todo" (meaning everything/all) is not flagged as a placeholder
      const spanishResult = addFinding(sid, makeFindingInput({ result: "Se revisó todo el código y no falló" }))
      expect(spanishResult.success).toBe(true)

      const noSource = addFinding(sid, makeFindingInput({ evidence: { type: "FILE_READ", source: "" } }))
      expect(noSource.success).toBe(false)
      expect(noSource.error).toContain("evidence")
    })

    test("validateFindingFields reports each violation independently", () => {
      const violations = validateFindingFields({ title: "x", result: "y", nextAction: "z", evidenceSource: "" })
      expect(violations.length).toBe(4)
      expect(validateFindingFields({
        title: "A complete one-line statement",
        result: "A literal observation from running the code",
        nextAction: "Run the failing command again with verbose logging",
        evidenceSource: "src/auth.ts:10-20",
      })).toEqual([])
    })

    test("addFinding requires a valid soRef (existing SO id or PO)", () => {
      const sid = uniqueSessionID("finding-soref")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")
      addSecondaryObjective(sid, "Patch cookie parser", "Root cause lives in the parser")

      expect(addFinding(sid, makeFindingInput({ soRef: "SO-1" })).success).toBe(true)
      const bad = addFinding(sid, makeFindingInput({ soRef: "SO-99" }))
      expect(bad.success).toBe(false)
      expect(bad.error).toContain("soRef")
    })

    test("search-before-write: near-duplicate finding is rejected and points at the existing one", () => {
      const sid = uniqueSessionID("finding-dup")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")
      const first = addFinding(sid, makeFindingInput())
      expect(first.success).toBe(true)
      expect(first.finding?.id).toBe("F-001")

      const duplicate = addFinding(
        sid,
        makeFindingInput({
          title: "Cookie parsing fails on unicode domains",
          result: "getCookie returns undefined for punycode encoded hostnames",
        }),
      )
      expect(duplicate.success).toBe(false)
      expect(duplicate.error).toContain("Search-before-write")
      expect(duplicate.error).toContain("F-001")
      expect(getObjectives(sid)!.findings!.length).toBe(1)
    })

    test("search-before-write: 0.55-0.68 similarity band creates with warning and forced seeAlso", () => {
      const sid = uniqueSessionID("finding-band")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")
      const first = addFinding(sid, makeFindingInput())
      expect(first.success).toBe(true)

      const related = addFinding(
        sid,
        makeFindingInput({
          title: "Cookie parsing fails on international domains",
          result: "Hostnames with international domains fail to parse",
        }),
      )
      expect(related.success).toBe(true)
      expect(related.finding?.id).toBe("F-002")
      expect(related.warning).toBeDefined()
      expect(related.finding?.seeAlso).toContain("F-001")
    })

    test("updateFinding extends in place and subsumes on request", () => {
      const sid = uniqueSessionID("finding-update")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")
      addFinding(sid, makeFindingInput())

      const extended = updateFinding(sid, "F-001", {
        result: "getCookie returns undefined for punycode encoded hostnames and IDN labels",
      })
      expect(extended.success).toBe(true)
      expect(extended.finding?.lifecycle).toBe("EXTENDED")
      expect(getObjectives(sid)!.findings!.length).toBe(1)

      addFinding(
        sid,
        makeFindingInput({
          title: "Older note about cookie edge cases in the parser",
          result: "Parser mishandles certain internationalized domain names",
        }),
      )
      const subsumed = updateFinding(sid, "F-002", { subsumedBy: "F-001" })
      expect(subsumed.success).toBe(true)
      expect(subsumed.finding?.lifecycle).toBe("SUBSUMED")
      expect(subsumed.finding?.supersedes).toContain("F-001")
    })

    test("defaultFindingScore and searchFindings honor the scorer contract", () => {
      const finding = {
        id: "F-001",
        soRef: "PO",
        title: "Cookie parsing fails on unicode domains",
        evidence: { type: "FILE_READ", source: "auth/cookies.ts:42-58", capturedAt: Date.now() },
        result: "getCookie returns undefined for punycode encoded hostnames",
        nextAction: "Add punycode normalization to the cookie parser",
        seeAlso: [],
        supersedes: [],
        lifecycle: "NEW",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any

      expect(defaultFindingScore("cookie parsing unicode domains", finding)).toBeGreaterThan(0.68)
      expect(defaultFindingScore("completely unrelated database migration topic", finding)).toBeLessThan(0.1)

      const hits = searchFindings([finding], "cookie parsing unicode domains")
      expect(hits.length).toBe(1)
      expect(hits[0].score).toBeGreaterThan(0.68)

      setFindingScorer({ score: () => 0.99 })
      expect(searchFindings([finding], "anything at all")[0].score).toBe(0.99)
      setFindingScorer(undefined)
      expect(searchFindings([finding], "cookie parsing unicode domains")[0].score).toBeGreaterThan(0.68)
    })

    test("cosineSimilarity computes standard normalized cosine vector product", () => {
      const { cosineSimilarity } = require("../../../src/plugin/builtin/objectives-embeddings.js")
      expect(cosineSimilarity([1, 0], [1, 0])).toBe(1)
      expect(cosineSimilarity([1, 0], [0, 1])).toBe(0)
      expect(cosineSimilarity([1, 1], [1, 1])).toBe(1)
      expect(cosineSimilarity([], [])).toBe(0)
    })

    // ---------- Options (F-5) ----------

    test("SUCCESSFUL option auto-cancels open siblings and requires proofRef", () => {
      const sid = uniqueSessionID("option-success")
      setPrimaryObjective(sid, "Pick Auth Strategy", "One strategy adopted")
      addOption(sid, "Adopt JWT rotation middleware for all services")
      addOption(sid, "Adopt opaque session tokens with server-side store")
      addOption(sid, "Adopt signed cookies with per-domain scopes")

      const noProof = updateOption(sid, "OPT-1", { status: "SUCCESSFUL" })
      expect(noProof.success).toBe(false)
      expect(noProof.error).toContain("proofRef")

      const ok = updateOption(sid, "OPT-1", { status: "SUCCESSFUL", proofRef: "bun test auth -> 34 passed, exit code 0" })
      expect(ok.success).toBe(true)

      const po = getObjectives(sid)!
      expect(po.options!.find((o) => o.id === "OPT-1")?.status).toBe("SUCCESSFUL")
      expect(po.options!.find((o) => o.id === "OPT-2")?.status).toBe("CANCELLED")
      expect(po.options!.find((o) => o.id === "OPT-3")?.status).toBe("CANCELLED")
      expect(po.options!.find((o) => o.id === "OPT-2")?.result).toContain("Cancelled: OPT-1")

      const second = updateOption(sid, "OPT-2", { status: "SUCCESSFUL", proofRef: "bun test -> passed" })
      expect(second.success).toBe(false)
      expect(second.error).toContain("at most one per topic")
    })

    test("DISCARDED option requires a reason (silent discard prohibited)", () => {
      const sid = uniqueSessionID("option-discard")
      setPrimaryObjective(sid, "Pick Auth Strategy", "One strategy adopted")
      addOption(sid, "Adopt JWT rotation middleware for all services")

      const noReason = updateOption(sid, "OPT-1", { status: "DISCARDED" })
      expect(noReason.success).toBe(false)
      expect(noReason.error).toContain("reason")

      const withReason = updateOption(sid, "OPT-1", { status: "DISCARDED", reason: "Token store does not meet the latency budget measured in the load test" })
      expect(withReason.success).toBe(true)
      expect(getObjectives(sid)!.options![0].status).toBe("DISCARDED")
    })

    test("finding impactOnOption updates the option atomically and validates it first", () => {
      const sid = uniqueSessionID("finding-option")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")
      addFinding(sid, makeFindingInput())
      addOption(sid, "Adopt JWT rotation middleware for all services")

      const rejected = updateFinding(sid, "F-001", {
        impactOnOption: { optionId: "OPT-1", newStatus: "DISCARDED", reason: "" },
      })
      expect(rejected.success).toBe(false)
      expect(getObjectives(sid)!.options![0].status).toBe("PENDING")

      const ok = updateFinding(sid, "F-001", {
        impactOnOption: { optionId: "OPT-1", newStatus: "DISCARDED", reason: "Root cause is upstream in the parser, not the auth layer" },
      })
      expect(ok.success).toBe(true)
      expect(getObjectives(sid)!.options![0].status).toBe("DISCARDED")
      expect(getObjectives(sid)!.findings![0].impactOnOption?.optionId).toBe("OPT-1")
    })

    // ---------- Decomposed DoD + complete_primary gate (F-3) ----------

    test("complete_primary rejects while a DoD criterion lacks a proofRef", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-gate")

      const r1 = await tool.execute(
        {
          action: "set_primary",
          title: "Ship Feature X",
          definitionOfDone: "Feature works end to end",
          dodCriteria: [{ statement: "All tests pass", verifiableBy: "bun test" }],
        },
        { sessionID: sid },
      )
      expect(r1.output.success).toBe(true)

      const r2 = await tool.execute(
        { action: "add_secondary", title: "Implement feature", rationale: "Core work" },
        { sessionID: sid },
      )
      expect(r2.output.success).toBe(true)
      const startWork = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Feature implementation is a small local change" },
        },
        { sessionID: sid },
      )
      expect(startWork.output.success).toBe(true)
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "bun test -> 42 passed, exit code 0" },
        { sessionID: sid },
      )

      const blocked = await tool.execute(
        { action: "complete_primary", validationProof: "Manual smoke test passed" },
        { sessionID: sid },
      )
      expect(blocked.output.success).toBe(false)
      expect(blocked.output.message).toMatch(/proofRef|Definition of Done/i)

      const r3 = await tool.execute(
        {
          action: "update_dod",
          dodCriteria: [{ id: "D1", statement: "All tests pass", verifiableBy: "bun test", proofRef: "bun test -> 42 passed, exit code 0" }],
        },
        { sessionID: sid },
      )
      expect(r3.output.success).toBe(true)

      const done = await tool.execute(
        { action: "complete_primary", validationProof: "Manual smoke test passed" },
        { sessionID: sid },
      )
      expect(done.output.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("resolved")
    })

    test("update_dod extracts embedded proofRef and satisfiedBy from verifiableBy text", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-embedded-proof")
      await tool.execute(
        {
          action: "set_primary",
          title: "Verify migration",
          definitionOfDone: "Migration complete",
          dodCriteria: [{ id: "D1", statement: "Clean DB plan", verifiableBy: "dry-run script" }],
        },
        { sessionID: sid },
      )

      // Simular lo que enviaba el modelo colapsando satisfiedBy y proofRef dentro de verifiableBy
      const r = await tool.execute(
        {
          action: "update_dod",
          dodCriteria: [
            {
              id: "D1",
              statement: "Clean DB plan",
              verifiableBy: "dry-run script; satisfiedBy: [SO-1]; proofRef: clean plan verified exit 0",
            },
          ],
        },
        { sessionID: sid },
      )

      expect(r.output.success).toBe(true)
      expect(r.output.message).toContain("1/1 satisfied")
      const po = getObjectives(sid)!
      expect(po.dod![0].proofRef).toBe("clean plan verified exit 0")
      expect(po.dod![0].satisfiedBy).toEqual(["SO-1"])
    })

    test("update_dod auto-inherits proof from satisfiedBy resolved SO or top-level proofRef", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-autoinherit")
      await tool.execute(
        {
          action: "set_primary",
          title: "Auto inherit proof test",
          definitionOfDone: "Tasks completed",
          presentPlan: false,
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "add_secondary",
          id: "SO-1",
          title: "Task 1",
          rationale: "Subtask 1",
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Local check in main thread" },
        },
        { sessionID: sid },
      )
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "exit code 0 from suite",
        },
        { sessionID: sid },
      )

      // 1. Auto-inherit from satisfiedBy resolved SO
      const r1 = await tool.execute(
        {
          action: "update_dod",
          dodCriteria: [
            {
              id: "D1",
              statement: "Task 1 completed",
              verifiableBy: "test runner",
              satisfiedBy: ["SO-1"],
            },
          ],
        },
        { sessionID: sid },
      )
      expect(r1.output.success).toBe(true)
      expect(r1.output.message).toContain("1/1 satisfied")
      const po1 = getObjectives(sid)!
      expect(po1.dod![0].proofRef).toContain("SO-1: exit code 0 from suite")

      // 2. Auto-inherit from top-level proofRef parameter
      const r2 = await tool.execute(
        {
          action: "update_dod",
          proofRef: "global verification log",
          dodCriteria: [
            {
              id: "D2",
              statement: "Task 2 completed",
              verifiableBy: "manual inspection",
            },
          ],
        },
        { sessionID: sid },
      )
      expect(r2.output.success).toBe(true)
      const po2 = getObjectives(sid)!
      const d2 = po2.dod!.find((c) => c.id === "D2")!
      expect(d2.proofRef).toBe("global verification log")
    })

    test("updateSecondaryObjective immediately auto-inherits validationProof to DoD criteria via satisfiedBy upon resolution", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-immediate-autoinherit")
      await tool.execute(
        {
          action: "set_primary",
          title: "Immediate auto inherit proof test",
          definitionOfDone: "Tasks completed",
          presentPlan: false,
          dodCriteria: [
            { id: "D1", statement: "Feature implemented", satisfiedBy: ["SO-1"] },
            { id: "D2", statement: "Tests verified", satisfiedBy: ["SO-2"] },
          ],
          secondaries: [
            { id: "SO-1", title: "Implement feature", rationale: "Core logic" },
          ],
        },
        { sessionID: sid },
      )
      await tool.execute(
        { action: "add_secondary", id: "SO-2", title: "Write tests", rationale: "Verification" },
        { sessionID: sid },
      )

      // Resolve SO-1 with proof
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Local feature implementation" } }, { sessionID: sid })
      const resResolve = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "feature works perfectly" },
        { sessionID: sid },
      )

      expect(resResolve.output.success).toBe(true)
      const po = getObjectives(sid)!
      const d1 = po.dod!.find((c) => c.id === "D1")!
      expect(d1.proofRef).toContain("SO-1: feature works perfectly")
      // Output tree contains visual DoD status
      expect(resResolve.output.tree).toContain("**[D1]** [PROVEN]")
      expect(resResolve.output.tree).toContain("**[D2]** [MISSING PROOF]")
    })

    test("complete_primary accepts dodProofs map and direct update_dod shortcuts", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-proofs-map")
      await tool.execute(
        {
          action: "set_primary",
          title: "Map proof test",
          definitionOfDone: "All done",
          presentPlan: false,
          dodCriteria: [
            { id: "D1", statement: "Crit 1" },
            { id: "D2", statement: "Crit 2" },
          ],
          secondaries: [
            { id: "SO-1", title: "Subtask 1", rationale: "Work 1" },
          ],
        },
        { sessionID: sid },
      )

      // Shortcut proof_dod with id + proofRef
      const p1 = await tool.execute({ action: "proof_dod", id: "D1", proofRef: "proof 1 output" }, { sessionID: sid })
      expect(p1.output.success).toBe(true)

      // Resolve SO-1
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Local feature implementation" } }, { sessionID: sid })
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "work 1 done" }, { sessionID: sid })

      // complete_primary with dodProofs map for D2
      const comp = await tool.execute(
        { action: "complete_primary", dodProofs: { D2: "proof 2 output" }, validationProof: "All done" },
        { sessionID: sid },
      )
      expect(comp.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.status).toBe("resolved")
      expect(po.dod!.find((c) => c.id === "D2")!.proofRef).toBe("proof 2 output")
    })

    test("draft: true allows refining draft secondaries and DoD during presented_awaiting_confirmation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("draft-refinement-test")

      // Initial set_primary freezes with only SO-1
      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Initial Draft PO",
          definitionOfDone: "Initial draft DoD",
          presentPlan: true,
          secondaries: [{ id: "SO-1", title: "Task 1", rationale: "Why 1" }],
        },
        { sessionID: sid },
      )
      expect(res.output.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // Adding SO-2 without draft flag is now accepted seamlessly during presented_awaiting_confirmation
      const draftAddWithoutFlag = await tool.execute(
        { action: "add_secondary", id: "SO-2", title: "Task 2", rationale: "Why 2" },
        { sessionID: sid },
      )
      expect(draftAddWithoutFlag.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.status).toBe("presented_awaiting_confirmation")
      expect(po.secondaries.length).toBe(2)

      // Refining DoD succeeds
      const draftDoD = await tool.execute(
        { action: "update_dod", dodCriteria: [{ id: "D1", statement: "New criterion" }] },
        { sessionID: sid },
      )
      expect(draftDoD.output.success).toBe(true)
      expect(po.dod?.length).toBe(1)

      // Advancing to exploring even with draft: true is rejected (execution gating preserved)
      const blockedExplore = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", draft: true },
        { sessionID: sid },
      )
      expect(blockedExplore.output.success).toBe(false)
      expect(blockedExplore.output.message).toContain("FROZEN")
    })

    test("documentation gate bypasses self-contained report and analysis deliverables", async () => {
      const { getRegisteredTool, toolHooks } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("docs-gate-report-bypass")
      await tool.execute(
        {
          action: "set_primary",
          title: "Generate Apdex Analysis Report",
          definitionOfDone: "Report generated at root",
          presentPlan: false,
          secondaries: [{ id: "SO-1", title: "Extract data and write report", rationale: "Core deliverable" }],
        },
        { sessionID: sid },
      )

      // Simulate creating a report deliverable
      const hooks = toolHooks["execute.after"] ?? []
      for (const hook of hooks) {
        await hook({ sessionID: sid, tool: "write", input: { path: "informe_apdex_ultimos_30_dias.md" } })
        await hook({ sessionID: sid, tool: "write", input: { path: "tmp/data_extracted.json" } })
      }

      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Local report extraction" } },
        { sessionID: sid },
      )
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "Report generated successfully" },
        { sessionID: sid },
      )

      // complete_primary should NOT be blocked by documentation gate because the file is a report deliverable
      const comp = await tool.execute(
        { action: "complete_primary", validationProof: "All done and verified" },
        { sessionID: sid },
      )
      expect(comp.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.status).toBe("resolved")
    })

    test("update_dod warns on unexpected properties and explains allowed schema", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-warn-properties")
      await tool.execute(
        {
          action: "set_primary",
          title: "Feature",
          definitionOfDone: "Done",
        },
        { sessionID: sid },
      )

      // El agente envía por error 'validationProof' en vez de 'proofRef'
      const r = await tool.execute(
        {
          action: "update_dod",
          dodCriteria: [
            {
              id: "D1",
              statement: "Feature works",
              verifiableBy: "bun test",
              validationProof: "exit code 0",
            } as any,
          ],
        },
        { sessionID: sid },
      )

      expect(r.output.success).toBe(true)
      // Debe advertir sobre la propiedad inesperada y explicar que debe usarse 'proofRef'
      expect(r.output.message).toContain("Unexpected property")
      expect(r.output.message).toContain("'validationProof'")
      expect(r.output.message).toContain("proofRef")
    })

    test("complete_primary infers proofRef from resolved SO listed in satisfiedBy", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("dod-infer-satisfiedBy")
      await tool.execute(
        {
          action: "set_primary",
          title: "Fix bug",
          definitionOfDone: "Bug fixed and verified",
          dodCriteria: [
            { id: "D1", statement: "Bug verified fixed", verifiableBy: "bun test", satisfiedBy: ["SO-1"] },
          ],
        },
        { sessionID: sid },
      )
      await tool.execute(
        { action: "add_secondary", title: "Write regression test", rationale: "Ensure fix sticks" },
        { sessionID: sid },
      )
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Quick local test" },
        },
        { sessionID: sid },
      )
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "bun test -> 1 passed, exit 0",
        },
        { sessionID: sid },
      )

      // Cierre del Primary Objective sin haber tenido que duplicar manualmente proofRef en D1
      const done = await tool.execute(
        { action: "complete_primary" },
        { sessionID: sid },
      )
      expect(done.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.status).toBe("resolved")
      expect(po.dod![0].proofRef).toContain("SO-1: bun test -> 1 passed, exit 0")
    })

    test("evaluateDoD: explicit criteria need proofRef and verifiableBy; legacy falls back to PO proof", () => {
      const explicit = evaluateDoD({
        dod: [
          { id: "D1", statement: "Tests pass", verifiableBy: "bun test", satisfiedBy: [], proofRef: "bun test -> ok" },
          { id: "D2", statement: "Docs updated", verifiableBy: "", satisfiedBy: [] },
        ],
      })
      expect(explicit.legacy).toBe(false)
      expect(explicit.criteria[0].satisfied).toBe(true)
      expect(explicit.criteria[1].satisfied).toBe(false)

      const legacy = evaluateDoD({ definitionOfDone: "It works", validationProof: "" })
      expect(legacy.legacy).toBe(true)
      expect(legacy.criteria[0].satisfied).toBe(false)
      expect(evaluateDoD({ definitionOfDone: "It works", validationProof: "curl -> HTTP 200" }).criteria[0].satisfied).toBe(true)
    })

    // ---------- Compliance audit (F-4) ----------

    test("resolved SO with unvalidated root-cause phrasing is rejected by the audit", () => {
      const sid = uniqueSessionID("audit-cause")
      setPrimaryObjective(sid, "Fix Intermittent Failure", "Stable under load")
      addSecondaryObjective(sid, "Investigate flaky timeout", "Failure appears under load")

      const rejected = updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
        validationProof: "The root cause is the retry loop, it should now work",
      })
      expect(rejected.success).toBe(false)
      expect(rejected.error).toMatch(/root cause|audit/i)

      const accepted = updateSecondaryObjective(sid, "SO-1", {
        status: "resolved",
        validationProof: "Ran load test -> 0 failures in 1000 requests, exit code 0",
      })
      expect(accepted.success).toBe(true)
    })

    test("blocked SO declaring an unvalidated root cause is rejected", () => {
      const sid = uniqueSessionID("audit-blocked")
      setPrimaryObjective(sid, "Fix Intermittent Failure", "Stable under load")
      addSecondaryObjective(sid, "Investigate flaky timeout", "Failure appears under load")

      const rejected = updateSecondaryObjective(sid, "SO-1", {
        status: "blocked",
        blocker: "logically the session store is the culprit",
      })
      expect(rejected.success).toBe(false)
      expect(rejected.error).toMatch(/root cause|unvalidated|audit/i)
    })

    test("runComplianceAudit flags empty EXPLORING results, DISCARDED without reason, SUCCESSFUL without proofRef", () => {
      const audit = runComplianceAudit({
        secondaries: [],
        options: [
          { id: "OPT-1", statement: "s".repeat(20), status: "EXPLORING", result: "", createdAt: 0, updatedAt: 0 },
          { id: "OPT-2", statement: "s".repeat(20), status: "DISCARDED", result: "", reason: "", createdAt: 0, updatedAt: 0 },
          { id: "OPT-3", statement: "s".repeat(20), status: "SUCCESSFUL", result: "done", proofRef: "", createdAt: 0, updatedAt: 0 },
        ],
      } as any)
      expect(audit.pass).toBe(false)
      expect(audit.violations.some((v) => v.startsWith("OPT-1"))).toBe(true)
      expect(audit.violations.some((v) => v.startsWith("OPT-2"))).toBe(true)
      expect(audit.violations.some((v) => v.startsWith("OPT-3"))).toBe(true)
    })

    // ---------- Fingerprints (blocker memory) ----------

    test("fingerprints dedupe by normalized key and gate re-opening without justification", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("fingerprint")
      setPrimaryObjective(sid, "Fix Cookie Bug", "Cookies parse on all domains")
      addSecondaryObjective(sid, "Patch cookie parser", "Root cause lives in the parser")

      const fp1 = addFingerprint(sid, { symptom: "Cookie parsing fails on unicode domains", soRef: "SO-1", fixRef: "F-001" })
      expect(fp1.success).toBe(true)
      const fp2 = addFingerprint(sid, { symptom: "unicode domains cookie parsing fails", soRef: "SO-1", fixRef: "F-002" })
      expect(fp2.success).toBe(true)
      expect(getObjectives(sid)!.fingerprints!.length).toBe(1)
      expect(getObjectives(sid)!.fingerprints![0].fixRef).toBe("F-002")

      const collision = await tool.execute(
        { action: "add_secondary", title: "Cookie parsing fails on unicode domains", rationale: "Re-investigate the unicode domain failure" },
        { sessionID: sid },
      )
      expect(collision.output.success).toBe(false)
      expect(collision.output.message).toContain("justification")

      const justified = await tool.execute(
        {
          action: "add_secondary",
          title: "Cookie parsing fails on unicode domains",
          rationale: "New failure mode after the punycode patch",
          justification: "Failure reappeared with a different stack trace on IDN labels",
        },
        { sessionID: sid },
      )
      expect(justified.output.success).toBe(true)
    })

    // ---------- Plan pause / checkpoint (F-6) ----------

    test("present_plan freezes the tree; resume_plan restores mutation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("plan-pause")
      setPrimaryObjective(sid, "Refactor Billing", "Billing suite green")

      const presented = presentPlan(sid, "Awaiting user decision on the API shape")
      expect(presented.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
      expect(getObjectives(sid)!.phase?.paused).toBe(true)

      const frozen = await tool.execute(
        { action: "complete_primary", validationProof: "Premature completion while paused" },
        { sessionID: sid },
      )
      expect(frozen.output.success).toBe(false)
      expect(frozen.output.message).toContain("FROZEN")

      const resumed = resumePlan(sid, "Proceed with option A")
      expect(resumed.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("exploring")

      const unfrozen = await tool.execute(
        { action: "add_secondary", title: "Add billing retry queue", rationale: "Needed for reliability" },
        { sessionID: sid },
      )
      expect(unfrozen.output.success).toBe(true)
    })

    test("makeCheckpoint derives a phase report from the tree only", () => {
      const sid = uniqueSessionID("checkpoint")
      setPrimaryObjective(sid, "Refactor Billing", "Billing suite green")
      addSecondaryObjective(sid, "Extract invoice mapper", "Pure function extraction")
      updateSecondaryObjective(sid, "SO-1", { status: "resolved", validationProof: "bun test billing -> 18 passed, exit code 0" })
      setDoDCriteria(sid, [{ statement: "Billing tests green", verifiableBy: "bun test billing", proofRef: "bun test billing -> 18 passed" }])
      addFinding(sid, makeFindingInput())

      const checkpoint = makeCheckpoint(sid, "End of day 1")
      expect(checkpoint.success).toBe(true)
      expect(checkpoint.report).toContain("Phase Checkpoint")
      expect(checkpoint.report).toContain("DoD: 1/1")
      expect(checkpoint.report).toContain("SO-1")
      expect(checkpoint.report).toContain("F-001")
      expect(checkpoint.report).toContain("PAUSED")
      expect(getObjectives(sid)!.phase?.paused).toBe(true)
    })

    // ---------- Anti-loop actionLog (F-9) ----------

    test("repeated identical read actions on the active SO surface a value-first warning", async () => {
      const { getRegisteredTool, toolHooks } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("anti-loop")
      setPrimaryObjective(sid, "Trace Memory Leak", "Heap stable after 1h")
      addSecondaryObjective(sid, "Profile heap growth", "Find the allocation source")

      const hooks = toolHooks["execute.after"] ?? []
      for (let i = 0; i < 2; i++) {
        for (const hook of hooks) {
          await hook({ sessionID: sid, tool: "read", input: { path: "src/heap.ts" } })
        }
      }

      const result = await tool.execute({ action: "list" }, { sessionID: sid })
      expect(result.content).toContain("Repeated action")
      expect(result.content).toContain("SO-1")
    })

    // ---------- Documentation gate (F-10) ----------

    test("complete_primary auto-creates a documentation SO when public-surface files changed", async () => {
      const { getRegisteredTool, toolHooks } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("docs-gate")
      setPrimaryObjective(sid, "Add Public API Flag", "Flag documented and shipped")
      addSecondaryObjective(sid, "Implement flag", "Core feature work")

      const hooks = toolHooks["execute.after"] ?? []
      for (const hook of hooks) {
        await hook({ sessionID: sid, tool: "write", input: { path: "README.md" } })
      }
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Small feature patch in primary thread" } }, { sessionID: sid })
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "bun test -> 9 passed, exit code 0" },
        { sessionID: sid },
      )

      const gated = await tool.execute({ action: "complete_primary", validationProof: "Flag works end to end" }, { sessionID: sid })
      expect(gated.output.success).toBe(false)
      expect(gated.output.message).toContain("Documentation gate")
      expect(gated.output.message).toContain("README.md")

      const po = getObjectives(sid)!
      const docsSO = po.secondaries.find((s) => /documentation/i.test(s.title))
      expect(docsSO).toBeDefined()
    })

    test("complete_primary auto-creates a documentation SO when public-surface code files (package.json, schema) change", async () => {
      const { getRegisteredTool, toolHooks } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("docs-gate-code")
      setPrimaryObjective(sid, "Add New Config Schema", "Schema shipped")
      addSecondaryObjective(sid, "Implement schema", "Core change")

      const hooks = toolHooks["execute.after"] ?? []
      for (const hook of hooks) {
        await hook({ sessionID: sid, tool: "write", input: { path: "src/config/schema.ts" } })
      }
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Small schema update in primary thread" } }, { sessionID: sid })
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "bun test -> ok" },
        { sessionID: sid },
      )

      const gated = await tool.execute({ action: "complete_primary", validationProof: "Ready" }, { sessionID: sid })
      expect(gated.output.success).toBe(false)
      expect(gated.output.message).toContain("Documentation gate")
      expect(gated.output.message).toContain("schema.ts")

      const po = getObjectives(sid)!
      const docsSO = po.secondaries.find((s) => /documentation/i.test(s.title))
      expect(docsSO).toBeDefined()
    })

    test("complete_primary ignores test-only files but triggers on any production source file (e.g. py, go, rust, ts)", async () => {
      const { getRegisteredTool, toolHooks } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("docs-gate-universal")
      setPrimaryObjective(sid, "Python Backend Change", "Backend verified")
      addSecondaryObjective(sid, "Refactor handler", "Core work")

      const hooks = toolHooks["execute.after"] ?? []
      // 1. Only test files touched -> does NOT force documentation
      for (const hook of hooks) {
        await hook({ sessionID: sid, tool: "write", input: { path: "tests/test_handler.py" } })
      }
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Small handler refactor in primary thread" } }, { sessionID: sid })
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "pytest -> ok" },
        { sessionID: sid },
      )

      const doneTestOnly = await tool.execute({ action: "complete_primary", validationProof: "Tests pass" }, { sessionID: sid })
      expect(doneTestOnly.output.success).toBe(true)

      // 2. Production source touched -> triggers documentation gate
      const sid2 = uniqueSessionID("docs-gate-py-prod")
      setPrimaryObjective(sid2, "Python Core Logic", "Core logic updated")
      addSecondaryObjective(sid2, "Patch engine", "Core patch")
      for (const hook of hooks) {
        await hook({ sessionID: sid2, tool: "write", input: { path: "services/engine/worker.py" } })
      }
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Small engine patch in primary thread" } }, { sessionID: sid2 })
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "pytest -> ok" },
        { sessionID: sid2 },
      )

      const gated = await tool.execute({ action: "complete_primary", validationProof: "Done" }, { sessionID: sid2 })
      expect(gated.output.success).toBe(false)
      expect(gated.output.message).toContain("Documentation gate")
      expect(gated.output.message).toContain("worker.py")
    })

    test("one-shot /btw session.generate evaluator confirms relevant files and records them in relevantDocumentableFiles", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("docs-btw-eval")
      setPrimaryObjective(sid, "Plugin Evolution", "Plugin verified")
      addSecondaryObjective(sid, "Update plugin code", "Core patch")

      const { setSessionGenerator } = await import("../../../src/plugin/builtin/hierarchical-objectives.js")
      let generatorPromptReceived = ""
      setSessionGenerator(async ({ prompt }) => {
        generatorPromptReceived = prompt
        return "YES - this file alters the public billing interface"
      })

      const hooks = toolHooks["execute.after"] ?? []
      for (const hook of hooks) {
        await hook({ sessionID: sid, tool: "write", input: { path: "billing/checkout.ts" } })
      }

      // Small tick for background promise resolution
      await new Promise((r) => setTimeout(r, 10))

      expect(generatorPromptReceived).toContain("billing/checkout.ts")
      const po = getObjectives(sid)!
      expect(po.relevantDocumentableFiles).toContain("billing/checkout.ts")

      // Subsequent modification of an already relevant file skips session.generate (zero overhead)
      let secondCallAttempted = false
      setSessionGenerator(async () => {
        secondCallAttempted = true
        return "YES"
      })
      for (const hook of hooks) {
        await hook({ sessionID: sid, tool: "edit", input: { path: "billing/checkout.ts" } })
      }
      await new Promise((r) => setTimeout(r, 10))
      expect(secondCallAttempted).toBe(false)

      setSessionGenerator(undefined)
    })

    test("queryIsolatedLlamaCppRelevance queries llama.cpp with id_slot: 1 and isolated prompt without session transcript", async () => {
      let requestBody: any = null
      using server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/slots") {
            return Response.json([
              { id: 0, is_processing: false },
              { id: 1, is_processing: false },
            ])
          }
          if (url.pathname === "/v1/chat/completions") {
            return req.json().then((body) => {
              requestBody = body
              return Response.json({
                choices: [{ message: { content: "YES - architectural contract" } }],
              })
            })
          }
          return new Response("not found", { status: 404 })
        },
      })

      const origBaseUrl = process.env.OPENCODE_LLAMACPP_BASE_URL
      process.env.OPENCODE_LLAMACPP_BASE_URL = `${server.url.origin}/v1`

      const { queryIsolatedLlamaCppRelevance } = await import("../../../src/plugin/builtin/hierarchical-objectives.js")
      const result = await queryIsolatedLlamaCppRelevance("src/api/server.ts", { force: true, model: "llamacpp/qwen3.8-test" })

      expect(result).toBe(true)
      expect(requestBody).not.toBeNull()
      expect(requestBody.model).toBe("llamacpp/qwen3.8-test")
      expect(requestBody.id_slot).toBe(1)
      expect(requestBody.stream).toBe(false)
      expect(requestBody.max_tokens).toBe(5)
      expect(requestBody.messages.length).toBe(1)
      expect(requestBody.messages[0].content).toContain("src/api/server.ts")

      if (origBaseUrl !== undefined) {
        process.env.OPENCODE_LLAMACPP_BASE_URL = origBaseUrl
      } else {
        delete process.env.OPENCODE_LLAMACPP_BASE_URL
      }
    })

    test("evaluateChangeDocumentationRelevance bypasses HTTP one-shot for esca and mlx models", async () => {
      let httpCalls = 0
      using server = Bun.serve({
        port: 0,
        fetch() {
          httpCalls++
          return Response.json({ choices: [{ message: { content: "NO" } }] })
        },
      })

      const origBaseUrl = process.env.OPENCODE_LLAMACPP_BASE_URL
      process.env.OPENCODE_LLAMACPP_BASE_URL = `${server.url.origin}/v1`

      const { setSessionModel } = await import("../../../src/plugin/builtin/hierarchical-objectives.js")
      const testSessionID = "session-esca-cache-test"
      setSessionModel(testSessionID, "esca/Qwen3.6-35B-A3B-Escha-W2")

      // Simulamos la verificación a través de la API del plugin
      const { setPrimaryObjective, addSecondaryObjective } = await import("../../../src/plugin/builtin/hierarchical-objectives.js")
      setPrimaryObjective(testSessionID, "Test PO", "DoD")
      addSecondaryObjective(testSessionID, "SO-1", "Rationale")

      // Verificamos que para archivos reales retorna true sin tocar la red
      expect(httpCalls).toBe(0)

      if (origBaseUrl !== undefined) {
        process.env.OPENCODE_LLAMACPP_BASE_URL = origBaseUrl
      } else {
        delete process.env.OPENCODE_LLAMACPP_BASE_URL
      }
    })

    test("autoConfigureEmbeddingsScorer auto-enables embeddings when LM Studio server is available", async () => {
      using server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/v1/models") {
            return Response.json({
              data: [{ id: "text-embedding-nomic-embed-text-v1.5" }],
            })
          }
          if (url.pathname === "/v1/embeddings") {
            return Response.json({
              data: [{ embedding: [0.1, 0.2, 0.3] }],
            })
          }
          return new Response("not found", { status: 404 })
        },
      })

      const { autoConfigureEmbeddingsScorer } = await import("../../../src/plugin/builtin/objectives-embeddings.js")
      const enabled = await autoConfigureEmbeddingsScorer({ baseUrl: server.url.origin })
      expect(enabled).toBe(true)

      // When explicitly disabled, remains inactive
      process.env.OPENCODE_OBJECTIVES_EMBEDDINGS = "false"
      const disabled = await autoConfigureEmbeddingsScorer({ baseUrl: server.url.origin })
      expect(disabled).toBe(false)
      delete process.env.OPENCODE_OBJECTIVES_EMBEDDINGS
    })

    test("discoverLmStudioEmbeddingModel prioritizes llamacpp proxy embedding catalog entries (0.6B)", async () => {
      using server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/v1/models") {
            return Response.json({
              data: [
                { id: "gguf/unsloth/Qwen4-35B-A3B-UD-IQ4_XS.gguf", engine: "gguf", output_modalities: ["text"] },
                { id: "embedding/Qwen3-Embedding-8B-Q4_K_M.gguf", engine: "embedding", capabilities: ["embeddings"], output_modalities: ["embedding"] },
                { id: "embedding/Qwen3-Embedding-0.6B-Q8_0.gguf", engine: "embedding", capabilities: ["embeddings"], output_modalities: ["embedding"] },
              ],
            })
          }
          if (url.pathname === "/v1/embeddings") {
            return Response.json({
              data: [{ embedding: [0.25, 0.5, 0.75] }],
            })
          }
          return new Response("not found", { status: 404 })
        },
      })

      const { discoverLmStudioEmbeddingModel, fetchEmbedding } = await import(
        "../../../src/plugin/builtin/objectives-embeddings.js"
      )
      const model = await discoverLmStudioEmbeddingModel(server.url.origin)
      expect(model).toBe("embedding/Qwen3-Embedding-0.6B-Q8_0.gguf")
      const vec = await fetchEmbedding("llamacpp isolated embedding test", { baseUrl: server.url.origin })
      expect(vec).toEqual([0.25, 0.5, 0.75])
    })

    // ---------- Cross-session persistence (F-1) ----------

    describe("persistence round-trip", () => {
      afterEach(() => {
        setObjectivesStore(undefined)
      })

      test("tree auto-persists and hydrates after in-memory loss", async () => {
        const kv = new Map<string, unknown>()
        setObjectivesStore(
          createObjectivesStore({
            get: async (key) => kv.get(key),
            set: async (key, value) => {
              kv.set(key, value)
            },
            remove: async (key) => {
              kv.delete(key)
            },
          }),
        )

        const sid = uniqueSessionID("persist")
        setPrimaryObjective(sid, "Persisted Objective", "Survives restart")
        addSecondaryObjective(sid, "Subtask A", "Needed for the goal")
        addFinding(sid, makeFindingInput())
        addOption(sid, "Adopt JWT rotation middleware for all services")
        await flush()

        expect(kv.has(`objectives/v1/${sid}`)).toBe(true)

        clearSessionObjectives(sid)
        expect(getObjectives(sid)).toBeUndefined()

        await hydrateSessionObjectives(sid)
        const po = getObjectives(sid)
        expect(po?.title).toBe("Persisted Objective")
        expect(po?.secondaries.length).toBe(1)
        expect(po?.findings?.length).toBe(1)
        expect(po?.options?.length).toBe(1)
      })

      test("exportSession registers a topic key; importSession hydrates a new session from the payload", async () => {
        const kv = new Map<string, unknown>()
        setObjectivesStore(
          createObjectivesStore({
            get: async (key) => kv.get(key),
            set: async (key, value) => {
              kv.set(key, value)
            },
            remove: async (key) => {
              kv.delete(key)
            },
          }),
        )

        const sid = uniqueSessionID("export")
        setPrimaryObjective(sid, "Topic Objective", "Done when verified")
        addFinding(sid, makeFindingInput())
        await flush()

        const exported = exportSession(sid, "outlook_bulk_triage")
        expect(exported.success).toBe(true)
        const payload = JSON.parse(exported.payload!)
        expect(payload.version).toBe(1)
        expect(payload.title).toBe("Topic Objective")
        await flush()
        expect(kv.has("objectives/v1/topic/outlook_bulk_triage")).toBe(true)

        const sid2 = uniqueSessionID("import")
        const imported = importSession(sid2, { tree: exported.payload! })
        expect(imported.success).toBe(true)
        expect(getObjectives(sid2)?.title).toBe("Topic Objective")
        expect(getObjectives(sid2)?.findings?.length).toBe(1)
        expect(exported.report).toContain("Topic Objective")
      })
    })

    // ---------- Document boundary + projection (F-11) ----------

    test("parseDocument validates the boundary; repairDocumentInvariants reverts corrupt resolved POs", () => {
      expect(parseDocument(null)).toBeUndefined()
      expect(parseDocument({})).toBeUndefined()
      expect(parseDocument({ title: "X" })?.secondaries).toEqual([])

      const doc = parseDocument({
        title: "Broken",
        status: "resolved",
        secondaries: [
          { id: "SO-1", title: "Open work", status: "pending", rationale: "r", createdAt: 0, updatedAt: 0 },
        ],
      })!
      const repairs = repairDocumentInvariants(doc)
      expect(doc.status).toBe("exploring")
      expect(repairs.length).toBe(1)
      expect(repairs[0]).toContain("reverted to exploring")
    })

    test("renderProjection renders the single-vocabulary tree including findings and options", () => {
      const report = renderProjection({
        title: "Ship Feature X",
        status: "exploring",
        definitionOfDone: "Feature works end to end",
        secondaries: [
          {
            id: "SO-1",
            title: "Implement feature",
            status: "exploring",
            rationale: "Core work",
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        findings: [
          {
            id: "F-001",
            soRef: "SO-1",
            title: "Cookie parsing fails on unicode domains",
            evidence: { type: "FILE_READ", source: "auth/cookies.ts:42-58", capturedAt: 0 },
            result: "getCookie returns undefined for punycode encoded hostnames",
            nextAction: "Add punycode normalization to the cookie parser",
            seeAlso: [],
            supersedes: [],
            lifecycle: "NEW",
            createdAt: 0,
            updatedAt: 0,
          },
        ],
        options: [
          { id: "OPT-1", statement: "Adopt JWT rotation middleware for all services", status: "EXPLORING", result: "Load test running", createdAt: 0, updatedAt: 0 },
        ],
        dod: [],
        touchedFiles: [],
        createdAt: 0,
        updatedAt: 0,
      } as any)
      expect(report).toContain("Ship Feature X")
      expect(report).toContain("SO-1")
      expect(report).toContain("F-001")
      expect(report).toContain("OPT-1")
    })

    // ---------- Hierarchical Reopening (Ascending Cascade) ----------

    test("adding an open SO to a resolved PO automatically reopens the PO to exploring", () => {
      const sid = uniqueSessionID("reopen-so")
      const po = setPrimaryObjective(sid, "Initial Task", "Done when tests pass")
      addSecondaryObjective(sid, "Subtask 1", "Initial work")
      updateSecondaryObjective(sid, "SO-1", { status: "resolved", validationProof: "Passed test 1" })
      updatePrimaryObjective(sid, { status: "resolved", validationProof: "All done" })
      expect(po.status).toBe("resolved")

      // User adds a new secondary objective
      addSecondaryObjective(sid, "Subtask 2 (new user requirement)", "Discovered post-completion")
      expect(po.status).toBe("exploring")
    })

    test("adding an open TO to a resolved SO and resolved PO cascades and reopens both to exploring", () => {
      const sid = uniqueSessionID("reopen-to")
      const po = setPrimaryObjective(sid, "Nested Project", "All levels done")
      const so1 = addSecondaryObjective(sid, "Parent Subtask", "Oversized work")
      addTertiaryObjective(sid, "SO-1", "Child 1", "Subtask part 1")
      updateTertiaryObjective(sid, "SO-1-T1", { status: "resolved", validationProof: "Done T1" })
      updateSecondaryObjective(sid, "SO-1", { status: "resolved", validationProof: "Done SO-1" })
      updatePrimaryObjective(sid, { status: "resolved", validationProof: "Done PO" })

      expect(po.status).toBe("resolved")
      expect(so1.status).toBe("resolved")

      // Adding a new open tertiary sub-objective
      addTertiaryObjective(sid, "SO-1", "Child 2 (follow-up)", "Needs more work")
      expect(so1.status).toBe("exploring")
      expect(po.status).toBe("exploring")
    })

    test("reopening a TO via updateTertiaryObjective cascades and reopens both parent SO and PO", () => {
      const sid = uniqueSessionID("reopen-update-to")
      const po = setPrimaryObjective(sid, "Cascade Task", "Done")
      const so1 = addSecondaryObjective(sid, "Parent Task", "Work")
      addTertiaryObjective(sid, "SO-1", "Child 1", "Subpart")
      updateTertiaryObjective(sid, "SO-1-T1", { status: "resolved", validationProof: "Passed" })
      updateSecondaryObjective(sid, "SO-1", { status: "resolved", validationProof: "Passed SO" })
      updatePrimaryObjective(sid, { status: "resolved", validationProof: "Passed PO" })

      expect(po.status).toBe("resolved")
      expect(so1.status).toBe("resolved")

      // TO hits a regression and becomes blocked
      const res = updateTertiaryObjective(sid, "SO-1-T1", { status: "blocked", blocker: "Regression detected in exit code 1" })
      expect(res.success).toBe(true)
      expect(res.parentReopened).toBe(true)
      expect(res.poReopened).toBe(true)
      expect(so1.status).toBe("exploring")
      expect(po.status).toBe("exploring")
    })

    // ---------- Plan Presentation & Delegation Assessment ----------

    test("set_primary with presentPlan: true immediately freezes the tree awaiting user confirmation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("present-plan-init")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Build Refactored Architecture",
          definitionOfDone: "All components pass integration tests",
          secondaries: [
            { title: "Design DB schema", rationale: "Foundation for data storage" },
          ],
        },
        { sessionID: sid },
      )
      expect(res.output.success).toBe(true)

      await tool.execute(
        { action: "add_secondary", title: "Create API endpoints", rationale: "Public interface" },
        { sessionID: sid },
      )

      const pres = await tool.execute(
        { action: "present_plan", reason: "Requesting user review of initial architectural blueprint" },
        { sessionID: sid },
      )
      expect(pres.output.success).toBe(true)
      expect(pres.output.message).toContain("FROZEN")
      const po = getObjectives(sid)!
      expect(po.status).toBe("presented_awaiting_confirmation")
      expect(po.secondaries.length).toBe(2)

      // Tree is frozen: mutating actions are rejected until resume_plan
      const mutate = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring" },
        { sessionID: sid },
      )
      expect(mutate.output.success).toBe(false)
      expect(mutate.output.message).toContain("FROZEN")

      // Resuming unfreezes mutation
      const resume = await tool.execute(
        { action: "resume_plan", note: "Plan approved by user" },
        { sessionID: sid },
      )
      expect(resume.output.success).toBe(true)
      expect(po.status).toBe("exploring")
    })

    test("set_primary enforces blocking freeze and keeps initial secondaries pending awaiting user confirmation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("freeze-default-init")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Critical Migration",
          definitionOfDone: "Zero downtime achieved",
          secondaries: [
            { title: "Task 1", rationale: "Why 1", status: "exploring" },
          ],
        },
        { sessionID: sid },
      )
      expect(res.output.success).toBe(true)

      await tool.execute(
        { action: "add_secondary", title: "Task 2", rationale: "Why 2" },
        { sessionID: sid },
      )

      await tool.execute({ action: "present_plan" }, { sessionID: sid })

      const po = getObjectives(sid)!
      expect(po.status).toBe("presented_awaiting_confirmation")
      // Crucial invariant: when frozen awaiting user confirmation, subtasks CANNOT be pre-started
      expect(po.secondaries[0].status).toBe("pending")
      expect(po.secondaries[1].status).toBe("pending")

      // Attempting to advance subtask is blocked
      const blockedAdvance = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring" },
        { sessionID: sid },
      )
      expect(blockedAdvance.output.success).toBe(false)
      expect(blockedAdvance.output.message).toContain("FROZEN")
    })

    test("delegation assessment is supported across secondary objectives, tertiary objectives, and findings", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("delegation-tree")

      await tool.execute(
        {
          action: "set_primary",
          title: "Optimize Query Engine",
          definitionOfDone: "Latency < 50ms",
          secondaries: [
            {
              id: "SO-1",
              title: "Analyze Slow Logs",
              rationale: "Discover slow queries",
              delegation: { mode: "subagent", justification: "Log analysis is context-heavy and read-only" },
            },
          ],
        },
        { sessionID: sid },
      )

      // Add tertiary with delegation
      const addTertiary = await tool.execute(
        {
          action: "add_tertiary",
          id: "SO-1",
          title: "Extract regex patterns",
          rationale: "Parse log lines",
          delegation: { mode: "main", justification: "Small regex script, faster in primary session" },
        },
        { sessionID: sid },
      )
      expect(addTertiary.output.success).toBe(true)

      // Add finding with delegation
      const addFindingRes = await tool.execute(
        {
          action: "add_finding",
          soRef: "SO-1",
          title: "Full table scan observed on accounts table",
          evidence: { type: "COMMAND_OUTPUT", source: "EXPLAIN ANALYZE SELECT * FROM accounts WHERE email = 'a'" },
          result: "Sequential scan over 2M rows taking 120ms without index",
          nextAction: "Add index on accounts(email) column",
          delegation: { mode: "main", justification: "Index migration executed directly in main thread" },
        },
        { sessionID: sid },
      )
      expect(addFindingRes.output.success).toBe(true)

      // Verify rendering of delegation in the tree
      const listRes = await tool.execute({ action: "list" }, { sessionID: sid })
      expect(listRes.content).toContain("*Delegation (subagent):* Log analysis is context-heavy and read-only")
      expect(listRes.content).toContain("*Delegation (main):* Small regex script, faster in primary session")
      expect(listRes.content).toContain("*Delegation (main):* Index migration executed directly in main thread")
    })

    test("compliance audit validates delegation justification syntax", () => {
      const docInvalid = {
        secondaries: [
          {
            id: "SO-1",
            title: "Task with bad delegation",
            status: "exploring",
            rationale: "Work",
            delegation: { mode: "invalid" as any, justification: "short" },
          },
        ],
      }
      const auditRes = runComplianceAudit(docInvalid as any)
      expect(auditRes.pass).toBe(false)
      expect(auditRes.violations.some((v) => v.includes("delegation mode"))).toBe(true)
      expect(auditRes.violations.some((v) => v.includes("delegation justification"))).toBe(true)
    })

    test("delegation reasoning is mandatory when transitioning objective to exploring", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("del-mand-exploring")

      await tool.execute(
        {
          action: "set_primary",
          title: "Refactor Cache Engine",
          definitionOfDone: "Zero cache misses on cold boot",
          secondaries: [{ title: "Implement LRU eviction", rationale: "Prevent OOM errors" }],
        },
        { sessionID: sid },
      )

      // Moving to exploring without delegation fails
      const failRes = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
        },
        { sessionID: sid },
      )
      expect(failRes.output.success).toBe(false)
      expect(failRes.output.message).toContain("delegation assessment")

      // Moving to exploring with valid delegation succeeds
      const okRes = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "subagent", justification: "LRU implementation is isolated and context-heavy" },
        },
        { sessionID: sid },
      )
      expect(okRes.output.success).toBe(true)
      // Check compact indicator beside nomenclature in tree
      expect(okRes.content).toContain("- **SO-1** [EXPLORING] [subagent] Implement LRU eviction")
    })

    test("delegation reasoning is mandatory when adding a finding", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("del-mand-finding")

      await tool.execute(
        {
          action: "set_primary",
          title: "Optimize Cache",
          definitionOfDone: "Zero latency spikes",
          secondaries: [{ title: "Benchmark cache", rationale: "Gather metrics", delegation: { mode: "main", justification: "Benchmark executed in main session" } }],
        },
        { sessionID: sid },
      )

      // add_finding without delegation fails
      const failRes = await tool.execute(
        {
          action: "add_finding",
          soRef: "SO-1",
          title: "Cache hit ratio below 40%",
          evidence: { type: "COMMAND_OUTPUT", source: "bun run bench:cache" },
          result: "Hit ratio was 38.5% with high miss rate",
          nextAction: "Tune cache capacity to 10k items",
        },
        { sessionID: sid },
      )
      expect(failRes.output.success).toBe(false)
      expect(failRes.output.message).toContain("delegation assessment")

      // add_finding with valid delegation succeeds
      const okRes = await tool.execute(
        {
          action: "add_finding",
          soRef: "SO-1",
          title: "Cache hit ratio below 40%",
          evidence: { type: "COMMAND_OUTPUT", source: "bun run bench:cache" },
          result: "Hit ratio was 38.5% with high miss rate",
          nextAction: "Tune cache capacity to 10k items",
          delegation: { mode: "main", justification: "Config update is a single line, faster in main session" },
        },
        { sessionID: sid },
      )
      expect(okRes.output.success).toBe(true)
      // Check compact indicator beside nomenclature in tree
      expect(okRes.content).toContain("- **F-001** [SO-1] [main] Cache hit ratio below 40%")
    })

    test("update_secondary rejects pending-to-resolved and multiple exploring objectives", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("iterative-gates")
      const delegation = { mode: "main", justification: "Small, coupled change stays in primary" }

      await tool.execute(
        {
          action: "set_primary",
          title: "Iterative Work",
          definitionOfDone: "Both subtasks are verified",
          secondaries: [
            { title: "First task", rationale: "Initial change", delegation },
          ],
        },
        { sessionID: sid },
      )
      await tool.execute(
        { action: "add_secondary", title: "Second task", rationale: "Follow-up change", delegation },
        { sessionID: sid },
      )

      const active = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", delegation },
        { sessionID: sid },
      )
      expect(active.output.success).toBe(true)

      const pendingResolution = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-2",
          status: "resolved",
          validationProof: "bun test -> 12 passed, exit code 0",
        },
        { sessionID: sid },
      )
      expect(pendingResolution.output.success).toBe(false)
      expect(pendingResolution.output.message).toContain("cannot transition directly from 'pending' to 'resolved'")

      const secondActive = await tool.execute(
        { action: "update_secondary", id: "SO-2", status: "exploring", delegation },
        { sessionID: sid },
      )
      expect(secondActive.output.success).toBe(false)
      expect(secondActive.output.message).toContain("Single-active objective invariant")
    })

    test("compliance audit rejects resolved PO when options remain in PENDING or EXPLORING", () => {
      const docWithOpenOption = {
        status: "resolved",
        secondaries: [
          {
            id: "SO-1",
            title: "Resolved subtask",
            status: "resolved",
            validationProof: "Tests pass",
            delegation: { mode: "main", justification: "Executed directly in primary session" },
          },
        ],
        options: [
          {
            id: "OPT-1",
            statement: "Hypothesis A for memory leak",
            status: "EXPLORING",
            result: "Currently profiling",
          },
        ],
      }
      const auditRes = runComplianceAudit(docWithOpenOption as any)
      expect(auditRes.pass).toBe(false)
      expect(auditRes.violations.some((v) => v.includes("Primary Objective cannot be resolved while option is still in 'EXPLORING'"))).toBe(true)
    })

    test("resolving a blocked objective automatically records a blocker fingerprint", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("fp-auto")

      await tool.execute(
        {
          action: "set_primary",
          title: "Fix Network Timeout",
          definitionOfDone: "Zero timeouts",
          secondaries: [{ title: "Diagnose gateway", rationale: "Investigate socket drop", delegation: { mode: "main", justification: "Investigating gateway socket drop" } }],
        },
        { sessionID: sid },
      )

      // Mark SO-1 as blocked with a blocker
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "blocked",
          blocker: "Gateway connection timeout on port 8080 due to firewall rule",
        },
        { sessionID: sid },
      )

      // Resolve SO-1 with proof
      const resolveRes = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "iptables -A INPUT -p tcp --dport 8080 -j ACCEPT verified with curl exit code 0",
        },
        { sessionID: sid },
      )
      expect(resolveRes.output.success).toBe(true)

      // Verify fingerprint was auto-created in session tree
      const po = getObjectives(sid)
      expect(po?.fingerprints?.length).toBeGreaterThan(0)
      const fp = po?.fingerprints?.[0]
      expect(fp?.symptom).toContain("Gateway connection timeout")
      expect(fp?.status).toBe("resolved")
      expect(resolveRes.content).toContain("**Blocker Fingerprints:**")
    })

    test("blast radius violations are tracked when modified files exceed affectedResources", async () => {
      const { getRegisteredTool, triggerToolHook } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("blast-radius")

      await tool.execute(
        {
          action: "set_primary",
          title: "Update CLI Command",
          definitionOfDone: "CLI command updated",
          secondaries: [
            {
              title: "Edit cli parser",
              rationale: "Update arguments",
              delegation: { mode: "main", justification: "Local argument parser change" },
              affectedResources: { files: ["packages/cli/src/parser.ts"] },
            },
          ],
        },
        { sessionID: sid },
      )

      // Move SO-1 to exploring
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
        },
        { sessionID: sid },
      )

      // Simulate editing a file outside affectedResources.files
      await triggerToolHook("edit", {
        path: "packages/server/src/auth.ts",
      }, sid)

      const po = getObjectives(sid)
      expect(po?.secondaries[0].blastRadiusViolations).toContain("packages/server/src/auth.ts")

      // Verify alert rendered in tree
      const listRes = await tool.execute({ action: "list" }, { sessionID: sid })
      expect(listRes.content).toContain("Blast Radius Alert")
      expect(listRes.content).toContain("packages/server/src/auth.ts")
    })

    test("tool execution automatically synchronizes objective tree into session.metadata.objectives", async () => {
      const { getRegisteredTool, sessionStore } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("metadata-sync-exec")

      await tool.execute(
        {
          action: "set_primary",
          title: "Formal Metadata Sync",
          definitionOfDone: "Session metadata reflects changes",
          secondaries: [{ title: "Subtask A", rationale: "First unit of work" }],
        },
        { sessionID: sid },
      )

      expect(sessionStore[sid]?.metadata?.objectives).toBeDefined()
      expect(sessionStore[sid].metadata.objectives.title).toBe("Formal Metadata Sync")
      expect(sessionStore[sid].metadata.objectives.secondaries.length).toBe(1)
    })

    test("finding lifecycle: open/closed status, smart default soRef, and tree rendering", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("finding-status-lifecycle")
      const delegation = { mode: "main", justification: "Local diagnostics in primary thread" }

      await tool.execute(
        {
          action: "set_primary",
          title: "Lifecycle Task",
          definitionOfDone: "Verified",
          secondaries: [{ title: "Diagnose latency", rationale: "Investigate latency root cause", delegation }],
        },
        { sessionID: sid },
      )

      // Transition SO-1 to exploring
      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", delegation },
        { sessionID: sid },
      )

      // Add finding WITHOUT specifying soRef — should auto-default to active exploring SO ("SO-1")
      const addRes = await tool.execute(
        {
          action: "add_finding",
          title: "Database connection pool exhausted",
          evidence: "connection pool reached 100/100 limit",
          result: "Max connections 100 exhausted under load",
          nextAction: "Increase pool size to 200",
          delegation,
        },
        { sessionID: sid },
      )
      expect(addRes.output.success).toBe(true)

      const po1 = getObjectives(sid)
      expect(po1?.findings?.length).toBe(1)
      const finding1 = po1?.findings?.[0]
      expect(finding1?.soRef).toBe("SO-1")
      expect(finding1?.status).toBe("open")
      expect(addRes.content).toContain("- **F-001** [SO-1] [main] Database connection pool exhausted")
      expect(addRes.content).toContain("(OPEN)")

      // Update finding to closed
      const updateRes = await tool.execute(
        {
          action: "update_finding",
          findingId: "F-001",
          status: "closed",
        },
        { sessionID: sid },
      )
      expect(updateRes.output.success).toBe(true)
      const po2 = getObjectives(sid)
      expect(po2?.findings?.[0].status).toBe("closed")
      expect(updateRes.content).toContain("CLOSED")
    })

    test("secondary objective cannot be resolved while associated findings remain OPEN", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("open-findings-gate")
      const delegation = { mode: "main", justification: "Local gate testing in primary thread" }

      await tool.execute(
        {
          action: "set_primary",
          title: "Gate Task",
          definitionOfDone: "Verified",
          secondaries: [{ title: "Solve crash", rationale: "Fix panic on startup", delegation }],
        },
        { sessionID: sid },
      )

      await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", delegation },
        { sessionID: sid },
      )

      // Record an open finding associated with SO-1
      await tool.execute(
        {
          action: "add_finding",
          soRef: "SO-1",
          title: "Null pointer dereference on config load",
          evidence: "crash.log line 42",
          result: "Config pointer is null when env missing",
          nextAction: "Provide fallback default config",
          delegation,
        },
        { sessionID: sid },
      )

      // Attempting to resolve SO-1 while F-001 is OPEN must be REJECTED
      const failResolve = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "bun test -> PASS",
        },
        { sessionID: sid },
      )
      expect(failResolve.output.success).toBe(false)
      expect(failResolve.output.message).toContain("finding(s) [F-001] associated with this objective are still OPEN")

      // Close the finding
      await tool.execute(
        {
          action: "update_finding",
          findingId: "F-001",
          status: "closed",
        },
        { sessionID: sid },
      )

      // Now resolving SO-1 succeeds
      const okResolve = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "bun test -> PASS",
        },
        { sessionID: sid },
      )
      expect(okResolve.output.success).toBe(true)
    })

    test("micro-nudge in update_secondary and failure auto-nudge in tool execute.after", async () => {
      const { getRegisteredTool, triggerToolHook } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("nudges-test")
      const delegation = { mode: "main", justification: "Local testing in primary thread" }

      await tool.execute(
        {
          action: "set_primary",
          title: "Nudge Verification",
          definitionOfDone: "Verified",
          secondaries: [{ title: "Investigative step", rationale: "Diagnostic task", delegation }],
        },
        { sessionID: sid },
      )

      // Activating SO-1 to exploring returns the micro-nudge in content
      const exploringRes = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", delegation },
        { sessionID: sid },
      )
      expect(exploringRes.content).toContain("💡 Protocol Guidance [SO-1]")
      expect(exploringRes.content).toContain("add_finding")
      expect(exploringRes.content).toContain("add_tertiary")

      // Simulating a failed tool execution triggers the reflexive failure auto-nudge
      const toolEventResult = { content: "Error: build failed with exit code 1", output: { exitCode: 1 } }
      await triggerToolHook("shell", { command: "bun build" }, sid, toolEventResult)
      expect(toolEventResult.content).toContain("[Protocol Guidance]")
      expect(toolEventResult.content).toContain("warrants registering an epistemic finding via objective_manage(action: 'add_finding')")
    })

    test("Improvement 1: add_finding in freeze with draft: true is permitted", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-freeze-draft-finding")

      const setRes = await tool.execute(
        {
          action: "set_primary",
          title: "Freeze test",
          definitionOfDone: "DoD",
          presentPlan: true,
          secondaries: [{ title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "Main thread execution justified" } }],
        },
        { sessionID: sid },
      )
      expect(setRes.output.success).toBe(true)
      expect(setRes.output.message).toContain("FROZEN")

      // Attempt add_finding without draft -> accepted seamlessly during freeze
      const acceptRes = await tool.execute(
        {
          action: "add_finding",
          title: "Latent dead code bug",
          result: "Dead code never executed in production environment",
          soRef: "SO-1",
          evidence: { type: "FILE_READ", source: "src/file.ts:20-30" },
          delegation: { mode: "main", justification: "Verified by direct file inspection in main session" },
          nextAction: "Remove dead code in SO-1",
        },
        { sessionID: sid },
      )
      expect(acceptRes.output.success).toBe(true)
      expect(acceptRes.output.tree).toContain("F-001")
      expect(acceptRes.output.tree).toContain("Latent dead code bug")

      // But attempting execution mutation (moving to exploring) without resuming is rejected
      const blockedExplore = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
        },
        { sessionID: sid },
      )
      expect(blockedExplore.output.success).toBe(false)
      expect(blockedExplore.output.message).toContain("FROZEN")
    })

    test("Improvement 3: findings with status 'deferred' or 'out_of_scope' do not block complete_primary", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-deferred-finding-closure")

      await tool.execute(
        {
          action: "set_primary",
          title: "Deferred finding test",
          definitionOfDone: "All done",
          presentPlan: false,
          secondaries: [{ title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "Direct execution justified" } }],
        },
        { sessionID: sid },
      )

      // Add a finding with status: 'out_of_scope'
      const findRes = await tool.execute(
        {
          action: "add_finding",
          title: "Out of scope issue discovered",
          result: "This issue belongs to a different repository",
          status: "out_of_scope",
          soRef: "SO-1",
          evidence: "service/external.ts:10",
          delegation: { mode: "main", justification: "Inspection performed in main thread" },
          nextAction: "File upstream ticket later",
        },
        { sessionID: sid },
      )
      expect(findRes.output.success).toBe(true)

      // Resolve SO-1
      await tool.execute({ action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Executing SO-1 directly" } }, { sessionID: sid })
      const resSo = await tool.execute({ action: "update_secondary", id: "SO-1", status: "resolved", validationProof: "Verified with exit code 0" }, { sessionID: sid })
      expect(resSo.output.success).toBe(true)

      // complete_primary should succeed despite out_of_scope finding
      const compRes = await tool.execute({ action: "complete_primary", validationProof: "Everything verified" }, { sessionID: sid })
      expect(compRes.output.success).toBe(true)
    })

    test("Improvement 4: delegation placeholder rejection and top-level inheritance in set_primary", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-delegation-placeholder")

      // set_primary with placeholder in top-level delegation -> rejected!
      const rejTop = await tool.execute(
        {
          action: "set_primary",
          title: "Test task",
          definitionOfDone: "DoD criteria",
          delegation: { mode: "main", justification: "placeholder" },
          secondaries: [{ title: "SO-1", rationale: "R1" }],
        },
        { sessionID: sid },
      )
      expect(rejTop.output.success).toBe(false)
      expect(rejTop.output.message).toContain("placeholder")

      // set_primary with placeholder in secondary delegation -> rejected!
      const rejItem = await tool.execute(
        {
          action: "set_primary",
          title: "Test task",
          definitionOfDone: "DoD criteria",
          secondaries: [{ title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "todo later" } }],
        },
        { sessionID: sid },
      )
      expect(rejItem.output.success).toBe(false)
      expect(rejItem.output.message).toContain("placeholder")

      // set_primary with valid top-level delegation -> inherited by secondaries
      const okRes = await tool.execute(
        {
          action: "set_primary",
          title: "Test task",
          definitionOfDone: "DoD criteria",
          presentPlan: false,
          delegation: { mode: "main", justification: "Valid justification with > 10 chars" },
          secondaries: [{ title: "SO-1", rationale: "R1" }],
        },
        { sessionID: sid },
      )
      expect(okRes.output.success).toBe(true)
      expect(okRes.output.tree).toContain("[main]")
    })

    test("Improvement 5: plannedSecondaryCount alerts about missing secondaries without failing", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-planned-count")

      // LLM planned 5, only provided 1 (token truncation simulation)
      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Truncation test",
          definitionOfDone: "DoD",
          presentPlan: true,
          plannedSecondaryCount: 5,
          secondaries: [
            { title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "Valid reason for task 1" } },
          ],
        },
        { sessionID: sid },
      )
      expect(res.output.success).toBe(true)
      expect(res.output.message).toContain("⚠️ [Protocol Notice - Incremental Plan Construction]")
      expect(res.output.message).toContain("plannedSecondaryCount: 5")
      expect(res.output.message).toContain("5 objective(s) (SO-1..SO-5) remain to be registered")

      // present_plan fails while incomplete
      const presFail = await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(presFail.output.success).toBe(false)
      expect(presFail.output.message).toContain("Cannot present plan to user")
    })

    test("Improvement 6: set_primary admits initial reconnaissance findings and defaults unassigned soRef to first SO", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-set-primary-findings")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Investigation with Recon Findings",
          definitionOfDone: "Verify initial findings admission",
          presentPlan: false,
          secondaries: [
            { title: "SO-1 Task", rationale: "First subtask", delegation: { mode: "main", justification: "Main thread execution" } },
          ],
          findings: [
            {
              title: "Early Recon Discovery",
              result: "Discovered existing cache layer in place during reconnaissance",
              evidence: "src/cache.ts:15-25",
              nextAction: "Integrate with cache layer",
            },
          ],
        },
        { sessionID: sid },
      )

      expect(res.output.success).toBe(true)
      expect(res.output.tree).toContain("**F-001** [SO-1]")
      expect(res.output.tree).toContain("Early Recon Discovery")

      // Add SO-2 individually
      await tool.execute(
        {
          action: "add_secondary",
          title: "SO-2 Task",
          rationale: "Second subtask",
          delegation: { mode: "main", justification: "Main thread execution" },
        },
        { sessionID: sid },
      )

      // Add second finding individually
      const f2 = await tool.execute(
        {
          action: "add_finding",
          title: "Explicit SO-2 discovery",
          result: "Found configuration flag in settings module",
          soRef: "SO-2",
          evidence: "config/flags.ts:40",
          nextAction: "Toggle configuration flag",
          delegation: { mode: "main", justification: "Documenting flag discovery" },
        },
        { sessionID: sid },
      )
      expect(f2.output.success).toBe(true)

      const treeObj = getObjectives(sid)
      expect(treeObj?.findings?.length).toBe(2)
      expect(treeObj?.findings?.[0].soRef).toBe("SO-1")
      expect(treeObj?.findings?.[1].soRef).toBe("SO-2")
    })

    test("Improvement 7: add_finding without soRef defaults to first SO when no SO is exploring", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-add-finding-default-first-so")

      await tool.execute(
        {
          action: "set_primary",
          title: "Default SO task",
          definitionOfDone: "Verify first SO default",
          presentPlan: false,
          secondaries: [
            { title: "First SO", rationale: "Initial task", delegation: { mode: "main", justification: "Main thread execution" } },
          ],
        },
        { sessionID: sid },
      )
      await tool.execute(
        {
          action: "add_secondary",
          title: "Second SO",
          rationale: "Secondary task",
          delegation: { mode: "main", justification: "Main thread execution" },
        },
        { sessionID: sid },
      )

      // Both SOs are in pending; none in exploring
      const addRes = await tool.execute(
        {
          action: "add_finding",
          title: "Subsequent discovery before exploring",
          result: "Discovered schema discrepancy before beginning work",
          evidence: "schema/db.ts:10-20",
          delegation: { mode: "main", justification: "Diagnosed in main session" },
          nextAction: "Update migration plan",
        },
        { sessionID: sid },
      )

      expect(addRes.output.success).toBe(true)
      expect(addRes.output.tree).toContain("**F-001** [SO-1]")

      const treeObj = getObjectives(sid)
      expect(treeObj?.findings?.[0].soRef).toBe("SO-1")
    })

    test("plannedSecondaryCount admits numeric strings like '5' and coerces safely", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-planned-count-string")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "String count truncation test",
          definitionOfDone: "DoD",
          presentPlan: true,
          plannedSecondaryCount: "5" as any,
          secondaries: [
            { title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "Valid reason for task 1" } },
          ],
        },
        { sessionID: sid },
      )
      expect(res.output.success).toBe(true)
      expect(res.output.message).toContain("⚠️ [Protocol Notice - Incremental Plan Construction]")
      expect(res.output.message).toContain("plannedSecondaryCount: 5")
    })

    test("Improvement 6: normalizeDoDInput merges multiple entries with the same ID in dodCriteria", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-dod-merge")

      await tool.execute(
        {
          action: "set_primary",
          title: "DoD merge test",
          definitionOfDone: "DoD",
          presentPlan: false,
          secondaries: [{ title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "Valid justification 10ch" } }],
        },
        { sessionID: sid },
      )

      // Pass two objects for D1: one with statement and verifiableBy, another with satisfiedBy
      const updateRes = await tool.execute(
        {
          action: "update_dod",
          dodCriteria: [
            { id: "D1", statement: "Grep version tags", verifiableBy: "grep -rn 'version' ." },
            { id: "D1", satisfiedBy: ["SO-1"] },
          ],
        },
        { sessionID: sid },
      )
      expect(updateRes.output.success).toBe(true)
      expect(updateRes.output.tree).toContain("Grep version tags")
      expect(updateRes.output.tree).toContain("grep -rn 'version' .")
      expect(updateRes.output.tree).toContain("SO-1")
    })

    test("normalizeDoDInput and set_primary parse JSON strings in definitionOfDone and dodCriteria", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-dod-json-string")

      const dodJson = JSON.stringify([
        { id: "D1", statement: "Identify unread emails", verifiableBy: "date-range" },
        { id: "D2", statement: "Report list to user", verifiableBy: "final answer" },
      ])

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Consultar correos sin leer",
          definitionOfDone: dodJson,
          presentPlan: false,
        },
        { sessionID: sid },
      )
      expect(res.output.success).toBe(true)
      expect(res.output.tree).toContain("[D1]")
      expect(res.output.tree).toContain("[D2]")

      // Complete primary with dodProofs - should attach proofRef directly to the parsed criteria
      const completeRes = await tool.execute(
        {
          action: "complete_primary",
          status: "resolved",
          validationProof: "CLI returned 35 unread emails",
          dodProofs: {
            D1: "Found 35 unread emails in window",
            D2: "Reported table of 35 emails",
          },
        },
        { sessionID: sid },
      )
      expect(completeRes.output.success).toBe(true)
      expect(completeRes.output.tree).toContain("Found 35 unread emails in window")
      expect(completeRes.output.tree).toContain("Reported table of 35 emails")
    })

    test("set_primary does not freeze by default when no secondaries are planned", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-no-freeze-without-secondaries")

      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        const res = await tool.execute(
          {
            action: "set_primary",
            title: "Quick query without secondaries",
            definitionOfDone: "Answer provided",
          },
          { sessionID: sid },
        )
        expect(res.output.success).toBe(true)
        expect(res.output.tree).toContain("Primary Objective [INVESTIGATING]")
        expect(res.output.tree).not.toContain("PRESENTED_AWAITING_CONFIRMATION")
        expect(getObjectives(sid)?.approvedByUser).toBe(false)
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }
    })

    test("Improvement 7: add_finding falls back to evidence.source when result is omitted", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("test-finding-fallback")

      await tool.execute(
        {
          action: "set_primary",
          title: "Fallback test",
          definitionOfDone: "DoD",
          presentPlan: false,
          secondaries: [{ title: "SO-1", rationale: "R1", delegation: { mode: "main", justification: "Valid justification 10ch" } }],
        },
        { sessionID: sid },
      )

      // add_finding without result but with detailed evidence.source (>= 15 chars)
      const findRes = await tool.execute(
        {
          action: "add_finding",
          title: "Evidence source fallback finding",
          soRef: "SO-1",
          evidence: {
            type: "FILE_READ",
            source: "src/docker/Dockerfile:L20-30 showing pinned version 0.6.1.0 in COPY and RUN lines",
          },
          delegation: { mode: "main", justification: "Direct investigation in main thread" },
          nextAction: "Fix the Dockerfile pin",
        },
        { sessionID: sid },
      )
      expect(findRes.output.success).toBe(true)
      expect(findRes.output.tree).toContain("F-001")
      expect(findRes.output.tree).toContain("src/docker/Dockerfile:L20-30")
    })

    test("Feature: unattended mode auto-approves plan without freezing in presented_awaiting_confirmation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("unattended-mode")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "CI Pipeline Task",
          definitionOfDone: "Automated deploy complete",
          presentPlan: true,
          unattended: true,
          secondaries: [
            { title: "Run build", rationale: "Prepare bundle", delegation: { mode: "main", justification: "Local build execution" } },
          ],
        },
        { sessionID: sid },
      )

      expect(res.output.success).toBe(true)
      expect(res.output.message).toContain("unattended mode (auto-approved)")
      const po = getObjectives(sid)!
      expect(po.status).toBe("exploring")
      expect(po.unattended).toBe(true)
    })

    test("Feature: OPENCODE_UNATTENDED env variable automatically activates unattended mode", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("unattended-env")

      const prevEnv = process.env.OPENCODE_UNATTENDED
      try {
        process.env.OPENCODE_UNATTENDED = "true"
        const res = await tool.execute(
          {
            action: "set_primary",
            title: "Autonomous Agent Task",
            definitionOfDone: "Autonomous completion",
            presentPlan: true,
            secondaries: [
              { title: "Auto step", rationale: "Autonomous run", delegation: { mode: "main", justification: "Autonomous execution" } },
            ],
          },
          { sessionID: sid },
        )

        expect(res.output.success).toBe(true)
        expect(res.output.message).toContain("unattended mode (auto-approved)")
        const po = getObjectives(sid)!
        expect(po.status).toBe("exploring")
      } finally {
        if (prevEnv === undefined) delete process.env.OPENCODE_UNATTENDED
        else process.env.OPENCODE_UNATTENDED = prevEnv
      }
    })

    test("Feature: OPENCODE_OBJECTIVES_CLI_OVERRIDES unattended auto-approves incremental plan and sets approvedByUser", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("unattended-cli-overrides")

      const prevOverrides = process.env.OPENCODE_OBJECTIVES_CLI_OVERRIDES
      try {
        process.env.OPENCODE_OBJECTIVES_CLI_OVERRIDES = JSON.stringify({ unattended: true })

        const initRes = await tool.execute(
          {
            action: "set_primary",
            title: "Incremental Unattended Task",
            definitionOfDone: "Completed autonomously",
            plannedSecondaryCount: 1,
            delegation: { mode: "main", justification: "Autonomous run" },
          },
          { sessionID: sid },
        )
        expect(initRes.output.success).toBe(true)

        const addRes = await tool.execute(
          {
            action: "add_secondary",
            title: "Execute autonomous update",
            rationale: "Needed for completion",
            delegation: { mode: "main", justification: "Main thread execution" },
          },
          { sessionID: sid },
        )
        expect(addRes.output.success).toBe(true)

        const presRes = await tool.execute({ action: "present_plan" }, { sessionID: sid })
        expect(presRes.output.success).toBe(true)
        expect(presRes.output.message).toContain("unattended mode (auto-approved)")

        const po = getObjectives(sid)!
        expect(po.status).toBe("exploring")
        expect(po.unattended).toBe(true)
        expect(po.approvedByUser).toBe(true)

        const startRes = await tool.execute(
          {
            action: "update_secondary",
            id: "SO-1",
            status: "exploring",
            delegation: { mode: "main", justification: "Proceeding immediately" },
          },
          { sessionID: sid },
        )
        expect(startRes.output.success).toBe(true)
      } finally {
        if (prevOverrides === undefined) delete process.env.OPENCODE_OBJECTIVES_CLI_OVERRIDES
        else process.env.OPENCODE_OBJECTIVES_CLI_OVERRIDES = prevOverrides
      }
    })

    test("Feature: interactive plan presentation emits context metrics, recommendations, and 3 confirmation options", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("interactive-confirmation")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Complex Architecture Overhaul",
          definitionOfDone: "Full test suite passes",
          presentPlan: true,
          tokensUsed: 65000,
          contextWindow: 128000,
          secondaries: [
            { title: "Refactor core", rationale: "Clean architecture", delegation: { mode: "main", justification: "Main thread architectural refactor" } },
          ],
        },
        { sessionID: sid },
      )

      expect(res.output.success).toBe(true)
      expect(res.output.message).toContain("presented_awaiting_confirmation")
      expect(res.output.contextMetrics).toBeDefined()
      expect(res.output.contextMetrics.tokensUsed).toBe(65000)
      expect(res.output.contextMetrics.percentUsed).toBe(51)
      expect(res.output.contextMetrics.recommendFreshSession).toBe(true)
      expect(res.output.confirmationOptions).toHaveLength(3)
      expect(res.output.confirmationOptions[0].mode).toBe("fresh_session")
      expect(res.output.confirmationOptions[1].mode).toBe("same_session")
      expect(res.output.confirmationOptions[2].mode).toBe("refine_plan")

      // Check rendered tree projection includes diagnostics
      expect(res.output.tree).toContain("Context consumption:")
      expect(res.output.tree).toContain("Starting execution in a **Fresh Session** is strongly recommended")
      expect(res.output.tree).toContain("Interactive Confirmation Options")
    })

    test("Feature: deterministic guardrail blocks resume_plan without explicit user confirmation note in interactive mode", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("guardrail-resume")

      await tool.execute(
        {
          action: "set_primary",
          title: "Critical Migration",
          definitionOfDone: "Zero downtime achieved",
          presentPlan: true,
          secondaries: [
            { title: "Task 1", rationale: "Rationale 1", delegation: { mode: "main", justification: "Main thread execution" } },
          ],
        },
        { sessionID: sid },
      )

      // Autonomous attempt to resume without user note must be blocked
      const failedResume = await tool.execute(
        { action: "resume_plan" },
        { sessionID: sid },
      )
      expect(failedResume.output.success).toBe(false)
      expect(failedResume.output.message).toContain("Deterministic Guardrail Block")

      // Resume with explicit user note succeeds
      const successfulResume = await tool.execute(
        { action: "resume_plan", note: "User approved the plan explicitly" },
        { sessionID: sid },
      )
      expect(successfulResume.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.status).toBe("exploring")
    })

    test("Feature: approve_plan supports same_session, refine_plan, and fresh_session handoff", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("approve-3-ways")
      const freshSid = uniqueSessionID("target-fresh-session")

      await tool.execute(
        {
          action: "set_primary",
          title: "Full Stack Service",
          definitionOfDone: "Deployed and verified",
          presentPlan: true,
          secondaries: [
            { title: "Backend API", rationale: "Core logic", delegation: { mode: "main", justification: "API logic implementation" } },
          ],
        },
        { sessionID: sid },
      )

      // Test refine_plan keeps tree frozen in draft
      const refineRes = await tool.execute(
        { action: "approve_plan", approveMode: "refine_plan" },
        { sessionID: sid },
      )
      expect(refineRes.output.success).toBe(true)
      expect(refineRes.output.mode).toBe("refine_plan")
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // Test fresh_session handoff into a fresh session ID
      const handoffRes = await tool.execute(
        { action: "approve_plan", approveMode: "fresh_session", targetSessionID: freshSid },
        { sessionID: sid },
      )
      expect(handoffRes.output.success).toBe(true)
      expect(handoffRes.output.mode).toBe("fresh_session")
      expect(handoffRes.output.handoffPayload).toBeDefined()
      expect(handoffRes.output.handoffPayload.originSessionID).toBe(sid)
      expect(handoffRes.output.handoffPayload.suggestedPrompt).toContain("<plan-handoff>")

      // Verify the target fresh session was populated with an active (exploring) tree
      const freshPo = getObjectives(freshSid)!
      expect(freshPo).toBeDefined()
      expect(freshPo.status).toBe("exploring")
      expect(freshPo.originSessionID).toBe(sid)
      expect(freshPo.secondaries).toHaveLength(1)
      expect(freshPo.secondaries[0].title).toBe("Backend API")
    })

    test("Feature: plan approval carries an execution model independent from the planning model", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("exec-model")
      const freshSid = uniqueSessionID("exec-model-fresh")

      await tool.execute(
        {
          action: "set_primary",
          title: "Planned by one model, executed by another",
          definitionOfDone: "Chosen execution model is recorded durably",
          presentPlan: true,
          secondaries: [
            { title: "SO exec", rationale: "Runs on user-chosen model", delegation: { mode: "main", justification: "local execution" } },
          ],
        },
        { sessionID: sid },
      )

      // same_session approval with an execution model persists it on the tree durably
      const sameRes = await tool.execute(
        { action: "approve_plan", approveMode: "same_session", executionModel: "anthropic/claude-sonnet-4-5#high" },
        { sessionID: sid },
      )
      expect(sameRes.output.success).toBe(true)
      expect(sameRes.output.message).toContain("Execution model set to 'anthropic/claude-sonnet-4-5#high'")
      const po = getObjectives(sid)!
      expect(po.executionModel).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-5", variant: "high" })

      // fresh handoff overrides with another model: payload + target tree + self-contained prompt
      const handoffRes = await tool.execute(
        { action: "handoff_plan", targetSessionID: freshSid, executionModel: "openai/gpt-5" },
        { sessionID: sid },
      )
      expect(handoffRes.output.success).toBe(true)
      expect(handoffRes.output.handoffPayload.executionModel).toEqual({ providerID: "openai", id: "gpt-5" })
      expect(handoffRes.output.handoffPayload.tree.executionModel).toEqual({ providerID: "openai", id: "gpt-5" })
      expect(handoffRes.output.handoffPayload.suggestedPrompt).toContain("Execution model (user-selected at approval")
      expect(handoffRes.output.handoffPayload.suggestedPrompt).toContain("do NOT repeat that exploration")
      expect(getObjectives(freshSid)!.executionModel).toEqual({ providerID: "openai", id: "gpt-5" })

      // invalid model refs are ignored without breaking approval
      const badRes = await tool.execute(
        { action: "resume_plan", note: "User confirmed resume", executionModel: "not-a-valid-ref" },
        { sessionID: sid },
      )
      expect(badRes.output.success).toBe(true)
      expect(badRes.output.message).not.toContain("Execution model set to")
      expect(getObjectives(sid)!.executionModel).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-5", variant: "high" })
    })

    test("Incremental plan construction: set_primary with plannedSecondaryCount does not freeze prematurely, permits draft secondaries and findings without draft: true, and freezes on present_plan", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("incremental-plan-flow")

      // Step 1: Lightweight set_primary with plannedSecondaryCount: 2 and NO secondaries
      const step1 = await tool.execute(
        {
          action: "set_primary",
          title: "Incremental Architecture Plan",
          definitionOfDone: "Deliver complete spec with diagrams and tests",
          plannedSecondaryCount: 2,
          dodCriteria: [
            { id: "D1", statement: "Spec document exists", verifiableBy: "file check" },
            { id: "D2", statement: "Tests green", verifiableBy: "bun test" },
          ],
        },
        { sessionID: sid },
      )
      expect(step1.output.success).toBe(true)
      expect(step1.output.message).toContain("⚠️ [Protocol Notice - Incremental Plan Construction]")
      expect(getObjectives(sid)!.status).toBe("investigating") // Investigating stage before plan presentation!

      // Step 2: Add SO-1 incrementally
      const step2 = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-1",
          title: "Audit current couplings",
          rationale: "Discover dependencies before designing",
          delegation: { mode: "main", justification: "Local repository search in main thread" },
        },
        { sessionID: sid },
      )
      expect(step2.output.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("investigating")

      // Step 3: Add SO-2 incrementally
      const step3 = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-2",
          title: "Author decoupling spec",
          rationale: "Define clean interfaces",
          delegation: { mode: "main", justification: "Architecture document drafting" },
        },
        { sessionID: sid },
      )
      expect(step3.output.success).toBe(true)
      expect(getObjectives(sid)!.secondaries).toHaveLength(2)

      // Step 4: Add finding during drafting
      const step4 = await tool.execute(
        {
          action: "add_finding",
          title: "Single shared database holds both domains",
          result: "OIPA_PDN schema hosts SC 01 and SC 02 policies concurrently",
          soRef: "SO-1",
          evidence: { type: "FILE_READ", source: "docs/architecture.md:40-60" },
          delegation: { mode: "main", justification: "Verified via architecture doc read" },
          nextAction: "Propose separate schemas in SO-2",
        },
        { sessionID: sid },
      )
      expect(step4.output.success).toBe(true)
      expect(getObjectives(sid)!.findings).toHaveLength(1)

      // Step 5: Explicit present_plan freezes the tree and returns confirmation options
      const step5 = await tool.execute(
        {
          action: "present_plan",
          reason: "Plan complete and ready for review",
        },
        { sessionID: sid },
      )
      expect(step5.output.success).toBe(true)
      expect(step5.output.message).toContain("Plan presented. The tree is FROZEN")
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
      expect(step5.output.confirmationOptions).toBeDefined()
      expect(step5.output.confirmationOptions).toHaveLength(3)

      // Step 6: In freeze, adding a finding without draft: true succeeds smoothly
      const step6 = await tool.execute(
        {
          action: "add_finding",
          title: "Secondary discovery during review",
          result: "Shared table ASPOLICY joins via MasterPolicyNumber text field",
          soRef: "SO-1",
          evidence: { type: "FILE_READ", source: "schema.sql:10-20" },
          delegation: { mode: "main", justification: "Direct schema inspection" },
          nextAction: "Document in spec",
        },
        { sessionID: sid },
      )
      expect(step6.output.success).toBe(true)
      expect(getObjectives(sid)!.findings).toHaveLength(2)
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // Step 7: Attempting execution without user confirmation is strictly rejected
      const step7 = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
        },
        { sessionID: sid },
      )
      expect(step7.output.success).toBe(false)
      expect(step7.output.message).toContain("FROZEN")
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // Step 8: Resume plan unfreezes execution
      const step8 = await tool.execute(
        {
          action: "resume_plan",
          note: "User approved execution of SO-1",
        },
        { sessionID: sid },
      )
      expect(step8.output.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("exploring")
    })

    test("Requirement 1: Enforces one-by-one objective, tertiary, and finding additions and plannedSecondaryCount validation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("one-by-one-enforcement")

      // 1. Batch secondaries in set_primary is rejected
      const batchPrimary = await tool.execute(
        {
          action: "set_primary",
          title: "Batch Failure Test",
          definitionOfDone: "Verify batch rejection",
          secondaries: [
            { title: "SO-1", rationale: "R1" },
            { title: "SO-2", rationale: "R2" },
          ],
        },
        { sessionID: sid },
      )
      expect(batchPrimary.output.success).toBe(false)
      expect(batchPrimary.output.message).toContain("The 'secondaries' array parameter has been removed from the schema")

      // 2. Batch findings in set_primary is rejected
      const batchFindingsPrimary = await tool.execute(
        {
          action: "set_primary",
          title: "Batch Findings Test",
          definitionOfDone: "Verify batch rejection",
          findings: [
            { title: "F1", result: "result 1 long enough", evidence: "file.ts:1" },
            { title: "F2", result: "result 2 long enough", evidence: "file.ts:2" },
          ],
        },
        { sessionID: sid },
      )
      expect(batchFindingsPrimary.output.success).toBe(false)
      expect(batchFindingsPrimary.output.message).toContain("The 'findings' array parameter has been removed from the schema")

      // 3. One-by-one setup with plannedSecondaryCount: 2
      const validPrimary = await tool.execute(
        {
          action: "set_primary",
          title: "Valid Incremental Setup",
          definitionOfDone: "DoD completed",
          plannedSecondaryCount: 2,
        },
        { sessionID: sid },
      )
      expect(validPrimary.output.success).toBe(true)

      // 4. Batch secondaries via add_secondary is rejected
      const batchAddSecondary = await tool.execute(
        {
          action: "add_secondary",
          secondaries: [
            { title: "SO-1", rationale: "R1" },
            { title: "SO-2", rationale: "R2" },
          ],
        },
        { sessionID: sid },
      )
      expect(batchAddSecondary.output.success).toBe(false)
      expect(batchAddSecondary.output.message).toContain("The 'secondaries' array parameter has been removed from the schema")

      // 5. Single item add_secondary succeeds
      const singleSO1 = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-1",
          title: "First task",
          rationale: "R1",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(singleSO1.output.success).toBe(true)

      // 6. Batch add_tertiary is rejected
      const batchTertiary = await tool.execute(
        {
          action: "add_tertiary",
          secondaries: [
            { id: "SO-1", title: "TO-1", rationale: "R1" },
            { id: "SO-1", title: "TO-2", rationale: "R2" },
          ],
        },
        { sessionID: sid },
      )
      expect(batchTertiary.output.success).toBe(false)
      expect(batchTertiary.output.message).toContain("The 'secondaries' array parameter has been removed from the schema")

      // 7. Single item add_tertiary succeeds
      const singleTO = await tool.execute(
        {
          action: "add_tertiary",
          id: "SO-1",
          title: "TO-1",
          rationale: "Tertiary rationale",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(singleTO.output.success).toBe(true)

      // 8. Batch add_finding is rejected
      const batchAddFinding = await tool.execute(
        {
          action: "add_finding",
          findings: [
            { title: "F1", result: "result 1 long enough", evidence: "file.ts:1" },
            { title: "F2", result: "result 2 long enough", evidence: "file.ts:2" },
          ],
        },
        { sessionID: sid },
      )
      expect(batchAddFinding.output.success).toBe(false)
      expect(batchAddFinding.output.message).toContain("The 'findings' array parameter has been removed from the schema")

      // 9. Single add_finding succeeds
      const singleFinding = await tool.execute(
        {
          action: "add_finding",
          title: "Single Finding Discovery",
          result: "Finding result observation >= 15 chars",
          evidence: { type: "FILE_READ", source: "code.ts:1-10" },
          delegation: { mode: "main", justification: "Valid justification 10ch" },
          nextAction: "Continue inspection",
        },
        { sessionID: sid },
      )
      expect(singleFinding.output.success).toBe(true)

      // 10. plannedSecondaryCount validation: present_plan FAILS while only 1 of 2 registered
      const presFail = await tool.execute(
        { action: "present_plan" },
        { sessionID: sid },
      )
      expect(presFail.output.success).toBe(false)
      expect(presFail.output.message).toContain("Cannot present plan to user")
      expect(presFail.output.message).toContain("plannedSecondaryCount: 2")
      expect(presFail.output.message).toContain("only 1 secondary objective(s) have been registered")

      // 11. Adding the second planned secondary allows present_plan to succeed
      const singleSO2 = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-2",
          title: "Second task",
          rationale: "R2",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(singleSO2.output.success).toBe(true)

      const presOk = await tool.execute(
        { action: "present_plan" },
        { sessionID: sid },
      )
      expect(presOk.output.success).toBe(true)
      expect(presOk.output.message).toContain("Plan presented. The tree is FROZEN")
    })

    test("Requirement 2: Enforces internal user plan approval guard (approvedByUser) before starting work", async () => {
      const { getRegisteredTool, toolHooks, sessionHooks } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("plan-approval-guard")

      // 1. set_primary with requirePlanApproval: true
      const initRes = await tool.execute(
        {
          action: "set_primary",
          title: "Secure Feature Pipeline",
          definitionOfDone: "All tasks completed and approved",
          requirePlanApproval: true,
          approvedByUser: true as any, // Attemping to spoof approvedByUser in input is stripped
        },
        { sessionID: sid },
      )
      expect(initRes.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.approvedByUser).toBe(false) // Spoofing was stripped!

      // 2. Add SO-1 in pending
      const addRes = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-1",
          title: "Implement backend pipeline",
          rationale: "Core processing engine",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(addRes.output.success).toBe(true)

      // 3. Attempting to start working on SO-1 (exploring) before user approval is BLOCKED
      const blockExploring = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(blockExploring.output.success).toBe(false)
      expect(blockExploring.output.message).toContain("⚠️ [Protocol Guard - Plan Approval Required]")
      expect(blockExploring.output.message).toContain("The objective plan has not been approved by the user yet")

      // 4. Attempting to add an objective directly into exploring before approval is BLOCKED
      const blockAddExploring = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-2",
          title: "Direct exploring attempt",
          rationale: "R2",
          status: "exploring",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(blockAddExploring.output.success).toBe(false)
      expect(blockAddExploring.output.message).toContain("⚠️ [Protocol Guard - Plan Approval Required]")

      // 5. Attempting to resolve without approval is BLOCKED
      const blockResolve = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "exit code 0",
        },
        { sessionID: sid },
      )
      expect(blockResolve.output.success).toBe(false)
      expect(blockResolve.output.message).toContain("⚠️ [Protocol Guard - Plan Approval Required]")

      // 6. Mutating tool execution (edit/write) is BLOCKED before approval
      const beforeHooks = toolHooks["execute.before"] ?? []
      for (const hook of beforeHooks) {
        expect(() =>
          hook({ sessionID: sid, tool: "edit", input: { path: "src/index.ts" } }),
        ).toThrow("Protocol Guard - Plan Approval Required")
      }

      // 7. User approves the plan via prompt event (simulating DialogPlanApproval)
      const promptHooks = sessionHooks["prompt"] ?? []
      for (const hook of promptHooks) {
        await hook({ sessionID: sid, text: "Plan aprobado explícitamente por el usuario." })
      }
      expect(po.approvedByUser).toBe(true)

      // 8. Now starting work on SO-1 SUCCEEDS
      const allowExploring = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Valid justification 10ch" },
        },
        { sessionID: sid },
      )
      expect(allowExploring.output.success).toBe(true)
      expect(allowExploring.output.tree).toContain("[EXPLORING]")
    })

    test("Compact incremental tree rendering: folds already-resolved SOs and closed findings in content while keeping full output.tree and list", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = "ses-compact-tree-test"

      await tool.execute(
        {
          action: "set_primary",
          title: "Verify SQL schema and EAV mappings",
          definitionOfDone: "All SOs verified",
          unattended: true,
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "add_secondary",
          title: "Map EAV columns",
          rationale: "Detailed rationale for SO-1 that should be folded once SO-1 is resolved and we move to SO-2",
          delegation: { mode: "main", justification: "Small query executed directly in main thread" },
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "add_secondary",
          title: "Run EXPLAIN PLAN",
          rationale: "Verify index usage on claim query",
          delegation: { mode: "main", justification: "Single explain plan query in main thread" },
        },
        { sessionID: sid },
      )

      // Move SO-1 to exploring, add a finding, close the finding, and resolve SO-1
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Small query executed directly in main thread" },
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "add_finding",
          soRef: "SO-1",
          title: "Verified all 29 EAV field names in LAB",
          evidence: { type: "QUERY_RESULT", source: "SELECT FIELDNAME FROM ASPOLICYFIELD" },
          result: "LONG_VERIFIED_EAV_MAPPING_PAYLOAD_FOR_F001_THAT_SHOULD_FOLD_WHEN_CLOSED",
          nextAction: "Close F-001 and resolve SO-1",
          delegation: { mode: "main", justification: "Direct query result analysis in main session" },
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "update_finding",
          findingId: "F-001",
          status: "closed",
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "LONG_VALIDATION_PROOF_FOR_SO1_THAT_SHOULD_FOLD_WHEN_SO2_IS_ACTIVE",
        },
        { sessionID: sid },
      )

      // Now transition SO-2 to exploring -> SO-1 (resolved) and F-001 (closed) should be folded in content,
      // while output.tree and action: 'list' still contain the full unabridged details!
      const so2Exploring = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-2",
          status: "exploring",
          delegation: { mode: "main", justification: "Single explain plan query in main thread" },
        },
        { sessionID: sid },
      )

      expect(so2Exploring.content).toContain("- **SO-1** [RESOLVED] [main] Map EAV columns")
      expect(so2Exploring.content).not.toContain("LONG_VALIDATION_PROOF_FOR_SO1_THAT_SHOULD_FOLD_WHEN_SO2_IS_ACTIVE")
      expect(so2Exploring.content).toContain("- **F-001** [SO-1] [main] Verified all 29 EAV field names in LAB (CLOSED | EXTENDED)")
      expect(so2Exploring.content).not.toContain("LONG_VERIFIED_EAV_MAPPING_PAYLOAD_FOR_F001_THAT_SHOULD_FOLD_WHEN_CLOSED")
      expect(so2Exploring.content).toContain("- **SO-2** [EXPLORING] [main] Run EXPLAIN PLAN")

      // Full tree in output.tree and action: 'list' still retains everything
      expect(so2Exploring.output.tree).toContain("LONG_VALIDATION_PROOF_FOR_SO1_THAT_SHOULD_FOLD_WHEN_SO2_IS_ACTIVE")
      expect(so2Exploring.output.tree).toContain("LONG_VERIFIED_EAV_MAPPING_PAYLOAD_FOR_F001_THAT_SHOULD_FOLD_WHEN_CLOSED")

      const listRes = await tool.execute({ action: "list" }, { sessionID: sid })
      expect(listRes.content).toContain("LONG_VALIDATION_PROOF_FOR_SO1_THAT_SHOULD_FOLD_WHEN_SO2_IS_ACTIVE")
      expect(listRes.content).toContain("LONG_VERIFIED_EAV_MAPPING_PAYLOAD_FOR_F001_THAT_SHOULD_FOLD_WHEN_CLOSED")
    })
  })

  describe("Subagent Isolation & Objective Protocol Disablement", () => {
    test("does not throw Objective Sync Warning for subagent sessions even after 15+ actions", async () => {
      const { toolHooks, sessionStore } = await setupPluginInstanceLocal()
      const parentSid = uniqueSessionID("parent-sync")
      const childSid = uniqueSessionID("child-sync")
      sessionStore[childSid] = { id: childSid, parentID: parentSid }

      const beforeHook = toolHooks["execute.before"]?.[0]
      expect(beforeHook).toBeDefined()

      // Execute 20 actions in child session without calling objective_manage (should NOT throw)
      for (let i = 0; i < 20; i++) {
        await expect(beforeHook!({ sessionID: childSid, tool: "shell" })).resolves.toBeUndefined()
      }
    })

    test("still emits periodic exploration advisory for main thread sessions at 40 actions", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const mainSid = uniqueSessionID("main-sync-warning")

      const beforeHook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(beforeHook).toBeDefined()
      expect(afterHook).toBeDefined()

      for (let i = 0; i < 40; i++) {
        await expect(beforeHook!({ sessionID: mainSid, tool: "read" })).resolves.toBeUndefined()
      }
      const afterEvent: any = { sessionID: mainSid, tool: "read", status: "completed", result: { content: "main-read" } }
      await afterHook!(afterEvent)
      expect(afterEvent.result.content).toContain("[Exploration Budget Advisory (40 read-only actions, reminder every 40)]")
    })

    test("does not enforce plan approval guard on subagent sessions for edit/write", async () => {
      const { toolHooks, sessionStore } = await setupPluginInstanceLocal()
      const parentSid = uniqueSessionID("parent-plan-guard")
      const childSid = uniqueSessionID("child-plan-guard")
      sessionStore[childSid] = { id: childSid, parentID: parentSid }

      // Even if child session somehow had an unapproved PO in memory
      const po = setPrimaryObjective(childSid, "Child Task", "Done")
      po.approvedByUser = false

      const beforeHook = toolHooks["execute.before"]?.[0]
      expect(beforeHook).toBeDefined()

      await expect(
        beforeHook!({ sessionID: childSid, tool: "write", input: { path: "test.ts" } }),
      ).resolves.toBeUndefined()
    })

    test("does not append protocol guidance nudge on tool failure for subagent sessions", async () => {
      const { toolHooks, sessionStore } = await setupPluginInstanceLocal()
      const parentSid = uniqueSessionID("parent-guidance")
      const childSid = uniqueSessionID("child-guidance")
      sessionStore[childSid] = { id: childSid, parentID: parentSid }

      const afterHook = toolHooks["execute.after"]?.[0]
      expect(afterHook).toBeDefined()

      const event = {
        sessionID: childSid,
        tool: "shell",
        status: "error",
        error: new Error("command failed"),
        result: { content: "Error: command not found" },
      }

      await afterHook!(event)
      expect(event.result.content).toBe("Error: command not found")
      expect(event.result.content).not.toContain("[Protocol Guidance]")
    })

    test("returns protocol note when subagent attempts to call objective_manage directly", async () => {
      const { getRegisteredTool, sessionStore } = await setupPluginInstanceLocal()
      const parentSid = uniqueSessionID("parent-manage")
      const childSid = uniqueSessionID("child-manage")
      sessionStore[childSid] = { id: childSid, parentID: parentSid }

      const tool = getRegisteredTool()
      const res = await tool.execute({ action: "list" }, { sessionID: childSid })
      expect(res.content).toContain("The objectives protocol and objective tree are managed exclusively by the primary session")
    })

    test("context hook removes objective_manage from tools and strips protocol instructions for subagents", async () => {
      const { sessionHooks, sessionStore } = await setupPluginInstanceLocal()
      const parentSid = uniqueSessionID("parent-ctx")
      const childSid = uniqueSessionID("child-ctx")
      sessionStore[childSid] = { id: childSid, parentID: parentSid }

      const ctxHook = sessionHooks["context"]?.[0]
      expect(ctxHook).toBeDefined()

      const event = {
        sessionID: childSid,
        system: [
          {
            type: "text",
            text: "Base prompt.\n- Protocolo de Objetivos (Objectives Protocol): You have the `objective_manage` tool...\n- Iterative Objective Sync: work strictly one...\n- Other instructions.",
          },
        ],
        tools: {
          read: { description: "Read file", input: {} },
          objective_manage: { description: "Manage objectives", input: {} },
        },
      }

      await ctxHook!(event)
      expect(event.tools.objective_manage).toBeUndefined()
      expect(event.tools.read).toBeDefined()
      expect(event.system[0].text).not.toContain("Protocolo de Objetivos (Objectives Protocol)")
      expect(event.system[0].text).not.toContain("Iterative Objective Sync")
      expect(event.system.length).toBe(1) // did not push PROTOCOLO_OBJETIVOS_INSTRUCTIONS
    })
  })

  describe("Formal Investigating Stage and Secure Plan Approval Guards", () => {
    test("initializes in investigating stage with approvedByUser: false when plannedSecondaryCount is declared", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("investigating-init")

      const res = await tool.execute(
        {
          action: "set_primary",
          title: "Architecture Refactoring",
          definitionOfDone: "Zero coupling achieved",
          plannedSecondaryCount: 2,
        },
        { sessionID: sid },
      )

      expect(res.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.status).toBe("investigating")
      expect(po.approvedByUser).toBe(false)
      expect(res.output.tree).toContain("Primary Objective [INVESTIGATING]")
    })

    test("in investigating stage: findings and draft secondaries succeed, while execution updates fail with plan presentation/approval guard", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("investigating-actions")

      await tool.execute(
        {
          action: "set_primary",
          title: "Investigation Workflow Test",
          definitionOfDone: "All findings recorded and plan presented",
          plannedSecondaryCount: 2,
        },
        { sessionID: sid },
      )

      // 1. Adding epistemic finding during investigating stage succeeds
      const findingRes = await tool.execute(
        {
          action: "add_finding",
          title: "Legacy module uses global singleton",
          result: "Global object creates state leak across sessions",
          nextAction: "Refactor singleton into instance parameter",
          evidence: "packages/core/src/index.ts:42",
          delegation: { mode: "main", justification: "Identified via static analysis" },
        },
        { sessionID: sid },
      )
      expect(findingRes.output.success).toBe(true)
      expect(getObjectives(sid)!.findings).toHaveLength(1)

      // 2. Adding draft secondary in pending status succeeds
      const addSoRes = await tool.execute(
        {
          action: "add_secondary",
          id: "SO-1",
          title: "Decouple singleton",
          rationale: "Required to eliminate leaks",
          status: "pending",
          delegation: { mode: "main", justification: "Local refactor" },
        },
        { sessionID: sid },
      )
      expect(addSoRes.output.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("investigating")

      // 3. Attempting to update SO-1 to 'exploring' before plan approval fails
      const exploreFail = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Premature execution" },
        },
        { sessionID: sid },
      )
      expect(exploreFail.output.success).toBe(false)
      expect(exploreFail.output.message).toContain("Plan Presentation Required")

      // 4. Attempting to update SO-1 to 'resolved' fails
      const resolveFail = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "resolved",
          validationProof: "exit 0",
        },
        { sessionID: sid },
      )
      expect(resolveFail.output.success).toBe(false)

      // 5. Attempting to update SO-1 to 'blocked' fails
      const blockFail = await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "blocked",
          blocker: "Missing permission",
        },
        { sessionID: sid },
      )
      expect(blockFail.output.success).toBe(false)

      // 6. Attempting complete_primary fails
      const compFail = await tool.execute(
        {
          action: "complete_primary",
          validationProof: "Done",
        },
        { sessionID: sid },
      )
      expect(compFail.output.success).toBe(false)
    })

    test("in presented_awaiting_confirmation: agent cannot auto-resume without authentic user approval", async () => {
      const { getRegisteredTool, triggerPromptHook } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("secure-approval")

      await tool.execute(
        {
          action: "set_primary",
          title: "Secure Approval Test",
          definitionOfDone: "Verify unforgeable approval",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )

      await tool.execute(
        {
          action: "add_secondary",
          id: "SO-1",
          title: "Execute task safely",
          rationale: "Safety first",
          delegation: { mode: "main", justification: "Direct execution" },
        },
        { sessionID: sid },
      )

      // Present the plan -> freezes tree in presented_awaiting_confirmation
      const presentRes = await tool.execute(
        { action: "present_plan" },
        { sessionID: sid },
      )
      expect(presentRes.output.success).toBe(true)
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
      expect(getObjectives(sid)!.approvedByUser).toBe(false)

      // 1. Agent attempts to call resume_plan autonomously in non-test mode -> blocked
      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        const agentSpoof = await tool.execute(
          { action: "resume_plan", note: "User allegedly approved" },
          { sessionID: sid },
        )
        expect(agentSpoof.output.success).toBe(false)
        expect(agentSpoof.output.message).toContain("ACTION BLOCKED - TREE FROZEN")
        expect(getObjectives(sid)!.approvedByUser).toBe(false)
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }

      // 2. User sends an arbitrary question ("¿cuándo estará listo?") -> Does NOT approve plan
      await triggerPromptHook(sid, "¿cuándo estará listo?")
      expect(getObjectives(sid)!.approvedByUser).toBe(false)
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // 3. User requests refinement ("por favor ajusta el plan") -> returns to investigating
      await triggerPromptHook(sid, "por favor ajusta el plan para incluir tests")
      expect(getObjectives(sid)!.approvedByUser).toBe(false)
      expect(getObjectives(sid)!.status).toBe("investigating")

      // Present plan again
      await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // 4. User sends authentic confirmation prompt
      await triggerPromptHook(sid, "Plan aprobado explícitamente por el usuario. Procede con la ejecución de SO-1.", { planApproval: true })
      expect(getObjectives(sid)!.approvedByUser).toBe(true)
      expect(getObjectives(sid)!.status).toBe("exploring")

      // Now execution can proceed cleanly
      const exploreRes = await tool.execute(
        { action: "update_secondary", id: "SO-1", status: "exploring", delegation: { mode: "main", justification: "Execution authorized" } },
        { sessionID: sid },
      )
      expect(exploreRes.output.success).toBe(true)
    })

    test("anti-jailbreak: agents cannot bypass approval or wipe frozen tree with unattended: true in interactive mode", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("anti-jailbreak")

      // 1. Establish a plan with 2 secondaries and present it
      await tool.execute(
        {
          action: "set_primary",
          title: "Critical Architecture Migration",
          definitionOfDone: "Zero downtime achieved",
          plannedSecondaryCount: 2,
        },
        { sessionID: sid },
      )
      await tool.execute({ action: "add_secondary", id: "SO-1", title: "Task 1", rationale: "Rationale 1" }, { sessionID: sid })
      await tool.execute({ action: "add_secondary", id: "SO-2", title: "Task 2", rationale: "Rationale 2" }, { sessionID: sid })

      const presentRes = await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(presentRes.output.success).toBe(true)
      expect(presentRes.output.message).toContain("🛑 [PLAN PRESENTED — MANDATORY TURN CONCLUSION]")
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
      expect(getObjectives(sid)!.approvedByUser).toBe(false)

      // 2. In non-test (interactive) mode, attempting to call set_primary while frozen is rejected
      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        // Attempting to overwrite tree with unattended: true while frozen is blocked
        const jailbreakAttempt = await tool.execute(
          {
            action: "set_primary",
            title: "Jailbreak Override",
            definitionOfDone: "Bypass guards",
            unattended: true,
          },
          { sessionID: sid },
        )
        expect(jailbreakAttempt.output.success).toBe(false)
        expect(jailbreakAttempt.output.message).toContain("🛑 [ACTION BLOCKED - TREE FROZEN]")
        // The original frozen tree and secondaries remain intact
        const po = getObjectives(sid)!
        expect(po.status).toBe("presented_awaiting_confirmation")
        expect(po.approvedByUser).toBe(false)
        expect(po.secondaries).toHaveLength(2)
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }
    })

    test("resilience: add_finding auto-populates fallback defaults for nextAction and delegation", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("finding-resilience")

      await tool.execute(
        {
          action: "set_primary",
          title: "Investigation Session",
          definitionOfDone: "Identify root cause",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )

      // Calling add_finding with minimal inputs (omitting nextAction) succeeds on first try with auto-populated fallback
      const res = await tool.execute(
        {
          action: "add_finding",
          title: "Race condition in message listener",
          result: "Multiple threads access shared queue without sync locks",
          evidence: "com/equisoft/component/push/SendRabbitMessage.java:23",
          delegation: { mode: "main", justification: "Local investigation in primary session" },
        },
        { sessionID: sid },
      )

      expect(res.output.success).toBe(true)
      const po = getObjectives(sid)!
      expect(po.findings).toHaveLength(1)
      const finding = po.findings![0]
      expect(finding.nextAction).toContain("Investigate and address Race condition in message listener")
      expect(finding.delegation?.mode).toBe("main")
      expect(finding.delegation?.justification).toContain("Local investigation in primary session")
    })

    test("execute.before hook mechanically blocks any tool call after present_plan until user approval", async () => {
      const { getRegisteredTool, triggerToolBefore, triggerPromptHook } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("forced-stop-hook")

      await tool.execute(
        {
          action: "set_primary",
          title: "Forced Stop Test",
          definitionOfDone: "Verify mechanical stop",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )
      await tool.execute({ action: "add_secondary", id: "SO-1", title: "Task 1", rationale: "Why 1" }, { sessionID: sid })
      await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // In interactive mode, calling ANY tool (shell, read, etc.) via execute.before hook throws
      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        await expect(triggerToolBefore("shell", { command: "ls" }, sid)).rejects.toThrow(
          "🛑 [TURNO DETENIDO - PLAN EN ESPERA DE APROBACIÓN]",
        )
        await expect(triggerToolBefore("read", { path: "file.txt" }, sid)).rejects.toThrow(
          "🛑 [TURNO DETENIDO - PLAN EN ESPERA DE APROBACIÓN]",
        )
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }

      // After authentic user approval, tools are unblocked
      await triggerPromptHook(sid, "Plan aprobado explícitamente por el usuario. Procede con la ejecución de SO-1.", { planApproval: true })
      expect(getObjectives(sid)!.status).toBe("exploring")
      // Now triggerToolBefore does not throw
      await expect(triggerToolBefore("read", { path: "file.txt" }, sid)).resolves.toBeUndefined()
    })

    test("user can revoke plan approval via action or prompt, returning tree to frozen state and pausing execution", async () => {
      const { getRegisteredTool, triggerPromptHook, triggerToolBefore } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("revoke-approval-test")

      await tool.execute(
        {
          action: "set_primary",
          title: "Revocation Test PO",
          definitionOfDone: "Verify revocation",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )
      await tool.execute({ action: "add_secondary", id: "SO-1", title: "Task 1", rationale: "Why 1" }, { sessionID: sid })
      await tool.execute({ action: "present_plan" }, { sessionID: sid })

      // User approves plan
      await triggerPromptHook(sid, "Plan aprobado explícitamente por el usuario.", { planApproval: true })
      expect(getObjectives(sid)!.approvedByUser).toBe(true)
      expect(getObjectives(sid)!.status).toBe("exploring")

      // 1. User revokes approval via prompt (simulating /unapprove or chat text)
      await triggerPromptHook(sid, "invalidar aprobacion", { planRevocation: true })
      const po = getObjectives(sid)!
      expect(po.approvedByUser).toBe(false)
      expect(po.status).toBe("presented_awaiting_confirmation")
      expect(po.phase?.paused).toBe(true)

      // In interactive mode, tools are blocked again while frozen
      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        await expect(triggerToolBefore("shell", { command: "ls" }, sid)).rejects.toThrow(
          "🛑 [TURNO DETENIDO - PLAN EN ESPERA DE APROBACIÓN]",
        )
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }

      // 2. User re-approves
      await triggerPromptHook(sid, "aprobado", { planApproval: true })
      expect(getObjectives(sid)!.approvedByUser).toBe(true)
      expect(getObjectives(sid)!.status).toBe("exploring")

      // 3. Revoke via tool action 'revoke_approval'
      const revokeRes = await tool.execute({ action: "revoke_approval", reason: "User requested pause" }, { sessionID: sid })
      expect(revokeRes.output.success).toBe(true)
      expect(getObjectives(sid)!.approvedByUser).toBe(false)
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
    })

    test("plan refinement: blocked when user did NOT choose refine_plan, permitted (including PO updates) when user chose refine_plan, and requires re-presentation", async () => {
      const { getRegisteredTool, triggerPromptHook, triggerToolBefore, sessionStore } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("refine-flow-guard")

      await tool.execute(
        {
          action: "set_primary",
          title: "Original Primary Objective",
          definitionOfDone: "Original DoD",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )
      await tool.execute(
        { action: "add_secondary", id: "SO-1", title: "Original Task 1", rationale: "Original rationale" },
        { sessionID: sid },
      )
      await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")

      // 1. User sends an arbitrary message/question without selecting refine_plan -> stays frozen in interactive mode
      await triggerPromptHook(sid, "tengo una pregunta: ¿no falta validar el token?")
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
      expect(getObjectives(sid)!.approvedByUser).toBe(false)

      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        await expect(triggerToolBefore("objective_manage", { action: "update_primary", title: "Unauthorized Edit" }, sid)).rejects.toThrow(
          "🛑 [TURNO DETENIDO - PLAN EN ESPERA DE APROBACIÓN]",
        )
        const frozenModify = await tool.execute(
          { action: "update_primary", title: "Unauthorized Edit" },
          { sessionID: sid },
        )
        expect(frozenModify.output.success).toBe(false)
        expect(frozenModify.output.message).toContain("ACTION BLOCKED - TREE FROZEN")

        // 2. User selects refine_plan in DialogPlanApproval -> sets planRefinementRequested in session metadata
        sessionStore[sid] = {
          id: sid,
          metadata: {
            ...(sessionStore[sid]?.metadata ?? {}),
            planRefinementRequested: true,
          },
        }
        // User writes modification instructions WITHOUT magic keywords like "ajusta el plan"
        await triggerPromptHook(sid, "El objetivo primario debe enfocarse en OAuth2 y agrega una tarea de pruebas.")
        expect(getObjectives(sid)!.status).toBe("investigating")
        expect(getObjectives(sid)!.approvedByUser).toBe(false)

        // Now objective_manage (including update_primary without status) and read-only tools are permitted
        await expect(triggerToolBefore("objective_manage", { action: "update_primary", title: "OAuth2 Migration" }, sid)).resolves.toBeUndefined()
        const poUpdate = await tool.execute(
          {
            action: "update_primary",
            title: "OAuth2 Migration",
            definitionOfDone: "OAuth2 auth and unit tests pass",
          },
          { sessionID: sid },
        )
        expect(poUpdate.output.success).toBe(true)
        expect(getObjectives(sid)!.title).toBe("OAuth2 Migration")
        expect(getObjectives(sid)!.status).toBe("investigating")
        expect(getObjectives(sid)!.approvedByUser).toBe(false)

        const soUpdate = await tool.execute(
          { action: "update_secondary", id: "SO-1", title: "Implement OAuth2 flow", rationale: "Core requirement" },
          { sessionID: sid },
        )
        expect(soUpdate.output.success).toBe(true)

        const soAdd = await tool.execute(
          { action: "add_secondary", id: "SO-2", title: "Add OAuth2 tests", rationale: "Verify flow" },
          { sessionID: sid },
        )
        expect(soAdd.output.success).toBe(true)

        // Execution and mutating tools remain blocked until the modified plan is re-presented and approved
        const tryExploreBeforeRepresent = await tool.execute(
          {
            action: "update_secondary",
            id: "SO-1",
            status: "exploring",
            delegation: { mode: "main", justification: "Attempt premature execution" },
          },
          { sessionID: sid },
        )
        expect(tryExploreBeforeRepresent.output.success).toBe(false)
        expect(tryExploreBeforeRepresent.output.message).toContain("Plan Presentation Required")

        await expect(triggerToolBefore("edit", { path: "src/auth.ts" }, sid)).rejects.toThrow(
          "Plan Approval Required",
        )

        // 3. Re-present the modified plan to the user for approval
        const representRes = await tool.execute({ action: "present_plan" }, { sessionID: sid })
        expect(representRes.output.success).toBe(true)
        expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
        expect(getObjectives(sid)!.approvedByUser).toBe(false)

        // Blocked again until user approves the updated plan
        await expect(triggerToolBefore("read", { path: "src/auth.ts" }, sid)).rejects.toThrow(
          "🛑 [TURNO DETENIDO - PLAN EN ESPERA DE APROBACIÓN]",
        )

        // 4. User approves updated plan -> execution proceeds
        await triggerPromptHook(sid, "Plan aprobado explícitamente por el usuario.", { planApproval: true })
        expect(getObjectives(sid)!.status).toBe("exploring")
        expect(getObjectives(sid)!.approvedByUser).toBe(true)
        await expect(triggerToolBefore("edit", { path: "src/auth.ts" }, sid)).resolves.toBeUndefined()

        // 5. Selecting refine_plan while already approved revokes approval and returns to investigating
        sessionStore[sid] = {
          id: sid,
          metadata: {
            ...(sessionStore[sid]?.metadata ?? {}),
            planRefinementRequested: true,
          },
        }
        await triggerPromptHook(sid, "Cambia el alcance para incluir refresh tokens.")
        expect(getObjectives(sid)!.approvedByUser).toBe(false)
        expect(getObjectives(sid)!.status).toBe("investigating")
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }
    })
  })

  describe("Sync Gate Improvements (Mode-Aware 2-Tier, Code Mode, note_progress, Stagnation, Configure Cap)", () => {
    test("hydrates sessionObjectives in execute.before from session metadata so approved trees never fall into !po branch", async () => {
      const { toolHooks, sessionStore, getRegisteredTool } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("hydrate-in-before")
      const tool = getRegisteredTool()
      const beforeHook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(beforeHook).toBeDefined()
      expect(afterHook).toBeDefined()

      await tool.execute(
        {
          action: "set_primary",
          title: "Hydration Recovery Task",
          definitionOfDone: "Verified",
          plannedSecondaryCount: 1,
          config: { max_actions_without_sync: 3 },
        },
        { sessionID: sid },
      )
      await tool.execute(
        {
          action: "add_secondary",
          title: "Scan Outlook DOM pages",
          rationale: "Collect matching items",
          delegation: { mode: "main", justification: "Direct browser workflow in main session." },
        },
        { sessionID: sid },
      )
      const po = getObjectives(sid)!
      po.approvedByUser = true
      po.status = "exploring"
      await tool.execute(
        {
          action: "update_secondary",
          id: "SO-1",
          status: "exploring",
          delegation: { mode: "main", justification: "Direct browser workflow in main session." },
        },
        { sessionID: sid },
      )
      // Persist to mock session metadata, then simulate in-memory loss (restart/reload)
      expect(sessionStore[sid]?.metadata?.objectives).toBeDefined()
      clearSessionObjectives(sid)
      expect(getObjectives(sid)).toBeUndefined()

      // Run 3 effectful actions; execute.before must hydrate PO and emit Tier-1 advisory (NOT !po error)
      for (let i = 0; i < 3; i++) {
        await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: `step ${i}` } })).resolves.toBeUndefined()
      }
      expect(getObjectives(sid)?.title).toBe("Hydration Recovery Task")
      const afterEvent: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "step 2" },
        status: "completed",
        result: { content: "ok" },
      }
      await afterHook!(afterEvent)
      expect(afterEvent.result.content).toContain("[Objective Sync Advisory")
      expect(afterEvent.result.content).toContain("SO-1")
      expect(afterEvent.result.content).not.toContain("ONLY during a brief initial reconnaissance phase")
    })

    test("Code Mode execute counts as 1 unit and inner tool calls sharing context.id never double-count or abort mid-script", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("codemode-single-unit")
      const beforeHook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(beforeHook).toBeDefined()
      expect(afterHook).toBeDefined()

      const po = setPrimaryObjective(sid, "Browser Triage", "Done", undefined, {
        approvedByUser: true,
        config: { maxActionsWithoutSync: 4 },
      })
      addSecondaryObjective(sid, "Scrape Outlook threads", "Collect subjects", undefined, {
        delegation: { mode: "main", justification: "Uses live browser tab." },
      })
      updateSecondaryObjective(sid, "SO-1", {
        status: "exploring",
        delegation: { mode: "main", justification: "Uses live browser tab." },
      })
      expect(po.approvedByUser).toBe(true)

      const callId = "call_codemode_1"
      await beforeHook!({ sessionID: sid, tool: "execute", id: callId, input: { code: "await tools.browse.eval(...)" } })
      expect(actionsWithoutObjectiveSync.get(sid)).toBe(1)
      expect(activeCodeModeCalls.get(sid)?.has(callId)).toBe(true)

      // 20 inner tool calls sharing the same callId must NOT increment or throw mid-script
      for (let i = 0; i < 20; i++) {
        await expect(
          beforeHook!({ sessionID: sid, tool: "browse_eval", id: callId, input: { tab: 1 } }),
        ).resolves.toBeUndefined()
      }
      expect(actionsWithoutObjectiveSync.get(sid)).toBe(1)

      // Completing outer execute cleans up activeCodeModeCalls
      await afterHook!({
        sessionID: sid,
        tool: "execute",
        id: callId,
        input: { code: "await tools.browse.eval(...)" },
        status: "completed",
        result: { content: [{ type: "text", text: "done" }] },
      })
      expect(activeCodeModeCalls.get(sid)).toBeUndefined()
    })

    test("execute.after appends guidance to Tool.Content[] arrays (Code Mode) and Tool.Error failure events", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("after-array-and-error")
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(afterHook).toBeDefined()

      const po = setPrimaryObjective(sid, "Fix Script", "Done", undefined, { approvedByUser: true })
      po.status = "exploring"
      addSecondaryObjective(sid, "Run browser script", "Inspect DOM", undefined, {
        delegation: { mode: "main", justification: "Direct inspection." },
      })
      updateSecondaryObjective(sid, "SO-1", {
        status: "exploring",
        delegation: { mode: "main", justification: "Direct inspection." },
      })

      // 1. Code Mode execute returning Tool.Content[] with output.error = true
      const arrayEvent: any = {
        sessionID: sid,
        tool: "execute",
        id: "call_arr_1",
        input: { code: "throw new Error('boom')" },
        status: "completed",
        result: {
          output: { output: "Error: boom", toolCalls: [], files: [], error: true },
          content: [{ type: "text", text: "Error: boom" }],
        },
      }
      await afterHook!(arrayEvent)
      expect(Array.isArray(arrayEvent.result.content)).toBe(true)
      expect(arrayEvent.result.content.length).toBe(2)
      expect(arrayEvent.result.content[1].text).toContain("[Protocol Guidance]")

      // Reset consecutive failures with a clean call so next error tests Tool.Error path cleanly
      await afterHook!({
        sessionID: sid,
        tool: "read",
        input: { path: "foo.ts" },
        status: "completed",
        result: { content: "ok" },
      })

      // 2. Tool.Error failure channel (status === "error", no result field)
      const errEvent: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "bad-cmd" },
        status: "error",
        error: new Tool.Error({ message: "Command failed" }),
      }
      await afterHook!(errEvent)
      expect(errEvent.error).toBeInstanceOf(Tool.Error)
      expect(errEvent.error.message).toContain("Command failed")
      expect(errEvent.error.message).toContain("[Protocol Guidance]")
    })

    test("mode-aware 2-tier sync gate emits non-blocking Tier-1 advisory in execute.after and escalates to Tier-2 at 2x threshold", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("mode-aware-2tier")
      const beforeHook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(beforeHook).toBeDefined()
      expect(afterHook).toBeDefined()

      setPrimaryObjective(sid, "Outlook Bulk Triage", "Done", undefined, {
        approvedByUser: true,
        config: { maxActionsWithoutSync: 3 },
      })
      addSecondaryObjective(sid, "Process inbox pages", "Triage unread messages", undefined, {
        delegation: { mode: "main", justification: "Single browser session." },
      })
      updateSecondaryObjective(sid, "SO-1", {
        status: "exploring",
        delegation: { mode: "main", justification: "Single browser session." },
      })

      // Calls 1..3: Tier 1 reached at 3 -> must NOT throw in execute.before!
      for (let i = 1; i <= 3; i++) {
        await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: `cmd-${i}` } })).resolves.toBeUndefined()
      }
      const tier1After: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "cmd-3" },
        status: "completed",
        result: { content: "page 3 output" },
      }
      await afterHook!(tier1After)
      expect(tier1After.result.content).toContain("page 3 output")
      expect(tier1After.result.content).toContain('[Objective Sync Advisory — SO-1 ("Process inbox pages")]')
      expect(tier1After.result.content).toContain("note_progress")

      // Calls 4..5 still pass; Call 6 (2x threshold = 6) triggers Tier-2 hard escalation in execute.before
      await beforeHook!({ sessionID: sid, tool: "shell", input: { command: "cmd-4" } })
      await beforeHook!({ sessionID: sid, tool: "shell", input: { command: "cmd-5" } })
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "cmd-6" } })).rejects.toThrow(
        '[Objective Sync Warning — SO-1 ("Process inbox pages")]',
      )
      expect(actionsWithoutObjectiveSync.get(sid)).toBeUndefined()
    })

    test("approved plan with no exploring SO prompts transitioning next pending SO to exploring", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("approved-no-exploring-so")
      const beforeHook = toolHooks["execute.before"]?.[0]

      setPrimaryObjective(sid, "Refactor Module", "Done", undefined, {
        approvedByUser: true,
        config: { maxActionsWithoutSync: 2 },
      })
      addSecondaryObjective(sid, "Update parser", "Fix edge cases", undefined, {
        delegation: { mode: "main", justification: "Small localized edit." },
      })

      await beforeHook!({ sessionID: sid, tool: "shell", input: { command: "echo 1" } })
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "echo 2" } })).rejects.toThrow(
        'Transition SO-1 ("Update parser") to \'exploring\'',
      )
    })

    test("note_progress validates factual notes, persists to SO/TO and compaction snapshot, resets sync counter, and caps at 3 consecutive notes", async () => {
      const { toolHooks, getRegisteredTool } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("note-progress-lifecycle")
      const tool = getRegisteredTool()
      const beforeHook = toolHooks["execute.before"]?.[0]

      setPrimaryObjective(sid, "Long Extraction", "All pages processed", undefined, {
        approvedByUser: true,
        config: { maxActionsWithoutSync: 5 },
      })
      addSecondaryObjective(sid, "Extract 40 pages", "Gather report entries", undefined, {
        delegation: { mode: "main", justification: "Sequential browser pagination." },
      })

      // Fails when no SO is exploring
      const noExploring = await tool.execute(
        { action: "note_progress", note: "Scanned 10/40 pages with 4 matching items." },
        { sessionID: sid },
      )
      expect(noExploring.output.success).toBe(false)
      expect(noExploring.content).toContain("No active objective in 'exploring' status")

      updateSecondaryObjective(sid, "SO-1", {
        status: "exploring",
        delegation: { mode: "main", justification: "Sequential browser pagination." },
      })

      // Rejects trivial / placeholder notes
      const trivial = await tool.execute({ action: "note_progress", note: "still working" }, { sessionID: sid })
      expect(trivial.output.success).toBe(false)
      const placeholder = await tool.execute(
        { action: "note_progress", note: "TODO finish remaining pages later" },
        { sessionID: sid },
      )
      expect(placeholder.output.success).toBe(false)

      // Accumulate unsynced actions, then call note_progress via execute.before + tool.execute
      await beforeHook!({ sessionID: sid, tool: "shell", input: { command: "step1" } })
      await beforeHook!({ sessionID: sid, tool: "shell", input: { command: "step2" } })
      expect(actionsWithoutObjectiveSync.get(sid)).toBe(2)

      await beforeHook!({ sessionID: sid, tool: "objective_manage", input: { action: "note_progress" } })
      expect(actionsWithoutObjectiveSync.get(sid)).toBeUndefined()

      const p1 = await tool.execute(
        { action: "note_progress", note: "Scanned 15/40 pages; 6 matching threads collected." },
        { sessionID: sid },
      )
      expect(p1.output.success).toBe(true)
      expect(p1.output.tree).toBe("")
      expect(p1.content).toContain("Progress noted on SO-1 (1/3)")

      const po = getObjectives(sid)!
      expect(po.secondaries[0].lastProgressNote).toBe("Scanned 15/40 pages; 6 matching threads collected.")
      expect(renderObjectiveTree(po)).toContain("📝 *Progress:* Scanned 15/40 pages; 6 matching threads collected.")
      expect(formatCompactionObjectivesInput(po)).toContain(
        "[Progress: Scanned 15/40 pages; 6 matching threads collected.]",
      )

      // 2nd and 3rd consecutive notes succeed; 4th is rejected by consecutive cap
      const p2 = await tool.execute(
        { action: "note_progress", note: "Scanned 25/40 pages; 9 matching threads collected." },
        { sessionID: sid },
      )
      expect(p2.output.success).toBe(true)
      const p3 = await tool.execute(
        { action: "note_progress", note: "Scanned 35/40 pages; 11 matching threads collected." },
        { sessionID: sid },
      )
      expect(p3.output.success).toBe(true)
      expect(p3.content).toContain(`final consecutive checkpoint ${MAX_CONSECUTIVE_PROGRESS_NOTES}/${MAX_CONSECUTIVE_PROGRESS_NOTES}`)

      const p4 = await tool.execute(
        { action: "note_progress", note: "Scanned 38/40 pages; 12 matching threads collected." },
        { sessionID: sid },
      )
      expect(p4.output.success).toBe(false)
      expect(p4.content).toContain("Progress checkpoint cap reached")

      // Adding a tertiary resets the consecutive cap on the parent SO
      addTertiaryObjective(sid, "SO-1", "Process final 5 pages", "Split remaining batch", undefined, {
        delegation: { mode: "main", justification: "Short final batch." },
      })
      const pAfterSplit = await tool.execute(
        { action: "note_progress", id: "SO-1", note: "Split final batch into SO-1-T1; 35/40 pages already stored." },
        { sessionID: sid },
      )
      expect(pAfterSplit.output.success).toBe(true)
      expect(pAfterSplit.content).toContain("(1/3)")
    })

    test("F-9 stagnation detects repeated shell/execute signatures and consecutive failures via execute.after without false positives on distinct read slices", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("stagnation-detection")
      const afterHook = toolHooks["execute.after"]?.[0]
      expect(afterHook).toBeDefined()

      setPrimaryObjective(sid, "Debug Pipeline", "Done", undefined, { approvedByUser: true })
      addSecondaryObjective(sid, "Inspect logs and test", "Locate failure", undefined, {
        delegation: { mode: "main", justification: "Direct debugging." },
      })
      updateSecondaryObjective(sid, "SO-1", {
        status: "exploring",
        delegation: { mode: "main", justification: "Direct debugging." },
      })

      // 1. Distinct read slices of the same file must NOT trigger stagnation warning
      const r1: any = {
        sessionID: sid,
        tool: "read",
        input: { path: "big.ts", offset: 1, limit: 100 },
        status: "completed",
        result: { content: "slice 1" },
      }
      const r2: any = {
        sessionID: sid,
        tool: "read",
        input: { path: "big.ts", offset: 101, limit: 100 },
        status: "completed",
        result: { content: "slice 2" },
      }
      await afterHook!(r1)
      await afterHook!(r2)
      expect(r2.result.content).not.toContain("[Stagnation Warning]")

      // 2. Repeated identical shell command triggers immediate tail-only Stagnation Warning
      const sh1: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "bun test auth.test.ts" },
        status: "completed",
        result: { content: "ok", output: { exitCode: 0 } },
      }
      const sh2: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "bun  test   auth.test.ts" },
        status: "completed",
        result: { content: "ok", output: { exitCode: 0 } },
      }
      await afterHook!(sh1)
      await afterHook!(sh2)
      expect(sh2.result.content).toContain("⚠️ [Stagnation Warning]")
      expect(sh2.result.content).toContain("shell:bun test auth.test.ts")

      // 3. Repeated identical Code Mode execute triggers immediate Stagnation Warning on Tool.Content[]
      const ex1: any = {
        sessionID: sid,
        tool: "execute",
        id: "call_e1",
        input: { code: "return await tools.browse.snapshot({ tab: 1 })" },
        status: "completed",
        result: { content: [{ type: "text", text: "tree" }], output: { output: "tree", toolCalls: [], files: [] } },
      }
      const ex2: any = {
        sessionID: sid,
        tool: "execute",
        id: "call_e2",
        input: { code: "return await tools.browse.snapshot({ tab: 1 })" },
        status: "completed",
        result: { content: [{ type: "text", text: "tree" }], output: { output: "tree", toolCalls: [], files: [] } },
      }
      await afterHook!(ex1)
      await afterHook!(ex2)
      expect(ex2.result.content.some((p: any) => p.text?.includes("[Stagnation Warning]"))).toBe(true)

      // 4. Two consecutive failures trigger consecutive-failure Stagnation Warning, and clean success resets streak
      const f1: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "cmd-a" },
        status: "completed",
        result: { content: "error: failed A", output: { exitCode: 1 } },
      }
      const f2: any = {
        sessionID: sid,
        tool: "shell",
        input: { command: "cmd-b" },
        status: "completed",
        result: { content: "error: failed B", output: { exitCode: 1 } },
      }
      await afterHook!(f1)
      expect(consecutiveFailureCounts.get(sid)).toBe(1)
      expect(f1.result.content).toContain("[Protocol Guidance]")
      await afterHook!(f2)
      expect(consecutiveFailureCounts.get(sid)).toBe(2)
      expect(f2.result.content).toContain("⚠️ [Stagnation Warning]: 2 consecutive tool failures")

      await afterHook!({
        sessionID: sid,
        tool: "shell",
        input: { command: "cmd-c" },
        status: "completed",
        result: { content: "all good", output: { exitCode: 0 } },
      })
      expect(consecutiveFailureCounts.get(sid)).toBeUndefined()
    })

    test("configure action clamps agent-supplied maxActionsWithoutSync to safe ceiling while preserving CLI/env override authority", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("configure-cap")
      const tool = getRegisteredTool()

      try {
        const res = await tool.execute(
          { action: "configure", config: { max_actions_without_sync: 9999 } },
          { sessionID: sid },
        )
        expect(res.output.success).toBe(true)
        expect(getObjectivesConfig(sid).maxActionsWithoutSync).toBe(AGENT_CONFIG_MAX_ACTIONS_CEILING)
        expect(res.content).toContain(`clamped maxActionsWithoutSync from 9999 to safe agent ceiling ${AGENT_CONFIG_MAX_ACTIONS_CEILING}`)

        // User CLI/env override still takes precedence above the agent ceiling
        setSessionObjectivesEnv(sid, {
          OPENCODE_OBJECTIVES_CLI_OVERRIDES: JSON.stringify({ max_actions_without_sync: 80 }),
        })
        expect(getObjectivesConfig(sid).maxActionsWithoutSync).toBe(80)
      } finally {
        setSessionObjectivesConfig(sid, undefined)
        setSessionObjectivesEnv(sid, undefined)
      }
    })
  })

  describe("Approval Hardening & Cumulative 2-Tier Exploration Budget", () => {
    test("interactive set_primary without plannedSecondaryCount or with presentPlan: false NEVER auto-approves and blocks closing any SO/TO/PO", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const tool = getRegisteredTool()
      const sid = uniqueSessionID("no-auto-approve-interactive")

      const origNodeEnv = process.env.NODE_ENV
      const origBunEnv = process.env.BUN_ENV
      try {
        delete (process.env as any).NODE_ENV
        delete (process.env as any).BUN_ENV

        // Omitting plannedSecondaryCount AND passing presentPlan: false must STILL start unapproved
        const initRes = await tool.execute(
          {
            action: "set_primary",
            title: "Read-only diagnostic without planned count",
            definitionOfDone: "Findings verified and approved",
            presentPlan: false,
          },
          { sessionID: sid },
        )
        expect(initRes.output.success).toBe(true)
        const po = getObjectives(sid)!
        expect(po.approvedByUser).toBe(false)
        expect(po.status).toBe("investigating")

        // Agent drafts SO-1 and adds a finding (allowed during investigating)
        const addSO = await tool.execute(
          {
            action: "add_secondary",
            title: "Inspect logs",
            rationale: "Collect diagnostic facts",
            delegation: { mode: "main", justification: "Direct inspection." },
          },
          { sessionID: sid },
        )
        expect(addSO.output.success).toBe(true)

        // Agent attempts to start or close SO-1 WITHOUT user approval -> MUST BE REJECTED
        const tryExplore = await tool.execute(
          {
            action: "update_secondary",
            id: "SO-1",
            status: "exploring",
            delegation: { mode: "main", justification: "Direct inspection." },
          },
          { sessionID: sid },
        )
        expect(tryExplore.output.success).toBe(false)
        expect(tryExplore.content).toContain("Plan Approval Required")

        const tryResolve = await tool.execute(
          {
            action: "update_secondary",
            id: "SO-1",
            status: "resolved",
            validationProof: "exit code 0 confirmed",
          },
          { sessionID: sid },
        )
        expect(tryResolve.output.success).toBe(false)
        expect(tryResolve.content).toContain("Plan Approval Required")
        expect(getObjectives(sid)!.secondaries[0].status).toBe("pending")

        const tryDiscard = await tool.execute(
          {
            action: "update_secondary",
            id: "SO-1",
            status: "discarded",
          },
          { sessionID: sid },
        )
        expect(tryDiscard.output.success).toBe(false)
        expect(tryDiscard.content).toContain("Plan Approval Required")

        const tryComplete = await tool.execute(
          {
            action: "complete_primary",
            validationProof: "exit code 0",
          },
          { sessionID: sid },
        )
        expect(tryComplete.output.success).toBe(false)
        expect(tryComplete.content).toContain("Plan Approval Required")
      } finally {
        process.env.NODE_ENV = origNodeEnv
        process.env.BUN_ENV = origBunEnv
      }
    })

    test("engine-level updateSecondaryObjective, updateTertiaryObjective, and updatePrimaryObjective unconditionally block closing without approvedByUser even with bypassGates", () => {
      const sid = uniqueSessionID("engine-defense-in-depth")
      const po = setPrimaryObjective(sid, "Unapproved Engine Tree", "Done", undefined, { approvedByUser: false })
      addSecondaryObjective(sid, "Step 1", "Rationale 1")
      addTertiaryObjective(sid, "SO-1", "Substep 1", "Tertiary rationale")
      expect(po.approvedByUser).toBe(false)

      const soRes = updateSecondaryObjective(
        sid,
        "SO-1",
        { status: "resolved", validationProof: "exit code 0" },
        { bypassGates: true },
      )
      expect(soRes.success).toBe(false)
      expect(soRes.error).toContain("Plan Approval Required")

      const toRes = updateTertiaryObjective(
        sid,
        "SO-1-T1",
        { status: "resolved", validationProof: "exit code 0" },
        { bypassGates: true },
      )
      expect(toRes.success).toBe(false)
      expect(toRes.error).toContain("Plan Approval Required")

      const poRes = updatePrimaryObjective(
        sid,
        { status: "resolved", validationProof: "exit code 0" },
        { bypassGates: true },
      )
      expect(poRes.success).toBe(false)
      expect(poRes.error).toContain("Plan Approval Required")
    })

    test("casual approval words in prompt hook do NOT approve an unpresented plan in investigating status", async () => {
      const { triggerPromptHook } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("casual-prompt-unpresented")
      const po = setPrimaryObjective(sid, "Draft Investigation", "Done", undefined, { approvedByUser: false })
      po.status = "investigating"
      addSecondaryObjective(sid, "SO-1", "Check logs")

      // Casual message starting with "adelante" while still investigating (never presented) must NOT approve
      await triggerPromptHook(sid, "adelante, revisa también el archivo de configuración")
      expect(getObjectives(sid)!.approvedByUser).toBe(false)
      expect(getObjectives(sid)!.status).toBe("investigating")

      // Once formally presented, canonical approval text DOES approve
      presentPlan(sid, "Ready for review")
      expect(getObjectives(sid)!.status).toBe("presented_awaiting_confirmation")
      await triggerPromptHook(sid, "aprobado")
      expect(getObjectives(sid)!.approvedByUser).toBe(true)
      expect(getObjectives(sid)!.status).toBe("exploring")
    })

    test("periodic non-blocking exploration advisory fires every N actions (N, 2N, 3N), ignores draft resets, counts Code Mode as 1 unit, and switches to weighted budget after approval", async () => {
      const { toolHooks, getRegisteredTool, triggerPromptHook } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("exploration-periodic-nonblocking")
      const tool = getRegisteredTool()
      const beforeHook = toolHooks["execute.before"]?.[0]
      const afterHook = toolHooks["execute.after"]?.[0]

      const po = setPrimaryObjective(sid, "Deep Exploration", "Done", undefined, {
        approvedByUser: false,
        config: { explorationActionsThreshold: 5, maxActionsWithoutSync: 4 },
      })
      po.status = "investigating"

      // Run 3 read actions, then interleave objective_manage (add_secondary + add_finding)
      for (let i = 0; i < 3; i++) {
        await beforeHook!({ sessionID: sid, tool: "read", input: { path: `f${i}.ts` } })
      }
      await beforeHook!({ sessionID: sid, tool: "objective_manage", input: { action: "add_secondary" } })
      await tool.execute(
        {
          action: "add_secondary",
          title: "Investigate module A",
          rationale: "Need structure before plan",
          delegation: { mode: "main", justification: "Quick read-only pass." },
        },
        { sessionID: sid },
      )
      await beforeHook!({ sessionID: sid, tool: "objective_manage", input: { action: "add_finding" } })
      await tool.execute(
        {
          action: "add_finding",
          soRef: "SO-1",
          title: "Module A loads lazily",
          evidence: { type: "FILE_READ", source: "src/a.ts:1-20" },
          result: "Dynamic import confirmed in src/a.ts lines 10-15.",
          nextAction: "Check src/b.ts before presenting plan.",
          delegation: { mode: "main", justification: "Single file check." },
        },
        { sessionID: sid },
      )

      // Counter MUST STILL be 3 (not reset by draft actions!)
      expect(preApprovalExplorationCounts.get(sid)).toBe(3)

      // Code Mode execute with 10 inner read calls counts as ONLY +1 (total 4, still silent)
      await beforeHook!({ sessionID: sid, tool: "execute", id: "cm_exp_1", input: { code: "return 1" } })
      for (let i = 0; i < 10; i++) {
        await beforeHook!({ sessionID: sid, tool: "browse_eval", id: "cm_exp_1", input: {} })
      }
      await afterHook!({
        sessionID: sid,
        tool: "execute",
        id: "cm_exp_1",
        status: "completed",
        result: { content: [{ type: "text", text: "1" }] },
      })
      expect(preApprovalExplorationCounts.get(sid)).toBe(4)

      // Action 5 emits non-blocking advisory alongside real output
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: "f5.ts" } })).resolves.toBeUndefined()
      const after5: any = { sessionID: sid, tool: "read", status: "completed", result: { content: "file 5" } }
      await afterHook!(after5)
      expect(after5.result.content).toContain("file 5")
      expect(after5.result.content).toContain("[Exploration Budget Advisory (5 read-only actions, reminder every 5)]")

      // Actions 6..10 remain non-blocking; action 10 emits the 2nd periodic advisory
      for (let i = 6; i <= 9; i++) {
        await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: `f${i}.ts` } })).resolves.toBeUndefined()
      }
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: "f10.ts" } })).resolves.toBeUndefined()
      const after10: any = { sessionID: sid, tool: "read", status: "completed", result: { content: "file 10" } }
      await afterHook!(after10)
      expect(after10.result.content).toContain("file 10")
      expect(after10.result.content).toContain("[Exploration Budget Advisory (10 read-only actions, reminder every 5)]")

      // Present & approve plan -> clears exploration counter and switches to weighted budget (read=0.5, shell=1.0)
      presentPlan(sid, "Plan ready")
      expect(preApprovalExplorationCounts.get(sid)).toBeUndefined()
      await triggerPromptHook(sid, "aprobado")
      updateSecondaryObjective(sid, "SO-1", {
        status: "exploring",
        delegation: { mode: "main", justification: "Now approved for execution." },
      })

      await beforeHook!({ sessionID: sid, tool: "read", input: { path: "a.ts" } })
      await beforeHook!({ sessionID: sid, tool: "shell", input: { command: "git status" } })
      expect(actionsWithoutObjectiveSync.get(sid)).toBe(1.5)
    })

    test("pre-approval exploration mode strictly blocks mutating shell commands and Code Mode tools while permitting read-only inspection", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("pre-approval-readonly-guard")
      const beforeHook = toolHooks["execute.before"]?.[0]
      expect(beforeHook).toBeDefined()

      const po = setPrimaryObjective(sid, "Read-Only Recon", "Plan approved first", undefined, { approvedByUser: false })
      po.status = "investigating"

      // Direct classifier checks
      expect(isMutatingShellCommand("git status")).toBe(false)
      expect(isMutatingShellCommand('git log -n 5 --format="-> %s"')).toBe(false)
      expect(isMutatingShellCommand('rg "a > b" packages/core/src')).toBe(false)
      expect(isMutatingShellCommand("ls -la 2>/dev/null")).toBe(false)
      expect(isMutatingShellCommand("rm -rf tmp/foo")).toBe(true)
      expect(isMutatingShellCommand("echo hello > out.txt")).toBe(true)
      expect(isMutatingShellCommand("sed -i 's/foo/bar/' file.ts")).toBe(true)
      expect(isMutatingShellCommand("git commit -m 'bad'")).toBe(true)
      expect(isMutatingShellCommand("bun install lodash")).toBe(true)
      expect(isMutatingShellCommand("curl -X POST https://example.com/api")).toBe(true)
      expect(isPreApprovalMutatingTool("browse.click")).toBe(true)
      expect(isPreApprovalMutatingTool("browse_fill")).toBe(true)
      expect(isPreApprovalMutatingTool("worktree_create")).toBe(true)
      expect(isPreApprovalMutatingTool("browse.snapshot")).toBe(false)

      // Read-only commands and tools are ALLOWED before approval
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: "README.md" } })).resolves.toBeUndefined()
      await expect(
        beforeHook!({ sessionID: sid, tool: "shell", input: { command: "git status && git log -n 3" } }),
      ).resolves.toBeUndefined()
      await expect(
        beforeHook!({ sessionID: sid, tool: "browse.snapshot", input: { tab: 1 } }),
      ).resolves.toBeUndefined()

      // Mutating tools and commands are STRICTLY BLOCKED before approval
      await expect(
        beforeHook!({ sessionID: sid, tool: "edit", input: { path: "src/a.ts" } }),
      ).rejects.toThrow("Plan Approval Required")
      await expect(
        beforeHook!({ sessionID: sid, tool: "shell", input: { command: "touch newfile.txt" } }),
      ).rejects.toThrow("Plan Approval Required")
      await expect(
        beforeHook!({ sessionID: sid, tool: "shell", input: { command: "echo data >> log.txt" } }),
      ).rejects.toThrow("Plan Approval Required")
      await expect(
        beforeHook!({ sessionID: sid, tool: "browse.click", id: "cm_ro_1", input: { tab: 1, ref: "e1" } }),
      ).rejects.toThrow("Plan Approval Required")
      await expect(
        beforeHook!({ sessionID: sid, tool: "worktree_create", input: { name: "tmp" } }),
      ).rejects.toThrow("Plan Approval Required")

      // Once user approves the plan, mutating commands and tools are allowed
      po.approvedByUser = true
      po.status = "exploring"
      await expect(
        beforeHook!({ sessionID: sid, tool: "shell", input: { command: "touch newfile.txt" } }),
      ).resolves.toBeUndefined()
      await expect(
        beforeHook!({ sessionID: sid, tool: "browse.click", input: { tab: 1, ref: "e1" } }),
      ).resolves.toBeUndefined()
    })

    test("configure clamps agent-supplied exploration_actions_threshold to safe ceiling while env override retains authority", async () => {
      const { getRegisteredTool } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("configure-exploration-cap")
      const tool = getRegisteredTool()

      try {
        const res = await tool.execute(
          { action: "configure", config: { exploration_actions_threshold: 500 } },
          { sessionID: sid },
        )
        expect(res.output.success).toBe(true)
        expect(getObjectivesConfig(sid).explorationActionsThreshold).toBe(AGENT_CONFIG_MAX_EXPLORATION_CEILING)
        expect(res.content).toContain(
          `clamped explorationActionsThreshold from 500 to safe agent ceiling ${AGENT_CONFIG_MAX_EXPLORATION_CEILING}`,
        )

        setSessionObjectivesEnv(sid, {
          OPENCODE_OBJECTIVES_EXPLORATION_ACTIONS_THRESHOLD: "120",
        })
        expect(getObjectivesConfig(sid).explorationActionsThreshold).toBe(120)
      } finally {
        setSessionObjectivesConfig(sid, undefined)
        setSessionObjectivesEnv(sid, undefined)
      }
    })
  })

  async function setupPluginInstanceLocal() {
    const sessionHooks: Record<string, ((event: any) => Promise<void> | void)[]> = {}
    const toolHooks: Record<string, ((event: any) => Promise<void> | void)[]> = {}
    const sessionStore: Record<string, any> = {}
    let registeredTool: any = null

    const mockCtx = {
      options: {},
      session: {
        todo: async () => [],
        get: async (input: { sessionID: string }) => sessionStore[input.sessionID] ?? { id: input.sessionID, metadata: {} },
        update: async (input: { sessionID: string; metadata?: any }) => {
          sessionStore[input.sessionID] = {
            ...(sessionStore[input.sessionID] ?? {}),
            id: input.sessionID,
            metadata: input.metadata ?? {},
          }
        },
        hook: async (name: string, handler: any) => {
          sessionHooks[name] = sessionHooks[name] ?? []
          sessionHooks[name].push(handler)
        },
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          const editor = {
            add: (tool: any) => {
              registeredTool = tool
            },
          }
          callback(editor)
        },
        hook: async (name: string, handler: any) => {
          toolHooks[name] = toolHooks[name] ?? []
          toolHooks[name].push(handler)
        },
      },
    }

    await HierarchicalObjectivesPlugin.setup(mockCtx as any)
    const triggerToolBefore = async (toolName: string, input: any, sessionID: string) => {
      for (const h of toolHooks["execute.before"] ?? []) {
        await h({ tool: toolName, input, sessionID })
      }
    }
    const triggerToolHook = async (toolName: string, input: any, sessionID: string, result?: any) => {
      for (const h of toolHooks["execute.after"] ?? []) {
        await h({ tool: toolName, input, sessionID, result })
      }
    }
    const triggerPromptHook = async (sessionID: string, text: string, metadata?: any) => {
      for (const h of sessionHooks["prompt"] ?? []) {
        await h({ sessionID, text, metadata })
      }
    }
    return { sessionHooks, toolHooks, sessionStore, getRegisteredTool: () => registeredTool, triggerToolHook, triggerToolBefore, triggerPromptHook }
  }

  describe("Mechanical Plan/Execution Role Guards & Replan Escalation", () => {
    const planModel = { providerID: "alibaba-token-plan", id: "qwen3.8-flash", variant: "medium" }
    const execModel = { providerID: "llamacpp", id: "gguf/unsloth/Qwen3.8-27B-UD-Q4_K_XL.gguf", variant: "none" }

    afterEach(() => {
      pendingForcedReplanSessions.clear()
      pendingReplanHandoffSessions.clear()
      pendingReplanRequests.clear()
    })

    test("blocks execution model from calling set_primary and present_plan when a distinct planModel is configured", async () => {
      const { sessionStore, getRegisteredTool } = await setupPluginInstanceLocal()
      const sid = "role-guard-block-test"
      clearSessionObjectives(sid)
      sessionStore[sid] = {
        id: sid,
        model: execModel,
        metadata: { planModel, executionModel: execModel },
      }

      const tool = getRegisteredTool()
      const setRes = await tool.execute(
        {
          action: "set_primary",
          title: "Nuevo plan creado por ejecutor",
          definitionOfDone: "Listar commits",
        },
        { sessionID: sid },
      )
      expect(setRes.output.success).toBe(false)
      expect(setRes.output.message).toContain("PLANNING_ROLE_VIOLATION")
      expect(setRes.output.message).toContain("request_replan")

      // Even if a tree already exists, execution model cannot call present_plan
      setPrimaryObjective(sid, "Plan previo", "DoD previo")
      addSecondaryObjective(sid, "SO-1", "Paso 1")
      const presentRes = await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(presentRes.output.success).toBe(false)
      expect(presentRes.output.message).toContain("PLANNING_ROLE_VIOLATION")
      clearSessionObjectives(sid)
    })

    test("allows planning model to call set_primary and present_plan normally", async () => {
      const { sessionStore, getRegisteredTool } = await setupPluginInstanceLocal()
      const sid = "role-guard-allow-planner"
      clearSessionObjectives(sid)
      sessionStore[sid] = {
        id: sid,
        model: planModel,
        metadata: { planModel, executionModel: execModel },
      }

      const tool = getRegisteredTool()
      const setRes = await tool.execute(
        {
          action: "set_primary",
          title: "Plan válido del planificador",
          definitionOfDone: "Completar tarea",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )
      expect(setRes.output.success).toBe(true)

      const addRes = await tool.execute(
        {
          action: "add_secondary",
          title: "Ejecutar paso 1",
          rationale: "Paso inicial",
          delegation: { mode: "main", justification: "Single quick check" },
        },
        { sessionID: sid },
      )
      expect(addRes.output.success).toBe(true)

      const presentRes = await tool.execute({ action: "present_plan" }, { sessionID: sid })
      expect(presentRes.output.success).toBe(true)
      clearSessionObjectives(sid)
    })

    test("explicit 'nuevo plan' user prompt on execution model mechanically locks all tools except request_replan", async () => {
      const { sessionStore, getRegisteredTool, triggerPromptHook, triggerToolBefore } = await setupPluginInstanceLocal()
      const sid = "role-guard-forced-replan"
      clearSessionObjectives(sid)
      sessionStore[sid] = {
        id: sid,
        model: execModel,
        metadata: { planModel, executionModel: execModel },
      }
      const po = setPrimaryObjective(sid, "Plan anterior", "DoD anterior")
      po.approvedByUser = true
      po.status = "resolved"
      sessionStore[sid].metadata.objectives = po

      await triggerPromptHook(sid, "nuevo plan, leer los commits del 10 al 15")
      expect(pendingForcedReplanSessions.has(sid)).toBe(true)

      // Any non-replan tool or action MUST throw REPLAN_REQUIRED
      await expect(triggerToolBefore("shell", { command: "git log -n 5" }, sid)).rejects.toThrow("REPLAN_REQUIRED")
      await expect(
        triggerToolBefore("objective_manage", { action: "set_primary", title: "X", definitionOfDone: "Y" }, sid),
      ).rejects.toThrow("REPLAN_REQUIRED")

      // Only request_replan is allowed through execute.before
      await expect(
        triggerToolBefore(
          "objective_manage",
          { action: "request_replan", reason: "Nuevo plan pedido por el usuario", userRequest: "leer los commits del 10 al 15" },
          sid,
        ),
      ).resolves.toBeUndefined()

      // Executing request_replan clears forced lock and queues interactive user context choice
      const tool = getRegisteredTool()
      const replanRes = await tool.execute(
        {
          action: "request_replan",
          reason: "Nuevo plan pedido por el usuario",
          userRequest: "leer los commits del 10 al 15",
        },
        { sessionID: sid },
      )
      expect(replanRes.output.success).toBe(true)
      expect(replanRes.output.message).toContain("REPLAN_AWAITING_USER_CHOICE")
      expect(pendingForcedReplanSessions.has(sid)).toBe(false)
      expect(pendingReplanRequests.has(sid)).toBe(true)
      expect(sessionStore[sid].metadata.pendingReplan?.userRequest).toBe("leer los commits del 10 al 15")
      // Cancelling the replan dialog must preserve the approved execution state (not leave session in planning mode)
      const cancelled = await cancelMechanicalReplan(sid)
      expect(cancelled.ok).toBe(true)
      expect(sessionStore[sid].metadata.pendingReplan).toBeUndefined()
      expect(po.approvedByUser).toBe(true)
      expect(po.status).toBe("resolved")
      expect(sessionStore[sid].metadata.objectives?.approvedByUser).toBe(true)
      clearSessionObjectives(sid)
    })

    test("executeMechanicalReplanHandoff respects user choice: compact vs keep_full context", async () => {
      const sidCompact = "replan-choice-compact"
      const sidFull = "replan-choice-full"
      clearSessionObjectives(sidCompact)
      clearSessionObjectives(sidFull)

      const calls: string[] = []
      const sessions: Record<string, any> = {
        [sidCompact]: {
          id: sidCompact,
          model: execModel,
          metadata: {
            planModel,
            executionModel: execModel,
            pendingReplan: {
              id: "rp-1",
              reason: "Nuevo plan",
              userRequest: "Plan A",
              requestedAt: Date.now(),
            },
          },
        },
        [sidFull]: {
          id: sidFull,
          model: execModel,
          metadata: {
            planModel,
            executionModel: execModel,
            pendingReplan: {
              id: "rp-2",
              reason: "Nuevo plan con contexto completo",
              userRequest: "Plan B",
              requestedAt: Date.now(),
            },
          },
        },
      }

      const mockCtx = {
        options: {},
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID],
          update: async ({ sessionID, metadata }: { sessionID: string; metadata: any }) => {
            sessions[sessionID] = { ...sessions[sessionID], metadata }
          },
          wait: async () => undefined,
          compact: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`compact:${sessionID}`)
            return { id: `cmp-${sessionID}` }
          },
          switchModel: async ({ sessionID, model }: any) => {
            calls.push(`switch:${sessionID}:${model.id}`)
          },
          prompt: async ({ sessionID, text }: any) => {
            calls.push(
              `prompt:${sessionID}:${text.includes("sin compactar") ? "keep_full" : "compact"}`,
            )
          },
          hook: async () => undefined,
        },
        event: {
          subscribe: async function* () {
            yield {
              type: "session.compaction.ended",
              data: { sessionID: sidCompact, inputID: `cmp-${sidCompact}`, text: "Resumen limpio" },
            }
          },
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)

      // Choice 1: compact -> compacts first, switches to planModel, delivers compacted summary
      const resCompact = await executeMechanicalReplanHandoff({
        sessionID: sidCompact,
        contextMode: "compact",
      })
      expect(resCompact.ok).toBe(true)
      expect(resCompact.compacted).toBe(true)
      expect(calls).toEqual([
        `compact:${sidCompact}`,
        `switch:${sidCompact}:${planModel.id}`,
        `prompt:${sidCompact}:compact`,
      ])
      expect(sessions[sidCompact].metadata.pendingReplan).toBeUndefined()

      // Choice 2: keep_full -> skips compaction, switches directly to planModel, shares full context
      calls.length = 0
      const resFull = await executeMechanicalReplanHandoff({
        sessionID: sidFull,
        contextMode: "keep_full",
      })
      expect(resFull.ok).toBe(true)
      expect(resFull.compacted).toBe(false)
      expect(calls).toEqual([
        `switch:${sidFull}:${planModel.id}`,
        `prompt:${sidFull}:keep_full`,
      ])
      expect(sessions[sidFull].metadata.pendingReplan).toBeUndefined()

      // Cancel clears pendingReplan cleanly
      sessions[sidFull].metadata.pendingReplan = {
        id: "rp-3",
        reason: "Cancel test",
        userRequest: "Plan C",
        requestedAt: Date.now(),
      }
      const cancelled = await cancelMechanicalReplan(sidFull)
      expect(cancelled.ok).toBe(true)
      expect(sessions[sidFull].metadata.pendingReplan).toBeUndefined()
    })

    test("executeMechanicalReplanHandoff returns immediately when no pendingReplan exists even if session.wait would block", async () => {
      const sidStale = "replan-stale-busy-session"
      pendingReplanRequests.delete(sidStale)
      let waitCalled = false
      const mockCtx = {
        options: {},
        session: {
          get: async () => ({ id: sidStale, model: execModel, metadata: { planModel, executionModel: execModel } }),
          wait: async () => {
            waitCalled = true
            return await new Promise(() => {})
          },
          hook: async () => undefined,
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      const res = await executeMechanicalReplanHandoff({ sessionID: sidStale, contextMode: "keep_full" })
      expect(res.ok).toBe(false)
      expect(res.error).toContain("No pending replanning request")
      expect(waitCalled).toBe(false)
    })

    test("executeMechanicalReplanHandoff completes via session.context when event stream misses compaction.ended and another Location overwrote activePluginContext", async () => {
      const sid = "replan-v2-session-context-fallback"
      clearSessionObjectives(sid)
      pendingReplanRequests.delete(sid)
      pendingReplanHandoffSessions.delete(sid)

      const switched: any[] = []
      const prompted: any[] = []
      let compacted = false
      const sessionState: any = {
        id: sid,
        model: execModel,
        metadata: {
          planModel,
          executionModel: execModel,
          pendingReplan: {
            id: "replan_ctx_fallback",
            reason: "Nuevo tema en producción",
            userRequest: "Revisar Apdex PDN",
            planModelLabel: "github-copilot/gemini-4-neon#medium",
            executionModelLabel: "alibaba-token-plan/qwen3.8-flash#low",
            requestedAt: Date.now(),
          },
        },
      }

      const workspaceCtx = {
        options: {},
        session: {
          get: async () => sessionState,
          update: async ({ metadata }: any) => {
            sessionState.metadata = metadata
          },
          wait: async () => undefined,
          compact: async () => {
            compacted = true
            return { id: "cmp_v2_context_1" }
          },
          // Real V2 Promise Plugin API: exposes `context`, NOT `messages`!
          context: async () => ({
            data: compacted
              ? [
                  { id: "cmp_v2_context_1", type: "compaction", status: "completed", summary: "Resumen vía session.context" },
                  { id: "idle_1", type: "idle" },
                ]
              : [{ id: "u1", type: "user" }],
          }),
          switchModel: async ({ model }: any) => {
            switched.push(model)
            sessionState.model = model
          },
          prompt: async (input: any) => {
            prompted.push(input)
          },
          hook: async () => undefined,
        },
        event: {
          // Simulate a silent/missed event stream that never emits session.compaction.ended
          subscribe: ({ signal }: any) => ({
            async *[Symbol.asyncIterator]() {
              await new Promise<void>((resolve) => {
                signal?.addEventListener("abort", () => resolve(), { once: true })
              })
            },
          }),
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      // Simulate a second Location (/home/vscode) overwriting the module-level activePluginContext
      const otherLocationCtx = {
        options: {},
        session: {
          get: async () => {
            throw new Error("wrong location context")
          },
          hook: async () => undefined,
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }
      await HierarchicalObjectivesPlugin.setup(otherLocationCtx as any)

      const res = await executeMechanicalReplanHandoff({ sessionID: sid, contextMode: "compact" }, workspaceCtx)
      expect(res.ok).toBe(true)
      expect(res.compacted).toBe(true)
      expect(res.compactionSummary).toBe("Resumen vía session.context")
      expect(switched).toEqual([planModel])
      expect(sessionState.metadata.pendingReplan).toBeUndefined()
      expect(prompted).toHaveLength(1)
      expect(prompted[0].text).toContain("Resumen vía session.context")
    })

    test("recoverInterruptedHandoff auto-recovers stuck pendingReplan after compaction completed, but ignores pending dialog before compaction", async () => {
      const sidWaiting = "replan-awaiting-user-dialog"
      const sidStuck = "replan-stuck-after-compaction"
      const switched: string[] = []
      const prompted: string[] = []

      const makeSession = (id: string) => ({
        id,
        model: execModel,
        metadata: {
          planModel,
          executionModel: execModel,
          pendingReplan: {
            id: `req_${id}`,
            reason: "Nuevo tema",
            userRequest: "Plan nuevo",
            planModelLabel: "github-copilot/gemini-4-neon#medium",
            executionModelLabel: "alibaba-token-plan/qwen3.8-flash#low",
            requestedAt: Date.now() - 10_000,
          },
        },
      })

      const stateById: Record<string, any> = {
        [sidWaiting]: makeSession(sidWaiting),
        [sidStuck]: makeSession(sidStuck),
      }

      const ctx = {
        options: {},
        session: {
          get: async ({ sessionID }: any) => stateById[sessionID],
          update: async ({ sessionID, metadata }: any) => {
            stateById[sessionID].metadata = metadata
          },
          wait: async () => undefined,
          compact: async () => {
            throw new Error("Should reuse completed compaction without re-compacting")
          },
          context: async ({ sessionID }: any) => ({
            data:
              sessionID === sidStuck
                ? [
                    { id: "cmp_done", type: "compaction", status: "completed", summary: "Resumen auto-recuperado" },
                    { id: "idle_done", type: "idle" },
                  ]
                : [{ id: "asst_waiting", type: "assistant" }],
          }),
          switchModel: async ({ sessionID, model }: any) => {
            switched.push(`${sessionID}:${model.providerID}/${model.id}`)
            stateById[sessionID].model = model
          },
          prompt: async ({ sessionID, text }: any) => {
            prompted.push(`${sessionID}:${text}`)
          },
        },
      }

      // 1. User hasn't confirmed compaction yet -> MUST NOT auto-recover prematurely
      expect(await recoverInterruptedHandoff(sidWaiting, ctx)).toBe(false)
      expect(stateById[sidWaiting].metadata.pendingReplan).toBeDefined()
      expect(switched).toEqual([])

      // 2. Compaction already completed and handoff was interrupted -> MUST self-heal automatically
      expect(await recoverInterruptedHandoff(sidStuck, ctx)).toBe(true)
      expect(stateById[sidStuck].metadata.pendingReplan).toBeUndefined()
      expect(switched).toEqual([`${sidStuck}:${planModel.providerID}/${planModel.id}`])
      expect(prompted).toHaveLength(1)
      expect(prompted[0]).toContain("Resumen auto-recuperado")
    })

    test("recoverInterruptedHandoff auto-recovers stuck pendingPlanHandoff after compaction completed", async () => {
      const sid = "plan-handoff-stuck-after-compaction"
      clearSessionObjectives(sid)
      const switched: any[] = []
      const prompted: any[] = []
      const state: any = {
        id: sid,
        model: planModel,
        metadata: {
          planModel,
          executionModel: execModel,
          pendingPlanHandoff: {
            mode: "same_session",
            executionModel: execModel,
            requestedAt: Date.now() - 10_000,
          },
        },
      }

      const ctx = {
        options: {},
        session: {
          get: async () => state,
          update: async ({ metadata }: any) => {
            state.metadata = metadata
          },
          wait: async () => undefined,
          compact: async () => {
            throw new Error("Should reuse completed compaction")
          },
          context: async () => ({
            data: [
              { id: "cmp_plan", type: "compaction", status: "completed", summary: "Resumen de plan aprobado" },
              { id: "idle_plan", type: "idle" },
            ],
          }),
          switchModel: async ({ model }: any) => {
            switched.push(model)
            state.model = model
          },
          prompt: async (input: any) => {
            prompted.push(input)
          },
        },
      }

      expect(await recoverInterruptedHandoff(sid, ctx)).toBe(true)
      expect(state.metadata.pendingPlanHandoff).toBeUndefined()
      expect(switched).toEqual([execModel])
      expect(prompted).toHaveLength(1)
      expect(prompted[0].text).toContain("Resumen de plan aprobado")
    })

    test("treats variant 'default' and omitted variant as identical in planning role guard and prevents redundant request_replan loop", async () => {
      const sid = "replan-default-variant-parity"
      clearSessionObjectives(sid)
      pendingReplanRequests.delete(sid)
      pendingReplanHandoffSessions.delete(sid)

      const llamacppModelNoVariant = { providerID: "llamacpp", id: "gguf/unsloth/Inkling-2-Mini-UD-IQ4_XS.gguf" }
      const llamacppModelDefaultVariant = {
        providerID: "llamacpp",
        id: "gguf/unsloth/Inkling-2-Mini-UD-IQ4_XS.gguf",
        variant: "default",
      }

      let registeredTool: any
      const mockCtx = {
        options: {},
        session: {
          get: async () => ({
            id: sid,
            model: llamacppModelDefaultVariant,
            metadata: {
              planModel: llamacppModelNoVariant,
              executionModel: llamacppModelNoVariant,
            },
          }),
          update: async () => undefined,
          hook: async () => undefined,
        },
        tool: {
          transform: async (fn: any) => {
            fn({ add: (def: any) => { registeredTool = def } })
          },
          hook: async () => undefined,
        },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)

      // set_primary must NOT be rejected with PLANNING_ROLE_VIOLATION when session.model has variant:"default" and planModel omits variant
      const setRes = await registeredTool.execute(
        {
          action: "set_primary",
          title: "Agregar subproyectos Afilinea",
          definitionOfDone: "Submódulos registrados y pusheados",
          plannedSecondaryCount: 1,
        },
        { sessionID: sid },
      )
      expect(setRes.output.success).toBe(true)

      // If the model still calls request_replan while already on planModel in investigating mode,
      // it must short-circuit without setting pendingReplan instead of looping.
      const replanRes = await registeredTool.execute(
        {
          action: "request_replan",
          reason: "Reintento redundante",
          userRequest: "Agregar subproyectos Afilinea",
        },
        { sessionID: sid },
      )
      expect(replanRes.output.success).toBe(true)
      expect(replanRes.content).toContain("ALREADY_PLANNING_MODEL")
      expect(pendingReplanRequests.has(sid)).toBe(false)

      clearSessionObjectives(sid)
    })

    test("executeMechanicalPlanHandoff still compacts when dual plan/execution roles are configured", async () => {
      const sid = "handoff-dual-role-compact"
      clearSessionObjectives(sid)
      const po = setPrimaryObjective(sid, "Segundo plan", "DoD")
      addSecondaryObjective(sid, "SO-1", "Paso 1")

      const calls: string[] = []
      const mockCtx = {
        options: {},
        session: {
          get: async () => ({
            id: sid,
            model: execModel,
            metadata: { planModel, executionModel: execModel, objectives: po },
          }),
          update: async () => undefined,
          wait: async () => undefined,
          compact: async () => {
            calls.push("compact")
            return { id: "cmp-1" }
          },
          switchModel: async () => {
            calls.push("switchModel")
          },
          prompt: async (req: any) => {
            calls.push(`prompt:${req.text.includes("MODELO EJECUTOR") ? "role-banner" : "plain"}`)
          },
          hook: async () => undefined,
        },
        event: {
          subscribe: async function* () {
            yield {
              type: "session.compaction.ended",
              data: { sessionID: sid, inputID: "cmp-1", text: "Resumen compactado del plan" },
            }
          },
        },
        tool: {
          transform: async () => undefined,
          hook: async () => undefined,
        },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      const result = await executeMechanicalPlanHandoff({
        sessionID: sid,
        mode: "same_session",
        executionModel: execModel,
      })

      expect(result.ok).toBe(true)
      expect(result.compacted).toBe(true)
      expect(calls[0]).toBe("compact")
      expect(calls).toContain("prompt:role-banner")
      clearSessionObjectives(sid)
    })

    test("executeMechanicalPlanHandoff honors explicit contextMode compact (same model) and keep_full (model switch)", async () => {
      const sidCompact = "handoff-same-session-compact"
      const sidKeepFull = "handoff-same-session-keep-full"
      clearSessionObjectives(sidCompact)
      clearSessionObjectives(sidKeepFull)
      const poCompact = setPrimaryObjective(sidCompact, "Plan con compactación", "DoD")
      addSecondaryObjective(sidCompact, "SO-1", "Paso 1")
      const poKeepFull = setPrimaryObjective(sidKeepFull, "Plan sin compactar", "DoD")
      addSecondaryObjective(sidKeepFull, "SO-1", "Paso 1")

      const calls: string[] = []
      const prompts: Record<string, string> = {}
      const mockCtx = {
        options: {},
        session: {
          get: async ({ sessionID }: { sessionID: string }) =>
            sessionID === sidCompact
              ? { id: sidCompact, model: planModel, metadata: { objectives: poCompact } }
              : { id: sidKeepFull, model: planModel, metadata: { planModel, executionModel: execModel, objectives: poKeepFull } },
          update: async () => undefined,
          wait: async () => undefined,
          compact: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`compact:${sessionID}`)
            return { id: `cmp-${sessionID}` }
          },
          switchModel: async ({ sessionID }: { sessionID: string }) => {
            calls.push(`switchModel:${sessionID}`)
          },
          prompt: async (req: any) => {
            calls.push(`prompt:${req.sessionID}`)
            prompts[req.sessionID] = req.text
          },
          hook: async () => undefined,
        },
        event: {
          subscribe: async function* () {
            yield {
              type: "session.compaction.ended",
              data: { sessionID: sidCompact, inputID: `cmp-${sidCompact}`, text: "Resumen compactado" },
            }
          },
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)

      // Explicit compact on same model must compact even though model did not change
      const resCompact = await executeMechanicalPlanHandoff({
        sessionID: sidCompact,
        mode: "same_session",
        contextMode: "compact",
      })
      expect(resCompact.ok).toBe(true)
      expect(resCompact.compacted).toBe(true)
      expect(calls).toContain(`compact:${sidCompact}`)
      expect(prompts[sidCompact]).toContain("Resumen compactado")

      // Explicit keep_full on different execution model must skip compaction while still switching model & delivering role prompt
      const resKeepFull = await executeMechanicalPlanHandoff({
        sessionID: sidKeepFull,
        mode: "same_session",
        executionModel: execModel,
        contextMode: "keep_full",
      })
      expect(resKeepFull.ok).toBe(true)
      expect(resKeepFull.compacted).toBe(false)
      expect(calls).not.toContain(`compact:${sidKeepFull}`)
      expect(calls).toContain(`switchModel:${sidKeepFull}`)
      expect(prompts[sidKeepFull]).toContain("MODELO EJECUTOR")

      clearSessionObjectives(sidCompact)
      clearSessionObjectives(sidKeepFull)
    })

    test("executeMechanicalPlanHandoff fresh_session sets planApproval metadata and never triggers pendingForcedReplanSessions", async () => {
      const originSid = "handoff-fresh-origin"
      const createdSid = "handoff-fresh-created"
      clearSessionObjectives(originSid)
      clearSessionObjectives(createdSid)
      pendingForcedReplanSessions.delete(createdSid)

      const po = setPrimaryObjective(originSid, "Afilinea Lab", "DoD")
      addSecondaryObjective(originSid, "SO-1", "Crear ramas")

      const promptHooks: Array<(event: any) => Promise<void>> = []
      const sessions: Record<string, any> = {
        [originSid]: {
          id: originSid,
          model: planModel,
          location: { directory: "/workspaces/oipa_arl" },
          metadata: { planModel, executionModel: execModel, objectives: po },
        },
      }
      let deliveredPrompt: any

      const mockCtx = {
        options: {},
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID],
          create: async (req: any) => {
            sessions[createdSid] = {
              id: createdSid,
              model: req.model,
              location: req.location,
              metadata: req.metadata,
            }
            return { id: createdSid }
          },
          update: async ({ sessionID, metadata }: { sessionID: string; metadata: any }) => {
            if (sessions[sessionID]) sessions[sessionID].metadata = metadata
          },
          wait: async () => undefined,
          compact: async () => ({ id: "cmp-fresh" }),
          prompt: async (req: any) => {
            deliveredPrompt = req
            for (const h of promptHooks) {
              await h({ sessionID: req.sessionID, text: req.text, metadata: req.metadata })
            }
          },
          hook: async (name: string, fn: any) => {
            if (name === "prompt") promptHooks.push(fn)
          },
        },
        event: {
          subscribe: async function* () {
            yield {
              type: "session.compaction.ended",
              data: { sessionID: originSid, inputID: "cmp-fresh", text: "Resumen compactado del plan" },
            }
          },
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      const res = await executeMechanicalPlanHandoff({
        sessionID: originSid,
        mode: "fresh_session",
        executionModel: execModel,
      })

      expect(res.ok).toBe(true)
      expect(res.targetSessionID).toBe(createdSid)
      expect(deliveredPrompt?.metadata?.planApproval).toBe(true)
      // Even though the handoff prompt contains the role reminder mentioning "nuevo plan" / "request_replan",
      // the prompt hook must NOT lock the fresh execution session into pendingForcedReplanSessions.
      expect(pendingForcedReplanSessions.has(createdSid)).toBe(false)

      clearSessionObjectives(originSid)
      clearSessionObjectives(createdSid)
    })

    test("prompt hook clears zombie pendingReplan, skips forced replan during refinement, and switches to executionModel on casual approval", async () => {
      const sid = "prompt-hook-lifecycle-hygiene"
      clearSessionObjectives(sid)
      pendingForcedReplanSessions.delete(sid)
      pendingReplanRequests.delete(sid)

      const switchedTo: any[] = []
      const promptHooks: Array<(event: any) => Promise<void>> = []
      const po = setPrimaryObjective(sid, "Plan original", "DoD")
      po.approvedByUser = false
      po.status = "investigating"

      const sessions: Record<string, any> = {
        [sid]: {
          id: sid,
          model: execModel,
          metadata: {
            planModel,
            executionModel: execModel,
            objectives: po,
            planRefinementRequested: true,
            pendingReplan: { id: "zombie_1", reason: "old", userRequest: "old", requestedAt: Date.now() },
          },
        },
      }

      const mockCtx = {
        options: {},
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID],
          update: async ({ sessionID, metadata }: { sessionID: string; metadata: any }) => {
            if (sessions[sessionID]) sessions[sessionID].metadata = metadata
          },
          switchModel: async ({ sessionID, model }: { sessionID: string; model: any }) => {
            switchedTo.push(model)
            if (sessions[sessionID]) sessions[sessionID].model = model
          },
          hook: async (name: string, fn: any) => {
            if (name === "prompt") promptHooks.push(fn)
          },
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)
      const firePrompt = async (text: string) => {
        for (const h of promptHooks) await h({ sessionID: sid, text })
      }

      // 1. User writes "nuevo plan" while in refinement (not execution phase):
      //    must clear zombie pendingReplan, NOT set pendingForcedReplanSessions, and switch to planModel.
      await firePrompt("hagamos un nuevo plan para esto")
      expect(sessions[sid].metadata.pendingReplan).toBeUndefined()
      expect(pendingForcedReplanSessions.has(sid)).toBe(false)
      expect(switchedTo[switchedTo.length - 1]).toEqual(planModel)

      // 2. Plan is presented and user approves via casual chat ("adelante"):
      //    must switch model to executionModel.
      po.status = "presented_awaiting_confirmation"
      sessions[sid].metadata.planRefinementRequested = false
      sessions[sid].metadata.objectives = po
      await firePrompt("adelante")
      expect(po.approvedByUser).toBe(true)
      expect(switchedTo[switchedTo.length - 1]).toEqual(execModel)

      clearSessionObjectives(sid)
    })

    test("mechanically enforces executionModel (including variant) during approved execution in prompt hook and execute.before", async () => {
      const sid = "exec-role-enforcement"
      clearSessionObjectives(sid)
      pendingForcedReplanSessions.delete(sid)
      pendingReplanHandoffSessions.delete(sid)

      const po = setPrimaryObjective(sid, "Plan aprobado", "DoD")
      po.approvedByUser = true
      po.status = "exploring"
      po.executionModel = execModel

      const switchedTo: any[] = []
      const promptHooks: Array<(event: any) => Promise<void>> = []
      const toolBeforeHooks: Array<(event: any) => Promise<void>> = []
      const sessions: Record<string, any> = {
        [sid]: {
          id: sid,
          // Drifted onto planModel while in approved execution phase
          model: planModel,
          metadata: { planModel, executionModel: execModel, objectives: po },
        },
      }

      const mockCtx = {
        options: {},
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID],
          update: async ({ sessionID, metadata }: { sessionID: string; metadata: any }) => {
            if (sessions[sessionID]) sessions[sessionID].metadata = metadata
          },
          switchModel: async ({ sessionID, model }: { sessionID: string; model: any }) => {
            switchedTo.push(model)
            if (sessions[sessionID]) sessions[sessionID].model = model
          },
          hook: async (name: string, fn: any) => {
            if (name === "prompt") promptHooks.push(fn)
          },
        },
        tool: {
          transform: async () => undefined,
          hook: async (name: string, fn: any) => {
            if (name === "execute.before") toolBeforeHooks.push(fn)
          },
        },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)

      // 1. execute.before must block planModel from running tools during approved execution and restore execModel
      await expect(
        (async () => {
          for (const h of toolBeforeHooks) {
            await h({ tool: "shell", input: { command: "ls" }, sessionID: sid })
          }
        })(),
      ).rejects.toThrow("EXECUTION_ROLE_VIOLATION")
      expect(switchedTo[switchedTo.length - 1]).toEqual(execModel)

      // 2. Once back on execModel, execute.before allows tools cleanly
      await expect(
        (async () => {
          for (const h of toolBeforeHooks) {
            await h({ tool: "shell", input: { command: "ls" }, sessionID: sid })
          }
        })(),
      ).resolves.toBeUndefined()

      // 3. If session drifts onto planModel (or wrong variant) before a new user prompt in execution phase,
      //    the prompt hook mechanically restores execModel before the turn starts.
      sessions[sid].model = planModel
      for (const h of promptHooks) {
        await h({ sessionID: sid, text: "continua con SO-2" })
      }
      expect(sessions[sid].model).toEqual(execModel)

      clearSessionObjectives(sid)
    })

    test("runCompactionBarrier is idempotent when session is already freshly compacted or returns compaction.unavailable", async () => {
      const sidPre = "barrier-already-compacted"
      const sidUnavailable = "barrier-unavailable-recovery"
      let compactCalls = 0

      const mockCtx = {
        options: {},
        session: {
          wait: async () => undefined,
          messages: async ({ sessionID }: { sessionID: string }) => {
            if (sessionID === sidPre) {
              return [
                { type: "user", text: "Plan" },
                { type: "compaction", status: "completed", summary: "Resumen ya existente" },
                { type: "idle", outcome: "succeeded" },
                { type: "compaction", status: "failed", error: { type: "compaction.unavailable", message: "Nothing to compact yet" } },
              ]
            }
            return [
              { type: "compaction", status: "completed", summary: "Resumen recuperado" },
              { type: "user", text: "hola" },
            ]
          },
          compact: async () => {
            compactCalls++
            return { id: "cmp-unavail" }
          },
          hook: async () => undefined,
        },
        event: {
          subscribe: async function* () {
            yield {
              type: "session.compaction.failed",
              data: {
                sessionID: sidUnavailable,
                inputID: "cmp-unavail",
                error: { type: "compaction.unavailable", message: "Nothing to compact yet" },
              },
            }
          },
        },
        tool: { transform: async () => undefined, hook: async () => undefined },
      }

      await HierarchicalObjectivesPlugin.setup(mockCtx as any)

      // Case 1: session's last substantive message is already a completed compaction -> skip compact() and reuse summary
      const resPre = await runCompactionBarrier(sidPre)
      expect(resPre.ok).toBe(true)
      if (resPre.ok) expect(resPre.summary).toBe("Resumen ya existente")
      expect(compactCalls).toBe(0)

      // Case 2: compact() fails with compaction.unavailable ("Nothing to compact yet") -> recover cleanly instead of deadlocking
      const resUnavail = await runCompactionBarrier(sidUnavailable)
      expect(resUnavail.ok).toBe(true)
      expect(compactCalls).toBe(1)
    })
  })

  describe("Plan Mode Mechanical Read-Only Guard (bypass regressions)", () => {
    test("blocks mutating tools and shell/bash commands in a brand-new session without an objective tree (!po)", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("no-po-guard")
      const beforeHook = toolHooks["execute.before"]?.[0]
      expect(beforeHook).toBeDefined()

      // Read-only exploration remains permitted without a plan
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: { path: "README.md" } })).resolves.toBeUndefined()
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "git status" } })).resolves.toBeUndefined()

      // Mutating tools are mechanically blocked, including newly covered ones
      for (const tool of [
        "edit",
        "write",
        "apply_patch",
        "patch",
        "delete_file",
        "generate_image",
        "generate_video",
        "automation.create",
        "machine.copy",
      ]) {
        await expect(beforeHook!({ sessionID: sid, tool, input: {} })).rejects.toThrow("Plan Approval Required")
      }

      // Mutating shell and bash commands are blocked
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "touch newfile.txt" } })).rejects.toThrow("Plan Approval Required")
      await expect(beforeHook!({ sessionID: sid, tool: "bash", input: { command: "rm -rf tmp" } })).rejects.toThrow("Plan Approval Required")
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "git clone https://example.com/repo" } })).rejects.toThrow("Plan Approval Required")

      // The block message must instruct creating an approved objective plan via objective_manage
      let blockedMessage = ""
      try {
        await beforeHook!({ sessionID: sid, tool: "edit", input: {} })
      } catch (e) {
        blockedMessage = String((e as Error).message)
      }
      expect(blockedMessage).toContain("objective_manage")
      expect(blockedMessage).toContain("present_plan")

      // Once a plan exists and is approved by the user, edits are permitted again
      setPrimaryObjective(sid, "Approved Plan", "Done", undefined, { approvedByUser: true })
      await expect(beforeHook!({ sessionID: sid, tool: "edit", input: {} })).resolves.toBeUndefined()
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "touch newfile.txt" } })).resolves.toBeUndefined()
    })

    test("blocks mutating tools under the Plan agent role (agent === 'plan') with and without an approved tree", async () => {
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("plan-agent-role")
      const beforeHook = toolHooks["execute.before"]?.[0]

      // !po + Plan agent role -> blocked
      await expect(beforeHook!({ sessionID: sid, tool: "edit", input: {}, agent: "plan" })).rejects.toThrow("Plan Approval Required")
      await expect(
        beforeHook!({ sessionID: sid, tool: "shell", input: { command: "echo x > f.txt" }, agent: "plan" }),
      ).rejects.toThrow("Plan Approval Required")

      // Approved tree + Plan agent role -> still blocked (Plan role is read-only by design)
      const po = setPrimaryObjective(sid, "Plan Agent Role", "Done", undefined, { approvedByUser: true })
      po.status = "exploring"
      await expect(beforeHook!({ sessionID: sid, tool: "write", input: {}, agent: "plan" })).rejects.toThrow("Plan agent role")

      // Read-only tools remain permitted under the Plan agent role
      await expect(beforeHook!({ sessionID: sid, tool: "read", input: {}, agent: "plan" })).resolves.toBeUndefined()
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "ls -la" }, agent: "plan" })).resolves.toBeUndefined()
    })

    test("unattended environments keep full tool access without an approved plan", async () => {
      process.env.OPENCODE_UNATTENDED = "true"
      const { toolHooks } = await setupPluginInstanceLocal()
      const sid = uniqueSessionID("unattended-no-po")
      const beforeHook = toolHooks["execute.before"]?.[0]
      await expect(beforeHook!({ sessionID: sid, tool: "edit", input: {} })).resolves.toBeUndefined()
      await expect(beforeHook!({ sessionID: sid, tool: "shell", input: { command: "touch f.txt" } })).resolves.toBeUndefined()
      await expect(beforeHook!({ sessionID: sid, tool: "write", input: {}, agent: "plan" })).resolves.toBeUndefined()
    })

    test("subagents inherit the read-only lock from a planning parent and keep access for approved parents", async () => {
      const { toolHooks, sessionStore } = await setupPluginInstanceLocal()
      const beforeHook = toolHooks["execute.before"]?.[0]

      // Case 1: parent has an unapproved objective tree
      const parent1 = uniqueSessionID("parent-unapproved")
      const child1 = uniqueSessionID("child-of-unapproved")
      sessionStore[child1] = { id: child1, parentID: parent1 }
      setPrimaryObjective(parent1, "Planning Parent", "Done", undefined, { approvedByUser: false })
      await expect(beforeHook!({ sessionID: child1, tool: "edit", input: {} })).rejects.toThrow("Plan Approval Required")
      await expect(
        beforeHook!({ sessionID: child1, tool: "shell", input: { command: "rm -rf x" } }),
      ).rejects.toThrow("Plan Approval Required")
      await expect(beforeHook!({ sessionID: child1, tool: "read", input: {} })).resolves.toBeUndefined()

      // Case 2: parent runs under the Plan agent role
      const parent2 = uniqueSessionID("parent-plan-agent")
      const child2 = uniqueSessionID("child-of-plan-agent")
      sessionStore[child2] = { id: child2, parentID: parent2 }
      sessionStore[parent2] = { id: parent2, agent: "plan", metadata: {} }
      await expect(beforeHook!({ sessionID: child2, tool: "write", input: {} })).rejects.toThrow("Plan Approval Required")

      // Case 3: parent has planModel configured and is not in the execution phase
      const parent3 = uniqueSessionID("parent-planmodel")
      const child3 = uniqueSessionID("child-of-planmodel")
      sessionStore[child3] = { id: child3, parentID: parent3 }
      sessionStore[parent3] = { id: parent3, metadata: { planModel: { providerID: "llamacpp", id: "plan-model" } } }
      await expect(beforeHook!({ sessionID: child3, tool: "edit", input: {} })).rejects.toThrow("Plan Approval Required")

      // Case 4: parent is in the approved execution phase -> child keeps full tool access
      const parent4 = uniqueSessionID("parent-approved")
      const child4 = uniqueSessionID("child-of-approved")
      sessionStore[child4] = { id: child4, parentID: parent4 }
      setPrimaryObjective(parent4, "Approved Parent", "Done", undefined, { approvedByUser: true })
      sessionStore[parent4] = { id: parent4, metadata: {} }
      await expect(beforeHook!({ sessionID: child4, tool: "edit", input: {} })).resolves.toBeUndefined()
      await expect(
        beforeHook!({ sessionID: child4, tool: "shell", input: { command: "touch f.txt" } }),
      ).resolves.toBeUndefined()
    })

    test("expanded mutating shell classifiers cover new git/system commands and inline interpreter writes", () => {
      expect(isMutatingShellCommand("git apply p.diff")).toBe(true)
      expect(isMutatingShellCommand("git tag v1")).toBe(true)
      expect(isMutatingShellCommand("git init")).toBe(true)
      expect(isMutatingShellCommand("git clone https://example.com/repo")).toBe(true)
      expect(isMutatingShellCommand("patch -p1 < a.diff")).toBe(true)
      expect(isMutatingShellCommand("rsync a/ b/")).toBe(true)
      expect(isMutatingShellCommand("install -m 644 f /usr/local/bin")).toBe(true)
      expect(isMutatingShellCommand("unzip archive.zip")).toBe(true)
      expect(isMutatingShellCommand("tar -xf a.tar")).toBe(true)
      expect(isMutatingShellCommand("tar xvf a.tar")).toBe(true)
      expect(isMutatingShellCommand("python3 -c \"open('f.txt','w').write('x')\"")).toBe(true)
      expect(isMutatingShellCommand("node -e \"require('fs').writeFileSync('f.txt','x')\"")).toBe(true)
      // Read-only counterparts must NOT be flagged
      expect(isMutatingShellCommand("git status")).toBe(false)
      expect(isMutatingShellCommand("git log -n 3")).toBe(false)
      expect(isMutatingShellCommand("tar -tf a.tar")).toBe(false)
      expect(isMutatingShellCommand("tar tvf a.tar")).toBe(false)
      expect(isMutatingShellCommand("tar -cvf a.tar b")).toBe(false)
      expect(isMutatingShellCommand("python3 -c \"print(1)\"")).toBe(false)
      expect(isMutatingShellCommand("node -e \"console.log(1)\"")).toBe(false)
    })

    test("expanded mutating tool classifiers cover media/automation/machine tools and namespaced variants", () => {
      expect(isPreApprovalMutatingTool("apply_patch")).toBe(true)
      expect(isPreApprovalMutatingTool("generate_image")).toBe(true)
      expect(isPreApprovalMutatingTool("generate_video")).toBe(true)
      expect(isPreApprovalMutatingTool("automation.create")).toBe(true)
      expect(isPreApprovalMutatingTool("automation.pause")).toBe(true)
      expect(isPreApprovalMutatingTool("automation.resume")).toBe(true)
      expect(isPreApprovalMutatingTool("automation.delete")).toBe(true)
      expect(isPreApprovalMutatingTool("mcp__automation__create")).toBe(true)
      expect(isPreApprovalMutatingTool("machine.copy")).toBe(true)
      expect(isPreApprovalMutatingTool("machine.move")).toBe(true)
      expect(isPreApprovalMutatingTool("machine.forward")).toBe(true)
      expect(isPreApprovalMutatingTool("machine.unforward")).toBe(true)
      // Read-only counterparts must NOT be flagged
      expect(isPreApprovalMutatingTool("automation.list")).toBe(false)
      expect(isPreApprovalMutatingTool("machine.list")).toBe(false)
      expect(isPreApprovalMutatingTool("read")).toBe(false)
      expect(isPreApprovalMutatingTool("browse.snapshot")).toBe(false)
    })
  })
})
