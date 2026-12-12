import { Bus } from "@opencode/core/bus"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Plugin } from "@opencode/core/plugin/service"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Mcp } from "@opencode/core/mcp/index"
import { ConversationFormat } from "@opencode/core/mcp/conversation-format"
import {
  createObjectivesMcpWebHandler,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpGetConversationInput,
  type ObjectivesMcpGetConversationOutput,
  type ObjectivesMcpDownstreamResource,
  type ObjectivesMcpDownstreamServer,
  type ObjectivesMcpDownstreamTool,
  type ObjectivesMcpPostMessageInput,
  type ObjectivesMcpPostMessageOutput,
  type ObjectivesMcpSessionSummary,
  type ObjectivesMcpSkillSummary,
} from "@opencode/core/mcp/objectives-server"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Skill } from "@opencode/core/skill"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import {
  ObjectivesExternalRpc,
  type ObjectivesExternalActionOutput,
  type ObjectivesExternalGuideOutput,
  type ObjectivesExternalReportOutput,
  type ObjectivesExternalStatusOutput,
} from "@opencode/schema/objectives"
import { Provider } from "@opencode/schema/provider"
import { NonNegativeInt } from "@opencode/schema/schema"
import { SessionID } from "@opencode/schema/session-id"
import { Skill as SkillSchema } from "@opencode/schema/skill"
import { SubscriptionQuotaRpc } from "@opencode/schema/subscription-quota"
import { Context, DateTime, Effect, Layer, Option } from "effect"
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
const MCP_QUOTA_MIN_INTERVAL_MS = 60_000

/**
 * Mounts the Streamable HTTP Objectives Protocol & Gateway MCP endpoint at `/api/experimental/mcp/objectives`.
 * Enforces `ServerAuth` and dispatches Objectives Protocol RPCs plus on-demand/transparent proxies for
 * OpenCode's discovered Skills, Instructions, and Downstream MCP servers without blocking on plugin activation.
 */
