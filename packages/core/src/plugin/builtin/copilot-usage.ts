/**
 * Builtin cross-surface plugin `opencode.copilot.usage`. It reads the active GitHub Copilot
 * integration credential (`github-copilot`), queries GitHub's `/copilot_internal/user`
 * endpoint using the GitHub OAuth token (supporting both public GitHub and Enterprise hosts),
 * and serves the typed `CopilotUsageRpc` contract (RPC id `copilot.usage`, method `usage`,
 * input `{ refresh?: boolean }`) to TUI, Web/Desktop, and `SubscriptionQuotaPlugin`.
 *
 * Adapted from `murtuzaalisurti/opencode-github-copilot-usage` (credit/quota fetch logic only).
 * One `Result` snapshot is cached for `CACHE_TTL_MS`; `refresh: true` bypasses it. Every
 * failure mode (disconnected, missing token, timeout, 401/403, non-2xx, invalid JSON) maps
 * to a total `ok: false` Result — handlers never fail.
 */
export * as CopilotUsagePlugin from "./copilot-usage.js"

import { define } from "@opencode/plugin/effect/plugin"
import { CopilotUsage, CopilotUsageRpc } from "@opencode/schema/copilot-usage"
import { Clock, Effect } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

const INTEGRATION_ID = "github-copilot"

/** Lifetime of one served snapshot; `refresh: true` bypasses it. */
export const CACHE_TTL_MS = 60_000
/** Hard bound on one `/copilot_internal/user` HTTP request. */
export const REQUEST_TIMEOUT_MS = 10_000

/** Raw outcome of one GitHub Copilot quota fetch, pre-classified so failure mapping stays total. */
export type FetchOutcome =
  | { readonly _tag: "ok"; readonly body: unknown }
  | { readonly _tag: "http"; readonly status: number }
  | { readonly _tag: "missing_auth"; readonly message: string }
  | { readonly _tag: "timeout" }
  | { readonly _tag: "error"; readonly message: string }

/** Network/credential seam: unit tests inject canned outcomes instead of hitting api.github.com. */
export type CopilotFetcher = Effect.Effect<FetchOutcome>

/**
 * Runs the fetcher once through the injected seam and builds the wire `Result`. Total: every
 * failure mode becomes an `ok: false` Result, never a thrown error or failed Effect.
 */
export function fetchCopilotUsage(run: CopilotFetcher): Effect.Effect<CopilotUsage.Result> {
  return Effect.gen(function* () {
    const checkedAt = yield* Clock.currentTimeMillis
    const outcome = yield* run
    if (outcome._tag === "missing_auth") {
      return CopilotUsage.failureResult(checkedAt, outcome.message, { needsAuth: true })
    }
    if (outcome._tag === "timeout") {
      return CopilotUsage.failureResult(
        checkedAt,
        `GitHub Copilot usage request timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1000)}s.`,
      )
    }
    if (outcome._tag === "http") {
      const needsAuth = outcome.status === 401 || outcome.status === 403
      return CopilotUsage.failureResult(checkedAt, `GitHub API returned ${outcome.status}`, { needsAuth })
    }
    if (outcome._tag === "error") {
      return CopilotUsage.failureResult(checkedAt, outcome.message)
    }
    return CopilotUsage.parseUserResponse(outcome.body, checkedAt)
  })
}

/**
 * One-snapshot TTL cache shared by all RPC callers of this plugin instance. Successes and
 * failures alike are cached for `CACHE_TTL_MS`; `refresh` forces a fresh fetch.
 */
export function createUsageCache(run: CopilotFetcher) {
  let cached: CopilotUsage.Result | undefined
  const load = Effect.fn("CopilotUsagePlugin.load")(function* (refresh?: boolean) {
    const now = yield* Clock.currentTimeMillis
    if (!refresh && cached && now - cached.checkedAt < CACHE_TTL_MS) return cached
    const result = yield* fetchCopilotUsage(run)
    cached = result
    return result
  })
  return { load }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message)
  return String(error)
}

function liveFetcher(
  resolveCredential: () => Effect.Effect<{ readonly token: string; readonly enterpriseUrl?: string } | { readonly missing: string }>,
  http: HttpClient.HttpClient,
): CopilotFetcher {
  return Effect.gen(function* () {
    const auth = yield* resolveCredential()
    if ("missing" in auth) return { _tag: "missing_auth" as const, message: auth.missing }

    const url = `${CopilotUsage.apiBase(auth.enterpriseUrl)}/copilot_internal/user`
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeaders({
        ...CopilotUsage.COPILOT_USAGE_HEADERS,
        Authorization: `token ${auth.token}`,
      }),
    )

    return yield* http.execute(request).pipe(
      Effect.flatMap((response) => {
        if (response.status < 200 || response.status >= 300) {
          return Effect.succeed<FetchOutcome>({ _tag: "http", status: response.status })
        }
        return response.json.pipe(Effect.map((body): FetchOutcome => ({ _tag: "ok", body })))
      }),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT_MS,
        orElse: () => Effect.succeed<FetchOutcome>({ _tag: "timeout" }),
      }),
      Effect.catch((error) => Effect.succeed<FetchOutcome>({ _tag: "error", message: errorMessage(error) })),
    )
  })
}

export const Plugin = define({
  id: "opencode.copilot.usage",
  effect: Effect.fn(function* (ctx) {
    const http = yield* HttpClient.HttpClient

    const resolveCredential = () =>
      Effect.gen(function* () {
        const connection = yield* ctx.integration.connection
          .active(INTEGRATION_ID)
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!connection) return { missing: "GitHub Copilot is not connected." }

        const credential = yield* ctx.integration.connection
          .resolve(connection)
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!credential) return { missing: "GitHub Copilot credential unavailable." }

        // For Copilot OAuth, `refresh` holds the GitHub token; `access` is the short-lived Copilot API token.
        const token =
          credential.type === "oauth"
            ? credential.refresh || credential.access
            : credential.type === "key"
              ? credential.key
              : undefined
        if (!token) return { missing: "GitHub Copilot token missing." }

        const enterpriseUrl =
          credential.type === "oauth" && typeof credential.metadata?.enterpriseUrl === "string"
            ? credential.metadata.enterpriseUrl
            : undefined
        return { token, ...(enterpriseUrl ? { enterpriseUrl } : {}) }
      })

    const usage = createUsageCache(liveFetcher(resolveCredential, http))
    yield* ctx.rpc
      .register(CopilotUsageRpc, {
        usage: (input) => usage.load(input.refresh),
      })
      .pipe(Effect.orDie)
  }),
})
