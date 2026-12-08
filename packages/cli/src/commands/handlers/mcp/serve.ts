import { randomUUID } from "node:crypto"
import path from "node:path"
import readline from "node:readline"
import { Effect, Option } from "effect"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { OBJECTIVES_MCP_PATH } from "@opencode/server/objectives-mcp-route"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { waitForPlugins } from "../../../services/plugin-startup"
import { ServerConnection } from "../../../services/server-connection"

export function buildObjectivesMcpUrl(baseUrl: string, directory: string, exposeMcpTools: boolean): string {
  const url = new URL(OBJECTIVES_MCP_PATH, baseUrl)
  url.searchParams.set("location[directory]", path.resolve(directory))
  if (exposeMcpTools) url.searchParams.set("expose_mcp_tools", "true")
  return url.toString()
}

export function extractJsonRpcPayloads(bodyText: string, contentType: string): string[] {
  const trimmed = bodyText.trim()
  if (!trimmed) return []
  if (!contentType.includes("text/event-stream")) return [trimmed]
  const payloads: string[] = []
  for (const line of trimmed.split("\n")) {
    const clean = line.trim()
    if (!clean.startsWith("data:")) continue
    const data = clean.slice(5).trim()
    if (data) payloads.push(data)
  }
  return payloads
}

export default Runtime.handler(
  Commands.commands.mcp.commands.serve,
  Effect.fn("cli.mcp.serve")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const defaultDirectory = path.resolve(Option.getOrElse(input.directory, () => process.cwd()))
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })

    // Warm Location plugins on the client side before accepting stdio MCP requests.
    yield* waitForPlugins(client, defaultDirectory)

    const targetUrl = buildObjectivesMcpUrl(endpoint.url, defaultDirectory, input.exposeMcpTools)
    const clientId = randomUUID()
    const baseHeaders = {
      ...Service.headers(endpoint),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-opencode-mcp-client-id": clientId,
      ...(input.exposeMcpTools ? { "x-opencode-expose-mcp-tools": "true" } : {}),
    }

    yield* Effect.callback<void>((resume) => {
      let closed = false
      let inFlight = 0
      let inputEnded = false

      const finishIfDone = () => {
        if (closed) return
        if (inputEnded && inFlight === 0) {
          closed = true
          resume(Effect.void)
        }
      }

      const stopNow = () => {
        if (closed) return
        closed = true
        rl.close()
        resume(Effect.void)
      }

      const rl = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      })

      const handleLine = async (rawLine: string) => {
        const line = rawLine.trim()
        if (!line) return
        inFlight += 1
        try {
          const response = await fetch(targetUrl, {
            method: "POST",
            headers: baseHeaders,
            body: line,
          })
          const text = await response.text()
          if (!response.ok) {
            const parsedId = tryReadJsonRpcId(line)
            if (parsedId !== undefined) {
              const errorFrame = JSON.stringify({
                jsonrpc: "2.0",
                id: parsedId,
                error: {
                  code: -32603,
                  message: `OpenCode MCP gateway HTTP ${response.status}: ${text || response.statusText}`,
                },
              })
              process.stdout.write(`${errorFrame}\n`)
            }
            return
          }
          const contentType = response.headers.get("content-type") ?? ""
          const frames = extractJsonRpcPayloads(text, contentType)
          for (const frame of frames) {
            process.stdout.write(`${frame}\n`)
          }
        } catch (error) {
          const parsedId = tryReadJsonRpcId(line)
          if (parsedId !== undefined) {
            const errorFrame = JSON.stringify({
              jsonrpc: "2.0",
              id: parsedId,
              error: {
                code: -32603,
                message: error instanceof Error ? error.message : String(error),
              },
            })
            process.stdout.write(`${errorFrame}\n`)
          }
        } finally {
          inFlight -= 1
          finishIfDone()
        }
      }

      rl.on("line", (line) => {
        void handleLine(line)
      })
      rl.on("close", () => {
        inputEnded = true
        finishIfDone()
      })

      process.once("SIGINT", stopNow)
      process.once("SIGTERM", stopNow)

      return Effect.sync(() => {
        process.off("SIGINT", stopNow)
        process.off("SIGTERM", stopNow)
        rl.close()
      })
    })
  }),
)

function tryReadJsonRpcId(raw: string): string | number | null | undefined {
  try {
    const parsed = JSON.parse(raw) as { id?: unknown }
    if (typeof parsed.id === "string" || typeof parsed.id === "number" || parsed.id === null) {
      return parsed.id
    }
    return undefined
  } catch {
    return undefined
  }
}
