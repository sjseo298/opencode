export * as HomeMemoryPlugin from "./home-memory.js"

import { define } from "@opencode/plugin/effect/plugin"
import { HOME_MEMORY_DEFAULT_IDLE_MINUTES, HomeMemoryRpc } from "@opencode/schema/home-memory"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionID } from "@opencode/schema/session-id"
import type { SessionMessage } from "@opencode/schema/session-message"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Clock, DateTime, Effect, Option, Schema, Semaphore } from "effect"
import fs from "fs/promises"
import path from "path"
import { Config } from "../config.js"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Reference } from "../reference.js"
import { SessionExecution } from "../session/execution.js"

const STATE = "state/global"
const DAY = 24 * 60 * 60 * 1000
const MESSAGE_LIMIT = 4_000
const SESSION_LIMIT = 40_000
const TOTAL_LIMIT = 200_000

const State = Schema.Struct({
  session: Schema.optional(SessionID),
  last: Schema.Finite,
  lastRun: Schema.optional(Schema.Finite),
  lastPrompted: Schema.optional(Schema.Finite),
})
const decodeState = Schema.decodeUnknownOption(State)

// Serializes maintenance across concurrently active locations sharing one personal workspace.
const locks = new Map<string, Semaphore.Semaphore>()
const lockFor = (directory: string) => {
  const current = locks.get(directory)
  if (current) return current
  const created = Semaphore.makeUnsafe(1)
  locks.set(directory, created)
  return created
}

const description = (directory: string, skills: string) =>
  [
    "Your personal workspace for helping this user across all projects and sessions. It persists between conversations and nothing in it is loaded automatically, so look here before asking the user something they may have told you before, and before redoing work.",
    `- ${path.join(directory, "memory")}: what you know about the user and want to remember: preferences, people, accounts, decisions, corrections they gave you. Notes that only apply to one project go in a folder per project, ${path.join(directory, "memory", "projects", "<name>")}, named after the project. Rules every contributor should follow belong in the project's own AGENTS.md instead.`,
    `- ${path.join(directory, "docs")}: documents you write or manage for the user.`,
    `- ${path.join(directory, "scripts")}: reusable scripts you build for recurring tasks.`,
    `- ${skills}: skills you write for the user's recurring workflows, one per ${path.join(skills, "<name>", "SKILL.md")} in the standard SKILL.md format. They load automatically as available skills across sessions.`,
    "Read, write, reorganize and delete anything in it whenever it helps. Keep files small and well named so grep finds them. Don't use it for throwaway scratch work.",
  ].join("\n")

const interactiveMaintenance = (
  directory: string,
  skills: string,
  transcripts: string,
) => `Interactive daily memory maintenance review. The user explicitly opened this session to review what you found before any files are changed.

Your personal workspace is ${directory}, with memory/ (including memory/projects/<name>/ for notes that only apply to one project), docs/ and scripts/ folders, plus the skills in ${skills} (one per <name>/SKILL.md). Below are the conversations the user had since the last review (user and assistant text only, long messages cut).

IMPORTANT — PROPOSAL FIRST (DO NOT MODIFY FILES YET):
1. Inspect existing files inside ${directory} and ${skills} to avoid duplicates and spot stale notes.
2. Analyze the recent conversations below and prepare a clear, numbered proposal grouped into four sections (omit empty sections):
   - **Memory** (\`memory/\` and \`memory/projects/<name>/\`): preferences, facts, decisions, corrections, or stale items to remove/update.
   - **Docs** (\`docs/\`): documents worth creating or updating.
   - **Scripts** (\`scripts/\`): reusable scripts for recurring workflows.
   - **Skills** (\`${skills}/<name>/SKILL.md\`): new or updated recurring workflow skills.
3. For every proposed item, state the action (**Add / Update / Remove**), target relative path, and a 1-2 line summary of the content.
4. **DO NOT write, edit, or delete any file in this first turn.** End by asking the user which items they want to **keep / apply**, which to **omit**, and any adjustments they would like. Only modify files inside ${directory} and ${skills} after the user confirms.

<conversations>
${transcripts}
</conversations>`

