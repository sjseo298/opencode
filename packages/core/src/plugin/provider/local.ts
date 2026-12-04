import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import type { ConfigProvider } from "@opencode/schema/config/provider"
import { Duration, Effect, FiberHandle, FiberSet, Option, Schedule, type Schema, Semaphore, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Model } from "../../model.js"
import { Variant } from "../../variant.js"
import type { PluginInternal } from "../internal.js"
import { foldSettings } from "./configured.js"
import { activeCredential } from "./credential-settings.js"
import { ProviderRefresh } from "./refresh.js"

export type LocalModel = {
  readonly id: string
  readonly name?: string
  readonly family?: string | null
  readonly tools?: boolean
  readonly vision?: boolean
  readonly reasoning?: ConfigProvider.Reasoning
  readonly interleaved?: boolean
  readonly context?: number | null
  /** Decision models answer typed questions through the host's System One endpoint (`/v1/systemone`). */
  readonly type?: "chat" | "decision" | "image"
}

// Remote and tunnelled hosts can take several seconds to connect. Discovery runs in the background, so waiting
// only delays when the models appear.
const requestTimeout = "15 seconds"

export type LocalDiscoveryClient = ReturnType<typeof createClient>

export function createLocalProviderPlugin<Discovered>(input: {
  readonly id: string
  readonly providerID: string
  readonly name: string
  readonly origin: string
  readonly stripPathSuffix?: RegExp
  readonly discover: (client: LocalDiscoveryClient) => Effect.Effect<readonly Discovered[], unknown>
  readonly model: (item: NoInfer<Discovered>) => LocalModel
  /** Skip periodic polling: discover at startup and when consumers call ProviderRefresh.refreshDemand(); interval becomes the query TTL. */
  readonly demand?: boolean
  /**
   * Programmatic default for the periodic poll interval, overridable per-user through the provider's
   * `pollInterval` setting. Periodic polling is off unless a duration is given: `null` or leaving it undefined
   * means no periodic polling (discover at startup and on demand only), and a duration enables it at that interval.
   */
  readonly pollInterval?: Duration.Input | null
}) {
  const discovery = new Map<string, { checked: number; apiKey?: string; models?: readonly Discovered[] }>()
  // One lock per endpoint, so an unresponsive host does not delay discovery of another.
  const discoveryLocks = new Map<string, Semaphore.Semaphore>()
  const suffix = input.stripPathSuffix ?? /\/v1$/

  return function make(origin?: string, interval: Duration.Input | null = null, pollInterval?: Duration.Input | null) {
    // Polling is opt-in. `interval` defaults to null (no periodic polling); pass a duration or set the provider's
    // `pollInterval` setting to turn it on. The make argument wins over the plugin default; settings win over both.
    // Keep an explicit null (disable polling) instead of letting `??` collapse it to the next fallback.
    const defaultPollInterval = pollInterval !== undefined ? pollInterval : input.pollInterval
    return define({
      id: input.id,
      effect: Effect.fn(function* (ctx) {
        const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
        const config = yield* Config.Service
        const environment = yield* Effect.serviceOption(Environment.Service)
        const remote = Option.isSome(environment) && !environment.value.local
        const defaultOrigin = origin ?? (remote ? undefined : input.origin)
        const source = {
          current: configured(yield* config.entries(), input.providerID, defaultOrigin, suffix, defaultPollInterval),
        }
        const loaded = { models: [] as readonly Discovered[], connected: false, hash: "[]", failing: false }

        yield* ctx.integration.transform((integrations) => {
          // A key connection lives on the integration (env keys only exist while it does), so keep it then.
          if (loaded.models.length === 0 || loaded.connected) return
          integrations.remove(input.providerID)
        })

        yield* ctx.provider.transform((providers) => {
          if (loaded.models.length === 0) return
          for (const model of providers.get(input.providerID)?.models.values() ?? []) {
            providers.models.remove(input.providerID, model.id)
          }
          const disabled = source.current.disabledModels
          const active =
            disabled === undefined
              ? loaded.models
              : disabled === null
                ? []
                : loaded.models.filter((item) => !disabled.has(input.model(item).id))
          // Nothing left to offer: drop the stale models without registering an empty provider.
          if (active.length === 0) return
          providers.update(input.providerID, (provider) => {
            provider.name = input.name
            provider.activation = "enabled"
            provider.package = "@opencode/ai/providers/openai-compatible"
            provider.settings = {
              baseURL: source.current.baseURL,
              provider: input.providerID,
              apiKey: source.current.apiKey ?? "",
            }
            if (!loaded.connected) provider.integrationID = undefined
          })
          for (const item of active) {
            const spec = input.model(item)
            providers.models.update(input.providerID, spec.id, (model) => {
              model.modelID = Model.ID.make(spec.id)
              model.name = spec.name || spec.id
              model.family = spec.family ? Model.Family.make(spec.family) : undefined
              model.capabilities = {
                tools: spec.tools ?? false,
                input: ["text", ...(spec.vision ? ["image"] : [])],
                output: ["text"],
              }
              if (typeof spec.context === "number" && spec.context > 0) model.limit.context = spec.context
              if (spec.type === "image") {
                model.type = "image"
                model.package = "@opencode/ai/providers/openai-compatible/images"
                model.capabilities.output = ["image"]
                // Image input follows `vision`: hosts that edit (e.g. llamacpp's sd engine) accept a source image.
                return
              }
              if (spec.type !== "decision") {
                if (spec.interleaved) {
                  model.compatibility = { ...model.compatibility, reasoningField: "reasoning_content" }
                }
                if (spec.reasoning?.supported) {
                  model.variants = [
                    ...Variant.resolve(
                      { ...model, package: model.package ?? "@opencode/ai/providers/openai-compatible" },
                      Variant.supports(spec.reasoning),
                    ),
                  ]
                }
                return
              }
              model.type = "decision"
              model.package = "@opencode/ai/providers/openai-compatible/decisions"
              model.capabilities.output = ["decision"]
            })
          }
        })

        // Periodic polling is opt-in. resolveCadence returns null when polling should stay off (no setting, no
        // interval argument, or an explicit null), otherwise the duration to poll at. It also drives the discovery
        // cache TTL so an active poll always re-reads the host, while an idle provider keeps a modest anti-burst TTL.
        const resolveCadence = (): Duration.Input | null => {
          const setting = source.current.pollInterval
          if (setting === null) return null
          return setting ?? interval
        }

        const discover = Effect.fn("LocalProviderPlugin.discover")(function* () {
          const current = source.current
          if (!current.endpoint) return undefined
          const lock = discoveryLocks.get(current.root) ?? Semaphore.makeUnsafe(1)
          discoveryLocks.set(current.root, lock)
          return yield* lock.withPermit(
            Effect.gen(function* () {
              // A key saved with /connect or set in the integration's env var wins over config, as it does for requests.
              const active = yield* activeCredential(ctx, input.providerID)
              const connected = active.connection !== undefined
              const apiKey = active.credential?.type === "key" ? active.credential.key : current.apiKey
              const cached = discovery.get(current.root)
              const ttl = Duration.toMillis(resolveCadence() ?? "30 seconds")
              if (cached && cached.apiKey === apiKey && Date.now() - cached.checked < ttl)
                return { source: current, connected, models: cached.models }
              discovery.set(current.root, {
                checked: Date.now(),
                apiKey,
                models: cached && cached.apiKey === apiKey ? cached.models : undefined,
              })
              const models = yield* input.discover(createClient(http, current.root, apiKey, current.endpoint))
              discovery.set(current.root, { checked: Date.now(), apiKey, models })
              return { source: current, connected, models }
            }),
          )
        })

        const refresh = Effect.fn("LocalProviderPlugin.refresh")(function* () {
          const result = yield* discover()
          loaded.failing = false
          if (!result?.models || result.source !== source.current) return
          const hash = JSON.stringify([result.connected, result.models])
          if (hash === loaded.hash) return
          loaded.models = result.models
          loaded.connected = result.connected
          loaded.hash = hash
          yield* ctx.integration.reload()
          yield* ctx.provider.reload()
        })

        // Keep the last successful inventory through transient outages instead of flickering model availability.
        // Only a configured endpoint is expected to answer, and it is reported once per outage.
        // A reload doesn't wait for the attempt in flight, so a failure for a replaced source is dropped.
        const attempt = Effect.suspend(() => {
          const current = source.current
          return refresh().pipe(
            Effect.catch((cause) => {
              if (current !== source.current || !current.explicit || loaded.failing) return Effect.void
              loaded.failing = true
              return Effect.logWarning(`failed to discover ${input.name} models`, {
                baseURL: current.baseURL,
                cause,
              })
            }),
          )
        })
        // Demand mode skips periodic polling: consumers refresh before reading the catalog, and the
        // discovery cache's interval becomes the anti-burst TTL between queries.
        if (input.demand) yield* ProviderRefresh.registerDemand(input.providerID, attempt)
        const polling = yield* FiberHandle.make<void, never>()
        const syncPolling = (immediate: boolean) =>
          Effect.suspend(() => {
            if (!source.current.endpoint) return FiberHandle.clear(polling)
            // Opt-in polling: with no resolved cadence (off by default) only run the immediate startup attempt.
            const cadence = resolveCadence()
            if (input.demand || cadence === null)
              return immediate ? FiberHandle.run(polling, attempt, { onlyIfMissing: true }) : Effect.void
            return FiberHandle.run(
              polling,
              immediate
                ? attempt.pipe(Effect.repeat(Schedule.spaced(cadence)))
                : Effect.sleep(cadence).pipe(Effect.andThen(attempt), Effect.forever),
              { onlyIfMissing: true },
            )
          })
        yield* syncPolling(true)
        // Event handlers start discovery without waiting on it, so a slow endpoint doesn't hold up the next event.
        const background = yield* FiberSet.make()
        yield* ProviderRefresh.onSwitch(input.providerID, FiberSet.run(background, attempt))
        const reload = Effect.fn("LocalProviderPlugin.reload")(function* () {
          const next = configured(yield* config.entries(), input.providerID, defaultOrigin, suffix, defaultPollInterval)
          if (
            next.baseURL === source.current.baseURL &&
            next.apiKey === source.current.apiKey &&
            next.root === source.current.root &&
            next.pollInterval === source.current.pollInterval &&
            sameDisabledModels(next.disabledModels, source.current.disabledModels)
          )
            return
          source.current = next
          loaded.models = []
          loaded.connected = false
          loaded.hash = "[]"
          loaded.failing = false
          yield* ctx.integration.reload()
          yield* ctx.provider.reload()
          if (source.current.endpoint) yield* FiberSet.run(background, attempt)
          yield* syncPolling(false)
        })
        yield* ctx.event
          .subscribe({ types: ["config.updated"] })
          .pipe(Stream.runForEach(reload), Effect.forkScoped({ startImmediately: true }))
      }),
    } satisfies PluginInternal.InternalPlugin)
  }
}

