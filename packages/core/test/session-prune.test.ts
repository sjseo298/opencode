import { describe, expect } from "bun:test"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/core/schema"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionTable } from "@opencode/core/session/sql"
import { Session as SessionService } from "@opencode/core/session"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionService.node]), []),
)

const projectID = Project.ID.make("prune-project")
const oldSessionID = Session.ID.make("ses_old")
const recentSessionID = Session.ID.make("ses_recent")
const archivedSessionID = Session.ID.make("ses_archived")

const now = Date.now()
const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000
const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000

describe("Session.prune", () => {
  it.effect("dry-run returns eligible sessions without deleting them", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const session = yield* SessionService.Service

      // Setup: insert test data
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: AbsolutePath.make("/prune"), name: "prune", sandboxes: [] })
        .run()
        .pipe(Effect.orDie)

      yield* db
        .insert(SessionTable)
        .values([
          {
            id: oldSessionID,
            project_id: projectID,
            slug: "old",
            directory: "/prune",
            version: "test",
            time_created: thirtyDaysAgo,
            time_updated: thirtyDaysAgo,
          },
          {
            id: recentSessionID,
            project_id: projectID,
            slug: "recent",
            directory: "/prune",
            version: "test",
            time_created: fiveDaysAgo,
            time_updated: fiveDaysAgo,
          },
        ])
        .run()
        .pipe(Effect.orDie)

      // Execute: dry-run prune for sessions older than 14 days
      const result = yield* session.prune({
        olderThanDays: 14,
        dryRun: true,
      })

      // Verify: old session is listed, recent is not
      expect(result.dryRun).toBe(true)
      expect(result.totalPruned).toBe(1)
      expect(result.pruned.length).toBe(1)
      expect(result.pruned[0]!.id).toBe(oldSessionID)

      // Verify: sessions still exist in database
      const oldSession = yield* db.select().from(SessionTable).where(eq(SessionTable.id, oldSessionID)).get().pipe(Effect.orDie)
      const recentSession = yield* db.select().from(SessionTable).where(eq(SessionTable.id, recentSessionID)).get().pipe(Effect.orDie)
      expect(oldSession).toBeDefined()
      expect(recentSession).toBeDefined()
    }),
  )

  it.effect("execute removes eligible sessions", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const session = yield* SessionService.Service

      // Setup: insert test data
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: AbsolutePath.make("/prune"), name: "prune", sandboxes: [] })
        .run()
        .pipe(Effect.orDie)

      yield* db
        .insert(SessionTable)
        .values([
          {
            id: oldSessionID,
            project_id: projectID,
            slug: "old",
            directory: "/prune",
            version: "test",
            time_created: thirtyDaysAgo,
            time_updated: thirtyDaysAgo,
          },
          {
            id: recentSessionID,
            project_id: projectID,
            slug: "recent",
            directory: "/prune",
            version: "test",
            time_created: fiveDaysAgo,
            time_updated: fiveDaysAgo,
          },
        ])
        .run()
        .pipe(Effect.orDie)

      // Execute: prune sessions older than 14 days
      const result = yield* session.prune({
        olderThanDays: 14,
        dryRun: false,
      })

      // Verify: old session is listed as pruned
      expect(result.dryRun).toBe(false)
      expect(result.totalPruned).toBe(1)
      expect(result.pruned[0]!.id).toBe(oldSessionID)

      // Verify: old session is deleted from database
      const oldSession = yield* db.select().from(SessionTable).where(eq(SessionTable.id, oldSessionID)).get().pipe(Effect.orDie)
      const recentSession = yield* db.select().from(SessionTable).where(eq(SessionTable.id, recentSessionID)).get().pipe(Effect.orDie)
      expect(oldSession).toBeUndefined()
      expect(recentSession).toBeDefined()
    }),
  )

  it.effect("respects archivedOnly filter", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const session = yield* SessionService.Service

      // Setup: insert archived and non-archived old sessions
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: AbsolutePath.make("/prune"), name: "prune", sandboxes: [] })
        .run()
        .pipe(Effect.orDie)

      yield* db
        .insert(SessionTable)
        .values([
          {
            id: oldSessionID,
            project_id: projectID,
            slug: "old-non-archived",
            directory: "/prune",
            version: "test",
            time_created: thirtyDaysAgo,
            time_updated: thirtyDaysAgo,
          },
          {
            id: archivedSessionID,
            project_id: projectID,
            slug: "old-archived",
            directory: "/prune",
            version: "test",
            time_created: thirtyDaysAgo,
            time_updated: thirtyDaysAgo,
            time_archived: thirtyDaysAgo,
          },
        ])
        .run()
        .pipe(Effect.orDie)

      // Execute: prune only archived sessions older than 14 days
      const result = yield* session.prune({
        olderThanDays: 14,
        archivedOnly: true,
        dryRun: true,
      })

      // Verify: only archived session is listed
      expect(result.totalPruned).toBe(1)
      expect(result.pruned[0]!.id).toBe(archivedSessionID)
      expect(result.pruned[0]!.archived).toBe(true)
    }),
  )

  it.effect("excludes sessions in excludeSessionIDs list", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const session = yield* SessionService.Service

      // Setup: insert two old sessions
      yield* db
        .insert(ProjectTable)
        .values({ id: projectID, worktree: AbsolutePath.make("/prune"), name: "prune", sandboxes: [] })
        .run()
        .pipe(Effect.orDie)

      yield* db
        .insert(SessionTable)
        .values([
          {
            id: oldSessionID,
            project_id: projectID,
            slug: "old-1",
            directory: "/prune",
            version: "test",
            time_created: thirtyDaysAgo,
            time_updated: thirtyDaysAgo,
          },
          {
            id: archivedSessionID,
            project_id: projectID,
            slug: "old-2",
            directory: "/prune",
            version: "test",
            time_created: thirtyDaysAgo,
            time_updated: thirtyDaysAgo,
          },
        ])
        .run()
        .pipe(Effect.orDie)

      // Execute: prune sessions older than 14 days, excluding one
      const result = yield* session.prune({
        olderThanDays: 14,
        excludeSessionIDs: [oldSessionID],
        dryRun: true,
      })

      // Verify: only the non-excluded session is listed
      expect(result.totalPruned).toBe(1)
      expect(result.pruned[0]!.id).toBe(archivedSessionID)
    }),
  )
})
