/**
 * Builtin cross-surface plugin `opencode.agy.usage`. It runs the local Antigravity CLI
 * `agy usage --json` and serves the typed `AgyUsageRpc` contract (RPC id `agy.usage`,
 * method `usage`, input `{ refresh?: boolean }`) to TUI and Web/Desktop. UI packages call
 * the RPC through the canonical `AgyUsageRpc` in `@opencode/schema/agy-usage`; this plugin
 * is the single owner of the CLI invocation.
 *
 * One `Result` snapshot is cached for `CACHE_TTL_MS` (failures included, so UI polling
 * cannot spam the CLI); `refresh: true` bypasses it. Each read spawns `agy` with a hard
 * `CLI_TIMEOUT_MS` bound and maps every failure mode (missing binary, timeout, non-zero
 * exit, unparseable stdout) to a total `ok: false` Result — handlers never fail.
 *
 * Independent from the OAuth `antigravity` builtin: this plugin never manages credentials,
 * it only reflects what the local CLI reports (needs-auth surfaces as `needsAuth`).
 */
export * as AgyUsagePlugin from "./agy-usage.js"

import { define } from "@opencode/plugin/effect/plugin"
import { AgyUsage, AgyUsageRpc } from "@opencode/schema/agy-usage"
import { AppProcess } from "@opencode/util/process"
import { Clock, Effect } from "effect"
import { ChildProcess } from "effect/process"

/** Lifetime of one served snapshot; `refresh: true` bypasses it. */
export const CACHE_TTL_MS = 60_000
/** Hard bound on one `agy usage --json` child process. */
export const CLI_TIMEOUT_MS = 15_000

const MAX_STDOUT_BYTES = 256 * 1024
const MAX_STDERR_BYTES = 8 * 1024
const STDERR_EXCERPT_LIMIT = 400

/** Raw outcome of one CLI attempt, pre-classified so failure-mode mapping stays total. */
export type CliRun =
  | { readonly _tag: "exit"; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  | { readonly _tag: "missing" }
  | { readonly _tag: "timeout" }
  | { readonly _tag: "error"; readonly message: string }

/** Process seam: unit tests hand in canned outcomes instead of spawning a real `agy`. */
export type AgyCliRunner = Effect.Effect<CliRun>

/**
 * Runs the CLI once through the injected seam and builds the wire `Result`. Total: every
 * failure mode becomes an `ok: false` Result, never a thrown error or failed Effect.
 */
export function fetchAgyUsage(run: AgyCliRunner): Effect.Effect<AgyUsage.Result> {
  return Effect.gen(function* () {
    const checkedAt = yield* Clock.currentTimeMillis
    const cli = yield* run
    if (cli._tag === "missing")
      return failureResult(
        checkedAt,
        `\`${AgyUsage.AGY_USAGE_CMD}\` is unavailable: the Antigravity CLI (agy) was not found on PATH.`,
        "Install the Antigravity CLI (`agy`) and sign in, then retry.",
      )
    if (cli._tag === "timeout")
      return failureResult(
        checkedAt,
        `\`${AgyUsage.AGY_USAGE_CMD}\` timed out after ${Math.round(CLI_TIMEOUT_MS / 1000)}s.`,
      )
    if (cli._tag === "error") return failureResult(checkedAt, cli.message)
    if (cli.exitCode !== 0) return exitFailureResult(cli, checkedAt)
    return AgyUsage.buildResult(AgyUsage.parseCliJson(cli.stdout), checkedAt)
  })
}

/**
 * One-snapshot TTL cache shared by all RPC callers of this plugin instance. Successes and
 * failures alike are cached for `CACHE_TTL_MS`; `refresh` forces a new CLI run.
 */
export function createUsageCache(run: AgyCliRunner) {
  let cached: AgyUsage.Result | undefined
  const load = Effect.fn("AgyUsagePlugin.load")(function* (refresh?: boolean) {
    const now = yield* Clock.currentTimeMillis
    if (!refresh && cached && now - cached.checkedAt < CACHE_TTL_MS) return cached
    const result = yield* fetchAgyUsage(run)
    cached = result
    return result
  })
  return { load }
}

/** Production runner: one `agy usage --json` child via AppProcess with bounded timeout. */
export function runAgyCli(processes: AppProcess.Interface): AgyCliRunner {
  return processes
    .run(ChildProcess.make("agy", ["usage", "--json"], { extendEnv: true, stdin: "ignore" }), {
      maxOutputBytes: MAX_STDOUT_BYTES,
      maxErrorBytes: MAX_STDERR_BYTES,
    })
    .pipe(
      Effect.map(
        (result): CliRun => ({
          _tag: "exit",
          exitCode: result.exitCode,
          stdout: result.stdout.toString("utf8"),
          stderr: result.stderr.toString("utf8"),
        }),
      ),
      Effect.timeoutOrElse({
        duration: CLI_TIMEOUT_MS,
        orElse: () => Effect.succeed<CliRun>({ _tag: "timeout" }),
      }),
      Effect.catch((error) =>
        Effect.sync((): CliRun =>
          isMissingBinary(error) ? { _tag: "missing" } : { _tag: "error", message: error.message },
        ),
      ),
    )
}

/**
 * Detects a missing binary through the AppProcessError → PlatformError → Node-error cause
 * chain, so ENOENT surfaces as an install hint instead of a raw spawn message. Depth-bounded
 * and string-matching because the wrapped causes are untyped across Effect platform layers.
 */
export function isMissingBinary(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth++) {
    if (typeof current !== "object") return false
    const record = current as { code?: unknown; message?: unknown; cause?: unknown }
    if (record.code === "ENOENT") return true
    if (typeof record.message === "string" && record.message.includes("ENOENT")) return true
    current = record.cause
  }
  return false
}

function failureResult(checkedAt: number, error: string, hint?: string): AgyUsage.Result {
  return { ok: false, groups: [], checkedAt, error, ...(hint ? { hint } : {}) }
}

function exitFailureResult(cli: Extract<CliRun, { _tag: "exit" }>, checkedAt: number): AgyUsage.Result {
  const detail = cli.stderr.trim().slice(0, STDERR_EXCERPT_LIMIT)
  const parsed = AgyUsage.parseCliJson(cli.stdout)
  // A non-zero exit is an error even when stdout still parses, but an auth failure detected
  // in the JSON envelope is preserved so `buildResult` can attach the re-login hint.
  const needsAuth = !parsed.ok && parsed.needsAuth === true
  return AgyUsage.buildResult(
    {
      ok: false,
      error: `\`${AgyUsage.AGY_USAGE_CMD}\` exited with code ${cli.exitCode}${detail ? `: ${detail}` : ""}`,
      ...(needsAuth ? { needsAuth: true } : {}),
    },
    checkedAt,
  )
}

export const Plugin = define({
  id: "opencode.agy.usage",
  effect: Effect.fn(function* (ctx) {
    const processes = yield* AppProcess.Service
    const usage = createUsageCache(runAgyCli(processes))
    yield* ctx.rpc
      .register(AgyUsageRpc, {
        usage: (input) => usage.load(input.refresh),
      })
      .pipe(Effect.orDie)
  }),
})