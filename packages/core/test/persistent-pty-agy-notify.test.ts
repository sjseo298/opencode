import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AGY_TERMINAL_TITLE } from "@opencode/schema/persistent-pty"
import { Session } from "@opencode/schema/session"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { it } from "./lib/effect"

const SESSION_ID = Session.ID.make("ses_agy_notify_001")

function layer(daemon: Effect.Success<ReturnType<typeof fakeDaemon>>) {
  return AppNodeBuilder.build(PersistentPty.configured(daemon.options))
}

describe("PersistentPty.notifyAgy", () => {
  it.live("writes single-line notice then separate CR when Antigravity PTY has agy foreground process", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const created = yield* pty.create(SESSION_ID, {
          args: [],
          title: AGY_TERMINAL_TITLE,
          env: {},
        })
        const proc = daemon.processes.find((p) => p.mode === "pty")
        if (proc?.pty) proc.pty.foreground_process = "agy"

        const res = yield* pty.notifyAgy(SESSION_ID, "Plan aprobado\ncontinua", { submitDelayMs: 0 })

        expect(res).toEqual({ notified: true, ptyID: created.id })
        const inputs = daemon.requests
          .filter((req) => req.op === "input")
          .map((req) => Buffer.from(String(req.data_base64), "base64").toString("utf8"))
        expect(inputs).toEqual(["Plan aprobado continua", "\r"])
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("does not inject input when Antigravity PTY only has a bare shell (agy exited)", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        yield* pty.create(SESSION_ID, {
          args: [],
          title: AGY_TERMINAL_TITLE,
          env: {},
        })
        const proc = daemon.processes.find((p) => p.mode === "pty")
        if (proc?.pty) proc.pty.foreground_process = "zsh"

        const res = yield* pty.notifyAgy(SESSION_ID, "Plan aprobado", { submitDelayMs: 0 })

        expect(res).toEqual({ notified: false, reason: "agy_not_running" })
        expect(daemon.requests.filter((req) => req.op === "input")).toHaveLength(0)
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("returns no_terminal cleanly when session has no PTYs", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const res = yield* pty.notifyAgy(SESSION_ID, "Plan aprobado", { submitDelayMs: 0 })
        expect(res).toEqual({ notified: false, reason: "no_terminal" })
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("resolves agy via child process fallback when opencode-pty reports foregroundProcess=null", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const created = yield* pty.create(SESSION_ID, {
          args: [],
          title: AGY_TERMINAL_TITLE,
          env: {},
        })
        const proc = daemon.processes.find((p) => p.mode === "pty")
        if (proc?.pty) proc.pty.foreground_process = null

        const res = yield* pty.notifyAgy(SESSION_ID, "Continua con el plan", {
          submitDelayMs: 0,
          resolveForegroundProcess: () => Effect.succeed("agy"),
        })

        expect(res).toEqual({ notified: true, ptyID: created.id })
        const inputs = daemon.requests
          .filter((req) => req.op === "input")
          .map((req) => Buffer.from(String(req.data_base64), "base64").toString("utf8"))
        expect(inputs).toEqual(["Continua con el plan", "\r"])
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("still rejects bare shell when foregroundProcess=null and no non-shell child exists", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        yield* pty.create(SESSION_ID, {
          args: [],
          title: AGY_TERMINAL_TITLE,
          env: {},
        })
        const proc = daemon.processes.find((p) => p.mode === "pty")
        if (proc?.pty) proc.pty.foreground_process = null

        const res = yield* pty.notifyAgy(SESSION_ID, "Continua", {
          submitDelayMs: 0,
          resolveForegroundProcess: () => Effect.succeed(null),
        })

        expect(res).toEqual({ notified: false, reason: "agy_not_running" })
        expect(daemon.requests.filter((req) => req.op === "input")).toHaveLength(0)
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("findChildForegroundProcess prefers agy child and ignores bare shells", () =>
    Effect.sync(() => {
      const ps = [
        "  1 /sbin/launchd",
        "60269 /bin/zsh",
        "60269 /usr/local/bin/agy",
        "60275 /opt/homebrew/bin/node",
      ].join("\n")
      expect(PersistentPty.findChildForegroundProcess(ps, 60269)).toBe("/usr/local/bin/agy")
      expect(PersistentPty.findChildForegroundProcess("60269 /bin/zsh\n60269 bash\n", 60269)).toBeNull()
      expect(PersistentPty.findChildForegroundProcess(ps, 99999)).toBeNull()
    }),
  )
})
