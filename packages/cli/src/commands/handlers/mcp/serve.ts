import path from "node:path"
import { Effect, Option } from "effect"
import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import {
  serveObjectivesMcpStdio,
  type ObjectivesMcpAdapter,
  type ObjectivesMcpSessionSummary,
} from "@opencode/server/objectives-mcp-route"
import { ObjectivesExternalRpc } from "@opencode/schema/objectives"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { waitForPlugins } from "../../../services/plugin-startup"
import { ServerConnection } from "../../../services/server-connection"

export function makeClientObjectivesMcpAdapter(
  client: OpenCodeClient,
  defaultDirectory: string,
): ObjectivesMcpAdapter {
  const rpc = client.rpc(ObjectivesExternalRpc)
  const warmedDirectories = new Set<string>()

  const ensurePlugins = async (directory: string) => {
    const resolved = path.resolve(directory)
    if (warmedDirectories.has(resolved)) return
    await Effect.runPromise(waitForPlugins(client, resolved))
    warmedDirectories.add(resolved)
  }

  return {
    defaultDirectory: path.resolve(defaultDirectory),
    async getGuide(directory) {
      const resolved = path.resolve(directory)
      await ensurePlugins(resolved)
      return rpc.getGuide({}, { location: { directory: resolved } })
    },
    async listSessions(directory, limit) {
      const resolved = path.resolve(directory)
      const listed = await client.session.list({ directory: resolved, limit: limit ?? 20 })
      return listed.data.map(summarizeSession)
    },
    async createSession(directory, title) {
      const resolved = path.resolve(directory)
      const created = await client.session.create({
        ...(title ? { title } : {}),
        location: { directory: resolved },
      })
      return summarizeSession(created)
    },
    async applyPlanningAction(directory, input) {
      const resolved = path.resolve(directory)
      await ensurePlugins(resolved)
      return rpc.applyPlanningAction(input, { location: { directory: resolved } })
    },
    async getStatus(directory, input) {
      const resolved = path.resolve(directory)
      await ensurePlugins(resolved)
      return rpc.getStatus(input, { location: { directory: resolved } })
    },
    async exportReport(directory, input) {
      const resolved = path.resolve(directory)
      await ensurePlugins(resolved)
      return rpc.exportReport(input, { location: { directory: resolved } })
    },
  }
}

export default Runtime.handler(
  Commands.commands.mcp.commands.serve,
  Effect.fn("cli.mcp.serve")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const defaultDirectory = Option.getOrElse(input.directory, () => process.cwd())
    const adapter = makeClientObjectivesMcpAdapter(client, defaultDirectory)

    yield* Effect.callback<void>((resume) => {
      let closed = false
      const done = () => {
        if (closed) return
        closed = true
        resume(Effect.void)
      }

      const onSignal = () => {
        done()
      }

      process.once("SIGINT", onSignal)
      process.once("SIGTERM", onSignal)
      process.stdin.once("end", done)
      process.stdin.once("close", done)

      void serveObjectivesMcpStdio(adapter)
        .then(({ transport }) => {
          transport.onclose = done
        })
        .catch((error) => {
          process.stderr.write(`opencode mcp serve failed: ${error instanceof Error ? error.message : String(error)}\n`)
          process.exitCode = 1
          done()
        })

      return Effect.sync(() => {
        process.off("SIGINT", onSignal)
        process.off("SIGTERM", onSignal)
        process.stdin.off("end", done)
        process.stdin.off("close", done)
      })
    })
  }),
)

function summarizeSession(entry: {
  readonly id: string
  readonly title?: string
  readonly location?: { readonly directory?: string }
  readonly time?: { readonly updated?: number | string }
  readonly metadata?: Record<string, unknown>
}): ObjectivesMcpSessionSummary {
  const objectives =
    entry.metadata?.objectives && typeof entry.metadata.objectives === "object"
      ? (entry.metadata.objectives as Record<string, unknown>)
      : undefined
  const updatedAt =
    typeof entry.time?.updated === "number"
      ? entry.time.updated
      : typeof entry.time?.updated === "string"
        ? Date.parse(entry.time.updated)
        : undefined
  return {
    id: entry.id,
    title: entry.title,
    directory: entry.location?.directory,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined,
    objectivesStatus: typeof objectives?.status === "string" ? objectives.status : undefined,
    objectivesTitle: typeof objectives?.title === "string" ? objectives.title : undefined,
    approvedByUser: typeof objectives?.approvedByUser === "boolean" ? objectives.approvedByUser : undefined,
    originSessionID: typeof objectives?.originSessionID === "string" ? objectives.originSessionID : undefined,
  }
}
