export * as SessionRetentionSweep from "./retention-sweep.js"

import { Duration, Effect, Layer, Option } from "effect"
import { AbsolutePath } from "@opencode/schema/schema"
import { ConfigSessionRetention } from "@opencode/schema/config/session-retention"
import { Config } from "../config.js"
import { EnvironmentHost } from "../environment/host.js"
import { LocationServiceMap } from "../location-service-map.js"
import { Session } from "../session.js"
import { Global } from "@opencode/util/global"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

/**
 * Periodic global sweep that deletes sessions older than the `session_retention` threshold.
 * The setting is re-read on every cycle, so changes saved from TUI/Web apply without a restart.
 */
const readRetention = Effect.gen(function* () {
  const global = yield* Global.Service
  const locations = yield* LocationServiceMap.Service
  // Retention is global, so read `session_retention` from the global config directory,
  // following the same per-location Config pattern that automations use.
  return yield* Effect.gen(function* () {
    const config = yield* Config.Service
    const entries = yield* config.entries()
    return Config.latest(entries, "session_retention")
  }).pipe(
    Effect.provide(locations.get(LocationServiceMap.canonical({ directory: AbsolutePath.make(global.config) }))),
  )
})

/**
 * One retention cycle: re-read the global config, prune eligible sessions, then sleep for the
 * configured interval. `Option.none` marks an unreadable config — the destructive prune is skipped
 * and retried on the next cycle; `Option.some(undefined)` marks a readable config without the
 * section, where the shared defaults apply.
 */
export const cycle = Effect.gen(function* () {
  const settings = yield* readRetention.pipe(
    Effect.map(Option.some),
    Effect.catchCause((cause) =>
      Effect.logError("Failed to read session retention config", { cause }).pipe(Effect.as(Option.none())),
    ),
  )
  const section = Option.getOrUndefined(settings)
  if (Option.isSome(settings) && (section?.enabled ?? ConfigSessionRetention.DEFAULTS.enabled)) {
    const sessions = yield* Session.Service
    yield* sessions
      .prune({
        olderThanDays: section?.max_age_days ?? ConfigSessionRetention.DEFAULTS.max_age_days,
        archivedOnly: section?.archived_only ?? ConfigSessionRetention.DEFAULTS.archived_only,
      })
      .pipe(Effect.ignoreCause({ log: "Error", message: "Session retention prune failed" }))
  }
  yield* Effect.sleep(
    Duration.minutes(section?.check_interval_minutes ?? ConfigSessionRetention.DEFAULTS.check_interval_minutes),
  )
})

export const node = makeGlobalNode({
  name: "session-retention-sweep",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const host = yield* EnvironmentHost.Service
      // Remote hosts (workerd) never run destructive background sweeps.
      if (!host.available) return
      yield* Effect.forever(cycle).pipe(Effect.forkScoped)
    }),
  ),
  deps: [EnvironmentHost.node, Session.node, Global.node, LocationServiceMap.node],
})
