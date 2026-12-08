import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import {
  createObjectivesMcpWebHandler,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpSessionSummary,
} from "@opencode/core/mcp/objectives-server"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import {
  ObjectivesExternalRpc,
  type ObjectivesExternalActionOutput,
  type ObjectivesExternalGuideOutput,
  type ObjectivesExternalReportOutput,
  type ObjectivesExternalStatusOutput,
} from "@opencode/schema/objectives"
import { DateTime, Effect, Layer } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "./auth"
import { requestRef } from "./location"
import { authorizedRequest, unauthorizedResponse } from "./middleware/authorization"

export const OBJECTIVES_MCP_PATH = "/api/experimental/mcp/objectives"

export {
  serveObjectivesMcpStdio,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpSessionSummary,
} from "@opencode/core/mcp/objectives-server"

/**
 * Mounts the Streamable HTTP Objectives Protocol MCP endpoint at `/api/experimental/mcp/objectives`.
 * Enforces the server's `ServerAuth` configuration and dispatches each tool/resource call directly
 * through `Session.Service` and the `objectives.external` plugin RPC without blocking on plugin activation.
 */
export const ObjectivesMcpRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const authConfig = yield* ServerAuth.Config
    const locations = yield* LocationServiceMap.Service
    const sessions = yield* Session.Service
    const runtimeContext = yield* Effect.context<never>()

    const callRpc = <A>(directory: string, method: string, input: unknown): Promise<A> => {
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      return Effect.runPromiseWith(runtimeContext)(
        Effect.gen(function* () {
          const rpc = yield* Rpc.Service
          return (yield* rpc.call(ObjectivesExternalRpc.id, method, input)) as A
        }).pipe(Effect.provide(locations.get(ref))),
      )
    }

    const makeAdapter = (defaultDirectory: string): ObjectivesMcpAdapter => ({
      defaultDirectory,
      getGuide: (directory) => callRpc<ObjectivesExternalGuideOutput>(directory, "getGuide", {}),
      listSessions: async (directory, limit) => {
        const listed = await Effect.runPromiseWith(runtimeContext)(
          sessions.list({ directory: AbsolutePath.make(directory), limit: limit ?? 20 }),
        )
        return listed.data.map(summarizeSession)
      },
      createSession: async (directory, title) => {
        const created = await Effect.runPromiseWith(runtimeContext)(
          sessions.create({
            ...(title ? { title } : {}),
            location: { directory: AbsolutePath.make(directory) },
          }),
        )
        return summarizeSession(created)
      },
      applyPlanningAction: (directory, input) =>
        callRpc<ObjectivesExternalActionOutput>(directory, "applyPlanningAction", input),
      getStatus: (directory, input) => callRpc<ObjectivesExternalStatusOutput>(directory, "getStatus", input),
      exportReport: (directory, input) => callRpc<ObjectivesExternalReportOutput>(directory, "exportReport", input),
    })

    const handleRequest = Effect.fn("ObjectivesMcpRoute.handle")(function* (
      request: HttpServerRequest.HttpServerRequest,
    ) {
      if (ServerAuth.required(authConfig)) {
        const allowed = yield* authorizedRequest(request, authConfig)
        if (!allowed) return unauthorizedResponse(request)
      }

      const defaultDirectory = requestRef(request).directory
      const webRequest = yield* toWebRequest(request)
      const mcpHandler = yield* Effect.promise(() => createObjectivesMcpWebHandler(makeAdapter(defaultDirectory)))
      const webResponse = yield* Effect.promise(() => mcpHandler.fetch(webRequest))
      return yield* fromWebResponse(webResponse)
    })

    yield* router.add("*", OBJECTIVES_MCP_PATH, (request) => handleRequest(request))
  }),
)

function summarizeSession(entry: Session.Info): ObjectivesMcpSessionSummary {
  const objectives =
    entry.metadata?.objectives && typeof entry.metadata.objectives === "object"
      ? (entry.metadata.objectives as Record<string, unknown>)
      : undefined
  return {
    id: entry.id,
    title: entry.title,
    directory: entry.location.directory,
    updatedAt: DateTime.toEpochMillis(entry.time.updated),
    objectivesStatus: typeof objectives?.status === "string" ? objectives.status : undefined,
    objectivesTitle: typeof objectives?.title === "string" ? objectives.title : undefined,
    approvedByUser: typeof objectives?.approvedByUser === "boolean" ? objectives.approvedByUser : undefined,
    originSessionID: typeof objectives?.originSessionID === "string" ? objectives.originSessionID : undefined,
  }
}

const toWebRequest = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    headers.set(key, Array.isArray(value) ? value.join(", ") : value)
  }
  const url =
    request.url.startsWith("http://") || request.url.startsWith("https://")
      ? request.url
      : `http://${request.headers.host ?? "localhost"}${request.url.startsWith("/") ? request.url : `/${request.url}`}`
  const hasBody = request.method !== "GET" && request.method !== "HEAD"
  const body = hasBody ? yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0))) : undefined
  return new Request(url, {
    method: request.method,
    headers,
    ...(body && body.byteLength > 0 ? { body } : {}),
  })
})

const fromWebResponse = Effect.fnUntraced(function* (response: Response) {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => {
    headers[key] = value
  })
  const bytes = new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))
  return HttpServerResponse.uint8Array(bytes, {
    status: response.status,
    headers,
  })
})

export const objectivesMcpRouteLayer = (
  services: Layer.Layer<LocationServiceMap.Service | Session.Service>,
  auth: Layer.Layer<ServerAuth.Config>,
) => ObjectivesMcpRoute.pipe(Layer.provide(services), Layer.provide(auth))
