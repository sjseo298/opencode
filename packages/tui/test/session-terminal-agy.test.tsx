import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import type { PersistentPtyInfo } from "@opencode/client"
import { AGY_TERMINAL_COMMAND, AGY_TERMINAL_TITLE } from "@opencode/schema/persistent-pty"
import { Global } from "@opencode/util/global"
import path from "node:path"
import { Effect, FileSystem } from "effect"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

function makePty(overrides: Partial<PersistentPtyInfo>): PersistentPtyInfo {
  return {
    id: "pty_1",
    sessionID: "ses_agy",
    title: "Terminal",
    userTitle: null,
    command: "/bin/sh",
    args: [],
    cwd: directory,
    status: "running",
    pid: 1,
    foregroundProcess: null,
    size: { cols: 60, rows: 30 },
    output: { head: 0, tail: 0 },
    ...overrides,
  }
}

// The agy input must arrive as one persistent-pty input frame: byte 0 is the input type,
// then u16 cols/rows, then the raw payload (persistentPtyFrame in @opencode/client/solid).
function isInputFrame(frame: Uint8Array, payload: Uint8Array) {
  return frame[0] === 1 && Buffer.from(frame.subarray(5)).equals(Buffer.from(payload))
}

test.skipIf(process.platform === "win32")(
  "/terminalAgy creates an Antigravity terminal and submits the agy command once the pane is ready",
  async () => {
    await using state = await tmpdir()
    const setup = await createTestRenderer({ width: 180, height: 36, kittyKeyboard: true, targetFps: 60 })
    await setup.renderer.setupTerminal()
    setup.renderer.start()
    const session = {
      id: "ses_agy",
      title: "Agy terminal fixture",
      projectID: "project",
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const message = { id: "message-0", type: "user", text: "Agy fixture message", time: { created: 0 } }
    // Pre-seeded so the command must create a fresh terminal instead of reusing the selected one.
    const ptys: PersistentPtyInfo[] = [makePty({ id: "pty_existing", title: "Terminal" })]
    const creates: { title: string }[] = []
    const inputs = new Map<string, Uint8Array[]>()
    const calls = createFetch(async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [message], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/experimental/session/${session.id}/terminal`) {
        if (request.method === "POST") {
          const body = (await request.json()) as { title: string }
          creates.push(body)
          const next = makePty({ id: `pty_new_${ptys.length}`, title: body.title, pid: ptys.length })
          ptys.push(next)
          return json({ data: next })
        }
        return json({ data: [...ptys] })
      }
      const snapshotMatch = url.pathname.match(/^\/api\/experimental\/persistent-pty\/([^/]+)\/snapshot$/)
      if (snapshotMatch) {
        const pty = ptys.find((item) => item.id === snapshotMatch[1]) ?? ptys[0]!
        const text = `Output from ${pty.id}`
        return json({
          data: { info: pty, text, checkpoint: Buffer.from(text).toString("base64"), cursor: { x: text.length, y: 0 } },
        })
      }
      if (url.pathname.endsWith("/connect-token")) return json({ data: { ticket: "fixture" } })
      return undefined
    }, createEventStream())
    const server = Bun.serve<{ ptyID: string }>({
      port: 0,
      idleTimeout: 0,
      fetch(request, server) {
        const match = new URL(request.url).pathname.match(
          /^\/api\/experimental\/persistent-pty\/([^/]+)\/connect$/,
        )
        if (match && server.upgrade(request, { data: { ptyID: match[1] } })) return undefined
        return calls.fetch(request)
      },
      websocket: {
        open(socket) {
          const pty = ptys.find((item) => item.id === socket.data.ptyID)
          if (!pty) return
          socket.send(JSON.stringify({ type: "attached", inputProtocol: 1, role: "controller", info: pty }))
          socket.send(JSON.stringify({ type: "replay_complete" }))
        },
        message(socket, data) {
          if (typeof data === "string") return
          const frames = inputs.get(socket.data.ptyID) ?? []
          frames.push(new Uint8Array(data))
          inputs.set(socket.data.ptyID, frames)
        },
      },
    })
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: {
          get: async () => ({ animations: false, tabs: { mode: "off" } }),
          update: async () => ({}),
        },
        packages: { prepare: async () => ({ directory: "" }) },
        args: { sessionID: session.id },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )
    try {
      await setup.waitForFrame((frame) => frame.includes("Agy fixture message"))
      await setup.mockInput.typeText("/terminalAgy")
      // The dropdown description proves the command is registered and selected.
      await setup.waitForFrame((frame) => frame.includes("Antigravity terminal"))
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Output from pty_new_1"))
      // The tab label renders the create title, so the new terminal is visible in the pane.
      expect(setup.captureCharFrame()).toContain(AGY_TERMINAL_TITLE)
      const payload = Buffer.from(`${AGY_TERMINAL_COMMAND}\r`)
      await setup.waitFor(() => (inputs.get("pty_new_1") ?? []).some((frame) => isInputFrame(frame, payload)))
      expect(creates).toHaveLength(1)
      expect(creates[0]?.title).toBe(AGY_TERMINAL_TITLE)
      expect(inputs.get("pty_new_1")?.some((frame) => isInputFrame(frame, payload))).toBe(true)
      expect(inputs.get("pty_existing")).toBeUndefined()
    } finally {
      setup.renderer.destroy()
      await task
      await server.stop()
    }
  },
)

test("session-frame registers the terminalAgy slash command from the shared agy contract", async () => {
  const source = await Bun.file(path.join(import.meta.dir, "../src/component/session-frame.tsx")).text()
  expect(source).toContain('id: "terminal.agy"')
  expect(source).toContain('slash: { name: "terminalAgy" }')
  expect(source).toContain('from "@opencode/schema/persistent-pty"')
  expect(source).toContain("AGY_TERMINAL_TITLE")
  expect(source).toContain("AGY_TERMINAL_COMMAND")
  expect(AGY_TERMINAL_TITLE).toBe("Antigravity")
  expect(AGY_TERMINAL_COMMAND).toBe("agy --dangerously-skip-permissions")
})
