/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { MouseButton } from "@opentui/core"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { EMPTY_SESSION_TAB_STATUS, SessionTabs, type SessionTabsController } from "../../src/component/session-tabs"
import { ThemeProvider } from "../../src/context/theme"
import { Keymap } from "../../src/context/keymap"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function renderTabs(orientation: "horizontal" | "vertical", controller: SessionTabsController) {
  return testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "on" } })}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <box width="100%" height="100%">
                    <SessionTabs controller={controller} orientation={orientation} animations={false} width={20} />
                  </box>
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 60, height: 15 },
  )
}

test("horizontal tab context menu offers Delete after Close and runs the delete override", async () => {
  const [active, setActive] = createSignal("second")
  const deleted: string[] = []
  const controller = {
    tabs: () => [
      { sessionID: "first", title: "First" },
      { sessionID: "second", title: "Second" },
    ],
    current: active,
    select: setActive,
    close() {},
    move() {},
    add() {},
    recentlyClosed: () => [],
    reopen() {},
    delete: (sessionID: string) => deleted.push(sessionID),
    status: () => EMPTY_SESSION_TAB_STATUS,
  } satisfies SessionTabsController
  const app = await renderTabs("horizontal", controller)

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("First") && frame.includes("Second"))
    const rows = app.captureCharFrame().split("\n")
    const row = rows.findIndex((line) => line.includes("First"))
    const column = rows[row]!.indexOf("First")

    await app.mockMouse.click(column, row, MouseButton.RIGHT)
    await app.waitForFrame((frame) => frame.includes("Rename") && frame.includes("Delete"))
    const menu = app.captureCharFrame().split("\n")
    const renameRow = menu.findIndex((line) => line.includes("Rename"))
    const closeRow = menu.findIndex((line) => line.includes("Close"))
    const deleteRow = menu.findIndex((line) => line.includes("Delete"))
    expect(deleteRow).toBe(closeRow + 1)
    expect(closeRow).toBeGreaterThan(renameRow)

    await app.mockMouse.click(column + 1, deleteRow)
    expect(deleted).toEqual(["first"])
    await app.waitForFrame((frame) => !frame.includes("Rename"))
    expect(active()).toBe("second")

    const stripRows = app.captureCharFrame().split("\n")
    const addCol = stripRows[row]!.indexOf("+")
    await app.mockMouse.click(addCol, row, MouseButton.RIGHT)
    await app.waitForFrame((frame) => frame.includes("Recently closed tabs"))
    expect(app.captureCharFrame()).not.toContain("Delete")
  } finally {
    app.renderer.destroy()
  }
})

test("vertical tab context menu offers Delete for real tabs and not for the promoted New session tab", async () => {
  const [active, setActive] = createSignal("second")
  const [newTab, setNewTab] = createSignal(false)
  const deleted: string[] = []
  const controller = {
    tabs: () => [
      { sessionID: "first", title: "First" },
      { sessionID: "second", title: "Second" },
    ],
    current: active,
    newTab,
    select: setActive,
    close() {},
    move() {},
    add() {},
    recentlyClosed: () => [],
    reopen() {},
    delete: (sessionID: string) => deleted.push(sessionID),
    status: () => EMPTY_SESSION_TAB_STATUS,
  } satisfies SessionTabsController
  const app = await renderTabs("vertical", controller)

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("First") && frame.includes("Second"))
    const rows = app.captureCharFrame().split("\n")
    const row = rows.findIndex((line) => line.includes("First"))
    const column = rows[row]!.indexOf("First")
    await app.mockMouse.click(column, row, MouseButton.RIGHT)
    await app.waitForFrame((frame) => frame.includes("Rename") && frame.includes("Delete"))
    const menu = app.captureCharFrame().split("\n")
    const deleteRow = menu.findIndex((line) => line.includes("Delete"))
    expect(deleteRow).toBeGreaterThan(menu.findIndex((line) => line.includes("Close")))
    await app.mockMouse.click(column + 1, deleteRow)
    expect(deleted).toEqual(["first"])
    await app.waitForFrame((frame) => !frame.includes("Rename"))

    setNewTab(true)
    await app.waitForFrame((frame) => frame.includes("New session"))
    const promotedRows = app.captureCharFrame().split("\n")
    const newRow = promotedRows.findIndex((line) => line.includes("New session"))
    await app.mockMouse.click(promotedRows[newRow]!.indexOf("New session") + 1, newRow, MouseButton.RIGHT)
    await app.waitForFrame((frame) => frame.includes("Recently closed tabs"))
    expect(app.captureCharFrame()).not.toContain("Delete")
  } finally {
    app.renderer.destroy()
  }
})
