/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { DialogPrune } from "../../../src/component/dialog-prune"
import { ConfigProvider } from "../../../src/config"
import { ArgsProvider } from "../../../src/context/args"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { LocalProvider } from "../../../src/context/local"
import { LocationProvider } from "../../../src/context/location"
import { PermissionProvider } from "../../../src/context/permission"
import { RouteProvider } from "../../../src/context/route"
import { TuiAppProvider } from "../../../src/context/runtime"
import { SessionTabsProvider } from "../../../src/context/session-tabs"
import { StorageProvider } from "../../../src/context/storage"
import { ThemeProvider } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { createApi, createEventStream, createFetch, directory, json, type FetchHandler } from "../../fixture/tui-client"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

async function renderPrune(handler?: FetchHandler) {
  const events = createEventStream()
  const calls = createFetch(async (url, request) => {
    const handled = await handler?.(url, request)
    if (handled) return handled
    if (url.pathname === "/api/experimental/prune") return json({ pruned: [], totalPruned: 0, dryRun: true })
    return undefined
  }, events)
  const temporary = await tmpdir()

  let dialogs!: ReturnType<typeof useDialog>
  function Opener() {
    dialogs = useDialog()
    onMount(() => dialogs.replace(() => <DialogPrune />))
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path, home: temporary.path }}>
        <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
          <StorageProvider>
            <ArgsProvider>
              <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "off" }, animations: false })}>
                <Keymap.Provider>
                  <ToastProvider>
                    <RouteProvider initialRoute={{ type: "home" }}>
                      <ClientProvider api={createApi(calls.fetch)}>
                        <PermissionProvider>
                          <DataProvider directory={directory}>
                            <LocationProvider>
                              <SessionTabsProvider>
                                <ThemeProvider mode="dark" source={emptyThemeSource}>
                                  <LocalProvider>
                                    <DialogProvider>
                                      <Opener />
                                    </DialogProvider>
                                  </LocalProvider>
                                </ThemeProvider>
                              </SessionTabsProvider>
                            </LocationProvider>
                          </DataProvider>
                        </PermissionProvider>
                      </ClientProvider>
                    </RouteProvider>
                  </ToastProvider>
                </Keymap.Provider>
              </ConfigProvider>
            </ArgsProvider>
          </StorageProvider>
        </TuiAppProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true },
  )
  app.renderer.start()
  return {
    app,
    get dialogs() {
      return dialogs
    },
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
      await temporary[Symbol.asyncDispose]()
    },
  }
}

test("prune dialog walks age, filters, preview and confirmation", async () => {
  const requests = [] as Array<Record<string, unknown>>
  await using setup = await renderPrune(async (url, request) => {
    if (url.pathname !== "/api/experimental/prune") return undefined
    const body = (await request.json()) as Record<string, unknown>
    requests.push(body)
    if (body.dryRun === false) return json({ pruned: [], totalPruned: 0, dryRun: false })
    return json({
      pruned: [
        {
          id: "ses_old",
          title: "Old session",
          projectID: "proj_test",
          createdAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
          updatedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
          archived: false,
        },
      ],
      totalPruned: 1,
      dryRun: true,
    })
  })

  // Active rows render their title bold; wait for the marker to move instead of racing the next frame.
  const marked = (text: string) =>
    !!setup.app
      .captureSpans()
      .lines.find((line) => line.spans.some((span) => span.text.includes(text)))
      ?.spans.some((span) => (span.attributes ?? 0) !== 0)

  // Age step: pick the 30-day preset.
  await setup.app.waitForFrame((frame) => frame.includes("Prune sessions") && frame.includes("Older than 7 days"))
  setup.app.mockInput.pressArrow("down")
  await setup.app.waitFor(() => marked("Older than 14 days"))
  setup.app.mockInput.pressArrow("down")
  await setup.app.waitFor(() => marked("Older than 30 days"))
  setup.app.mockInput.pressEnter()

  // Filters step: select the last row (Preview matching sessions) with the end key.
  await setup.app.waitForFrame((frame) => frame.includes("filters") && frame.includes("Preview matching sessions"))
  setup.app.mockInput.pressKey("end")
  await setup.app.waitFor(() => marked("Preview matching sessions"))
  setup.app.mockInput.pressEnter()

  // Preview step: wait for the dry-run result; the delete row is last, so reach it with the end key.
  await setup.app.waitForFrame((frame) => frame.includes("Old session") && frame.includes("Delete 1 session?"))
  expect(requests.at(-1)).toMatchObject({ olderThanDays: 30, dryRun: true, project: "proj_test" })
  setup.app.mockInput.pressArrow("down")
  await setup.app.renderOnce()
  setup.app.mockInput.pressEnter()

  // Confirmation step: pressing y runs the real prune and closes the dialog.
  await setup.app.waitForFrame((frame) => frame.includes("permanently removes"))
  setup.app.mockInput.pressKey("y")
  await setup.app.waitFor(() => requests.some((request) => request.dryRun === false))
  await setup.app.waitFor(() => setup.dialogs.stack.length === 0)
  expect(requests.filter((request) => request.dryRun === false)).toHaveLength(1)
})
