export * as ConversationFormat from "./conversation-format.js"

import type { Content } from "@opencode/schema/tool"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { DateTime } from "effect"

/**
 * Pure, dependency-free formatter that turns already-loaded session messages into a compact, MCP-friendly
 * conversation view. No Effect runtime, no services, no I/O: callers load messages themselves (for example via
 * `Session.Service.context` / `Session.messages`, which return `SessionMessage.Info[]` in chronological order)
 * and pass them in ordered oldest-to-newest.
 *
 * Message-type coverage (source of truth: `packages/schema/src/session-message.ts`):
 * - Always considered: `user`, `assistant` (text / reasoning / tool parts) and `compaction` (its summary is kept
 *   whole, up to `maxCharsPerMessage`, whenever it falls inside the requested range; budget trimming never drops it).
 * - `shell` messages: rendered as one `FormattedToolCall` when `tools` is not `"none"` (full output in
 *   `"bash"` / `"all"`).
 * - `system`, `synthetic`, `skill`: only with `includeSystem` — hidden injected context, not visible conversation.
 * - `idle`, `agent-switched`, `model-switched`, `location-switched`: never emitted; control/fold markers, not
 *   conversation content.
 */

/** What {@link formatConversation} accepts: canonical `Info` plus the `experimental-media-uri` variant. */
export type ConversationMessage = SessionMessage.Info | SessionMessage.MediaInfo

export type ToolsMode = "none" | "summary" | "bash" | "all"

export interface ConversationFormatOptions {
  /** Level of tool detail. Defaults to `"summary"`. */
  tools?: ToolsMode
  /** Case-sensitive whitelist of tool names. Applies to assistant tool parts and top-level `shell` messages. */
  toolNames?: readonly string[]
  /** Include assistant reasoning parts. Defaults to false. */
  includeReasoning?: boolean
  /** Include `system`, `synthetic` and `skill` messages. Defaults to false. */
  includeSystem?: boolean
  /** Cap for any single message text (user/assistant/system text, reasoning, compaction summary). Default 4000. */
  maxCharsPerMessage?: number
  /** Cap for one tool call's rendered output. Defaults to 1200. */
  maxToolOutputChars?: number
  /** Budget for the whole view; over budget, messages drop from the least-recent end. Defaults to 24000. */
  maxTotalChars?: number
  /** Maximum messages per page, clamped to [1, 200]. Defaults to 40. */
  limit?: number
  /** Window shift from the selected end (`order`). Defaults to 0. */
  offset?: number
  /** Which end `offset`/`limit` select from. The output is always chronological. Default `"latest"`. */
  order?: "latest" | "oldest"
}

/** One assistant tool part or top-level shell message, collapsed into a compact record. */
export interface FormattedToolCall {
  tool: string
  state: "completed" | "error" | "running"
  /** Single line: name + key target + state; a failed shell execution also carries its exit code. */
  summary: string
  /** First meaningful argument (path, command, url, prompt, ...), one-lined and capped. */
  target?: string
  /** Output text: always on error, otherwise per the `tools` mode. Truncated to `maxToolOutputChars`. */
  output?: string
}

export type FormattedMessageRole = "user" | "assistant" | "system" | "synthetic" | "skill" | "compaction" | "shell"

export interface FormattedMessage {
  role: FormattedMessageRole
  id?: string
  /** ISO-8601 creation time of the source message. */
  time?: string
  text?: string
  reasoning?: string
  toolCalls?: FormattedToolCall[]
}

export interface ConversationView {
  /** Delivered page, always in chronological order. */
  messages: FormattedMessage[]
  meta: {
    /** True when a completed compaction summary was delivered in this view. */
    compacted: boolean
    /** ID of the most recent completed compaction delivered in this view. */
    compactionMessageID?: string
    /** Total input messages before filtering and pagination. */
    totalMessages: number
    /** Messages delivered after filtering, pagination and budget trimming. */
    returnedMessages: number
    /** True when the selection exceeded `maxTotalChars` (messages were dropped from this window). */
    truncated: boolean
    /** True when older (for `"latest"`) or newer (for `"oldest"`) eligible messages remain beyond this window. */
    hasMore: boolean
    /** Offset to pass on the next call while `hasMore` is true. */
    nextOffset?: number
  }
}

const DEFAULT_TOOLS: ToolsMode = "summary"
const DEFAULT_LIMIT = 40
const MAX_LIMIT = 200
const DEFAULT_MAX_CHARS_PER_MESSAGE = 4000
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 1200
const DEFAULT_MAX_TOTAL_CHARS = 24000

/** The fork's shell tool is named `"shell"` (`packages/core/src/tool/plugin/shell.ts`); `"bash"` covers legacy naming. */
const SHELL_TOOLS = new Set(["shell", "bash"])

/** Candidate keys for a call's goal, ordered by how identifying they are across the registry's tool inputs. */
const TARGET_KEYS = [
  "path",
  "filePath",
  "file",
  "command",
  "url",
  "prompt",
  "query",
  "pattern",
  "code",
  "action",
  "description",
  "subject",
  "text",
  "name",
  "id",
] as const

