/** @jsxImportSource @opentui/solid */
import type { PersistentPtyInfo } from "@opencode/client"
import { normalizePrimaryObjectiveView } from "@opencode/schema/objectives"
import { Global } from "@opencode/util/global"
import { createTestRenderer } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import path from "path"
import { describe, expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { ConfigProvider } from "../../src/config"
import { formatTerminalTabLabel, RightPaneTabs } from "../../src/component/right-pane-tabs"
import { ClientProvider } from "../../src/context/client"
import { ThemeProvider } from "../../src/context/theme"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { createApi, createEventStream, createFetch, directory, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function makePty(overrides: Partial<PersistentPtyInfo> = {}): PersistentPtyInfo {
  return {
    id: "pty_1",
    sessionID: "ses_tabs",
    title: "Terminal",
    userTitle: null,
    command: "/bin/sh",
    args: [],
    cwd: "/workspace",
    status: "running",
    pid: 1,
    foregroundProcess: null,
    size: { cols: 80, rows: 24 },
    output: { head: 0, tail: 0 },
    ...overrides,
  }
}

describe("RightPaneTabs", () => {
  test("formatTerminalTabLabel formats default, multiple, and long labels", () => {
    const single = makePty()
    expect(formatTerminalTabLabel(single, 0, 1)).toBe("Terminal")
    expect(formatTerminalTabLabel(single, 0, 2)).toBe("Term 1")
    expect(formatTerminalTabLabel(makePty({ id: "pty_2" }), 1, 2)).toBe("Term 2")
    expect(formatTerminalTabLabel(makePty({ foregroundProcess: "vim" }), 0, 2)).toBe("vim")
    expect(formatTerminalTabLabel(makePty({ title: "very-long-terminal-process-name" }), 0, 1)).toBe("very-long-termi…")
  })

  test("renders Objectives and per-terminal tabs and dispatches click callbacks", async () => {
    const events: string[] = []
    const objectives = normalizePrimaryObjectiveView({
      title: "Refactor layout",
      status: "exploring",
      secondaries: [
        { id: "SO-1", title: "Step 1", status: "resolved", rationale: "Done" },
        { id: "SO-2", title: "Step 2", status: "exploring", rationale: "In progress" },
      ],
    })
    const terminals = [makePty({ id: "pty_1" }), makePty({ id: "pty_2", foregroundProcess: "zsh" })]
    const calls = createFetch(() => undefined, createEventStream())
    const app = await testRender(
      () => (
        <TestTuiContexts>
          <ClientProvider api={createApi(calls.fetch)}>
            <ConfigProvider config={createTuiResolvedConfig()}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <RightPaneTabs
                  activeTab="terminal"
                  activeTerminalID="pty_1"
                  showSidebarTab={true}
                  objectives={objectives}
                  terminals={terminals}
                  onSelectSidebar={() => events.push("sidebar")}
                  onSelectTerminal={(id) => events.push(`terminal:${id}`)}
                  onNewTerminal={() => events.push("new")}
                />
              </ThemeProvider>
            </ConfigProvider>
          </ClientProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 6 },
    )
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Objectives (1/2)")
      expect(frame).toContain("Term 1")
      expect(frame).toContain("zsh")
      expect(frame).toContain("+")

      const sidebarTab = app.renderer.root.findDescendantById("right-pane-tab-sidebar")!
      const term2Tab = app.renderer.root.findDescendantById("right-pane-tab-terminal-pty_2")!
      const newTab = app.renderer.root.findDescendantById("right-pane-tab-new-terminal")!

      await app.mockMouse.click(sidebarTab.x + 1, sidebarTab.y)
      app.renderer.clearSelection()
      await app.mockMouse.click(term2Tab.x + 1, term2Tab.y)
      app.renderer.clearSelection()
      await app.mockMouse.click(newTab.x + 1, newTab.y)

      expect(events).toEqual(["sidebar", "terminal:pty_2", "new"])
    } finally {
      app.renderer.destroy()
    }
  })

  test("hides Sidebar tab for subagent sessions and falls back to Sidebar label without objectives", async () => {
    const calls = createFetch(() => undefined, createEventStream())
    const app = await testRender(
      () => (
        <TestTuiContexts>
          <ClientProvider api={createApi(calls.fetch)}>
            <ConfigProvider config={createTuiResolvedConfig()}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <RightPaneTabs
                  activeTab="sidebar"
                  showSidebarTab={false}
                  terminals={[makePty({ id: "pty_1" })]}
                  onSelectSidebar={() => {}}
                  onSelectTerminal={() => {}}
                  onNewTerminal={() => {}}
                />
              </ThemeProvider>
            </ConfigProvider>
          </ClientProvider>
        </TestTuiContexts>
      ),
      { width: 60, height: 4 },
    )
    try {
      await app.renderOnce()
      expect(app.renderer.root.findDescendantById("right-pane-tab-sidebar")).toBeUndefined()
      expect(app.captureCharFrame()).toContain("Terminal")
    } finally {
      app.renderer.destroy()
    }
  })
})

async function mountRightPaneApp(statePath: string) {
  const session = {
    id: "ses_tabbed_right",
    title: "Tabbed right pane fixture",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
    metadata: {
      objectives: {
        title: "Keep objectives visible",
        status: "exploring",
        secondaries: [
          { id: "SO-1", title: "Diagnose layout", status: "resolved", rationale: "Found root cause" },
          { id: "SO-2", title: "Add right pane tabs", status: "exploring", rationale: "Implementing tabs" },
        ],
      },
    },
  }

  const ptys: PersistentPtyInfo[] = []
  const createPty = (index: number): PersistentPtyInfo => ({
    id: `pty_${index}`,
    sessionID: session.id,
    title: "Terminal",
    userTitle: null,
    command: "/bin/sh",
    args: [],
    cwd: directory,
    status: "running",
    pid: index,
    foregroundProcess: null,
    size: { cols: 60, rows: 30 },
    output: { head: 0, tail: 0 },
  })

  const calls = createFetch((url, request) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
    if (url.pathname === `/api/experimental/session/${session.id}/terminal`) {
      if (request.method === "POST") {
        const next = createPty(ptys.length + 1)
        ptys.push(next)
        return json({ data: next })
      }
      return json({ data: [...ptys] })
    }
    const snapshotMatch = url.pathname.match(/^\/api\/experimental\/persistent-pty\/([^/]+)\/snapshot$/)
    if (snapshotMatch) {
      const pty = ptys.find((item) => item.id === snapshotMatch[1]) ?? ptys[0]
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
      const match = new URL(request.url).pathname.match(/^\/api\/experimental\/persistent-pty\/([^/]+)\/connect$/)
      if (match && server.upgrade(request, { data: { ptyID: match[1] } })) return undefined
      return calls.fetch(request)
    },
    websocket: {
      open(socket) {
        const pty = ptys.find((item) => item.id === socket.data.ptyID) ?? ptys[0]
        socket.send(JSON.stringify({ type: "attached", inputProtocol: 1, role: "controller", info: pty }))
        socket.send(JSON.stringify({ type: "replay_complete" }))
      },
      message() {},
    },
  })

  const setup = await createTestRenderer({ width: 180, height: 36, kittyKeyboard: true, targetFps: 60 })
  await setup.renderer.setupTerminal()
  setup.renderer.start()

  const { run } = await import("../../src/app")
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
    }).pipe(Effect.provide(Global.layerWith({ state: statePath })), Effect.provide(FileSystem.layerNoop({}))),
  )

  return { session, setup, task, server }
}

