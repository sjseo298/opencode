import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { OBJECTIVES_MCP_PATH } from "../src/objectives-mcp-route"

describe("Streamable HTTP Objectives MCP route", () => {
  it.live("enforces server password auth and serves MCP tools/list and resources/list", () =>
    Effect.gen(function* () {
      const password = "mcp-secret-password"
      const handler = yield* ServerFetch.make({ password })

      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      })

      // Unauthenticated request is rejected with 401
      const unauth = yield* Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${OBJECTIVES_MCP_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body,
          }),
        ),
      )
      expect(unauth.status).toBe(401)

      // Authenticated request returns the Objectives MCP tool catalog
      const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
      const authed = yield* Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${OBJECTIVES_MCP_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: authHeader,
            },
            body,
          }),
        ),
      )
      expect(authed.status).toBe(200)
      const text = yield* Effect.promise(() => authed.text())
      expect(text).toContain("objectives_get_protocol_guide")
      expect(text).toContain("objectives_present_plan")
      expect(text).toContain("objectives_complete_primary")
      expect(text).toContain("objectives_post_message")
      expect(text).toContain("objectives_get_status")
    }),
  )

  it.live("publishes external agent messages as assistant messages (never user messages)", () =>
    Effect.gen(function* () {
      const handler = yield* ServerFetch.make({
        models: { fetch: false },
        // Isolate from the user's global config: without this, llamacpp discovery from
        // ~/.config/opencode/opencode.jsonc phones home over mDNS during plugin activation.
        config: { directory: process.cwd(), claude: false, content: JSON.stringify({}) },
      })
      const callMcp = (id: number, name: string, args: Record<string, unknown>): Promise<{
        result?: { content: Array<{ text: string }>; isError?: boolean }
        error?: { code: number; message: string }
      }> =>
        Effect.runPromise(
          Effect.promise(async () => {
          const response = await handler(
            new Request(`http://opencode.local${OBJECTIVES_MCP_PATH}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id,
                method: "tools/call",
                params: { name, arguments: args },
              }),
            }),
          )
          const raw = await response.text()
          const line = raw
            .split("\n")
            .map((entry) => entry.trim())
            .find((entry) => entry.startsWith("data:"))
          const json = line ? line.slice(5).trim() : raw.trim()
          return JSON.parse(json) as { result?: { content: Array<{ text: string }>; isError?: boolean }; error?: { code: number; message: string } }
          }),
        )

      // The external objectives RPC is registered asynchronously during plugin load (same warm-up
      // strategy as the CLI stdio bridge's waitForPlugins); retry until available on the real clock.
      const callMcpReady = async (id: number, name: string, args: Record<string, unknown>) => {
        let res: Awaited<ReturnType<typeof callMcp>> | undefined
        for (let attempt = 0; attempt < 8; attempt += 1) {
          res = await callMcp(id, name, args)
          // The route answers JSON-RPC -32603 while the objectives plugin/RPC has not loaded yet.
          if (res.result || res.error?.code !== -32603) return res
          await Bun.sleep(50 * (attempt + 1))
        }
        throw new Error(
          `objectives MCP RPC still unavailable after retries: ${name} (${JSON.stringify(res).slice(0, 200)})`,
        )
      }

      const guideRes = yield* Effect.promise(() => callMcpReady(4, "objectives_get_protocol_guide", {}))
      const guidePayload = JSON.parse(guideRes.result!.content[0].text) as { protocolHash: string }
      const listRes = yield* Effect.promise(() => callMcpReady(5, "objectives_list_sessions", {}))
      const listPayload = JSON.parse(listRes.result!.content[0].text) as {
        sessionSelectionToken: string
        eligibleCount: number
      }
      const created = yield* Effect.promise(() =>
        callMcpReady(6, "objectives_create_session", {
          title: "Agent Message Session",
          protocolHash: guidePayload.protocolHash,
          sessionSelectionToken: listPayload.sessionSelectionToken,
          ...(listPayload.eligibleCount > 0
            ? {
                userConfirmedNewSession: true,
                userDecisionEvidence:
                  "User asked for a dedicated fresh session for this agent-message verification task.",
              }
            : {}),
        }),
      )
      const createdPayload = JSON.parse(created.result!.content[0].text) as { session: { id: string } }
      const sessionID = createdPayload.session.id

      const posted = yield* Effect.promise(() =>
        callMcp(7, "objectives_post_message", {
          sessionID,
          text: "## Actualización externa\n\nSO-1 completado y verificado.",
          agent: "antigravity",
          model: { providerID: "mcp", id: "gemini-4" },
        }),
      )
      expect(posted.result!.isError).toBeUndefined()
      const postedPayload = JSON.parse(posted.result!.content[0].text) as {
        ok: boolean
        sessionID: string
        messageID: string
        agent: string
      }
      expect(postedPayload.ok).toBe(true)
      expect(postedPayload.sessionID).toBe(sessionID)
      expect(postedPayload.messageID).toMatch(/^msg_/)
      expect(postedPayload.agent).toBe("antigravity")

      // Inspect persisted messages via canonical session message endpoint
      const messagesRes = yield* Effect.promise(() =>
        handler(new Request(`http://opencode.local/api/session/${sessionID}/message`, { method: "GET" })),
      )
      expect(messagesRes.status).toBe(200)
      const body = (yield* Effect.promise(() => messagesRes.json())) as {
        data: Array<{
          id: string
          type: string
          agent?: string
          model?: { providerID: string; id: string }
          metadata?: Record<string, unknown>
          content?: Array<{ type: string; text?: string }>
        }>
      }
      expect(body.data.length).toBe(1)
      const [msg] = body.data
      expect(msg.id).toBe(postedPayload.messageID)
      expect(msg.type).toBe("assistant")
      expect(msg.agent).toBe("antigravity")
      expect(msg.model?.providerID).toBe("mcp")
      expect(msg.model?.id).toBe("gemini-4")
      expect(msg.metadata?.source).toBe("external_mcp")
      expect(msg.content?.[0]?.type).toBe("text")
      expect(msg.content?.[0]?.text).toContain("SO-1 completado y verificado.")
    }),
  )
})
