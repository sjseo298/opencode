import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Duration, Effect, Layer, Stream } from "effect"
import { App } from "@opencode/core/app"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Reference } from "@opencode/core/reference"
import { HomeMemoryRpc } from "@opencode/schema/home-memory"
import { AbsolutePath } from "@opencode/schema/schema"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Bus } from "../../src/bus"
import { eq, sql } from "drizzle-orm"
import { Database } from "../../src/database/database"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "../../src/session/execution"
import { SessionMessageTable, SessionTable } from "../../src/session/sql"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makeLocationServiceMap } from "../fixture/location-service-map"

const unexpected = (pkg: string) =>
  Effect.fail(new Npm.InstallFailedError({ add: [pkg], dir: "", cause: new Error(`Unexpected Npm call: ${pkg}`) }))

const instances = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const map = yield* makeLocationServiceMap(
        (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
        { idleTimeToLive: Duration.infinity },
      )
      const bindings: LayerNode.Replacements = [
        App.node.replace(App.configured({ channel: "dev" })),
        Global.node.replace(Layer.succeed(Global.Service, global)),
        offlineModels,
        ConfigPluginSource.node.replace(
          Layer.succeed(
            ConfigPluginSource.Service,
            ConfigPluginSource.Service.of({ operations: () => Effect.succeed([]), changes: () => Stream.never }),
          ),
        ),
        Npm.node.replace(
          Layer.succeed(
            Npm.Service,
            Npm.Service.of({
              add: unexpected,
              resolve: (name) => Effect.succeed({ directory: "", name }),
              check: () => Effect.succeed(false),
              update: unexpected,
              follows: () => Effect.succeed(false),
              reject: () => Effect.succeed(false),
              which: () => Effect.undefined,
            }),
          ),
        ),
        LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
        Instance.node.replace(
          Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
        ),
      ]
      return map
    }),
  ),
  deps: [Global.node],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Global.node, Database.node, Bus.node, SdkPlugins.node, Session.node, LocationServiceMap.node]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      LocationServiceMap.node.replace(instances),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)

const references = (directory: string) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const service = yield* Reference.Service
      const location = yield* Location.Service
      return { list: yield* service.list(), project: location.project.id }
    }).pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
    )
  })

