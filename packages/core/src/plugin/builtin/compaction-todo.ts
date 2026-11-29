import { Message } from "@opencode/ai/effect"
import { Plugin as OpenCodePlugin } from "@opencode/plugin"

const MAX_TODOS = 30
const dirtySessions = new Set<string>()
const postCompactionSessions: Set<string> =
  ((globalThis as any).__OPENCODE_POST_COMPACTION_SESSIONS__ ??= new Set<string>())
const sessionSubagentCache = new Map<string, boolean>()

export function markSubagentSession(sessionID: string, isSubagent = true) {
  sessionSubagentCache.set(sessionID, isSubagent)
}

export function isSubagentSessionCached(sessionID: string): boolean | undefined {
  return sessionSubagentCache.get(sessionID)
}

const readonlyTools = new Set([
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
  "objective_manage",
  "todowrite",
])

function getObjectives(sessionID: string) {
  const map = (globalThis as any).__OPENCODE_OBJECTIVES__ as Map<string, any> | undefined
  return map?.get(sessionID)
}

function formatObjectivesSnapshot(po: any) {
  const lines: string[] = [
    `[PO] ${po.title} [${po.status?.toUpperCase() ?? "EXPLORING"}]`,
    `Definition of Done: ${po.definitionOfDone || "Verified"}`,
  ]
  const dodList = Array.isArray(po.dodCriteria)
    ? po.dodCriteria
    : Array.isArray(po.dod)
      ? po.dod
      : []
  if (dodList.length > 0) {
    for (const c of dodList) {
      lines.push(`  - [${c.id ?? "DoD"}] ${c.statement ?? ""}${c.proofRef ? ` (proof: ${c.proofRef})` : ""}`)
    }
  }
  if (Array.isArray(po.secondaries)) {
    for (const so of po.secondaries) {
      lines.push(`  - [${so.id}] [${so.status?.toUpperCase() ?? "PENDING"}] ${so.title}`)
      if (so.rationale) lines.push(`    Rationale: ${so.rationale}`)
      if (so.blocker) lines.push(`    Blocker: ${so.blocker}`)
      if (so.lastProgressNote && so.status === "exploring") lines.push(`    Progress: ${so.lastProgressNote}`)
      if (so.validationProof) lines.push(`    Proof: ${so.validationProof}`)
    }
  }
  if (Array.isArray(po.findings) && po.findings.length > 0) {
    lines.push("Findings:")
    for (const f of po.findings) {
      lines.push(`  - [${f.id}] [${f.lifecycle?.toUpperCase() ?? "NEW"}] ${f.title}${f.result ? ` — ${f.result}` : ""}`)
    }
  }
  if (Array.isArray(po.options) && po.options.length > 0) {
    lines.push("Options:")
    for (const o of po.options) {
      lines.push(`  - [${o.id}] [${o.status?.toUpperCase() ?? "PENDING"}] ${o.statement}${o.result ? ` — ${o.result}` : ""}`)
    }
  }
  return [
    "## Active Objective Snapshot",
    "Preserve these objectives across compaction.",
    "Do not change status unless directly supported by verified runtime evidence.",
    "Keep the next step strictly aligned with unfinished objectives.",
    "CRITICAL MANDATORY INSTRUCTION FOR POST-COMPACTION RESUMPTION: Immediately after compaction finishes, the very first action the agent must perform is to review what has been accomplished so far in the objectives from this snapshot and call `objective_manage` to update and synchronize the active objectives before taking any other action.",
    ...lines,
  ].join("\n")
}

function todoLine(index: number, todo: { content?: unknown; status?: unknown; priority?: unknown }) {
  const status = typeof todo.status === "string" ? todo.status : "pending"
  const priority = typeof todo.priority === "string" ? todo.priority : "medium"
  const content = typeof todo.content === "string" ? todo.content.trim() : ""
  return `${index + 1}. [${status}] (${priority}) ${content || "(missing content)"}`
}

function openTodosText(todos: unknown[]) {
  const open = todos.filter((todo) => todo && typeof todo === "object" && (todo as { status?: unknown }).status !== "completed")
  if (open.length === 0) return
  const sample = open.slice(0, MAX_TODOS)
  const lines = sample.map((todo, index) => todoLine(index, todo as { content?: unknown; status?: unknown; priority?: unknown }))
  const hidden = open.length - sample.length
  return {
    open,
    block: [
      "## Open Todo Snapshot",
      "Preserve these todos across compaction.",
      "Do not change status or priority unless directly supported by conversation evidence.",
      "Keep the next move aligned with unfinished todos.",
      ...lines,
      ...(hidden > 0 ? [`- (${hidden} additional open todos omitted from snapshot)`] : []),
    ].join("\n"),
  }
}

