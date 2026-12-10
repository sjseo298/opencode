import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { SessionMessage } from "@opencode/schema/session-message"
import { Shell } from "@opencode/schema/shell"
import { ConversationFormat } from "../../src/mcp/conversation-format"
import { DateTime } from "effect"

const clock = (millis: number) => DateTime.makeUnsafe(millis)

let counter = 0
const nextID = () => SessionMessage.ID.make(`msg_fmt_${counter++}`)

function user(text: string, created: number) {
  return SessionMessage.User.make({ id: nextID(), type: "user", text, time: { created: clock(created) } })
}

function system(text: string, created: number) {
  return SessionMessage.System.make({ id: nextID(), type: "system", text, time: { created: clock(created) } })
}

function synthetic(text: string, created: number) {
  return SessionMessage.Synthetic.make({ id: nextID(), type: "synthetic", text, time: { created: clock(created) } })
}

function assistant(content: SessionMessage.AssistantContent[], created: number) {
  return SessionMessage.Assistant.make({
    id: nextID(),
    type: "assistant",
    agent: Agent.ID.make("build"),
    model: { id: Model.ID.make("sonnet"), providerID: Provider.ID.make("anthropic") },
    content,
    time: { created: clock(created) },
  })
}

function toolPart(name: string, state: SessionMessage.ToolState, created: number): SessionMessage.AssistantTool {
  return { type: "tool", id: `call_${counter++}`, name, state, time: { created: clock(created) } }
}

function completedRead(path: string, output: string, created: number): SessionMessage.AssistantTool {
  return toolPart("read", { status: "completed", input: { path }, content: [{ type: "text", text: output }] }, created)
}

function completedShell(command: string, output: string, exit: number, created: number): SessionMessage.AssistantTool {
  return toolPart(
    "shell",
    {
      status: "completed",
      input: { command },
      content: [{ type: "text", text: output }],
      ...(exit === 0 ? {} : { metadata: { exit } }),
    },
    created,
  )
}

function erroredWrite(path: string, message: string, created: number): SessionMessage.AssistantTool {
  return toolPart("write", { status: "error", input: { path }, error: { type: "ToolError", message } }, created)
}

function compacted(summary: string, created: number) {
  return SessionMessage.CompactionCompleted.make({
    id: nextID(),
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary,
    time: { created: clock(created) },
  })
}

function shellMessage(command: string, status: Shell.Status, exit: number | undefined, output: string, created: number) {
  return SessionMessage.Shell.make({
    id: nextID(),
    type: "shell",
    shellID: Shell.ID.ascending("sh_fmt_test"),
    command,
    status,
    ...(exit === undefined ? {} : { exit }),
    ...(output === "" ? {} : { output: { output, cursor: output.length, size: output.length, truncated: false } }),
    time: { created: clock(created) },
  })
}