export const Plugin = define({
  id: "opencode.home-memory",
  effect: Effect.fn("HomeMemoryPlugin")(function* (ctx) {
    const environment = yield* Effect.serviceOption(Environment.Service)
    if (Option.isSome(environment) && !environment.value.local) return
    const global = yield* Global.Service
    const fsUtil = yield* FSUtil.Service
    const flag = yield* Flag.Service
    const config = yield* Effect.serviceOption(Config.Service)
    const execution = yield* Effect.serviceOption(SessionExecution.Service)
    const directory = path.join(global.data, "files")
    const skills = path.join(global.config, "skills")
    const lock = lockFor(directory)

    const ensureWorkspaceDirs = () =>
      Effect.forEach(
        [
          path.join(directory, "memory"),
          path.join(directory, "memory", "projects"),
          path.join(directory, "docs"),
          path.join(directory, "scripts"),
          skills,
        ],
        (target) => fsUtil.ensureDir(target),
        { discard: true },
      ).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to prepare files workspace folders", { cause })))

    const collectRecent = Effect.fnUntraced(function* (since: number, exclude: SessionID | undefined) {
      const page = yield* ctx.session.list({
        parentID: null,
        order: "desc",
        limit: 100,
      })
      const recent = page.data.filter(
        (session) =>
          session.id !== exclude &&
          !(session.title ?? "").startsWith("Memory maintenance") &&
          DateTime.toEpochMillis(session.time.updated) > since,
      )
      return { recent, all: page.data }
    })

    const configuredIdleMinutes = Effect.gen(function* () {
      if (Option.isNone(config)) return HOME_MEMORY_DEFAULT_IDLE_MINUTES
      const entries = yield* config.value.entries().pipe(Effect.orElseSucceed(() => []))
      const value = entries
        .flatMap((entry) =>
          entry.type === "document" && entry.info.experimental?.home_memory_idle_minutes !== undefined
            ? [entry.info.experimental.home_memory_idle_minutes]
            : [],
        )
        .at(-1)
      return value && value > 0 ? value : HOME_MEMORY_DEFAULT_IDLE_MINUTES
    })

    const computeIdleRemainingMs = Effect.fnUntraced(function* (
      now: number,
      sessions: readonly { readonly id: SessionID; readonly title?: string; readonly time: { readonly updated: DateTime.Utc; readonly idle?: DateTime.Utc } }[],
      exclude: SessionID | undefined,
      idleQuietMs: number,
    ) {
      if (Option.isSome(execution)) {
        const active = yield* execution.value.active
        if (active.size > 0) return idleQuietMs
      }
      const latestActivity = sessions
        .filter((s) => s.id !== exclude && !(s.title ?? "").startsWith("Memory maintenance"))
        .reduce((max, s) => {
          const updated = DateTime.toEpochMillis(s.time.updated)
          const idle = s.time.idle ? DateTime.toEpochMillis(s.time.idle) : 0
          return Math.max(max, updated, idle)
        }, 0)
      if (latestActivity === 0) return 0
      const elapsed = now - latestActivity
      return elapsed >= idleQuietMs ? 0 : idleQuietMs - elapsed
    })

    const buildTranscripts = Effect.fnUntraced(function* (
      recent: readonly { readonly id: SessionID; readonly title?: string; readonly location: { readonly directory: string } }[],
    ) {
      const sections = yield* Effect.forEach(recent, (session) =>
        ctx.session.context({ sessionID: session.id }).pipe(
          Effect.map((messages) => transcript(session.title ?? session.id, session.location.directory, messages)),
          Effect.orElseSucceed(() => ""),
        ),
      )
      return sections
        .filter((section) => section.length > 0)
        .reduce((all, section) => (all.length + section.length > TOTAL_LIMIT ? all : `${all}${section}\n\n`), "")
        .trim()
    })

    // Register inspection, prompt-state, manual trigger, and cleanup RPC regardless of whether `home_memory`
    // is enabled so Settings can always inspect/clear files and drive the interactive daily workflow.
    yield* ctx.rpc
      .register(HomeMemoryRpc, {
        status: () =>
          Effect.gen(function* () {
            const enabled = yield* flag.enabled("home_memory")
            const now = yield* Clock.currentTimeMillis
            const files = yield* Effect.promise(() => listWorkspaceFiles(directory))
            const totalBytes = files.reduce((sum, item) => sum + item.size, 0)
            const stored = decodeState(yield* ctx.storage.get(STATE)).pipe(Option.getOrUndefined)
            const since = stored?.lastRun ?? stored?.last ?? now - DAY
            const { recent, all } = enabled
              ? yield* collectRecent(since, stored?.session).pipe(Effect.orElseSucceed(() => ({ recent: [], all: [] })))
              : { recent: [], all: [] }
            const dayRecent =
              enabled && recent.length === 0 && since > now - DAY
                ? (yield* collectRecent(now - DAY, stored?.session).pipe(
                    Effect.orElseSucceed(() => ({ recent: [], all: [] })),
                  )).recent
                : recent
            const idleMinutes = yield* configuredIdleMinutes
            const idleQuietMs = idleMinutes * 60 * 1000
            const idleRemainingMs = enabled
              ? yield* computeIdleRemainingMs(now, all, stored?.session, idleQuietMs).pipe(
                  Effect.orElseSucceed(() => idleQuietMs),
                )
              : idleQuietMs
            const alreadyRanToday = stored?.lastRun !== undefined && now - stored.lastRun < DAY
            const alreadyPromptedToday = stored?.lastPrompted !== undefined && now - stored.lastPrompted < DAY
            const canRunManuallyToday = enabled
            const promptPending =
              enabled &&
              !alreadyRanToday &&
              !alreadyPromptedToday &&
              idleRemainingMs === 0 &&
              recent.length > 0
            return {
              enabled,
              directory,
              files,
              totalBytes,
              promptPending,
              recentConversations: dayRecent.length,
              canRunManuallyToday,
              idleMinutes,
              idleRemainingMs,
              ...(stored?.lastRun !== undefined ? { lastRunAt: stored.lastRun } : {}),
              ...(stored?.lastPrompted !== undefined ? { lastPromptedAt: stored.lastPrompted } : {}),
              ...(stored?.session !== undefined ? { lastSessionID: stored.session } : {}),
            }
          }),
        read: ({ path: relPath }) =>
          Effect.promise(async () => {
            const resolved = resolveInside(directory, relPath)
            if (!resolved) return { path: relPath, content: "" }
            const content = await Bun.file(resolved)
              .text()
              .catch(() => "")
            return { path: relPath, content }
          }),
        clear: () =>
          lock.withPermit(
            Effect.gen(function* () {
              const deleted = yield* Effect.promise(() => clearWorkspaceFiles(directory))
              yield* ctx.storage.remove(STATE).pipe(Effect.ignore)
              return { deleted }
            }),
          ),
        dismissPrompt: () =>
          lock.withPermit(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const stored = decodeState(yield* ctx.storage.get(STATE)).pipe(Option.getOrUndefined)
              yield* ctx.storage.set(STATE, {
                ...(stored ?? { last: now - DAY }),
                lastPrompted: now,
              })
              return { dismissedAt: now }
            }),
          ),
        runNow: () =>
          lock
            .withPermit(
              Effect.gen(function* () {
                const enabled = yield* flag.enabled("home_memory")
                if (!enabled) return { started: false, reason: "disabled" }
                const now = yield* Clock.currentTimeMillis
                const stored = decodeState(yield* ctx.storage.get(STATE)).pipe(Option.getOrUndefined)
                yield* ensureWorkspaceDirs()
                const since = stored?.lastRun ?? stored?.last ?? now - DAY
                const { recent } = yield* collectRecent(since, stored?.session)
                let transcripts = yield* buildTranscripts(recent)
                if (transcripts.length === 0 && since > now - DAY) {
                  const fallback = yield* collectRecent(now - DAY, stored?.session)
                  transcripts = yield* buildTranscripts(fallback.recent)
                }
                if (transcripts.length === 0) {
                  return { started: false, reason: "no_recent_conversations" }
                }
                const dayLabel = new Date(now).toISOString().slice(0, 10)
                const created = yield* ctx.session.create({
                  title: `Memory maintenance (${dayLabel})`,
                  location: { directory: AbsolutePath.make(global.home) },
                })
                yield* ctx.storage.set(STATE, {
                  session: created.id,
                  last: now,
                  lastRun: now,
                  lastPrompted: now,
                })
                yield* ctx.session.prompt({
                  sessionID: created.id,
                  text: interactiveMaintenance(directory, skills, transcripts),
                  delivery: "queue",
                })
                return { started: true, sessionID: created.id }
              }),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to run interactive home-memory review", { cause }).pipe(
                  Effect.as({ started: false, reason: "error" }),
                ),
              ),
            ),
      })
      .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to register home-memory RPC", { cause })))

    if (!(yield* flag.enabled("home_memory"))) return

    yield* ensureWorkspaceDirs()

    yield* ctx.reference.transform((editor) => {
      editor.add(
        "files",
        Reference.LocalSource.make({
          type: "local",
          path: AbsolutePath.make(directory),
          description: description(directory, skills),
        }),
      )
    })
  }),
})