export const Plugin = OpenCodePlugin.define({
  id: "compaction-todo",
  async setup(ctx) {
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

    await ctx.session.hook("compaction", async (event) => {
      if (!event.sessionID) return
      if (await isSubagentSession(event.sessionID)) return

      // Skip duplicate objective injection when hierarchical-objectives already injected
      // its full compaction snapshot (or its protocol is active in system).
      const hasHierarchicalSnapshot =
        event.system.some((part) => {
          const text = part.text ?? ""
          return text.includes("Insumo de Compactación") || text.includes("Protocolo de Objetivos (Objectives Protocol)")
        }) ||
        (Array.isArray(event.messages) &&
          event.messages.some((message) =>
            message.content.some((part) => part.type === "text" && part.text.includes("Insumo de Compactación")),
          ))
      if (hasHierarchicalSnapshot) {
        postCompactionSessions.add(event.sessionID)
        return
      }

      const appendSnapshot = (text: string) => {
        if (Array.isArray(event.messages)) {
          event.messages.push(Message.user(text))
          return
        }
        event.system.push({ type: "text", text })
      }

      const po = getObjectives(event.sessionID)
      if (po && (po.status !== "resolved" || po.secondaries?.some((s: any) => s.status !== "resolved"))) {
        appendSnapshot(formatObjectivesSnapshot(po))
        postCompactionSessions.add(event.sessionID)
        return
      }

      const todos = await (ctx.session as any).todo?.({ sessionID: event.sessionID }).catch(() => [])
      if (!Array.isArray(todos) || todos.length === 0) return
      const summary = openTodosText(todos)
      if (!summary) return
      appendSnapshot(summary.block)
      postCompactionSessions.add(event.sessionID)
    })

    await ctx.session.hook("context", async (event) => {
      if (!event.sessionID) return
      if (await isSubagentSession(event.sessionID)) return

      // If hierarchical objectives protocol is active in event.system, avoid injecting duplicate or fluctuating reminders
      // to preserve strict prompt cache prefix invariance for llama.cpp / local LLMs.
      if (event.system.some((part) => (part.text ?? "").includes("Protocolo de Objetivos (Objectives Protocol)"))) {
        return
      }

      const po = getObjectives(event.sessionID)
      const postCompaction = postCompactionSessions.has(event.sessionID)
      const dirty = dirtySessions.has(event.sessionID)

      // If no objectives exist, only inject if post-compaction or dirty
      if (!po && !postCompaction && !dirty) return

      const todos = !po
        ? await (ctx.session as any).todo?.({ sessionID: event.sessionID }).catch(() => [])
        : []
      const hasTodos = Array.isArray(todos) && todos.some((t: any) => t?.status !== "completed")

      // If no PO and no open todos and not dirty and not postCompaction, return
      if (!po && !hasTodos && !dirty && !postCompaction) return

      const reminders: string[] = []

      if (po) {
        reminders.push(
          "Open objectives remain in this session.",
          "Continuously keep the objective tree updated: call `objective_manage` to record progress, hit blockers, or attach validation proof.",
          "Before ending your turn, reconcile progress against objectives. Do not leave stale in_progress or pending items if you already completed their work.",
        )
      } else if (hasTodos) {
        reminders.push(
          "Open todos remain in this session.",
          "Before ending your turn, reconcile progress against todos.",
          "Do not leave stale in_progress or pending items if you already completed their work.",
        )
      } else if (dirty) {
        reminders.push(
          "You have performed code modifications or tool executions.",
          "Continuously keep objectives updated: call `objective_manage` (`action: 'set_primary'`, `action: 'update_secondary'`, or `action: 'add_secondary'`) to register progress or active goals before concluding.",
        )
      }

      if (postCompaction) {
        reminders.push(
          po
            ? "This is immediately after compaction: resume unfinished objectives first. The full Objective Tree is provided as active input. First review what has been accomplished so far and update objectives via `objective_manage` before proceeding."
            : "This is immediately after compaction: resume unfinished todos first.",
        )
      }

      if (reminders.length > 0) {
        event.system.push({
          type: "text",
          text: reminders.join(" "),
        })
      }

      postCompactionSessions.delete(event.sessionID)
    })

    await ctx.tool.hook("execute.after", async (event) => {
      if (!event.sessionID) return
      if (await isSubagentSession(event.sessionID)) return
      if (event.tool === "objective_manage" || event.tool === "todowrite") {
        dirtySessions.delete(event.sessionID)
        return
      }
      if (readonlyTools.has(event.tool)) return
      dirtySessions.add(event.sessionID)
    })
  },
})

export default Plugin
