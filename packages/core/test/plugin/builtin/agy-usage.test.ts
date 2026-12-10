import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { make } from "effect/process/ChildProcessSpawner"
import { AGY_USAGE_AUTH_HINT, AgyUsage, AgyUsageRpc } from "@opencode/schema/agy-usage"
import { AppProcess } from "@opencode/util/process"
import {
  AgyUsagePlugin,
  CACHE_TTL_MS,
  CLI_TIMEOUT_MS,
  createUsageCache,
  fetchAgyUsage,
  isMissingBinary,
  type AgyCliRunner,
  type CliRun,
} from "../../../src/plugin/builtin/agy-usage.js"
import { it } from "../../lib/effect.js"
import { host } from "../host.js"

// Compact copy of the live `agy usage --json` capture used by the schema contract tests.
// Weekly 3p buckets at 100% omit reset_time/description.
const REAL_SAMPLE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t86%\t2026-12-13T16:25:57Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.8585910201072693,
              reset_time: "2026-12-13T16:25:57Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8758293390274048,
              reset_time: "2026-12-10T15:25:19Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
})

const NOT_LOGGED_IN = JSON.stringify({ status: "ERROR", response: "You are not logged in. Run agy login." })

const exitRun = (stdout: string, exitCode = 0, stderr = ""): AgyCliRunner =>
  Effect.succeed<CliRun>({ _tag: "exit", exitCode, stdout, stderr })

describe("agy usage plugin fetch", () => {
  it.effect("maps a successful `agy usage --json` run into camelCase buckets", () =>
    Effect.gen(function* () {
      const result = yield* fetchAgyUsage(exitRun(REAL_SAMPLE))
      expect(result.ok).toBe(true)
      // TestClock starts at epoch 0, and the run time comes from the caller's clock.
      expect(result.checkedAt).toBe(0)
      expect(result.description).toBe("Within each group, models share a weekly limit and a 5-hour limit.")
      expect(result.groups.map((group) => group.name)).toEqual(["Gemini Models", "Claude and GPT models"])

      const weekly = result.groups[0]!.buckets[0]!
      expect(weekly.id).toBe("gemini-weekly")
      expect(weekly.window).toBe("weekly")
      expect(weekly.remainingFraction).toBeCloseTo(0.8585910201072693, 10)
      expect(weekly.resetAt).toBe(Date.parse("2026-12-13T16:25:57Z"))
      expect(weekly).not.toHaveProperty("remaining_fraction")
      expect(result.groups[1]!.buckets[1]!.remainingFraction).toBe(1)
      expect(result).not.toHaveProperty("error")
    }),
  )

  it.effect("reports a missing binary with the install hint", () =>
    Effect.gen(function* () {
      const result = yield* fetchAgyUsage(Effect.succeed<CliRun>({ _tag: "missing" }))
      expect(result.ok).toBe(false)
      expect(result.error).toContain("`agy usage --json` is unavailable")
      expect(result.hint).toContain("Install the Antigravity CLI (`agy`)")
      expect(result.groups).toEqual([])
      expect(result).not.toHaveProperty("needsAuth")
    }),
  )

  it.effect("maps a non-zero exit to an error carrying the stderr excerpt", () =>
    Effect.gen(function* () {
      const result = yield* fetchAgyUsage(exitRun("not json at all", 3, "agy: upstream gateway returned 503\n"))
      expect(result.ok).toBe(false)
      expect(result.error).toContain("`agy usage --json` exited with code 3")
      expect(result.error).toContain("gateway returned 503")
      expect(result).not.toHaveProperty("hint")
    }),
  )

  it.effect("passes through the CLI auth envelope as needsAuth with the re-login hint", () =>
    Effect.gen(function* () {
      const result = yield* fetchAgyUsage(exitRun(NOT_LOGGED_IN))
      expect(result.ok).toBe(false)
      expect(result.needsAuth).toBe(true)
      expect(result.hint).toBe(AGY_USAGE_AUTH_HINT)
      expect(result.error).toContain("not logged in")
    }),
  )

  it.effect("preserves needsAuth when a non-zero exit still prints an auth envelope", () =>
    Effect.gen(function* () {
      const result = yield* fetchAgyUsage(exitRun(NOT_LOGGED_IN, 1))
      expect(result.ok).toBe(false)
      expect(result.needsAuth).toBe(true)
      expect(result.hint).toBe(AGY_USAGE_AUTH_HINT)
      expect(result.error).toContain("exited with code 1")
    }),
  )

  it.effect("maps a timed-out run to a bounded-wait error", () =>
    Effect.gen(function* () {
      const result = yield* fetchAgyUsage(Effect.succeed<CliRun>({ _tag: "timeout" }))
      expect(result.ok).toBe(false)
      expect(result.error).toContain(`timed out after ${Math.round(CLI_TIMEOUT_MS / 1000)}s`)
      expect(result).not.toHaveProperty("hint")
    }),
  )
})