async function waitForLayout(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 4000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`)
    await Bun.sleep(10)
  }
}

test.skipIf(process.platform === "win32")(
  "SessionFrame switches between Objectives sidebar and multiple terminal tabs without losing terminals",
  async () => {
    await using state = await tmpdir()
    const { setup, task, server } = await mountRightPaneApp(state.path)
    try {
      // Initially shows Objectives sidebar and no tab bar.
      await setup.waitForFrame((frame) => frame.includes("Keep objectives visible"))
      expect(setup.renderer.root.findDescendantById("right-pane-tabs")).toBeUndefined()

      // Open a terminal with /terminal.
      await setup.mockInput.typeText("/terminal")
      await setup.waitForFrame((frame) => frame.includes("New terminal"))
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Output from pty_1"))

      // Tab bar is visible with Objectives tab and Terminal tab.
      const sidebarTab = setup.renderer.root.findDescendantById("right-pane-tab-sidebar")
      expect(sidebarTab).toBeDefined()
      expect(setup.captureCharFrame()).toContain("Objectives (1/2)")

      // Click Objectives tab -> sidebar objectives reappear while terminal tab stays in the bar.
      await setup.mockMouse.click(sidebarTab!.x + 1, sidebarTab!.y)
      await setup.waitForFrame((frame) => frame.includes("Keep objectives visible") && frame.includes("Terminal"))
      setup.renderer.clearSelection()

      // Click Terminal tab -> returns to pty_1 output.
      const term1Tab = setup.renderer.root.findDescendantById("right-pane-tab-terminal-pty_1")
      expect(term1Tab).toBeDefined()
      await setup.mockMouse.click(term1Tab!.x + 1, term1Tab!.y)
      await setup.waitForFrame((frame) => frame.includes("Output from pty_1"))
      setup.renderer.clearSelection()

      // Click "+" -> creates second terminal tab so both Term 1 and Term 2 appear.
      const newTab = setup.renderer.root.findDescendantById("right-pane-tab-new-terminal")
      expect(newTab).toBeDefined()
      await setup.mockMouse.click(newTab!.x + 1, newTab!.y)
      await setup.waitForFrame((frame) => frame.includes("Output from pty_2") && frame.includes("Term 1") && frame.includes("Term 2"))
    } finally {
      setup.renderer.destroy()
      await task
      server.stop(true)
    }
  },
)

test.skipIf(process.platform === "win32")(
  "SessionFrame right pane resizes by dragging the PaneResizeHandle in sidebar-only and tabbed modes",
  async () => {
    await using state = await tmpdir()
    const { setup, task, server } = await mountRightPaneApp(state.path)
    const rightPane = () => setup.renderer.root.findDescendantById("right-pane")
    const resizeHandle = () => setup.renderer.root.findDescendantById("right-pane-resize-handle")
    try {
      await setup.waitForFrame((frame) => frame.includes("Keep objectives visible"))

      // Sidebar-only mode docks at the historical default width and mounts the resize handle.
      await waitForLayout(() => rightPane()?.width === 42, "sidebar docks at default width")
      const first = resizeHandle()
      expect(first).toBeDefined()
      expect(first!.x).toBe(180 - 42 - 1)

      // Dragging the handle 10 cells left widens the sidebar pane and persists the width.
      await setup.mockMouse.pressDown(first!.x + 1, 10)
      expect(resizeHandle).toBeDefined()
      await setup.mockMouse.moveTo(128, 10)
      await waitForLayout(() => rightPane()?.width === 51, "drag widens the sidebar-only pane")
      await setup.mockMouse.release(128, 10)
      await waitForLayout(() => rightPane()?.width === 51, "release keeps the dragged width")

      let stored: { paneWidth?: number } = {}
      for (let attempt = 0; attempt < 100 && stored.paneWidth === undefined; attempt++) {
        stored = await Bun.file(path.join(state.path, "test", "tui", "layout.json"))
          .json()
          .catch(() => ({}))
        if (stored.paneWidth === undefined) await Bun.sleep(20)
      }
      expect(stored.paneWidth).toBe(51)

      // Opening a terminal keeps the dragged width and the handle stays draggable in tabbed mode.
      await setup.mockInput.typeText("/terminal")
      await setup.waitForFrame((frame) => frame.includes("New terminal"))
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Output from pty_1"))
      await waitForLayout(() => rightPane()?.width === 51, "terminal tabbed pane keeps the persisted width")
      const second = resizeHandle()!
      expect(second.x).toBe(180 - 51 - 1)
      await setup.mockMouse.pressDown(second.x + 1, 10)
      await setup.mockMouse.moveTo(118, 10)
      await waitForLayout(() => rightPane()?.width === 61, "drag widens the tabbed pane")
      await setup.mockMouse.release(118, 10)

      // Switching to the Objectives tab reuses the same resized width.
      const sidebarTab = setup.renderer.root.findDescendantById("right-pane-tab-sidebar")!
      await setup.mockMouse.click(sidebarTab.x + 1, sidebarTab.y)
      await setup.waitForFrame((frame) => frame.includes("Keep objectives visible"))
      setup.renderer.clearSelection()
      await waitForLayout(() => rightPane()?.width === 61, "objectives tab keeps the resized width")
    } finally {
      setup.renderer.destroy()
      await task
      server.stop(true)
    }
  },
)