/** Cap for the extracted target so one huge path or prompt can't dominate a summary line. */
const TARGET_MAX_CHARS = 160

/** An input message paired with what the pagination meta needs to know about it after budget trimming. */
interface Prepared {
  formatted: FormattedMessage
  /** True only for a *completed* compaction summary; it drives `meta.compacted` and its drop protection. */
  compactionCompleted: boolean
}

export function formatConversation(
  messages: readonly ConversationMessage[],
  options: ConversationFormatOptions = {},
): ConversationView {
  const tools = options.tools ?? DEFAULT_TOOLS
  const order = options.order ?? "latest"
  const maxChars = Math.max(0, options.maxCharsPerMessage ?? DEFAULT_MAX_CHARS_PER_MESSAGE)
  const maxToolOutput = Math.max(0, options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS)
  const maxTotal = Math.max(0, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT)))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))

  const eligible = messages
    .filter((message) => isEligible(message, tools, options))
    .map((message) => prepare(message, tools, options, maxChars, maxToolOutput))
    .filter((entry): entry is Prepared => entry !== undefined)

  const range = selectRange(eligible.length, offset, limit, order)
  const selected = eligible.slice(range.start, range.end)
  const { kept, truncated } = applyTotalBudget(selected, maxTotal)

  const marker = kept.findLast((entry) => entry.compactionCompleted)?.formatted.id
  return {
    messages: kept.map((entry) => entry.formatted),
    meta: {
      compacted: marker !== undefined,
      ...(marker === undefined ? {} : { compactionMessageID: marker }),
      totalMessages: messages.length,
      returnedMessages: kept.length,
      truncated,
      hasMore: range.hasMore,
      ...(range.nextOffset === undefined ? {} : { nextOffset: range.nextOffset }),
    },
  }
}

function isEligible(message: ConversationMessage, tools: ToolsMode, options: ConversationFormatOptions): boolean {
  if (message.type === "user" || message.type === "assistant" || message.type === "compaction") return true
  if (message.type === "system" || message.type === "synthetic" || message.type === "skill")
    return options.includeSystem ?? false
  if (message.type === "shell") return tools !== "none" && allowsTool("shell", options)
  return false
}

function prepare(
  message: ConversationMessage,
  tools: ToolsMode,
  options: ConversationFormatOptions,
  maxChars: number,
  maxToolOutput: number,
): Prepared | undefined {
  if (message.type === "compaction") return prepareCompaction(message, maxChars)
  if (message.type === "shell") return prepareShell(message, tools, maxToolOutput)
  if (message.type === "assistant") return prepareAssistant(message, tools, options, maxChars, maxToolOutput)

  if (
    message.type === "user" ||
    message.type === "system" ||
    message.type === "synthetic" ||
    message.type === "skill"
  ) {
    const text = truncate(message.text, maxChars)
    if (text === "") return undefined
    return {
      formatted: { role: message.type, id: message.id, time: isoTime(message.time.created), text },
      compactionCompleted: false,
    }
  }
  // Control messages (`idle`, `*-switched`) carry no transcript text; `isEligible` already excludes them.
  return undefined
}

function prepareCompaction(message: SessionMessage.Compaction, maxChars: number): Prepared {
  const text =
    message.status === "failed"
      ? truncate(`Compaction failed: ${message.error.message}`, maxChars)
      : truncate(message.summary, maxChars)
  return {
    formatted: {
      role: "compaction",
      id: message.id,
      time: isoTime(message.time.created),
      ...(text === "" ? {} : { text }),
    },
    compactionCompleted: message.status === "completed",
  }
}

function prepareShell(message: SessionMessage.Shell, tools: ToolsMode, maxToolOutput: number): Prepared {
  const command = oneLine(message.command, TARGET_MAX_CHARS)
  const state: FormattedToolCall["state"] =
    message.status === "running" ? "running" : message.exit === 0 ? "completed" : "error"
  const exit = message.status === "running" || message.exit === undefined ? "" : ` (exit ${message.exit})`
  const summary = `shell ${command} → ${state}${state === "error" ? exit : ""}`
  const raw = message.output?.output
  const output =
    tools === "bash" || tools === "all"
      ? truncate(raw ?? "", maxToolOutput)
      : state === "error" && raw !== undefined
        ? truncate(raw, maxToolOutput)
        : undefined
  return {
    formatted: {
      role: "shell",
      id: message.id,
      time: isoTime(message.time.created),
      toolCalls: [
        { tool: "shell", state, summary, target: message.command, ...(output === undefined ? {} : { output }) },
      ],
    },
    compactionCompleted: false,
  }
}

