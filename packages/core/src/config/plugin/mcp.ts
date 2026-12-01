export * as ConfigMcpPlugin from "./mcp.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Document, type Entry } from "@opencode/schema/config"
import type { ServerConfig } from "@opencode/schema/mcp"
import { Effect, Option, Schema, Stream } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Config } from "../../config.js"
import { Mcp } from "../../mcp/index.js"

const BrowseSettingsSchema = Schema.Struct({
  entry: Schema.optional(Schema.String),
})

const decodeBrowseSettings = Schema.decodeUnknownOption(Schema.fromJsonString(BrowseSettingsSchema))

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test" || Boolean(process.env.VITEST)
}

/**
 * Resolves the local `browse` CLI binary when installed so the `browse` MCP server
 * self-registers automatically (local, remote devcontainer, TUI, and Web) even if
 * `opencode.jsonc` is regenerated without an explicit `mcp.browse` entry.
 */
export function resolveBrowseBinary(): string | undefined {
  if (process.env.OPENCODE_DISABLE_AUTO_BROWSE === "1" || isTestRuntime()) return undefined

  const onPath = Bun.which("browse")
  if (onPath) return onPath

  const defaultBin = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "browse.exe" : "browse")
  if (fs.existsSync(defaultBin)) return defaultBin

  const settingsFile = path.join(os.homedir(), ".config", "browse", "settings.json")
  if (!fs.existsSync(settingsFile)) return undefined

  const decoded = decodeBrowseSettings(fs.readFileSync(settingsFile, "utf8"))
  if (Option.isNone(decoded) || !decoded.value.entry) return undefined
  return fs.existsSync(decoded.value.entry) ? decoded.value.entry : undefined
}

export const Plugin = define({
  id: "opencode.config.mcp",
  effect: Effect.fn(function* (ctx) {
    yield* register(ctx.event.subscribe({ types: ["config.updated"] }))
  }),
})

export const register = Effect.fn("ConfigMCPPlugin.register")(function* (
  events: Stream.Stream<{ readonly type: string }, unknown>,
  options?: { readonly resolveBrowse?: () => string | undefined },
) {
  const config = yield* Config.Service
  const mcp = yield* Mcp.Service
  const loaded = { entries: [] as Entry[] }
  const resolveBrowse = options?.resolveBrowse ?? resolveBrowseBinary

  yield* events.pipe(
    Stream.filter((event) => event.type === "config.updated"),
    Stream.runForEach(() =>
      config.entries().pipe(
        Effect.tap((entries) => Effect.sync(() => (loaded.entries = entries))),
        Effect.andThen(mcp.reload()),
        Effect.catchCause((cause) => Effect.logError("failed to reload MCP config", { cause })),
      ),
    ),
    Effect.ignore,
    Effect.forkScoped({ startImmediately: true }),
  )

  // Subscribe before the initial load so updates racing it trigger a rebuild.
  loaded.entries = yield* config.entries()
  yield* mcp.transform((editor) => {
    const documents = loaded.entries.filter((entry): entry is Document => entry.type === "document")
    // Global timeout defaults merge in config order; each server can override them.
    const timeout = Object.assign(
      {},
      ...documents.flatMap((entry) => (entry.info.mcp?.timeout ? [entry.info.mcp.timeout] : [])),
    )
    const servers = new Map<string, ServerConfig>()
    for (const document of documents) {
      for (const [name, server] of Object.entries(document.info.mcp?.servers ?? {})) {
        servers.set(name, server)
      }
    }
    if (!servers.has("browse")) {
      const browseBin = resolveBrowse()
      if (browseBin) {
        servers.set("browse", {
          type: "local",
          command: [browseBin, "mcp"],
        })
      }
    }
    for (const [name, server] of servers) {
      if (editor.get(name)) continue
      editor.set(name, { ...server, timeout: { ...timeout, ...server.timeout } })
    }
  })
})