describe("agy usage plugin cache", () => {
  it.effect("serves one snapshot until the TTL expires and bypasses it on refresh", () =>
    Effect.gen(function* () {
      let calls = 0
      const run: AgyCliRunner = Effect.sync(() => {
        calls += 1
        return { _tag: "exit", exitCode: 0, stdout: REAL_SAMPLE, stderr: "" } satisfies CliRun
      })
      const usage = createUsageCache(run)

      const first = yield* usage.load()
      expect(first.ok).toBe(true)
      expect(calls).toBe(1)

      const second = yield* usage.load()
      expect(second.checkedAt).toBe(first.checkedAt)
      expect(calls).toBe(1)

      yield* TestClock.adjust(CACHE_TTL_MS)
      yield* usage.load()
      expect(calls).toBe(2)

      yield* usage.load(true)
      expect(calls).toBe(3)
    }),
  )

  it.effect("caches failures too so polling cannot spam the CLI", () =>
    Effect.gen(function* () {
      let calls = 0
      const run: AgyCliRunner = Effect.sync(() => {
        calls += 1
        return { _tag: "missing" } satisfies CliRun
      })
      const usage = createUsageCache(run)

      expect((yield* usage.load()).ok).toBe(false)
      expect((yield* usage.load()).ok).toBe(false)
      expect(calls).toBe(1)
    }),
  )
})

describe("agy usage plugin runner error classification", () => {
  test("detects ENOENT through the AppProcessError cause chain", () => {
    const nodeError = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT", syscall: "spawn" })
    expect(isMissingBinary(new AppProcess.AppProcessError({ command: "agy usage --json", cause: nodeError }))).toBe(true)
  })

  test("does not flag unrelated spawn failures", () => {
    expect(isMissingBinary(new AppProcess.AppProcessError({ command: "agy", cause: new Error("EPERM") }))).toBe(false)
    expect(isMissingBinary(undefined)).toBe(false)
  })
})

describe("agy usage builtin wiring", () => {
  const runResult = (stdout: string, exitCode = 0, stderr = ""): AppProcess.RunResult => ({
    command: "agy usage --json",
    exitCode,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
    stdoutTruncated: false,
    stderrTruncated: false,
  })

  const fakeProcesses = (run: AppProcess.Interface["run"]) =>
    AppProcess.Service.of({
      // SAFETY: the plugin only calls AppProcess.run; the spawner helpers would die loudly.
      ...make(() => Effect.die("unused AppProcess.spawn")),
      run,
      runStream: () => Stream.fail(new AppProcess.AppProcessError({ command: "unused" })),
    })

  const activate = (run: AppProcess.Interface["run"]) =>
    Effect.gen(function* () {
      const handlers: { usage?: (input: { refresh?: boolean }) => Effect.Effect<AgyUsage.Result> } = {}
      const registered: { definition?: unknown } = {}
      yield* AgyUsagePlugin.Plugin.effect(
        host({
          rpc: Object.assign(
            () => {
              throw new Error("unused rpc.client")
            },
            {
              // SAFETY: the plugin registers exactly one RPC with a single `usage` handler;
              // these tests invoke it directly.
              register: ((_definition: unknown, input: typeof handlers) =>
                Effect.sync(() => {
                  registered.definition = _definition
                  handlers.usage = input.usage
                  return { dispose: Effect.void }
                })) as never,
            },
          ),
        }),
      ).pipe(Effect.provideService(AppProcess.Service, fakeProcesses(run)))
      return {
        usage: (input: { refresh?: boolean }) =>
          handlers.usage ? handlers.usage(input) : Effect.die("agy.usage was not registered"),
        definition: () => registered.definition,
      }
    })

  it.effect("registers the agy.usage RPC and serves cached snapshot results over it", () =>
    Effect.gen(function* () {
      const commands: string[][] = []
      let runs = 0
      const api = yield* activate((command) =>
        Effect.sync(() => {
          runs += 1
          if (command._tag === "StandardCommand") commands.push([command.command, ...command.args.map(String)])
          return runResult(REAL_SAMPLE)
        }),
      )

      expect(AgyUsagePlugin.Plugin.id).toBe("opencode.agy.usage")
      expect(api.definition()).toBe(AgyUsageRpc)

      const first = yield* api.usage({})
      expect(first.ok).toBe(true)
      expect(first.groups).toHaveLength(2)
      expect(commands).toEqual([["agy", "usage", "--json"]])

      yield* api.usage({})
      expect(runs).toBe(1)

      const refreshed = yield* api.usage({ refresh: true })
      expect(refreshed.ok).toBe(true)
      expect(runs).toBe(2)
    }),
  )

  it.effect("turns a spawn ENOENT from the real runner into the install hint", () =>
    Effect.gen(function* () {
      const api = yield* activate(() =>
        Effect.fail(
          new AppProcess.AppProcessError({
            command: "agy usage --json",
            cause: Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }),
          }),
        ),
      )
      const result = yield* api.usage({})
      expect(result.ok).toBe(false)
      expect(result.error).toContain("`agy usage --json` is unavailable")
      expect(result.hint).toContain("Install the Antigravity CLI")
    }),
  )

  it.effect("maps a hung CLI run to the timeout failure once the clock passes the bound", () =>
    Effect.gen(function* () {
      const api = yield* activate(() => Effect.never.pipe(Effect.as(runResult(REAL_SAMPLE))))
      const pending = yield* Effect.forkChild(api.usage({}), { startImmediately: true })
      yield* TestClock.adjust(CLI_TIMEOUT_MS)
      const result = yield* Fiber.join(pending)
      expect(result.ok).toBe(false)
      expect(result.error).toContain("timed out")
    }),
  )
})