function transcript(title: string, directory: string, messages: readonly SessionMessage.Info[]) {
  const lines = messages.flatMap((message) => {
    if (message.type === "user") return [`user: ${cut(message.text)}`]
    if (message.type !== "assistant") return []
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
    return text.length === 0 ? [] : [`assistant: ${cut(text)}`]
  })
  if (!lines.some((line) => line.startsWith("user: "))) return ""
  const body = lines.join("\n")
  return `<conversation title="${title.replaceAll('"', "'")}" directory="${directory.replaceAll('"', "'")}">\n${body.length > SESSION_LIMIT ? body.slice(-SESSION_LIMIT) : body}\n</conversation>`
}

function cut(text: string) {
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)} [cut]` : text
}

function resolveInside(root: string, relPath: string): string | undefined {
  const normalizedRoot = path.resolve(root)
  const resolved = path.resolve(normalizedRoot, relPath)
  if (resolved === normalizedRoot || !resolved.startsWith(`${normalizedRoot}${path.sep}`)) return undefined
  return resolved
}

async function listWorkspaceFiles(
  root: string,
): Promise<Array<{ path: string; size: number; modifiedAt: number }>> {
  const results: Array<{ path: string; size: number; modifiedAt: number }> = []
  const walk = async (dir: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      const stat = await fs.stat(full).catch(() => undefined)
      if (!stat) continue
      results.push({
        path: path.relative(root, full).split(path.sep).join("/"),
        size: stat.size,
        modifiedAt: stat.mtimeMs,
      })
    }
  }
  await walk(root)
  return results.sort((a, b) => a.path.localeCompare(b.path))
}

async function clearWorkspaceFiles(root: string): Promise<number> {
  const files = await listWorkspaceFiles(root)
  const entries = await fs.readdir(root).catch(() => [])
  await Promise.all(
    entries.map((entry) => fs.rm(path.join(root, entry), { recursive: true, force: true }).catch(() => {})),
  )
  return files.length
}
