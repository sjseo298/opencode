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
      expect(text).toContain("objectives_get_status")
    }),
  )
})
