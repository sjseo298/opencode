export * as SessionPrune from "./session-prune.js"

import { Schema } from "effect"
import { AbsolutePath, optional, PositiveInt } from "./schema.js"
import { Project } from "./project.js"
import { SessionID } from "./session-id.js"

/** Request parameters for pruning old sessions. */
export const Request = Schema.Struct({
  olderThanDays: PositiveInt.annotate({
    description: "Delete sessions older than this many days",
  }),
  project: Project.ID.pipe(optional).annotate({
    description: "Limit pruning to a specific project. Omit to prune across all projects",
  }),
  directory: AbsolutePath.pipe(optional).annotate({
    description: "Limit pruning to a specific directory. Mutually exclusive with project",
  }),
  archivedOnly: Schema.Boolean.pipe(optional).annotate({
    description: "Only delete archived sessions. Defaults to false",
  }),
  dryRun: Schema.Boolean.pipe(optional).annotate({
    description: "Preview what would be deleted without actually deleting. Defaults to false",
  }),
  excludeSessionIDs: Schema.Array(SessionID).pipe(optional).annotate({
    description: "Session IDs to exclude from pruning (e.g., active sessions)",
  }),
}).annotate({ identifier: "SessionPrune.Request" })
export interface Request extends Schema.Schema.Type<typeof Request> {}

/** Summary of a single session that was pruned or would be pruned. */
export const PrunedSession = Schema.Struct({
  id: SessionID,
  title: Schema.String.pipe(optional),
  projectID: Project.ID,
  createdAt: Schema.Finite.annotate({
    description: "Unix timestamp in milliseconds when the session was created",
  }),
  updatedAt: Schema.Finite.annotate({
    description: "Unix timestamp in milliseconds when the session was last updated",
  }),
  archived: Schema.Boolean.annotate({
    description: "Whether the session was archived",
  }),
}).annotate({ identifier: "SessionPrune.PrunedSession" })
export interface PrunedSession extends Schema.Schema.Type<typeof PrunedSession> {}

/** Response from a prune operation, listing what was deleted or would be deleted. */
export const Response = Schema.Struct({
  pruned: Schema.Array(PrunedSession).annotate({
    description: "Sessions that were pruned (or would be pruned in dry-run mode)",
  }),
  totalPruned: Schema.Finite.annotate({
    description: "Total number of sessions pruned",
  }),
  dryRun: Schema.Boolean.annotate({
    description: "Whether this was a dry-run preview",
  }),
}).annotate({ identifier: "SessionPrune.Response" })
export interface Response extends Schema.Schema.Type<typeof Response> {}