describe("HomeMemoryPlugin", () => {
  it.live("gives sessions across projects the same personal workspace", () =>
    Effect.gen(function* () {
      const project = yield* tmpdirScoped()
      const homeResult = yield* references(Global.Path.home)
      const projectResult = yield* references(project.path)
      const homeMemory = homeResult.list.find((reference) => reference.name === "files")
      const projectMemory = projectResult.list.find((reference) => reference.name === "files")
      const directory = homeMemory?.path ?? ""

      expect(directory.endsWith(path.join("data", "files"))).toBe(true)
      expect(projectMemory?.path).toBe(homeMemory?.path)
      expect(homeMemory?.description).toContain(path.join(directory, "memory", "projects"))
      expect(homeMemory?.description).toContain(path.join(directory, "scripts"))
      expect(homeMemory?.description).toContain(path.join("config", "skills", "<name>", "SKILL.md"))

      const folders = yield* Effect.promise(() => fs.readdir(directory))
      expect(folders.toSorted()).toEqual(["docs", "memory", "scripts"])
      const memoryFolders = yield* Effect.promise(() => fs.readdir(path.join(directory, "memory")))
      expect(memoryFolders).toContain("projects")
    }).pipe(Effect.provideService(Flag.Overrides, "home_memory")),
  )

  it.live("is enabled by default in dev builds without explicit opt-in", () =>
    Effect.gen(function* () {
      const project = yield* tmpdirScoped()
      const homeResult = yield* references(Global.Path.home)
      const projectResult = yield* references(project.path)
      expect(homeResult.list.map((reference) => reference.name)).toContain("files")
      expect(projectResult.list.map((reference) => reference.name)).toContain("files")
    }).pipe(Effect.provideService(Flag.Overrides, undefined)),
  )

  it.live("stays off when the flag is off", () =>
    Effect.gen(function* () {
      const project = yield* tmpdirScoped()
      const homeResult = yield* references(Global.Path.home)
      const projectResult = yield* references(project.path)
      expect(homeResult.list.map((reference) => reference.name)).not.toContain("files")
      expect(projectResult.list.map((reference) => reference.name)).not.toContain("files")
    }).pipe(Effect.provideService(Flag.Overrides, "-home_memory")),
  )

  it.live("lists, reads, and clears collected files via HomeMemoryRpc even when flag is off", () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const filesDir = path.join(global.data, "files", "memory")
      yield* Effect.promise(() => fs.mkdir(filesDir, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(filesDir, "notes.md"), "hello memory"))

      const locations = yield* LocationServiceMap.Service
      const result = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const rpc = yield* Rpc.Service
        const before = yield* rpc.client(HomeMemoryRpc).status({})
        const doc = yield* rpc.client(HomeMemoryRpc).read({ path: "memory/notes.md" })
        const cleared = yield* rpc.client(HomeMemoryRpc).clear({})
        const after = yield* rpc.client(HomeMemoryRpc).status({})
        return { before, doc, cleared, after }
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(Global.Path.home) }))),
      )

      expect(result.before.files.map((item) => item.path)).toEqual(["memory/notes.md"])
      expect(result.doc.content).toBe("hello memory")
      expect(result.cleared.deleted).toBe(1)
      expect(result.after.files).toHaveLength(0)
    }).pipe(Effect.provideService(Flag.Overrides, "-home_memory")),
  )

  it.live("enforces 10-minute idle gate, dismissPrompt, and once-per-day interactive runNow", () =>
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      const db = yield* Database.Service

      const result = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const sessionService = yield* Session.Service
        const rpc = yield* Rpc.Service
        const locationRef = Location.Ref.make({ directory: AbsolutePath.make(Global.Path.home) })

        // Create a recent user session with a user message, updated 2 minutes ago -> must NOT prompt yet (< 10 min idle).
        const recent = yield* sessionService.create({ location: locationRef, title: "Active work" })
        const twoMinAgo = Date.now() - 2 * 60 * 1000
        yield* db.db
          .insert(SessionMessageTable)
          .values({
            id: SessionMessage.ID.make("msg_home_memory_test_1"),
            session_id: recent.id,
            type: "user",
            seq: 1,
            time_created: twoMinAgo,
            time_updated: twoMinAgo,
            data: {
              text: "Please remember I prefer concise TypeScript and zero mocks.",
              time: { created: twoMinAgo },
            },
          })
          .run()
        yield* db.db.run(sql`UPDATE session_v2 SET time_updated = ${twoMinAgo}, time_idle = ${twoMinAgo} WHERE id = ${recent.id}`)
        const tooFresh = yield* rpc.client(HomeMemoryRpc).status({})

        // Backdate the session to 12 minutes ago -> idle gate passes, promptPending becomes true.
        const twelveMinAgo = Date.now() - 12 * 60 * 1000
        yield* db.db.run(sql`UPDATE session_v2 SET time_updated = ${twelveMinAgo}, time_idle = ${twelveMinAgo} WHERE id = ${recent.id}`)
        const ready = yield* rpc.client(HomeMemoryRpc).status({})

        // Dismissing the daily prompt hides promptPending, while manual run stays available today.
        yield* rpc.client(HomeMemoryRpc).dismissPrompt({})
        const afterDismiss = yield* rpc.client(HomeMemoryRpc).status({})

        // Manual run starts a visible (non-archived) interactive session and enforces once-per-day limit.
        const firstRun = yield* rpc.client(HomeMemoryRpc).runNow({})
        const createdSession = firstRun.sessionID
          ? yield* db.db
              .select()
              .from(SessionTable)
              .where(eq(SessionTable.id, SessionID.make(firstRun.sessionID)))
              .get()
          : undefined
        const secondRun = yield* rpc.client(HomeMemoryRpc).runNow({})
        const afterRun = yield* rpc.client(HomeMemoryRpc).status({})

        return { tooFresh, ready, afterDismiss, firstRun, createdSession, secondRun, afterRun }
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(Global.Path.home) }))),
      )

      expect(result.tooFresh.enabled).toBe(true)
      expect(result.tooFresh.idleMinutes).toBe(10)
      expect(result.tooFresh.promptPending).toBe(false)
      expect(result.tooFresh.idleRemainingMs).toBeGreaterThan(0)

      expect(result.ready).toMatchObject({
        promptPending: true,
        idleMinutes: 10,
        idleRemainingMs: 0,
        canRunManuallyToday: true,
      })
      expect(result.ready.recentConversations).toBeGreaterThanOrEqual(1)

      expect(result.afterDismiss.promptPending).toBe(false)
      expect(result.afterDismiss.canRunManuallyToday).toBe(true)

      expect(result.firstRun.started).toBe(true)
      expect(result.firstRun.sessionID).toBeTruthy()
      expect(result.createdSession?.title?.startsWith("Memory maintenance (")).toBe(true)
      expect(result.createdSession?.time_archived).toBeNull()

      // Manual run stays available whenever the user wants to launch another review,
      // while the automatic daily prompt stays suppressed for the rest of the day.
      expect(result.secondRun.started).toBe(true)
      expect(result.secondRun.sessionID).toBeTruthy()
      expect(result.afterRun.promptPending).toBe(false)
      expect(result.afterRun.canRunManuallyToday).toBe(true)
    }).pipe(Effect.provideService(Flag.Overrides, "home_memory")),
  )
})