export const ObjectivesMcpRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const authConfig = yield* ServerAuth.Config
    const bus = yield* Bus.Service
    const locations = yield* LocationServiceMap.Service
    const sessions = yield* Session.Service
    const runtimeContext = yield* Effect.context<never>()
    const acknowledgedClients = new Map<string, string>()

    const isSessionActive = (sessionID: SessionID): Promise<boolean> =>
      Effect.runPromiseWith(runtimeContext)(sessions.active.pipe(Effect.map((set) => set.has(sessionID))))

    const resolveTargetSessionID = async (
      directory: string,
      requestedSessionID: string,
      followHandoff: boolean,
    ): Promise<string> => {
      if (!followHandoff) return requestedSessionID
      const listed = await Effect.runPromiseWith(runtimeContext)(
        sessions.list({ directory: AbsolutePath.make(directory), limit: 200 }),
      ).catch(() => undefined)
      if (!listed) return requestedSessionID
      const visited = new Set<string>([requestedSessionID])
      let cursor = requestedSessionID
      while (true) {
        const child = listed.data.find((entry) => {
          if (visited.has(entry.id)) return false
          const obj = entry.metadata?.objectives
          if (!obj || typeof obj !== "object") return false
          return (obj as Record<string, unknown>).originSessionID === cursor
        })
        if (!child) break
        visited.add(child.id)
        cursor = child.id
      }
      return cursor
    }

    const runInLocation = <A, E, R>(directory: string, effect: Effect.Effect<A, E, R>): Promise<A> => {
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      return Effect.runPromiseWith(runtimeContext)(
        effect.pipe(Effect.provide(locations.get(ref))) as Effect.Effect<A, E, never>,
      )
    }

    const callRpc = <A>(directory: string, method: string, input: unknown): Promise<A> => {
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      return Effect.runPromiseWith(runtimeContext)(
        // Boot the full Location context (worktree.ts pattern): building it runs the plugin
        // supervisor's first activation; then wait for readiness and run the RPC in that context.
        // A bare rpc.call on a cold Location fails with 'RPC is unavailable: objectives.external'
        // before built-in plugins register their RPCs.
        Effect.gen(function* () {
          const context = yield* locations.contextEffect(ref)
          yield* Context.get(context, Plugin.Service).awaitActivation
          const rpc = Context.get(context, Rpc.Service)
          return (yield* rpc.call(ObjectivesExternalRpc.id, method, input)) as A
        }).pipe(Effect.scoped) as Effect.Effect<A, unknown, never>,
      )
    }

    const touchSubscriptionQuota = (directory: string, sessionID: string, minIntervalMs?: number) => {
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      void Effect.runPromiseWith(runtimeContext)(
        Effect.gen(function* () {
          const context = yield* locations.contextEffect(ref)
          const rpc = Context.get(context, Rpc.Service)
          yield* rpc
            .call(SubscriptionQuotaRpc.id, "refresh", {
              sessionID,
              ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
            })
            .pipe(Effect.ignore)
        }).pipe(Effect.scoped, Effect.ignore),
      ).catch(() => undefined)
    }

    const makeAdapter = (defaultDirectory: string): ObjectivesMcpAdapter => ({
      defaultDirectory,
      getGuide: (directory) => callRpc<ObjectivesExternalGuideOutput>(directory, "getGuide", {}),
      listSessions: async (directory, limit) => {
        const listed = await Effect.runPromiseWith(runtimeContext)(
          sessions.list({ directory: AbsolutePath.make(directory), limit: limit ?? 20 }),
        )
        return Promise.all(
          listed.data.map(async (entry) => summarizeSession(entry, await isSessionActive(entry.id))),
        )
      },
      createSession: async (directory, title) => {
        const created = await Effect.runPromiseWith(runtimeContext)(
          sessions.create({
            ...(title ? { title } : {}),
            location: { directory: AbsolutePath.make(directory) },
          }),
        )
        touchSubscriptionQuota(directory, created.id, MCP_QUOTA_MIN_INTERVAL_MS)
        return summarizeSession(created)
      },
      applyPlanningAction: async (directory, input) => {
        const targetID = await resolveTargetSessionID(directory, input.sessionID, input.followHandoff !== false)
        if (input.action !== "audit") {
          const active = await isSessionActive(SessionID.make(targetID))
          if (active) {
            return {
              ok: false,
              sessionID: targetID,
              message:
                `Session ${targetID} is currently executing in OpenCode. Wait until it becomes idle before mutating objectives via MCP.`,
              error: "SESSION_BUSY",
            }
          }
        }
        const result = await callRpc<ObjectivesExternalActionOutput>(directory, "applyPlanningAction", input)
        const minIntervalMs =
          input.action === "present_plan" || input.action === "complete_primary"
            ? undefined
            : MCP_QUOTA_MIN_INTERVAL_MS
        touchSubscriptionQuota(directory, targetID, minIntervalMs)
        return result
      },
      getStatus: (directory, input) => {
        touchSubscriptionQuota(directory, input.sessionID, MCP_QUOTA_MIN_INTERVAL_MS)
        return callRpc<ObjectivesExternalStatusOutput>(directory, "getStatus", input)
      },
      exportReport: (directory, input) => {
        touchSubscriptionQuota(directory, input.sessionID, MCP_QUOTA_MIN_INTERVAL_MS)
        return callRpc<ObjectivesExternalReportOutput>(directory, "exportReport", input)
      },
      postMessage: async (directory, input: ObjectivesMcpPostMessageInput): Promise<ObjectivesMcpPostMessageOutput> => {
        const targetSessionID = await resolveTargetSessionID(
          directory,
          input.sessionID,
          input.followHandoff !== false,
        )
        const sessionID = SessionID.make(targetSessionID)
        const exists = await Effect.runPromiseWith(runtimeContext)(
          sessions.get(sessionID).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ),
        )
        if (!exists) {
          return {
            ok: false,
            sessionID: targetSessionID,
            message: `Session ${targetSessionID} was not found.`,
            error: "NOT_FOUND",
          }
        }
        const active = await isSessionActive(sessionID)
        if (active) {
          return {
            ok: false,
            sessionID: targetSessionID,
            message:
              `Session ${targetSessionID} is currently streaming in OpenCode. Retry once the session is idle so the external agent message does not interrupt the active step.`,
            error: "SESSION_BUSY",
          }
        }
        const assistantMessageID = SessionMessage.ID.create()
        const agentName = input.agent?.trim() || "external"
        const agent = Agent.ID.make(agentName)
        const providerID = input.model?.providerID?.trim() || "mcp"
        const modelID = input.model?.id?.trim() || "external-agent"
        const variant = input.model?.variant?.trim() || undefined
        const model = Model.Ref.make({
          providerID: Provider.ID.make(providerID),
          id: Model.ID.make(modelID),
          ...(variant ? { variant: Model.VariantID.make(variant) } : {}),
        })
        const metadata = {
          source: "external_mcp",
          author: agentName,
        }
        const started = NonNegativeInt.make(Date.now())
        const ordinal = NonNegativeInt.make(0)
        await Effect.runPromiseWith(runtimeContext)(
          bus.publishAll([
            [
              SessionEvent.Step.Started,
              {
                sessionID,
                assistantMessageID,
                agent,
                model,
                started,
              },
              { metadata },
            ],
            [
              SessionEvent.Text.Started,
              {
                sessionID,
                assistantMessageID,
                ordinal,
              },
            ],
            [
              SessionEvent.Text.Ended,
              {
                sessionID,
                assistantMessageID,
                ordinal,
                text: input.text,
              },
            ],
            [
              SessionEvent.Step.Ended,
              {
                sessionID,
                assistantMessageID,
                finish: "stop",
                cost: Money.USD.make(0),
                tokens: {
                  input: 0,
                  output: 0,
                  reasoning: 0,
                  cache: { read: 0, write: 0 },
                },
              },
            ],
          ]),
        )
        touchSubscriptionQuota(directory, targetSessionID, MCP_QUOTA_MIN_INTERVAL_MS)
        return {
          ok: true,
          sessionID: targetSessionID,
          messageID: assistantMessageID,
          agent: agentName,
          model: { providerID, id: modelID, ...(variant ? { variant } : {}) },
          message: `Assistant message ${assistantMessageID} published to session ${targetSessionID}.`,
        }
      },
      getConversation: async (
        directory,
        input: ObjectivesMcpGetConversationInput,
      ): Promise<ObjectivesMcpGetConversationOutput> => {
        const targetSessionID = await resolveTargetSessionID(
          directory,
          input.sessionID,
          input.followHandoff,
        )
        const sessionID = SessionID.make(targetSessionID)
        const exists = await Effect.runPromiseWith(runtimeContext)(
          sessions.get(sessionID).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ),
        )
        if (!exists) {
          return {
            ok: false,
            sessionID: targetSessionID,
            error: "NOT_FOUND",
            message: `Session ${targetSessionID} was not found.`,
          }
        }
        // since_compaction -> Session.context (already resolves from the latest completed compaction, or the
        // beginning when none); full -> the entire durable transcript. Both read chronological (oldest first),
        // which is the order ConversationFormat expects.
        const source =
          input.scope === "full" ? sessions.messages({ sessionID, order: "asc" }) : sessions.context(sessionID)
        const loaded = await Effect.runPromiseWith(runtimeContext)(source.pipe(Effect.option))
        if (Option.isNone(loaded)) {
          return {
            ok: false,
            sessionID: targetSessionID,
            error: "READ_FAILED",
            message: `Failed to read the conversation of session ${targetSessionID}.`,
          }
        }
        const view = ConversationFormat.formatConversation(loaded.value, {
          tools: input.tools,
          toolNames: input.toolNames,
          includeReasoning: input.includeReasoning,
          includeSystem: input.includeSystem,
          maxCharsPerMessage: input.maxCharsPerMessage,
          maxToolOutputChars: input.maxToolOutputChars,
          maxTotalChars: input.maxTotalChars,
          limit: input.limit,
          offset: input.offset,
          order: input.order,
        })
        touchSubscriptionQuota(directory, targetSessionID, MCP_QUOTA_MIN_INTERVAL_MS)
        return { ok: true, sessionID: targetSessionID, ...view }
      },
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

function summarizeSession(entry: Session.Info, isBusy = false): ObjectivesMcpSessionSummary {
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
    isBusy,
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
  services: Layer.Layer<Bus.Service | LocationServiceMap.Service | Session.Service>,
  auth: Layer.Layer<ServerAuth.Config>,
) => ObjectivesMcpRoute.pipe(Layer.provide(services), Layer.provide(auth))
