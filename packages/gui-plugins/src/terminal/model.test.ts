import { describe, expect, jest, test } from "bun:test"
import { createStore, produce } from "solid-js/store"
import { ClientError, type PersistentPtyInfo } from "@opencode/client"
import type { Layout, ServerRef, SessionRef, Storage, ToastOptions } from "@opencode/plugin/gui"
import { PtyFeatureUnsupportedError, PtyNotFoundError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { AGY_TERMINAL_COMMAND, AGY_TERMINAL_TITLE } from "@opencode/schema/persistent-pty"
import { TERMINAL_REQUEST_TIMEOUT_MS } from "./machine"
import { AGY_TERMINAL_OPTIONS, createTerminalModel } from "./model"
import en from "./i18n/en"
import es from "./i18n/es"

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

// Settles pending promise callbacks while fake timers hold `flush`.
const ticks = async () => {
  for (const _ of Array.from({ length: 20 })) await Promise.resolve()
}

const info = (id: string, title: string, sessionID = "ses_1"): PersistentPtyInfo => ({
  id,
  title,
  userTitle: null,
  command: "/bin/zsh",
  args: [],
  cwd: "/repo",
  status: "running",
  pid: 1,
  sessionID,
  foregroundProcess: null,
  size: { cols: 80, rows: 24 },
  output: { head: 0, tail: 0 },
})

// A server with persistent terminals: its own terminal list per session, and an event stream the test drives.
function fakeServer(options: { capabilities?: { persistentPty?: boolean } } = {}) {
  const terminals = new Map<string, PersistentPtyInfo[]>()
  const handlers = new Map<string, ((event: { data: EventData }) => void)[]>()

  const calls: FakeCalls = {
    list: 0,
    create: [],
    remove: [],
    update: [],
  }

  const state: FakeState = { capabilities: options.capabilities, directory: "/repo", created: 0 }

  const server = {
    id: "http://server",
    data: {
      on: (type: string, handler: (event: { data: EventData }) => void) => {
        handlers.set(type, [...(handlers.get(type) ?? []), handler])

        return () =>
          handlers.set(
            type,
            (handlers.get(type) ?? []).filter((item) => item !== handler),
          )
      },
      session: { get: (id: string) => ({ id, location: { directory: state.directory } }) },
    },
    client: {
      server: {
        // Answers with the support the server had when asked, however late the answer arrives.
        info: async () => {
          const capabilities = state.capabilities
          await state.info

          return { capabilities }
        },
      },
      experimental: {
        persistentPty: {
          // Answers with the terminals the server had when asked, or with the error it has when it answers.
          list: async (input: { sessionID: string }) => {
            calls.list += 1
            const listed = [...(terminals.get(input.sessionID) ?? [])]
            await state.list

            if (state.listError) throw state.listError

            return listed
          },
          create: async (input: { sessionID: string; title: string; cwd?: string }) => {
            calls.create.push(input)
            await state.create

            if (state.createError) throw state.createError

            state.created += 1
            const created = info(`pty_new${state.created}`, input.title, input.sessionID)
            terminals.set(input.sessionID, [...(terminals.get(input.sessionID) ?? []), created])

            return created
          },
          remove: async (input: { ptyID: string }) => {
            calls.remove.push(input.ptyID)

            if (state.removeError) throw state.removeError
            terminals.forEach((list, sessionID) =>
              terminals.set(
                sessionID,
                list.filter((item) => item.id !== input.ptyID),
              ),
            )
          },
          update: async (input: { ptyID: string; title?: string | null }) => {
            calls.update.push(input)
            await state.update

            if (state.updateError) throw state.updateError

            const updated = [...terminals.values()].flat().find((item) => item.id === input.ptyID)!
            const next = { ...updated, title: input.title ?? "zsh", userTitle: input.title ?? null }
            terminals.set(
              next.sessionID,
              terminals.get(next.sessionID)!.map((item) => (item.id === next.id ? next : item)),
            )

            return next
          },
        },
      },
    },
  }

  return {
    // SAFETY: the model reads only `id`, `data` (on, session.get) and the client calls stubbed here.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- see SAFETY above
    ref: server as unknown as ServerRef,
    terminals,
    calls,
    state,
    emit(type: string, sessionID = "ses_1", terminal?: PersistentPtyInfo) {
      handlers.get(type)?.forEach((handler) => handler({ data: { sessionID, terminal } }))
    },
  }
}

type FakeCalls = { list: number; create: unknown[]; remove: string[]; update: unknown[] }

type FakeState = {
  capabilities?: { persistentPty?: boolean }
  directory: string
  created: number
  createError?: Error
  removeError?: Error
  create?: Promise<void>
  listError?: Error
  updateError?: Error
  update?: Promise<void>
  list?: Promise<void>
  info?: Promise<void>
}

type EventData = { sessionID: string; terminal?: PersistentPtyInfo }

function setup(server: ReturnType<typeof fakeServer>) {
  const stored = new Map<string, string[]>()
  const opened: { key: string; session: string; tab?: string }[] = []
  const toasts: ToastOptions[] = []
  const removed: { key: string; options: Parameters<Storage["remove"]>[1] }[] = []

  const storage = {
    memory<T extends object>(_key: string, options: { initial: T }) {
      const [value, set] = createStore(options.initial)

      return [value, (mutate: (draft: T) => void) => set(produce(mutate))] as const
    },
    store<T extends object>(_key: string, options: { initial: T }) {
      const [value, set] = createStore({ value: options.initial })

      return {
        get value() {
          return value.value
        },
        ready: () => true,
        set: (next: T) => set("value", next),
        update: () => undefined,
      }
    },
    remove: (key: string, options: Parameters<Storage["remove"]>[1]) => void removed.push({ key, options }),
  }

  const layout: Pick<Layout, "open" | "stored"> = {
    stored: (session) => stored.get(session.key) ?? [],
    open(key, session, options) {
      opened.push({ key, session: session.key, tab: options?.tab })
      stored.set(session.key, [...(stored.get(session.key) ?? []), key.slice("terminal:".length)])
    },
  }

  const model = createTerminalModel({
    // SAFETY: the model opens only `memory`, `store` and `remove`, which these stand-ins implement.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- see SAFETY above
    storage: storage as unknown as Storage,
    layout,
    toast: { show: (options) => (toasts.push(options), { dismiss: () => undefined }) },
    t: (key) => key,
    tab: (id) => `terminal:${id}`,
  })

  const session: SessionRef = {
    key: `${server.ref.id}\nses_1`,
    id: "ses_1",
    tab: "tab_1",
    server: server.ref,
    pending: false,
    location: { directory: "/repo" },
  }

  return { model, session, stored, opened, toasts, removed }
}

describe("terminal model", () => {
  test("is ready only once the server answers the session's first list", async () => {
    const server = fakeServer()
    const list = Promise.withResolvers<void>()
    server.state.list = list.promise
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)

    const terminal = model.load(session)
    await flush()

    // An empty list before the first answer would let the transient strip drop restored terminal tabs.
    expect(terminal.view()).toEqual({ type: "loading" })
    expect(terminal.all()).toEqual([])
    expect(terminal.tabs(["pty_restored"])).toEqual(["pty_restored"])

    list.resolve()
    await flush()

    expect(terminal.view().type).toBe("ready")
    expect(terminal.tabs(["pty_restored"])).toEqual(["pty_1"])
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
  })

  test("mirrors the server's list on terminal events and reconnects", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_2", "Terminal 2")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()

    server.terminals.set("ses_1", [info("pty_2", "Terminal 2")])
    server.emit("persistent-pty.removed")
    await flush()

    // The panel lists only terminals the model knows, so the removed terminal's tab leaves the strip.
    expect(terminal.get("pty_1")).toBeUndefined()
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_2"])

    // Terminals that changed while the event stream was down show up after it reconnects.
    server.terminals.set("ses_1", [info("pty_2", "Terminal 2"), info("pty_3", "Terminal 3")])
    server.emit("server.connected")
    await flush()

    expect(terminal.all().map((item) => item.id)).toEqual(["pty_2", "pty_3"])

    // Another session's events leave this one alone.
    const calls = server.calls.list
    server.emit("persistent-pty.added", "ses_other")
    await flush()

    expect(server.calls.list).toBe(calls)
  })

  test("adds terminals another client created to the end of the strip without selecting them", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session, stored, opened } = setup(server)
    stored.set(session.key, ["pty_1"])
    const terminal = model.load(session)
    await flush()

    expect(opened).toEqual([])

    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_tui", "Terminal")])
    server.emit("persistent-pty.added")
    await flush()

    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1", "pty_tui"])
    expect(opened).toEqual([{ key: "terminal:pty_tui", session: session.key, tab: "append" }])
  })

  test("hides terminals on servers without persistent terminal support until a reconnect reports it", async () => {
    const server = fakeServer({ capabilities: { persistentPty: false } })
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)

    const terminal = model.load(session)
    await flush()

    expect(model.available(server.ref)).toBe(false)
    expect(server.calls.list).toBe(0)
    expect(terminal.view()).toEqual({ type: "unsupported" })

    // Servers that predate the capability omit it and still offer terminals.
    server.state.capabilities = undefined
    server.emit("server.connected")
    await flush()

    expect(model.available(server.ref)).toBe(true)
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
  })

  test("treats a server whose terminal daemon is unavailable like one without terminal support", async () => {
    const server = fakeServer()
    server.state.listError = new ServiceUnavailableError({
      message: "opencode-pty is not available",
      service: "opencode-pty",
    })
    const { model, session } = setup(server)

    const terminal = model.load(session)
    await flush()

    expect(model.available(server.ref)).toBe(false)
    expect(terminal.view()).toEqual({ type: "unsupported" })
    expect(terminal.all()).toEqual([])

    server.state.listError = undefined
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    server.emit("server.connected")
    await flush()

    expect(model.available(server.ref)).toBe(true)
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
  })

  test("shows a list that fails with an error other than 503 as failed until the user retries", async () => {
    const server = fakeServer()
    server.state.listError = new Error("boom")
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)

    const terminal = model.load(session)
    await flush()

    // It used to stay loading, with the restored tabs hidden, until a terminal event or a reconnect.
    expect(terminal.view()).toEqual({ type: "failed", error: "boom" })
    expect(terminal.tabs(["pty_restored"])).toEqual(["pty_restored"])
    expect(model.available(server.ref)).toBe(true)

    // Reading the session again doesn't retry by itself.
    const calls = server.calls.list
    model.load(session)
    await flush()

    expect(server.calls.list).toBe(calls)

    server.state.listError = undefined
    terminal.retry()
    await flush()

    expect(terminal.view().type).toBe("ready")
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
  })

  test("a late 503 from an older list leaves the newer list and the server's support alone", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()

    const slow = Promise.withResolvers<void>()
    server.state.list = slow.promise
    server.emit("persistent-pty.added")
    server.state.list = undefined
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_2", "Terminal 2")])
    server.emit("persistent-pty.added")
    await flush()

    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1", "pty_2"])

    server.state.listError = new ServiceUnavailableError({
      message: "opencode-pty is not available",
      service: "opencode-pty",
    })
    slow.resolve()
    await flush()

    expect(model.available(server.ref)).toBe(true)
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1", "pty_2"])
  })

  test("a late support answer from before a reconnect leaves the newer answer alone", async () => {
    const server = fakeServer({ capabilities: { persistentPty: false } })
    const slow = Promise.withResolvers<void>()
    server.state.info = slow.promise
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)
    const terminal = model.load(session)

    server.state.info = undefined
    server.state.capabilities = undefined
    server.emit("server.connected")
    await flush()

    expect(model.available(server.ref)).toBe(true)
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])

    slow.resolve()
    await flush()

    expect(model.available(server.ref)).toBe(true)
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
  })

  test("creates the next unused default title in the session's current directory and selects it", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_3", "Terminal 3"), info("pty_x", "vim")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()
    server.state.directory = "/repo/worktree"

    const id = await terminal.new()

    expect(server.calls.create).toEqual([
      { sessionID: "ses_1", args: [], cwd: "/repo/worktree", title: "Terminal 2", env: {} },
    ])
    expect(id).toBe("pty_new1")
    expect(terminal.active()).toBe("pty_new1")
    expect(terminal.get("pty_new1")?.title).toBe("Terminal 2")
  })

  test("tells the user to update a server too old for persistent terminals", async () => {
    const server = fakeServer()
    server.state.createError = new ClientError("UnexpectedStatus", { cause: { status: 404 }, detail: "404" })
    const { model, session, toasts } = setup(server)
    const terminal = model.load(session)
    await flush()

    expect(await terminal.new()).toBeUndefined()
    expect(toasts).toEqual([{ variant: "error", title: "create.unsupported" }])
  })

  test("closes a terminal on the server and drops it once the server no longer lists it", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_2", "Terminal 2")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()
    terminal.select("pty_1")

    terminal.close("pty_1")
    await flush()

    expect(server.calls.remove).toEqual(["pty_1"])
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_2"])
    expect(terminal.active()).toBe("pty_2")
  })

  test("labels follow another client's rename from the updated event", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_2", "Terminal 2")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()
    const calls = server.calls.list

    server.emit("persistent-pty.updated", "ses_1", { ...info("pty_2", "build"), userTitle: "build" })
    await flush()

    // The event carries the terminal, so the label changes without listing again.
    expect(terminal.get("pty_2")).toMatchObject({ title: "build", userTitle: "build" })
    expect(terminal.get("pty_1")?.title).toBe("Terminal 1")
    expect(server.calls.list).toBe(calls)

    // A terminal the list hasn't seen yet arrives with a refresh.
    server.terminals.set("ses_1", [...server.terminals.get("ses_1")!, info("pty_3", "Terminal 3")])
    server.emit("persistent-pty.updated", "ses_1", info("pty_3", "Terminal 3"))
    await flush()

    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1", "pty_2", "pty_3"])
  })

  test("renames a terminal on the server and shows the new title right away", async () => {
    const server = fakeServer()
    const update = Promise.withResolvers<void>()
    server.state.update = update.promise
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()

    terminal.rename("pty_1", "build")

    expect(terminal.get("pty_1")?.title).toBe("build")

    update.resolve()
    await flush()

    expect(server.calls.update).toEqual([{ ptyID: "pty_1", title: "build" }])
    expect(terminal.get("pty_1")).toMatchObject({ title: "build", userTitle: "build" })
  })

  test("sends nothing for the current title or for clearing a terminal never renamed", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()

    terminal.rename("pty_1", "Terminal 1")
    terminal.rename("pty_1", null)
    await flush()

    expect(server.calls.update).toEqual([])
  })

  test("clears a user title with null so the server's fallback title shows", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [{ ...info("pty_1", "build"), userTitle: "build" }])
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()

    terminal.rename("pty_1", null)
    await flush()

    expect(server.calls.update).toEqual([{ ptyID: "pty_1", title: null }])
    expect(terminal.get("pty_1")).toMatchObject({ title: "zsh", userTitle: null })
  })

  test("tells the user renaming waits for the terminal service to restart and restores the title", async () => {
    const server = fakeServer()
    server.state.updateError = new PtyFeatureUnsupportedError({ feature: "rename", message: "rename unsupported" })
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session, toasts } = setup(server)
    const terminal = model.load(session)
    await flush()

    terminal.rename("pty_1", "build")
    await flush()

    expect(toasts).toEqual([{ variant: "error", title: "rename.unsupported" }])
    expect(terminal.get("pty_1")).toMatchObject({ title: "Terminal 1", userTitle: null })
  })

  test("shows other rename failures as a generic error", async () => {
    const server = fakeServer()
    server.state.updateError = new Error("boom")
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    const { model, session, toasts } = setup(server)
    const terminal = model.load(session)
    await flush()

    terminal.rename("pty_1", "build")
    await flush()

    expect(toasts).toEqual([{ variant: "error", title: "rename.failed", description: "boom" }])
    expect(terminal.get("pty_1")?.title).toBe("Terminal 1")
  })

  test("drops the terminals stored before they lived on the server", async () => {
    const server = fakeServer()
    const { model, session, removed } = setup(server)
    model.load(session)
    await flush()

    expect(removed).toEqual([
      {
        key: "terminals",
        options: { scope: { server: server.ref.id, directory: "/repo" }, from: "workspace:terminal" },
      },
    ])
  })

  // Double-clicking "+" or pressing the shortcut twice used to create two terminals, both titled "Terminal 1".
  test("a second new-terminal request joins the create in flight", async () => {
    const server = fakeServer()
    const create = Promise.withResolvers<void>()
    server.state.create = create.promise
    const { model, session } = setup(server)
    const terminal = model.load(session)
    await flush()

    const first = terminal.new()
    const second = terminal.new()

    expect(terminal.creating()).toBe(true)
    create.resolve()

    expect(await Promise.all([first, second])).toEqual(["pty_new1", "pty_new1"])
    expect(server.calls.create).toEqual([{ sessionID: "ses_1", args: [], cwd: "/repo", title: "Terminal 1", env: {} }])
    expect(terminal.creating()).toBe(false)
    expect(terminal.focusRequested("pty_new1")).toBe(true)
  })

  test("a terminal for a session the server is still creating waits for it, and a removal ends the wait", async () => {
    const server = fakeServer()
    const { model, session, toasts } = setup(server)

    const pending: SessionRef = {
      ...session,
      get pending() {
        return true
      },
    }

    const terminal = model.load(pending)
    await flush()

    const created = terminal.new()
    await flush()

    expect(server.calls.create).toEqual([])

    // `pending` can clear without anything to watch; the session's created event answers at once.
    server.emit("session.created")

    expect(await created).toBe("pty_new1")

    // A removed workspace ends a wait that would never end, quietly.
    const waiting = terminal.new()
    model.remove({ server: server.ref.id, directory: "/repo" })

    expect(await waiting).toBeUndefined()
    expect(server.calls.create).toHaveLength(1)
    expect(toasts).toEqual([])
  })

  // A failed close used to end in a console line, with the tab gone and the terminal still running.
  test("a failed close tells the user and brings the tab back; a terminal already gone closes quietly", async () => {
    const server = fakeServer()
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1"), info("pty_2", "Terminal 2")])
    const { model, session, stored, toasts } = setup(server)
    stored.set(session.key, ["pty_1", "pty_2"])
    const terminal = model.load(session)
    await flush()

    // Closing the tab let the strip drop it.
    stored.set(session.key, ["pty_2"])
    server.state.removeError = new Error("boom")
    terminal.close("pty_1")
    terminal.close("pty_1")
    await flush()

    expect(server.calls.remove).toEqual(["pty_1"])
    expect(toasts).toEqual([{ variant: "error", title: "close.failed", description: "boom" }])
    expect(stored.get(session.key)).toEqual(["pty_2", "pty_1"])

    // A terminal that exited meanwhile is already closed.
    server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
    server.state.removeError = new PtyNotFoundError({ ptyID: "pty_2", message: "gone" })
    terminal.close("pty_2")
    await flush()

    expect(toasts).toHaveLength(1)
    expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
  })

  // A server that accepted the request and never answered used to leave the panel on "Loading terminal." with the
  // restored tabs hidden and no Retry.
  test("a list the server never answers fails after the request budget and offers a retry", async () => {
    jest.useFakeTimers()

    try {
      const server = fakeServer()
      server.state.list = new Promise(() => undefined)
      server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await ticks()

      expect(terminal.view()).toEqual({ type: "loading" })

      jest.advanceTimersByTime(TERMINAL_REQUEST_TIMEOUT_MS)
      await ticks()

      expect(terminal.view()).toEqual({ type: "failed", error: "request.timedOut" })
      expect(terminal.tabs(["pty_restored"])).toEqual(["pty_restored"])

      server.state.list = undefined
      terminal.retry()
      await ticks()

      expect(terminal.all().map((item) => item.id)).toEqual(["pty_1"])
    } finally {
      jest.useRealTimers()
    }
  })

  test("a newly created project session opens a focused terminal in the project directory when supported", async () => {
    const server = fakeServer()
    server.state.directory = "/workspace/my-project"
    const { model, session } = setup(server)
    expect(model.available(server.ref)).toBe(true)

    const projectSession: SessionRef = {
      ...session,
      id: "ses_project_term",
      key: `${server.ref.id}\nses_project_term`,
      location: { directory: "/workspace/my-project" },
    }

    const terminal = model.load(projectSession)
    const id = await terminal.new()
    await flush()

    expect(id).toBe("pty_new1")
    expect(server.calls.create).toEqual([
      expect.objectContaining({ sessionID: "ses_project_term", cwd: "/workspace/my-project", title: "Terminal 1" }),
    ])
    expect(terminal.active()).toBe("pty_new1")
    expect(terminal.focusRequested("pty_new1")).toBe(true)
  })

  // /terminalAgy mirrors the TUI command (packages/tui/src/component/session-frame.tsx, terminal.agy): the create
  // payload carries the shared AGY title, and the launch command is queued once, delivered once, never re-sent.
  describe("agy terminal (slash /terminalAgy)", () => {
    test("creates a persistent terminal with the shared AGY title and no default numbering listing", async () => {
      const server = fakeServer()
      server.terminals.set("ses_1", [info("pty_1", "Terminal 1")])
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()
      const listBefore = server.calls.list

      const id = await terminal.new({
        title: AGY_TERMINAL_TITLE,
        initialInput: `${AGY_TERMINAL_COMMAND}\r`,
      })

      await flush()

      // The create payload uses the fixed AGY title; a named create skips the default-title numbering list.
      expect(AGY_TERMINAL_TITLE).toBe("Antigravity")
      expect(server.calls.create).toEqual([
        { sessionID: "ses_1", args: [], cwd: "/repo", title: AGY_TERMINAL_TITLE, env: {} },
      ])
      // A plain `new()` triggers an extra list to compute the default title. A named create skips it; the only
      // extra list is the post-`create.succeeded` refresh. So: initial + one refresh, not initial + one per create.
      expect(server.calls.list).toBe(listBefore + 1)
      expect(id).toBe("pty_new1")
      // The tab reflects the shared title, so the strip label matches TUI's "Antigravity".
      expect(terminal.get("pty_new1")?.title).toBe(AGY_TERMINAL_TITLE)
    })

    test("the launch command equals AGY_TERMINAL_COMMAND + carriage return", async () => {
      const server = fakeServer()
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()

      const id = (await terminal.new({
        title: AGY_TERMINAL_TITLE,
        initialInput: `${AGY_TERMINAL_COMMAND}\r`,
      }))!

      await flush()

      expect(AGY_TERMINAL_COMMAND).toBe("agy --dangerously-skip-permissions")
      expect(terminal.takeInitialInput(id)).toBe("agy --dangerously-skip-permissions\r")
    })

    test("the queued initial input is consumed exactly once, so remounts never re-send it", async () => {
      const server = fakeServer()
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()

      const id = (await terminal.new({
        title: AGY_TERMINAL_TITLE,
        initialInput: `${AGY_TERMINAL_COMMAND}\r`,
      }))!

      await flush()

      expect(terminal.takeInitialInput(id)).toBe(`${AGY_TERMINAL_COMMAND}\r`)
      // A remount / reconnect asks again and finds the queue drained.
      expect(terminal.takeInitialInput(id)).toBeUndefined()
      expect(terminal.takeInitialInput(id)).toBeUndefined()
    })

    test("a plain create leaves no initial input behind, and an explicit non-input create clears a stale queue", async () => {
      const server = fakeServer()
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()

      // 1) An AGY create whose PTY never got mounted: if a later plain create runs on the same session, it must not
      // inherit the AGY launch command. We simulate that by making the first create succeed then issue a second one.
      const agyId = (await terminal.new({
        title: AGY_TERMINAL_TITLE,
        initialInput: `${AGY_TERMINAL_COMMAND}\r`,
      }))!

      await flush()
      // Drain the queue as if a first mount happened.
      expect(terminal.takeInitialInput(agyId)).toBe(`${AGY_TERMINAL_COMMAND}\r`)

      // 2) A plain new() with no options: nothing queued, takeInitialInput returns undefined for its id.
      const plainId = (await terminal.new())!
      await flush()
      expect(terminal.takeInitialInput(plainId)).toBeUndefined()
    })

    test("a joiner to an in-flight create keeps the initiator's initial input (one PTY per create)", async () => {
      const server = fakeServer()
      const create = Promise.withResolvers<void>()
      server.state.create = create.promise
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()

      const first = terminal.new({ title: AGY_TERMINAL_TITLE, initialInput: "FIRST\r" })
      // Join without options; the machine coalesces, so the initiator's queued input wins.
      const second = terminal.new()
      create.resolve()
      const [idFirst, idSecond] = await Promise.all([first, second])

      expect(idFirst).toBe(idSecond)
      expect(server.calls.create).toEqual([
        { sessionID: "ses_1", args: [], cwd: "/repo", title: AGY_TERMINAL_TITLE, env: {} },
      ])
      expect(terminal.takeInitialInput(idFirst!)).toBe("FIRST\r")
      expect(terminal.takeInitialInput(idFirst!)).toBeUndefined()
    })

    test("a failed AGY create does not leak its initial input to the next successful plain create", async () => {
      const server = fakeServer()
      server.state.createError = new Error("boom")
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()

      expect(await terminal.new({ title: AGY_TERMINAL_TITLE, initialInput: "STALE\r" })).toBeUndefined()
      await flush()

      // The next plain create starts from a cleared queue.
      server.state.createError = undefined
      const id = (await terminal.new())!
      await flush()

      expect(terminal.takeInitialInput(id)).toBeUndefined()
    })

    test("shared AGY_TERMINAL_OPTIONS matches TUI title/command contract and i18n labels exist in en/es", async () => {
      expect(AGY_TERMINAL_OPTIONS).toEqual({
        title: AGY_TERMINAL_TITLE,
        initialInput: `${AGY_TERMINAL_COMMAND}\r`,
      })
      expect(en["tab.agy"]).toBeTruthy()
      expect(es["tab.agy"]).toBeTruthy()
      expect(en["location.openAgy"]).toBeTruthy()
      expect(es["location.openAgy"]).toBeTruthy()
      expect(en["tab.agy"]).not.toBe(en["tab.title"])
      expect(es["tab.agy"]).not.toBe(es["tab.title"])
      expect(en["location.openAgy"]).not.toBe(en["location.open"])
      expect(es["location.openAgy"]).not.toBe(es["location.open"])

      const server = fakeServer()
      const { model, session } = setup(server)
      const terminal = model.load(session)
      await flush()

      const id = (await terminal.new(AGY_TERMINAL_OPTIONS))!
      await flush()

      expect(server.calls.create).toEqual([
        { sessionID: "ses_1", args: [], cwd: "/repo", title: AGY_TERMINAL_TITLE, env: {} },
      ])
      expect(terminal.takeInitialInput(id)).toBe(`${AGY_TERMINAL_COMMAND}\r`)
    })
  })
})
