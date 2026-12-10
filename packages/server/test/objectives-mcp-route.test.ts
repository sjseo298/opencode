import { describe, expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, DateTime, Effect, Schema } from "effect"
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
      expect(text).toContain("objectives_get_conversation")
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

  it.live("reads conversations per scope source, budgets, and follows Fresh Session handoffs", () =>
    Effect.gen(function* () {
      const { handler, context } = yield* ServerFetch.makeWithContext({
        models: { fetch: false },
        // Isolate from the user's global config, same as the post-message test above.
        config: { directory: process.cwd(), claude: false, content: JSON.stringify({}) },
      })
      const { db } = Context.get(context, Database.Service)

      const callMcp = (id: number, name: string, args: Record<string, unknown>) =>
        Effect.runPromise(
          Effect.promise(async () => {
            const response = await handler(
              new Request(`http://opencode.local${OBJECTIVES_MCP_PATH}`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
              }),
            )
            const raw = await response.text()
            const line = raw
              .split("\n")
              .map((entry) => entry.trim())
              .find((entry) => entry.startsWith("data:"))
            const json = line ? line.slice(5).trim() : raw.trim()
            return JSON.parse(json) as {
              result?: { content: Array<{ text: string }>; isError?: boolean }
              error?: { code: number; message: string }
            }
          }),
        )
      const callMcpReady = async (id: number, name: string, args: Record<string, unknown>) => {
        let res: Awaited<ReturnType<typeof callMcp>> | undefined
        for (let attempt = 0; attempt < 8; attempt += 1) {
          res = await callMcp(id, name, args)
          if (res.result || res.error?.code !== -32603) return res
          await Bun.sleep(50 * (attempt + 1))
        }
        throw new Error(`objectives MCP RPC still unavailable after retries: ${name}`)
      }
      const payload = (res: Awaited<ReturnType<typeof callMcp>>) => JSON.parse(res.result!.content[0].text)

      const callReady = (id: number, name: string, args: Record<string, unknown>) =>
        Effect.promise(() => callMcpReady(id, name, args))
      const guide = payload(yield* callReady(10, "objectives_get_protocol_guide", {}))
      const createNew = (id: number, listId: number, title: string) =>
        Effect.flatMap(Effect.map(callReady(listId, "objectives_list_sessions", {}), payload), (list) =>
          Effect.map(
            callReady(id, "objectives_create_session", {
              title,
              protocolHash: guide.protocolHash,
              sessionSelectionToken: list.sessionSelectionToken,
              ...(list.eligibleCount > 0
                ? {
                    userConfirmedNewSession: true,
                    userDecisionEvidence: "User asked for dedicated sessions to verify conversation reading.",
                  }
                : {}),
            }),
            payload,
          ),
        )
      const originID = (yield* createNew(12, 11, "Conversation Origin")).session.id
      const childID = (yield* createNew(14, 13, "Conversation Child")).session.id

      // Seed the origin transcript directly in the real session store: one assistant message before the
      // compaction boundary, a completed compaction, and one message after it. Explicit seq values make the
      // boundary deterministic so "since_compaction" (Session.context) and "full" (Session.messages) differ.
      const encodeMessage = Schema.encodeSync(SessionMessage.Info)
      const now = Date.now()
      const seeded = (text: string, offset: number) =>
        encodeMessage(
          SessionMessage.Assistant.make({
            id: SessionMessage.ID.make(`msg_conversation_${text}`),
            type: "assistant",
            agent: Agent.ID.make("build"),
            model: { providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") },
            content: [{ type: "text", text }],
            cost: Money.USD.make(0),
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: DateTime.makeUnsafe(now + offset) },
          }),
        )
      const pre = seeded("PRE-COMPACTION-MARKER", 0)
      const post = seeded("POST-COMPACTION-MARKER", 2000)
      const compaction = encodeMessage(
        SessionMessage.CompactionCompleted.make({
          id: SessionMessage.ID.make("msg_conversation_boundary"),
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "MID-COMPACTION-SUMMARY",
          time: { created: DateTime.makeUnsafe(now + 1000) },
        }),
      )
      yield* Effect.promise(() =>
        Effect.runPromise(
          db
            .insert(SessionMessageTable)
            .values([
              {
                id: SessionMessage.ID.make(pre.id),
                session_id: originID,
                type: "assistant",
                seq: 1,
                time_created: pre.time.created,
                data: pre,
              },
              {
                id: SessionMessage.ID.make(compaction.id),
                session_id: originID,
                type: "compaction",
                seq: 2,
                time_created: compaction.time.created,
                data: compaction,
              },
              {
                id: SessionMessage.ID.make(post.id),
                session_id: originID,
                type: "assistant",
                seq: 3,
                time_created: post.time.created,
                data: post,
              },
            ])
            .run()
            .pipe(Effect.orDie),
        ),
      )

      // since_compaction (default) starts at the compaction row: the pre-compaction message is excluded.
      const sinceRes = yield* Effect.promise(() =>
        callMcp(15, "objectives_get_conversation", { sessionID: originID, followHandoff: false }),
      )
      expect(sinceRes.result!.isError).toBeUndefined()
      const since = payload(sinceRes)
      expect(since.ok).toBe(true)
      expect(since.sessionID).toBe(originID)
      // totalMessages counts the rows loaded from the selected source: since_compaction sees only the
      // post-boundary window (2), while full sees the whole transcript (3) asserted below.
      expect(since.meta.totalMessages).toBe(2)
      expect(since.meta.returnedMessages).toBe(2)
      expect(since.meta.compacted).toBe(true)
      expect(since.meta.compactionMessageID).toBe("msg_conversation_boundary")
      const sinceDump = JSON.stringify(since.messages)
      expect(sinceDump).toContain("MID-COMPACTION-SUMMARY")
      expect(sinceDump).toContain("POST-COMPACTION-MARKER")
      expect(sinceDump).not.toContain("PRE-COMPACTION-MARKER")

      // full reads the entire durable transcript, oldest-to-newest.
      const fullRes = yield* Effect.promise(() =>
        callMcp(16, "objectives_get_conversation", { sessionID: originID, scope: "full", followHandoff: false }),
      )
      const full = payload(fullRes)
      expect(full.ok).toBe(true)
      expect(full.meta.returnedMessages).toBe(3)
      expect(JSON.stringify(full.messages)).toContain("PRE-COMPACTION-MARKER")
      expect(full.messages.at(-1).text).toBe("POST-COMPACTION-MARKER")

      // Budget + pagination parameters reach the real formatter.
      const budgetRes = yield* Effect.promise(() =>
        callMcp(17, "objectives_get_conversation", {
          sessionID: originID,
          scope: "full",
          followHandoff: false,
          limit: 1,
          order: "oldest",
          maxTotalChars: 40,
        }),
      )
      const budgeted = payload(budgetRes)
      expect(budgeted.messages.length).toBe(1)
      expect(budgeted.messages[0].text).toBe("PRE-COMPACTION-MARKER")
      expect(budgeted.meta.hasMore).toBe(true)
      expect(budgeted.meta.nextOffset).toBe(1)

      // Fresh Session handoff: default followHandoff resolves the origin to its child execution session.
      const patch = yield* Effect.promise(() =>
        handler(
          new Request(`http://opencode.local/api/session/${childID}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ metadata: { objectives: { originSessionID: originID } } }),
          }),
        ),
      )
      expect(patch.status).toBe(204)
      const followedRes = yield* Effect.promise(() => callMcp(18, "objectives_get_conversation", { sessionID: originID }))
      expect(followedRes.result!.isError).toBeUndefined()
      const followed = payload(followedRes)
      expect(followed.sessionID).toBe(childID)
      expect(followed.meta.totalMessages).toBe(0)
      expect(followed.messages).toEqual([])

      // Unknown sessions answer with the structured NOT_FOUND tool error.
      const missingRes = yield* Effect.promise(() =>
        callMcp(19, "objectives_get_conversation", { sessionID: "ses_does-not-exist-000" }),
      )
      expect(missingRes.result!.isError).toBe(true)
      expect(payload(missingRes).error).toBe("NOT_FOUND")
    }),
  )
})