function createClient(
  http: HttpClient.HttpClient,
  root: string,
  apiKey: string | undefined,
  endpoint: (path: string) => string,
) {
  const auth = (request: HttpClientRequest.HttpClientRequest) =>
    apiKey
      ? request.pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(apiKey))
      : request.pipe(HttpClientRequest.acceptJson)
  return {
    root,
    apiKey,
    get: (path: string) =>
      http.execute(auth(HttpClientRequest.get(endpoint(path)))).pipe(Effect.timeout(requestTimeout)),
    getJson: <A, I>(path: string, schema: Schema.Codec<A, I>) =>
      http
        .execute(auth(HttpClientRequest.get(endpoint(path))))
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)), Effect.timeout(requestTimeout)),
    postJson: <B, BI, A, AI>(
      path: string,
      bodySchema: Schema.Codec<B, BI>,
      body: B,
      responseSchema: Schema.Codec<A, AI>,
    ) =>
      auth(HttpClientRequest.post(endpoint(path))).pipe(
        HttpClientRequest.schemaBodyJson(bodySchema)(body),
        Effect.flatMap(http.execute),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(responseSchema)),
        Effect.timeout(requestTimeout),
      ),
  }
}

function configured(
  entries: readonly Entry[],
  providerID: string,
  origin: string | undefined,
  suffix: RegExp,
  defaultPollInterval?: Duration.Input | null,
) {
  const settings = foldSettings(entries, providerID, undefined)
  // Provider settings win over the programmatic default; an explicit null (setting or default) disables polling,
  // while undefined falls through to the `interval` argument in syncPolling.
  const pollInterval = readPollInterval(settings?.pollInterval, defaultPollInterval)
  // `models.disabled` is opt-in: absent or empty hides nothing; null (or a list containing null or "*")
  // hides every discovered model, even ones already registered from an earlier discovery cycle.
  const disabledModels = readDisabledModels(settings?.["models.disabled"])
  const baseURL = (
    typeof settings?.baseURL === "string"
      ? settings.baseURL
      : origin !== undefined
        ? `${origin.replace(/\/+$/, "")}/v1`
        : ""
  ).replace(/\/+$/, "")
  const apiKey = typeof settings?.apiKey === "string" ? settings.apiKey : undefined
  const explicit = typeof settings?.baseURL === "string"
  if (!URL.canParse(baseURL)) return { baseURL, apiKey, explicit, pollInterval, disabledModels }
  const url = new URL(baseURL)
  if (url.protocol !== "http:" && url.protocol !== "https:") return { baseURL, apiKey, explicit, pollInterval, disabledModels }
  const prefix = url.pathname.replace(/\/+$/, "").replace(suffix, "")
  const endpoint = (path: string) => {
    const next = new URL(url)
    next.pathname = `${prefix}${path}`
    next.search = ""
    next.hash = ""
    return next.toString()
  }
  return { baseURL, apiKey, explicit, root: endpoint(""), endpoint, pollInterval, disabledModels }
}

