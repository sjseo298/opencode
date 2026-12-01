import { describe, expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { ConfigMcpPlugin } from "@opencode/core/config/plugin/mcp"
import { Mcp } from "@opencode/core/mcp/index"
import { Document, Info } from "@opencode/schema/config"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { LocalConfig, type ServerConfig } from "@opencode/schema/mcp"
import { Effect, Layer, Queue, Stream, type Types } from "effect"

function makeDocument(servers: Record<string, ServerConfig>) {
  return new Document({
    type: "document",
    info: new Info({
      mcp: new ConfigMCP.Info({ servers }),
    }),
  })
}

type MutableServerConfig = Types.DeepMutable<ServerConfig>

function makeEditor(registered: Map<Mcp.ServerName, MutableServerConfig>): Mcp.Editor {
  return {
    list: () => [...registered.entries()],
    get: (name) => registered.get(Mcp.ServerName.make(name)),
    set: (name, server) => {
      registered.set(Mcp.ServerName.make(name), structuredClone(server) as MutableServerConfig)
    },
    update: (name, fn) => {
      const current = registered.get(Mcp.ServerName.make(name))
      if (current) fn(current)
    },
    remove: (name) => {
      registered.delete(Mcp.ServerName.make(name))
    },
  }
}

describe("ConfigMcpPlugin auto-browse registration", () => {
  test("auto-registers browse MCP when binary exists and config omits it, and regenerates after config.updated", async () => {
    let entries = [makeDocument({})]
    const registered = new Map<Mcp.ServerName, MutableServerConfig>()
    const transforms: Array<(editor: Mcp.Editor) => void> = []

    const applyTransforms = () => {
      registered.clear()
      const editor = makeEditor(registered)
      for (const fn of transforms) fn(editor)
    }

    const program = Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<{ readonly type: string }>()
        yield* ConfigMcpPlugin.register(Stream.fromQueue(events), {
          resolveBrowse: () => "/home/vscode/.local/bin/browse",
        })

        expect(registered.get(Mcp.ServerName.make("browse"))).toMatchObject({
          type: "local",
          command: ["/home/vscode/.local/bin/browse", "mcp"],
        })

        // Simulate opencode.jsonc being overwritten with another MCP and without browse
        entries = [
          makeDocument({
            other: new LocalConfig({ type: "local", command: ["echo", "hi"] }),
          }),
        ]
        yield* Queue.offer(events, { type: "config.updated" })
        yield* Effect.yieldNow
        yield* Effect.sleep("20 millis")

        expect(registered.get(Mcp.ServerName.make("other"))).toMatchObject({
          type: "local",
          command: ["echo", "hi"],
        })
        expect(registered.get(Mcp.ServerName.make("browse"))).toMatchObject({
          type: "local",
          command: ["/home/vscode/.local/bin/browse", "mcp"],
        })
      }),
    )

    const layer = Layer.mergeAll(
      Layer.mock(Config.Service, {
        entries: () => Effect.sync(() => entries),
      }),
      Layer.mock(Mcp.Service, {
        transform: (fn) =>
          Effect.sync(() => {
            transforms.push((editor) => fn(editor))
            applyTransforms()
            return { dispose: Effect.void }
          }),
        reload: () => Effect.sync(() => applyTransforms()),
      }),
    )

    await Effect.runPromise(program.pipe(Effect.provide(layer)))
  })

  test("preserves explicit browse config (including disabled: true) when present in config", async () => {
    const entries = [
      makeDocument({
        browse: new LocalConfig({ type: "local", command: ["/custom/browse", "mcp"], disabled: true }),
      }),
    ]
    const registered = new Map<Mcp.ServerName, MutableServerConfig>()

    const program = Effect.scoped(
      Effect.gen(function* () {
        yield* ConfigMcpPlugin.register(Stream.empty, {
          resolveBrowse: () => "/home/vscode/.local/bin/browse",
        })

        expect(registered.get(Mcp.ServerName.make("browse"))).toMatchObject({
          type: "local",
          command: ["/custom/browse", "mcp"],
          disabled: true,
        })
      }),
    )

    const layer = Layer.mergeAll(
      Layer.mock(Config.Service, {
        entries: () => Effect.sync(() => entries),
      }),
      Layer.mock(Mcp.Service, {
        transform: (fn) =>
          Effect.sync(() => {
            fn(makeEditor(registered))
            return { dispose: Effect.void }
          }),
        reload: () => Effect.void,
      }),
    )

    await Effect.runPromise(program.pipe(Effect.provide(layer)))
  })
})