describe("ConversationFormat.formatConversation", () => {
  const mixed = () => [
    user("read the config please", 1000),
    assistant(
      [
        { type: "text", text: "Reading it." },
        { type: "reasoning", text: "I should open the file first." },
        completedRead("src/config.ts", "export const config = {}", 2000),
        completedShell("cat src/config.ts", "export const config = {}", 0, 2100),
        erroredWrite("src/missing.ts", "ENOENT: no such file", 2200),
      ],
      2500,
    ),
    shellMessage("ls -la", "exited", 0, "total 8\n.", 3000),
    compacted("## Summary of the earlier conversation", 3500),
    assistant([{ type: "text", text: "Done." }], 4000),
  ]

  test("tools none: only user/assistant text and the compaction summary, no tool calls", () => {
    const view = ConversationFormat.formatConversation(mixed(), { tools: "none" })
    expect(view.messages.map((m) => m.role)).toEqual(["user", "assistant", "compaction", "assistant"])
    const assistantMessage = view.messages[1]
    expect(assistantMessage?.text).toBe("Reading it.")
    expect(assistantMessage?.toolCalls).toBeUndefined()
    expect(assistantMessage?.reasoning).toBeUndefined()
    expect(view.messages.some((m) => m.toolCalls !== undefined)).toBe(false)
    expect(view.meta.compacted).toBe(true)
  })

  test("tools summary: one line per call with target and state, no output except on error", () => {
    const view = ConversationFormat.formatConversation(mixed(), { tools: "summary" })
    const calls = view.messages[1]?.toolCalls ?? []
    expect(calls.map((c) => c.tool)).toEqual(["read", "shell", "write"])

    const read = calls[0]
    expect(read?.state).toBe("completed")
    expect(read?.target).toBe("src/config.ts")
    expect(read?.summary).toContain("read src/config.ts")
    expect(read?.summary).toContain("completed")
    expect(read?.output).toBeUndefined()

    const shell = calls[1]
    expect(shell?.output).toBeUndefined()

    const errored = calls[2]
    expect(errored?.state).toBe("error")
    expect(errored?.output).toContain("ENOENT: no such file")
  })

  test("tools bash: shell-family output and exit code, other tools stay summary", () => {
    const view = ConversationFormat.formatConversation(mixed(), { tools: "bash" })
    const calls = view.messages[1]?.toolCalls ?? []
    expect(calls[0]?.output).toBeUndefined()
    expect(calls[1]?.output).toBe("export const config = {}")

    const failing = ConversationFormat.formatConversation(
      [assistant([completedShell("false", "boom", 1, 5000)], 5000)],
      { tools: "bash" },
    )
    const failCall = failing.messages[0]?.toolCalls?.[0]
    expect(failCall?.state).toBe("completed")
    expect(failCall?.summary).toContain("(exit 1)")
    expect(failCall?.output).toBe("boom")
  })

  test("tools all: every completed call carries truncated output, capped by maxToolOutputChars", () => {
    const long = "x".repeat(3000)
    const view = ConversationFormat.formatConversation(
      [assistant([completedRead("a.ts", long, 1000), completedShell("cat", long, 0, 1100)], 1200)],
      { tools: "all", maxToolOutputChars: 100 },
    )
    const calls = view.messages[0]?.toolCalls ?? []
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.output?.length).toBe(100)
      expect(call.output?.endsWith("…")).toBe(true)
    }
  })

  test("toolNames whitelists assistant tool parts and shell messages", () => {
    const view = ConversationFormat.formatConversation(mixed(), { tools: "all", toolNames: ["read"] })
    const roles = view.messages.filter((m) => m.toolCalls !== undefined)
    expect(roles).toHaveLength(1)
    expect(roles[0]?.toolCalls?.map((c) => c.tool)).toEqual(["read"])
  })

  test("includeReasoning and includeSystem gate the corresponding content", () => {
    const off = ConversationFormat.formatConversation(mixed())
    expect(off.messages.some((m) => m.reasoning !== undefined)).toBe(false)
    expect(off.messages.some((m) => m.role === "system" || m.role === "synthetic")).toBe(false)

    const on = ConversationFormat.formatConversation(
      [...mixed(), system("context update", 4500), synthetic("hidden note", 4600)],
      { includeReasoning: true, includeSystem: true },
    )
    expect(on.messages[1]?.reasoning).toBe("I should open the file first.")
    expect(on.messages.some((m) => m.role === "system")).toBe(true)
    expect(on.messages.some((m) => m.role === "synthetic")).toBe(true)
  })

  test("compaction summary is preserved whole by budget trimming and reported in meta", () => {
    const filler = Array.from({ length: 10 }, (_, i) => user(`filler message ${i} ${"y".repeat(200)}`, 1000 + i))
    const longSummary = "SUMMARY MARKER " + "z".repeat(400)
    const view = ConversationFormat.formatConversation(
      [...filler, compacted(longSummary, 9000), assistant([{ type: "text", text: "Newest." }], 9500)],
      { tools: "none", maxTotalChars: 500 },
    )
    expect(view.meta.truncated).toBe(true)
    const roles = view.messages.map((m) => m.role)
    expect(roles).toContain("compaction")
    expect(view.messages.find((m) => m.role === "compaction")?.text).toContain("SUMMARY MARKER")
    expect(view.messages.at(-1)?.text).toBe("Newest.")
    expect(view.meta.compacted).toBe(true)
    expect(view.meta.compactionMessageID).toBeString()
  })

  test("compaction outside the requested window is not reported as compacted", () => {
    const messages = [compacted("old summary", 1000), ...Array.from({ length: 5 }, (_, i) => user(`u${i}`, 2000 + i))]
    const view = ConversationFormat.formatConversation(messages, { order: "latest", limit: 2 })
    expect(view.meta.compacted).toBe(false)
    expect(view.meta.compactionMessageID).toBeUndefined()
    expect(view.messages.map((m) => m.role)).toEqual(["user", "user"])
  })

  test("maxCharsPerMessage truncates individual texts with an ellipsis", () => {
    const view = ConversationFormat.formatConversation([user("a".repeat(100), 1000)], { maxCharsPerMessage: 10 })
    expect(view.messages[0]?.text).toBe("a".repeat(9) + "…")
  })

  test("order latest pages from the newest end but returns chronological output", () => {
    const messages = Array.from({ length: 10 }, (_, i) => user(`u${i}`, 1000 + i))
    const page = ConversationFormat.formatConversation(messages, { order: "latest", limit: 4, offset: 0 })
    expect(page.messages.map((m) => m.text)).toEqual(["u6", "u7", "u8", "u9"])
    expect(page.meta.hasMore).toBe(true)
    expect(page.meta.nextOffset).toBe(4)

    const second = ConversationFormat.formatConversation(messages, { order: "latest", limit: 4, offset: 4 })
    expect(second.messages.map((m) => m.text)).toEqual(["u2", "u3", "u4", "u5"])
    expect(second.meta.hasMore).toBe(true)
    expect(second.meta.nextOffset).toBe(8)

    const last = ConversationFormat.formatConversation(messages, { order: "latest", limit: 4, offset: 8 })
    expect(last.messages.map((m) => m.text)).toEqual(["u0", "u1"])
    expect(last.meta.hasMore).toBe(false)
    expect(last.meta.nextOffset).toBeUndefined()
  })

  test("order oldest pages from the start and reports newer remainders", () => {
    const messages = Array.from({ length: 10 }, (_, i) => user(`u${i}`, 1000 + i))
    const view = ConversationFormat.formatConversation(messages, { order: "oldest", limit: 3 })
    expect(view.messages.map((m) => m.text)).toEqual(["u0", "u1", "u2"])
    expect(view.meta.hasMore).toBe(true)
    expect(view.meta.nextOffset).toBe(3)

    const rest = ConversationFormat.formatConversation(messages, { order: "oldest", limit: 3, offset: 9 })
    expect(rest.messages.map((m) => m.text)).toEqual(["u9"])
    expect(rest.meta.hasMore).toBe(false)

    const beyond = ConversationFormat.formatConversation(messages, { order: "oldest", limit: 3, offset: 20 })
    expect(beyond.messages).toEqual([])
    expect(beyond.meta.hasMore).toBe(false)
  })

  test("pagination counts eligible messages only, and meta totals reflect the raw input", () => {
    const idle = SessionMessage.Idle.make({
      id: nextID(),
      type: "idle",
      outcome: "succeeded",
      time: { created: clock(1001) },
    })
    const messages = [user("one", 1000), idle, user("two", 1002), system("hidden", 1003)]
    const view = ConversationFormat.formatConversation(messages, { limit: 1 })
    expect(view.meta.totalMessages).toBe(4)
    expect(view.messages.map((m) => m.text)).toEqual(["two"])
    expect(view.meta.hasMore).toBe(true)
    expect(view.meta.nextOffset).toBe(1)
  })

  test("limit is clamped to [1, 200] and offset floored to 0", () => {
    const messages = Array.from({ length: 250 }, (_, i) => user(`u${i}`, 1000 + i))
    const big = ConversationFormat.formatConversation(messages, { limit: 1000 })
    expect(big.messages).toHaveLength(200)
    expect(big.messages[0]?.text).toBe("u50")
    expect(big.messages[199]?.text).toBe("u249")

    const negative = ConversationFormat.formatConversation(messages, { limit: -5, offset: -10 })
    expect(negative.messages).toHaveLength(1)
    expect(negative.messages[0]?.text).toBe("u249")
  })

  test("idle and switch markers never surface, and empty views stay coherent", () => {
    const view = ConversationFormat.formatConversation([], { order: "oldest" })
    expect(view.messages).toEqual([])
    expect(view.meta).toMatchObject({ totalMessages: 0, returnedMessages: 0, hasMore: false, compacted: false })

    const running = SessionMessage.CompactionRunning.make({
      id: nextID(),
      type: "compaction",
      status: "running",
      reason: "manual",
      summary: "partial",
      time: { created: clock(5000) },
    })
    const runningView = ConversationFormat.formatConversation([running], { tools: "none" })
    expect(runningView.messages[0]?.role).toBe("compaction")
    expect(runningView.meta.compacted).toBe(false)
  })

  test("streaming tool parts render as running without target or output", () => {
    const view = ConversationFormat.formatConversation(
      [assistant([toolPart("grep", { status: "streaming", input: '{"pattern": "abc"' }, 7000)], 7001)],
      { tools: "all" },
    )
    const call = view.messages[0]?.toolCalls?.[0]
    expect(call?.state).toBe("running")
    expect(call?.target).toBeUndefined()
    expect(call?.output).toBeUndefined()
    expect(call?.summary).toBe("grep → running")
  })
})