// Resolves the effective poll interval from an unknown JSON setting: null disables periodic polling, a
// parseable duration overrides the default, and anything else (absent or malformed) falls back to `fallback`.
function readPollInterval(
  value: unknown,
  fallback: Duration.Input | null | undefined,
): Duration.Input | null | undefined {
  if (value === null) return null
  if (value === undefined) return fallback
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" || typeof value === "object")
    try {
      return Duration.toMillis(value as Duration.Input)
    } catch {
      return fallback
    }
  return fallback
}

// Reads the `models.disabled` setting: undefined (absent) hides nothing, null hides every model, and a
// list of ids hides exactly those. A list containing null or "*" is the shortcut for hiding everything.
// Malformed entries are ignored so one bad id does not disable the whole list.
function readDisabledModels(value: unknown): Set<string> | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Array.isArray(value)) return undefined
  if (value.some((item) => item === null || item === "*")) return null
  return new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))
}

// Set-valued settings need structural comparison: a fresh Set from a reload is never === to the previous one.
function sameDisabledModels(
  next: Set<string> | null | undefined,
  current: Set<string> | null | undefined,
) {
  if (next === current) return true
  if (next === null || current === null) return next === current
  if (next === undefined || current === undefined) return false
  if (next.size !== current.size) return false
  for (const id of next) if (!current.has(id)) return false
  return true
}
