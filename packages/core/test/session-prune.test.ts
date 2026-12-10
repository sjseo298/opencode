import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Layer, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import type { FileSystem } from "@opencode/core/filesystem"
import { Location } from "@opencode/core/location"
import type { LocationServices } from "@opencode/core/location-services"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRetentionSweep } from "@opencode/core/session/retention-sweep"
import { SessionTable } from "@opencode/core/session/sql"
import { Document, type Entry } from "@opencode/schema/config"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { drain } from "./lib/clock"
import { testEffect } from "./lib/effect"

// The sweep reads `session_retention` through the global location's Config only, so a Config-only
// map keeps the unit test off the full instance graph. The cast follows session-compact.test.ts.
let retentionEntries: Effect.Effect<Entry[]> = Effect.succeed([])

const setRetentionEntries = (entries: Effect.Effect<Entry[]>) => {
  retentionEntries = entries
}

const retentionLocationNode = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      return yield* makeLocationServiceMap(() =>
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        Layer.succeed(
          Config.Service,
          Config.Service.of({
            entries: () => retentionEntries,
            changes: () => Stream.never,
          }),
        ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      )
    }),
  ),
  deps: [],
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, Bus.node, Session.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    LocationServiceMap.node.replace(retentionLocationNode),
  ]),
)

const decodeDocument = Schema.decodeUnknownSync(Document)

const retentionEntry = (retention: Record<string, unknown>): Entry =>
  decodeDocument({ type: "document", info: { session_retention: retention } })

// The database is shared by every test in the file, so each test starts from an empty one.
const wipe = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db.delete(SessionTable).run()
})

// Creates a session in a fresh temp directory, backdated to `timeUpdated` (epoch = past every cutoff).
const createSession = (title: string, timeUpdated = 1) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      title,
    })
    const db = (yield* Database.Service).db
    yield* db.update(SessionTable).set({ time_updated: timeUpdated }).where(eq(SessionTable.id, session.id)).run()
    return { sessions, db, session }
  })

const remainingIds = Effect.gen(function* () {
  const database = yield* Database.Service
  const rows = yield* database.db.select({ id: SessionTable.id }).from(SessionTable).all()
  return rows.map((row) => row.id)
})

// advance() takes a synchronous condition; the sweep's prune lands in the real database, so the
// condition is an Effect queried between real macrotasks and TestClock adjusts.
const advanceUntil = (check: Effect.Effect<boolean, EffectDrizzleQueryError, Database.Service>) =>
  Effect.gen(function* () {
    const deadline = performance.now() + 15_000
    while (performance.now() < deadline) {
      if (yield* check) return
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
      yield* TestClock.adjust("500 millis")
    }
    if (yield* check) return
    return yield* Effect.die(new Error("retention sweep condition never became true within 15s"))
  })

// Forks one retention cycle (without the forever loop) so tests drive a single sweep.
const startSweep = SessionRetentionSweep.cycle.pipe(Effect.forkChild({ startImmediately: true }))

describe("Session.prune retention", () => {
  it.effect("includes archived and non-archived sessions when archivedOnly is false", () =>
    Effect.gen(function* () {
      yield* wipe
      const { sessions, db, session: plain } = yield* createSession("Plain")
      const { session: archived } = yield* createSession("Archived")
      yield* sessions.archive(archived.id)
      yield* db.update(SessionTable).set({ time_updated: 1 }).where(eq(SessionTable.id, archived.id)).run()

      const result = yield* sessions.prune({ olderThanDays: 1, archivedOnly: false })

      expect(result.totalPruned).toBe(2)
      expect(result.pruned.find((session) => session.id === archived.id)?.archived).toBe(true)
      expect(result.pruned.find((session) => session.id === plain.id)?.archived).toBe(false)
      expect(yield* remainingIds).toHaveLength(0)
    }),
  )

  it.effect("excludes non-archived sessions when archivedOnly is true", () =>
    Effect.gen(function* () {
      yield* wipe
      const { sessions, session: plain } = yield* createSession("Plain")
      const { session: archived } = yield* createSession("Archived")
      yield* sessions.archive(archived.id)

      const result = yield* sessions.prune({ olderThanDays: 1, archivedOnly: true })

      expect(result.totalPruned).toBe(1)
      expect(result.pruned[0]?.id).toBe(archived.id)
      expect(yield* remainingIds).toEqual([plain.id])
    }),
  )

  it.effect("protects suspended sessions even when they are old enough to prune", () =>
    Effect.gen(function* () {
      yield* wipe
      const { sessions, db, session } = yield* createSession("Suspended")
      yield* db.update(SessionTable).set({ time_suspended: Date.now() }).where(eq(SessionTable.id, session.id)).run()

      const result = yield* sessions.prune({ olderThanDays: 1, archivedOnly: false })

      expect(result.totalPruned).toBe(0)
      expect(yield* remainingIds).toEqual([session.id])
    }),
  )

  it.effect("leaves recent sessions untouched", () =>
    Effect.gen(function* () {
      yield* wipe
      const { sessions, session } = yield* createSession("Recent", Date.now())

      const result = yield* sessions.prune({ olderThanDays: 1, archivedOnly: false })

      expect(result.totalPruned).toBe(0)
      expect(yield* remainingIds).toEqual([session.id])
    }),
  )
})

describe("SessionRetentionSweep cycle", () => {
  it.effect("applies the shared defaults when the session_retention section is absent", () =>
    Effect.gen(function* () {
      setRetentionEntries(Effect.succeed([]))
      yield* wipe
      const { sessions } = yield* createSession("Old plain")
      const { session: oldArchived } = yield* createSession("Old archived")
      yield* sessions.archive(oldArchived.id)
      const { session: recent } = yield* createSession("45 days", Date.now() - 45 * 24 * 60 * 60 * 1000)

      yield* startSweep
      // Defaults: enabled, 60 days, archived_only false — the 45-day session survives.
      yield* advanceUntil(remainingIds.pipe(Effect.map((ids) => ids.length === 1 && ids[0] === recent.id)))

      yield* drain
    }),
  )

  it.effect("prunes nothing when retention is disabled", () =>
    Effect.gen(function* () {
      setRetentionEntries(Effect.succeed([retentionEntry({ enabled: false, max_age_days: 1 })]))
      yield* wipe
      const { session } = yield* createSession("Old")

      yield* startSweep
      yield* drain

      expect(yield* remainingIds).toEqual([session.id])
    }),
  )

  it.effect("honors max_age_days and archived_only from the config section", () =>
    Effect.gen(function* () {
      setRetentionEntries(Effect.succeed([retentionEntry({ max_age_days: 1, archived_only: true })]))
      yield* wipe
      const { sessions, session: oldPlain } = yield* createSession("Old plain")
      const { session: oldArchived } = yield* createSession("Old archived")
      yield* sessions.archive(oldArchived.id)
      const { session: recent } = yield* createSession("Recent", Date.now())

      yield* startSweep
      yield* advanceUntil(remainingIds.pipe(Effect.map((ids) => ids.length === 2 && ids.includes(recent.id))))

      const ids = yield* remainingIds
      expect(ids).not.toContain(oldArchived.id)
      expect(ids).toContain(recent.id)
      expect(ids).toContain(oldPlain.id)
    }),
  )

  it.effect("skips the prune when the config cannot be read", () =>
    Effect.gen(function* () {
      setRetentionEntries(Effect.die(new Error("unreadable config")))
      yield* wipe
      const { session } = yield* createSession("Old")

      yield* startSweep
      yield* drain

      expect(yield* remainingIds).toEqual([session.id])
    }),
  )
})