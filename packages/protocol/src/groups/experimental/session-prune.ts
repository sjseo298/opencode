import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { SessionPrune } from "@opencode/schema/session-prune"

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const SessionPruneEndpoint = HttpApiEndpoint.post("prune", "/api/experimental/prune", {
  payload: SessionPrune.Request,
  success: SessionPrune.Response,
})
  .annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.prune",
      summary: "Prune old sessions with optional dry-run preview",
      description:
        "Bulk-delete sessions older than a threshold, with optional dry-run preview, project/directory scope, archived-only filter, and active-session protection. Experimental: may change without compatibility guarantees.",
    }),
  )