function prepareAssistant(
  message: SessionMessage.Assistant,
  tools: ToolsMode,
  options: ConversationFormatOptions,
  maxChars: number,
  maxToolOutput: number,
): Prepared | undefined {
  const texts: string[] = []
  const reasonings: string[] = []
  const toolCalls: FormattedToolCall[] = []
  for (const part of message.content) {
    if (part.type === "text") texts.push(part.text)
    if (part.type === "reasoning" && (options.includeReasoning ?? false)) reasonings.push(part.text)
    if (part.type === "tool" && tools !== "none" && allowsTool(part.name, options))
      toolCalls.push(formatToolCall(part, tools, maxToolOutput))
  }

  const text = truncate(texts.join("\n"), maxChars)
  const reasoning = truncate(reasonings.join("\n"), maxChars)
  if (text === "" && reasoning === "" && toolCalls.length === 0) return undefined

  return {
    formatted: {
      role: "assistant",
      id: message.id,
      time: isoTime(message.time.created),
      ...(text === "" ? {} : { text }),
      ...(reasoning === "" ? {} : { reasoning }),
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
    },
    compactionCompleted: false,
  }
}

function formatToolCall(
  part: SessionMessage.AssistantTool,
  tools: ToolsMode,
  maxToolOutput: number,
): FormattedToolCall {
  const state: FormattedToolCall["state"] =
    part.state.status === "completed" ? "completed" : part.state.status === "error" ? "error" : "running"
  const target = part.state.status === "streaming" ? undefined : extractTarget(part.state.input)
  const base = target === undefined ? `${part.name} → ${state}` : `${part.name} ${target} → ${state}`

  if (part.state.status === "error") {
    const output = truncate(
      [part.state.error.message, joinContent(part.state.content)].filter((item) => item !== "").join("\n"),
      maxToolOutput,
    )
    return { tool: part.name, state, summary: base, ...(target === undefined ? {} : { target }), output }
  }

  // A non-zero exit on a completed shell-family call reads as the command's own failure signal.
  const exit = exitAnnotation(part.state.status === "completed" ? part.state.metadata : undefined)
  const summary = state === "completed" && exit !== undefined ? `${base}${exit}` : base
  const visible = tools === "all" || (tools === "bash" && SHELL_TOOLS.has(part.name))
  const output =
    part.state.status === "completed" && visible ? truncate(joinContent(part.state.content), maxToolOutput) : undefined
  return {
    tool: part.name,
    state,
    summary,
    ...(target === undefined ? {} : { target }),
    ...(output === undefined || output === "" ? {} : { output }),
  }
}

/** ShellResult metadata mirrors `packages/core/src/shell/result.ts`: a failed command records `exit`. */
function exitAnnotation(metadata: Record<string, unknown> | undefined): string | undefined {
  const exit = metadata?.exit
  if (typeof exit !== "number" || exit === 0) return undefined
  return ` (exit ${exit})`
}

function joinContent(content: readonly Content[] | undefined): string {
  if (content === undefined) return ""
  return content
    .map((item) => (item.type === "text" ? item.text : `[file: ${item.name ?? item.uri}]`))
    .join("\n")
}

function extractTarget(input: Record<string, unknown> | undefined): string | undefined {
  if (input === undefined) return undefined
  for (const key of TARGET_KEYS) {
    const value = input[key]
    if (typeof value === "string" && value.trim() !== "") return oneLine(value, TARGET_MAX_CHARS)
  }
  return undefined
}

function allowsTool(name: string, options: ConversationFormatOptions): boolean {
  if (options.toolNames === undefined) return true
  return options.toolNames.includes(name)
}

/** Both orders page over the same chronological list; `"latest"` measures `offset` from the newest end. */
function selectRange(total: number, offset: number, limit: number, order: "latest" | "oldest") {
  if (order === "oldest") {
    const start = Math.min(offset, total)
    return { start, end: Math.min(start + limit, total), hasMore: offset + limit < total, nextOffset: offset + limit }
  }
  const end = Math.max(0, total - offset)
  const start = Math.max(0, end - limit)
  const hasMore = total - offset - limit > 0
  return { start, end, hasMore, nextOffset: hasMore ? offset + limit : undefined }
}

/** Drops from the least-recent end while over budget, never touching completed compaction summaries or the newest message. */
function applyTotalBudget(entries: readonly Prepared[], maxTotal: number) {
  let total = entries.reduce((sum, entry) => sum + messageChars(entry.formatted), 0)
  if (total <= maxTotal) return { kept: [...entries], truncated: false }

  const dropped = new Set<number>()
  entries.forEach((entry, index) => {
    if (total <= maxTotal) return
    if (entry.compactionCompleted) return
    if (index === entries.length - 1) return
    dropped.add(index)
    total -= messageChars(entry.formatted)
  })
  return { kept: entries.filter((_, index) => !dropped.has(index)), truncated: true }
}

function messageChars(message: FormattedMessage): number {
  const calls = (message.toolCalls ?? []).reduce(
    (sum, call) => sum + call.summary.length + (call.output?.length ?? 0),
    0,
  )
  return (message.text?.length ?? 0) + (message.reasoning?.length ?? 0) + calls
}

/** Effect's `DateTime.Utc` carries its instant directly, so no effect runtime import is needed here. */
function isoTime(created: DateTime.Utc): string {
  return new Date(created.epochMilliseconds).toISOString()
}

function oneLine(value: string, max: number): string {
  return truncate(value.replace(/\s+/g, " ").trim(), max)
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value
  if (max <= 0) return ""
  return `${value.slice(0, max - 1)}…`
}
