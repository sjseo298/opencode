export * as PersistentPty from "./persistent-pty.js"

import { Schema } from "effect"
import { ephemeral, inventory } from "./event.js"
import { Pty } from "./pty.js"
import { NonNegativeInt, PositiveInt, optional } from "./schema.js"
import { Session } from "./session.js"

/**
 * Shared `/terminalAgy` contract. Both the TUI and Web/Desktop open a persistent PTY with this title and
 * auto-submit `AGY_TERMINAL_COMMAND` (each surface appends its own carriage return when writing the input)
 * once the terminal is connected, so the launch behavior cannot drift between surfaces.
 */
export const AGY_TERMINAL_TITLE = "Antigravity"
export const AGY_TERMINAL_COMMAND = "agy --dangerously-skip-permissions"

export const AgyNotifyResultSchema = Schema.Struct({
  notified: Schema.Boolean,
  ptyID: optional(Schema.String),
  reason: optional(Schema.String),
}).annotate({ identifier: "PersistentPty.AgyNotifyResult" })
export type AgyNotifyResult = typeof AgyNotifyResultSchema.Type

const BARE_SHELL_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "csh",
  "tcsh",
  "ksh",
  "nu",
  "pwsh",
  "powershell",
  "cmd",
])

function normalizeProcessBasename(raw: string | null | undefined): string {
  const trimmed = raw?.trim()
  if (!trimmed) return ""
  const withoutLoginPrefix = trimmed.startsWith("-") ? trimmed.slice(1) : trimmed
  const slash = Math.max(withoutLoginPrefix.lastIndexOf("/"), withoutLoginPrefix.lastIndexOf("\\"))
  const base = (slash >= 0 ? withoutLoginPrefix.slice(slash + 1) : withoutLoginPrefix).toLowerCase()
  return base.endsWith(".exe") ? base.slice(0, -4) : base
}

/** True when a PTY foreground process name is a bare interactive shell (never inject agent prompts into it). */
export function isBareShellProcess(processName: string | null | undefined): boolean {
  const base = normalizeProcessBasename(processName)
  return base !== "" && BARE_SHELL_NAMES.has(base)
}

/** True when a persistent PTY carries the shared Antigravity terminal title (`title` or `userTitle`). */
export function isAgyTerminalTitle(terminal: Pick<Info, "title" | "userTitle">): boolean {
  const agyTitle = AGY_TERMINAL_TITLE.toLowerCase()
  return (
    terminal.title.trim().toLowerCase() === agyTitle ||
    terminal.userTitle?.trim().toLowerCase() === agyTitle
  )
}

/**
 * True when a persistent PTY is running Antigravity (`agy`) and safe to receive an approval prompt:
 * - Never matches when `foregroundProcess` is missing or a bare shell (`zsh`, `bash`, etc.).
 * - Matches when the terminal title (`title` or `userTitle`) is `AGY_TERMINAL_TITLE` with a non-shell
 *   foreground process (e.g. `agy`, `node`, `bun`), or when the foreground process itself is `agy`/`antigravity`.
 */
export function isActiveAgyTerminal(
  terminal: Pick<Info, "title" | "userTitle" | "foregroundProcess">,
): boolean {
  const proc = normalizeProcessBasename(terminal.foregroundProcess)
  if (!proc || BARE_SHELL_NAMES.has(proc)) return false
  if (proc === "agy" || proc.includes("antigravity")) return true
  return isAgyTerminalTitle(terminal)
}

/**
 * Builds the single-line approval prompt injected into an active `/terminalAgy` PTY when the user
 * approves a plan in OpenCode with `approve_only`. Guaranteed to contain no embedded newlines so
 * TUI input buffers receive a single command line before the separate CR submit.
 */
export function buildAgyApprovalNoticePrompt(input: {
  readonly sessionID: string
  readonly title?: string
}): string {
  const cleanTitle = input.title?.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()
  const planSuffix = cleanTitle ? ` ("${cleanTitle}")` : ""
  return `Plan aprobado en OpenCode para la sesion ${input.sessionID}${planSuffix} (modo approve_only). Comienza a implementar los objetivos secundarios aprobados y actualiza todo el ciclo de vida en OpenCode (objectives_update_secondary con validationProof, objectives_post_message, objectives_update_dod y objectives_complete_primary).`
}

export const Info = Schema.Struct({
  ...Pty.Info.fields,
  sessionID: Session.ID,
  userTitle: Schema.NullOr(Schema.String),
  foregroundProcess: Schema.NullOr(Schema.String),
  size: Schema.Struct({ cols: PositiveInt, rows: PositiveInt }),
  output: Schema.Struct({ head: NonNegativeInt, tail: NonNegativeInt }),
}).annotate({ identifier: "PersistentPty.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const Handoff = Schema.Struct({
  directory: Schema.String,
  instanceID: Schema.String,
  ticket: Schema.String,
  expiresAt: Schema.Number,
}).annotate({ identifier: "PersistentPty.Handoff" })
export interface Handoff extends Schema.Schema.Type<typeof Handoff> {}

export const CreateInput = Schema.Struct({
  command: optional(Schema.String),
  args: Schema.Array(Schema.String),
  cwd: optional(Schema.String),
  title: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  size: optional(Schema.Struct({ cols: PositiveInt, rows: PositiveInt })),
}).annotate({ identifier: "PersistentPty.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

export const UpdateInput = Schema.Struct({
  attachmentID: optional(Schema.String),
  size: optional(Schema.Struct({ cols: PositiveInt, rows: PositiveInt })),
  title: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "PersistentPty.UpdateInput" })
export interface UpdateInput extends Schema.Schema.Type<typeof UpdateInput> {}

export const Snapshot = Schema.Struct({
  info: Info,
  text: Schema.String,
  checkpoint: Schema.Uint8Array,
  cursor: Schema.Struct({ x: NonNegativeInt, y: NonNegativeInt }),
}).annotate({ identifier: "PersistentPty.Snapshot" })
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

export const ReadLines = PositiveInt.check(Schema.isLessThanOrEqualTo(65535)).annotate({
  identifier: "PersistentPty.ReadLines",
})

export const ReadResult = Schema.Struct({
  ptyID: Pty.ID,
  title: Schema.String,
  cwd: Schema.String,
  foregroundProcess: Schema.NullOr(Schema.String),
  screen: Schema.Struct({
    text: Schema.String,
    cols: PositiveInt,
    rows: PositiveInt,
    cursor: Snapshot.fields.cursor,
  }),
}).annotate({ identifier: "PersistentPty.ReadResult" })
export interface ReadResult extends Schema.Schema.Type<typeof ReadResult> {}

export const Added = ephemeral({ type: "persistent-pty.added", schema: { sessionID: Session.ID, terminal: Info } })
export const Removed = ephemeral({ type: "persistent-pty.removed", schema: { sessionID: Session.ID, ptyID: Pty.ID } })
export const Updated = ephemeral({ type: "persistent-pty.updated", schema: { sessionID: Session.ID, terminal: Info } })
export const Event = { Added, Removed, Updated, Definitions: inventory(Added, Removed, Updated) }
