import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Mcp } from "@opencode/core/mcp/index"
import {
  createObjectivesMcpWebHandler,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpDownstreamResource,
  type ObjectivesMcpDownstreamServer,
  type ObjectivesMcpDownstreamTool,
  type ObjectivesMcpSessionSummary,
  type ObjectivesMcpSkillSummary,
} from "@opencode/core/mcp/objectives-server"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Skill } from "@opencode/core/skill"
import {
  ObjectivesExternalRpc,
  type ObjectivesExternalActionOutput,
  type ObjectivesExternalGuideOutput,
  type ObjectivesExternalReportOutput,
  type ObjectivesExternalStatusOutput,
} from "@opencode/schema/objectives"
import { Skill as SkillSchema } from "@opencode/schema/skill"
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

const MAX_TRACKED_CLIENTS = 256

/**
 * Mounts the Streamable HTTP Objectives Protocol & Gateway MCP endpoint at `/api/experimental/mcp/objectives`.
 * Enforces `ServerAuth` and dispatches Objectives Protocol RPCs plus on-demand/transparent proxies for
 * OpenCode's discovered Skills, Instructions, and Downstream MCP servers without blocking on plugin activation.
 */
export const ObjectivesMcpRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const authConfig = yield* ServerAuth.Config
    const locations = yield* LocationServiceMap.Service
    const sessions = yield* Session.Service
    const runtimeContext = yield* Effect.context<never>()
    const acknowledgedClients = new Map<string, string>()

    const runInLocation = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>): Promise<A> => {
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      return Effect.runPromiseWith(runtimeContext)(
        effect.pipe(Effect.provide(locations.get(ref))) as Effect.Effect<A, E, never>,
      )
    }

    const callRpc = <A>(directory: string, method: string, input: unknown): Promise<A> =>
      runInLocation(
        directory,
        Effect.gen(function* () {
          const rpc = yield* Rpc.Service
          return (yield* rpc.call(ObjectivesExternalRpc.id, method, input)) as A
        }),
      )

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
      listSkills: (directory) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const skillService = yield* Skill.Service
            const listed = yield* skillService.list()
            return listed.map(
              (item): ObjectivesMcpSkillSummary => ({
                id: item.id,
                name: item.name,
                description: item.description ?? "",
                source: item.path,
              }),
            )
          }),
        ),
      readSkill: (directory, skillID, file) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const skillService = yield* Skill.Service
            const requestedFile = file ?? "SKILL.md"
            const parsed = Skill.parseFilePath(requestedFile)
            if (!parsed) {
              return yield* Effect.fail(new Error(`Invalid skill file path: ${requestedFile}`))
            }
            const bytes = yield* skillService.read(SkillSchema.ID.make(skillID), parsed)
            return {
              skillID,
              file: requestedFile,
              content: new TextDecoder().decode(bytes),
            }
          }),
        ),
      listInstructions: (directory) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const discovery = yield* InstructionDiscovery.Service
            const listed = yield* discovery.list()
            if (!Array.isArray(listed)) return []
            return listed.map((file) => ({ path: file.path, content: file.content }))
          }),
        ),
      listMcpServers: (directory) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const mcp = yield* Mcp.Service
            const [servers, tools, catalog] = yield* Effect.all([
              mcp.servers(),
              mcp.tools(),
              mcp.resourceCatalog(),
            ])
            const toolCounts = new Map<string, number>()
            for (const tool of tools) {
              toolCounts.set(tool.server, (toolCounts.get(tool.server) ?? 0) + 1)
            }
            const resourceCounts = new Map<string, number>()
            for (const res of catalog.resources) {
              resourceCounts.set(res.server, (resourceCounts.get(res.server) ?? 0) + 1)
            }
            return servers.map(
              (entry): ObjectivesMcpDownstreamServer => ({
                name: entry.name,
                status: entry.status.status,
                ...("error" in entry.status && typeof entry.status.error === "string"
                  ? { error: entry.status.error }
                  : {}),
                toolCount: toolCounts.get(entry.name) ?? 0,
                resourceCount: resourceCounts.get(entry.name) ?? 0,
              }),
            )
          }),
        ),
      listMcpTools: (directory) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const mcp = yield* Mcp.Service
            const tools = yield* mcp.tools()
            return tools.map(
              (tool): ObjectivesMcpDownstreamTool => ({
                server: tool.server,
                name: tool.name,
                description: tool.description,
                inputSchema:
                  tool.inputSchema && typeof tool.inputSchema === "object"
                    ? (tool.inputSchema as Record<string, unknown>)
                    : undefined,
              }),
            )
          }),
        ),
      callMcpTool: (directory, input) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const mcp = yield* Mcp.Service
            return yield* mcp.callTool({
              server: input.server,
              name: input.name,
              args: input.args,
            })
          }),
        ),
      listMcpResources: (directory) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const mcp = yield* Mcp.Service
            const catalog = yield* mcp.resourceCatalog()
            return catalog.resources.map(
              (res): ObjectivesMcpDownstreamResource => ({
                server: res.server,
                uri: res.uri,
                name: res.name,
                description: res.description,
                mimeType: res.mimeType,
              }),
            )
          }),
        ),
      readMcpResource: (directory, input) =>
        runInLocation(
          directory,
          Effect.gen(function* () {
            const mcp = yield* Mcp.Service
            return yield* mcp.readResource({ server: input.server, uri: input.uri })
          }),
        ),
    })

    const handleRequest = Effect.fn("ObjectivesMcpRoute.handle")(function* (
      request: HttpServerRequest.HttpServerRequest,
    ) {
      if (ServerAuth.required(authConfig)) {
        const allowed = yield* authorizedRequest(request, authConfig)
        if (!allowed) return unauthorizedResponse(request)
      }

      const defaultDirectory = requestRef(request).directory
      const query = new URL(request.url, "http://localhost").searchParams
      const exposeMcpTools =
        query.get("expose_mcp_tools") === "true" ||
        query.get("expose_mcp_tools") === "1" ||
        request.headers["x-opencode-expose-mcp-tools"] === "true"
      const rawClientId = request.headers["x-opencode-mcp-client-id"]
      const clientId = typeof rawClientId === "string" && rawClientId.trim() ? rawClientId.trim() : undefined

      if (acknowledgedClients.size > MAX_TRACKED_CLIENTS) {
        const firstKey = acknowledgedClients.keys().next().value
        if (firstKey) acknowledgedClients.delete(firstKey)
      }

      const webRequest = yield* toWebRequest(request)
      const mcpHandler = yield* Effect.promise(() =>
        createObjectivesMcpWebHandler(makeAdapter(defaultDirectory), {
          exposeMcpTools,
          clientId,
          acknowledgedClients,
        }),
      )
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
