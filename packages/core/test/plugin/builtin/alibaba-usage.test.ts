import { describe, expect, test } from "bun:test"
import {
  GATEWAY_REGION,
  GATEWAY_SITE,
  buildAgentLoginPrompt,
  buildGatewayEndpoint,
  buildGatewayParams,
  buildModelsGatewayEndpoint,
  buildModelsGatewayParams,
  detectContainerEnvironment,
  detectRemoteEnvironment,
  extractCapturedToken,
  parseGatewayModelsResponse,
  parseGatewayUsageResponse,
  parseManualLoginInput,
  parseTokenPlanMediaModels,
  resolveLoginCallbackConfig,
} from "../../../src/plugin/builtin/alibaba-usage.js"
import { AlibabaOAuthBridge } from "../../../src/plugin/builtin/alibaba-oauth-bridge.js"

describe("AlibabaUsagePlugin native gateway helpers", () => {
  test("builds international Singapore gateway endpoint and params", () => {
    const endpoint = buildGatewayEndpoint()
    expect(endpoint).toContain("https://bailian-singapore-cs.alibabacloud.com/cli/api.json")
    expect(endpoint).toContain("action=IntlBroadScopeAspnGateway")
    expect(endpoint).toContain("product=sfm_bailian")

    const params = JSON.parse(buildGatewayParams(97572))
    expect(params.Api).toBe("zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage")
    expect(params.V).toBe("1.0")
    expect(params.Data.cornerstoneParam.switchAgent).toBe(97572)
  })

  test("parses gateway Token Plan usage payload", () => {
    const result = parseGatewayUsageResponse(
      JSON.stringify({
        data: {
          success: true,
          // The gateway reports monthly usage as a 0–1 fraction (0.12345 = 12.345% used).
          per1MonthPercentage: 0.12345,
          per1MonthResetTime: 1797955200000,
        },
      }),
      1000,
    )
    expect(result.ok).toBe(true)
    expect(result.hasQuotaData).toBe(true)
    expect(result.usedPercent).toBe(12.345)
    expect(result.remainingPercent).toBeCloseTo(87.655, 5)
    expect(result.resetAt).toBe(1797955200000)
    expect(result.region).toBe(GATEWAY_REGION)
    expect(result.site).toBe(GATEWAY_SITE)
  })

  test("unwraps DataV2.data.data from IntlBroadScopeAspnGateway response", () => {
    const result = parseGatewayUsageResponse(
      JSON.stringify({
        data: {
          DataV2: {
            data: {
              data: {
                per1MonthPercentage: 0.000025280658015,
                per1MonthResetTime: 1797955200000,
              },
            },
          },
        },
      }),
      1000,
    )
    expect(result.ok).toBe(true)
    expect(result.hasQuotaData).toBe(true)
    // Raw gateway fraction scaled ×100: 0.000025280658015 = 0.002528% used.
    expect(result.usedPercent).toBeCloseTo(0.0025280658015, 10)
    expect(result.resetAt).toBe(1797955200000)
  })

  test("detects NotLogined gateway error as needsAuth", () => {
    const result = parseGatewayUsageResponse(
      JSON.stringify({
        data: {
          success: false,
          errorCode: "NotLogined",
          errorMsg: "Session expired",
        },
      }),
      1000,
    )
    expect(result.ok).toBe(false)
    expect(result.needsAuth).toBe(true)
    expect(result.error).toContain("expired or is not connected")
  })

  test("parses manual login redirect URL, JSON, query string, and raw token", () => {
    const fromUrl = parseManualLoginInput(
      "http://127.0.0.1:54321/callback?access_token=tok_abc123456789&console_region=ap-southeast-1&console_switch_agent=97572&state=st1",
    )
    expect(fromUrl?.accessToken).toBe("tok_abc123456789")
    expect(fromUrl?.region).toBe("ap-southeast-1")
    expect(fromUrl?.switchAgent).toBe(97572)
    expect(fromUrl?.state).toBe("st1")

    const fromJson = parseManualLoginInput(JSON.stringify({ access_token: "tok_json123456" }))
    expect(fromJson?.accessToken).toBe("tok_json123456")

    const fromRaw = parseManualLoginInput("tok_raw_1234567890")
    expect(fromRaw?.accessToken).toBe("tok_raw_1234567890")
  })
})

describe("AlibabaUsagePlugin discounted models gateway helpers", () => {
  test("builds models gateway endpoint and PERSONAL edition params", () => {
    const endpoint = buildModelsGatewayEndpoint()
    expect(endpoint).toContain("https://bailian-singapore-cs.alibabacloud.com/cli/api.json")
    expect(endpoint).toContain("action=IntlBroadScopeAspnGateway")
    expect(endpoint).toContain("product=sfm_bailian")

    const params = JSON.parse(buildModelsGatewayParams(97572))
    expect(params.Api).toBe("zeldaHttp.dashscopeModel./zelda/api/v1/modelCenter/listTokenPlanModels")
    expect(params.V).toBe("1.0")
    expect(params.Data.input).toEqual({ pageNo: 1, pageSize: 100, edition: "PERSONAL" })
    expect(params.Data.cornerstoneParam.switchAgent).toBe(97572)
  })

  test("parses nested model list, keeps only discounted models, and derives percent-off", () => {
    const result = parseGatewayModelsResponse(
      JSON.stringify({
        code: "200",
        data: {
          DataV2: {
            data: {
              code: "200",
              data: {
                total: 3,
                list: [
                  {
                    modelId: "qwen3.8-flash",
                    provider: "qwen",
                    name: '{"en-US":"Qwen3.8-Flash","zh-CN":"Qwen3.8-Flash"}',
                    capabilities: ["TG", "VU"],
                    badgeLabel: "限时夜间4折",
                    badgeDescription: "每晚 22:00 - 次日 08:00 期间调用模型，Credits 消耗低至 4 折。",
                  },
                  { modelId: "qwen4-max", provider: "qwen", isNew: true },
                  { modelId: "qwen4-max-preview", provider: "qwen", badgeLabel: "限时2折", isNew: true },
                ],
              },
            },
          },
        },
      }),
      1000,
    )
    expect(result.ok).toBe(true)
    expect(result.total).toBe(3)
    expect(result.models.map((m) => m.modelId)).toEqual(["qwen3.8-flash", "qwen4-max-preview"])
    expect(result.models[0]).toMatchObject({
      provider: "qwen",
      name: "Qwen3.8-Flash",
      percentOff: 60,
      nightOnly: true,
      badgeLabel: "限时夜间4折",
    })
    expect(result.models[1]).toMatchObject({ percentOff: 80, nightOnly: false, isNew: true })
    expect(result.region).toBe(GATEWAY_REGION)
    expect(result.site).toBe(GATEWAY_SITE)
  })

  test("detects NotLogined models gateway error as needsAuth", () => {
    const result = parseGatewayModelsResponse(
      JSON.stringify({ data: { success: false, errorCode: "NotLogined", errorMsg: "Session expired" } }),
      1000,
    )
    expect(result.ok).toBe(false)
    expect(result.needsAuth).toBe(true)
    expect(result.models).toEqual([])
    expect(result.error).toContain("expired or is not connected")
  })

  test("reports an error when no model list is returned", () => {
    const result = parseGatewayModelsResponse(JSON.stringify({ data: { DataV2: { data: { data: {} } } } }), 1000)
    expect(result.ok).toBe(false)
    expect(result.models).toEqual([])
    expect(result.error).toContain("No Token Plan model list")
  })
})

describe("AlibabaUsagePlugin agent login prompt", () => {
  const started = {
    url: "https://modelstudio.console.alibabacloud.com/console-login?notice=127.0.0.1:53548?state=abc123",
    state: "abc123",
  }

  test("embeds the real login URL and state and leaves no placeholders", () => {
    const prompt = buildAgentLoginPrompt(started, "")
    expect(prompt).toContain(started.url)
    expect(prompt).toContain(`"state":"${started.state}"`)
    expect(prompt).not.toContain("${url}")
    expect(prompt).not.toContain("${state}")
    expect(prompt).not.toContain("Additional instruction from the user")
  })

  test("appends non-empty user text as an additional instruction", () => {
    const prompt = buildAgentLoginPrompt(started, "  click it for me  ")
    expect(prompt.endsWith("Additional instruction from the user: click it for me")).toBe(true)
  })

  test("prompt follows spec rev 2 ordering, bounded polling, and mandatory cleanup", () => {
    const prompt = buildAgentLoginPrompt(started, "")
    // Interceptor installed AFTER login is ensured and BEFORE the consent click.
    const ensureLogin = prompt.indexOf("Ensure the account is logged in BEFORE installing anything")
    const installInterceptor = prompt.indexOf("Install the token interceptor AFTER login")
    const authorize = prompt.indexOf("Get the user's authorization")
    expect(ensureLogin).toBeGreaterThan(-1)
    expect(installInterceptor).toBeGreaterThan(ensureLogin)
    expect(authorize).toBeGreaterThan(installInterceptor)
    // Bounded capture polling replaces the unreliable success-text wait.
    expect(prompt).toContain("up to 10 attempts spaced ~1.5 seconds apart")
    expect(prompt).toContain("Do NOT wait for a \"CLI Login successful!\" text")
    // Reinstall on lost interceptor, field-driven extraction, state guard.
    expect(prompt).toContain("re-install it (Step 3)")
    expect(prompt).toContain("extract the token BY FIELD, never by object shape")
    expect(prompt).toContain("State-mismatch guard")
    // Quota acceptance requires both flags; cleanup on every exit path.
    expect(prompt).toContain("ok:true AND hasQuotaData:true")
    expect(prompt).toContain("Cleanup (mandatory on EVERY exit path, success or failure)")
    expect(prompt).toContain("cancelLogin")
    expect(prompt).toContain('group "alibaba-login"')
    // Manual mode fallback and JSON-encoder body construction.
    expect(prompt).toContain("Manual mode")
    expect(prompt).toContain("json.dumps")
  })
})

describe("AlibabaUsagePlugin captured-token extraction (spec §4.2)", () => {
  const state = "1bab2c3d6f4c12f799f901ab96bb1d45"
  const token = "3f2b8c9e-1a4d-4e7f-9b2c-6d5e8f0a1b2c"
  const authorizeJson = JSON.stringify({ code: "200", data: { access_token: token, token_type: "Bearer", expires_in: 86400 } })
  const callbackBody = JSON.stringify({
    access_token: token,
    console_site: "international",
    console_region: "ap-southeast-1",
    console_switch_agent: "97572",
    workspace_id: "llm-test",
  })
  const callbackUrl = `http://127.0.0.1:39789?state=${state}`

  test("prefers authorize JSON data.access_token over callback entries", () => {
    const result = extractCapturedToken(
      { authorize: authorizeJson, callback: [{ url: callbackUrl, body: callbackBody }] },
      state,
    )
    expect(result?.token).toBe(token)
    expect(result?.mismatch).toBe(false)
  })

  test("falls back to callback body JSON when authorize is absent", () => {
    const result = extractCapturedToken({ authorize: null, callback: [{ url: callbackUrl, body: callbackBody }] }, state)
    expect(result?.token).toBe(token)
    expect(result?.mismatch).toBe(false)
  })

  test("falls back to regex over callback url/body when JSON fields are missing", () => {
    const result = extractCapturedToken(
      { authorize: null, callback: [{ url: `${callbackUrl}&access_token=${token}`, body: "" }] },
      state,
    )
    expect(result?.token).toBe(token)
  })

  test("extracts by field even when the page mutates the capture into an array-like object", () => {
    const mutated = {
      authorize: authorizeJson,
      callback: [{ url: callbackUrl, body: callbackBody }],
      0: "spurious",
      1: { access_token: "wrong-token-from-numeric-key" },
      length: 2,
    }
    const result = extractCapturedToken(mutated, state)
    expect(result?.token).toBe(token)
    expect(result?.mismatch).toBe(false)
  })

  test("flags state mismatch from a callback URL of a different attempt", () => {
    const result = extractCapturedToken(
      { authorize: authorizeJson, callback: [{ url: "http://127.0.0.1:39789?state=deadbeef", body: callbackBody }] },
      state,
    )
    expect(result?.mismatch).toBe(true)
  })

  test("flags state mismatch carried inside a callback payload", () => {
    const result = extractCapturedToken(
      { authorize: null, callback: [{ url: callbackUrl, body: JSON.stringify({ access_token: token, state: "other-state" }) }] },
      state,
    )
    expect(result?.mismatch).toBe(true)
  })

  test("returns undefined when nothing was captured", () => {
    expect(extractCapturedToken({ authorize: null, callback: [] }, state)).toBeUndefined()
    expect(extractCapturedToken({}, state)).toBeUndefined()
  })

  test("trims stray whitespace from the extracted token", () => {
    const result = extractCapturedToken(
      { authorize: null, callback: [{ url: callbackUrl, body: JSON.stringify({ access_token: `  ${token}\n` }) }] },
      state,
    )
    expect(result?.token).toBe(token)
  })
})

describe("AlibabaUsagePlugin media models parse", () => {
  // Envelope shaped like the live listTokenPlanModels response; capability codes IG/VG verified live.
  const envelope = (list: unknown[]) =>
    JSON.stringify({ code: "200", data: { DataV2: { data: { code: "200", data: { total: list.length, list } } } } })

  test("maps IG to image and VG to video, ignoring chat and other capabilities", () => {
    const result = parseTokenPlanMediaModels(
      envelope([
        { modelId: "qwen4-max", provider: "qwen", capabilities: ["TG", "Reasoning", "VU"] },
        { modelId: "qwen-image-3.0-pro", provider: "qwen", capabilities: ["IG"], name: '{"en-US":"Qwen-Image 3.0 Pro"}' },
        { modelId: "wan2.7-image", provider: "wan", capabilities: ["IG"] },
        { modelId: "wan3.0-video", provider: "wan", capabilities: ["VG"] },
        { modelId: "happyhorse-1.1-i2v", provider: "happyhorse", capabilities: ["VG"] },
        { modelId: "qwen-audio-3.0-tts-plus", provider: "qwen", capabilities: ["TTS"] },
      ]),
      1000,
    )
    expect(result.ok).toBe(true)
    expect(result.models).toEqual([
      { modelId: "qwen-image-3.0-pro", type: "image", name: "Qwen-Image 3.0 Pro", provider: "qwen" },
      { modelId: "wan2.7-image", type: "image", provider: "wan" },
      { modelId: "wan3.0-video", type: "video", provider: "wan" },
      { modelId: "happyhorse-1.1-i2v", type: "video", provider: "happyhorse" },
    ])
  })

  test("keeps media models without a promotion badge", () => {
    const result = parseTokenPlanMediaModels(
      envelope([{ modelId: "wan2.7-image-pro", provider: "wan", capabilities: ["IG"] }]),
      1000,
    )
    expect(result.ok).toBe(true)
    expect(result.models.map((m) => m.modelId)).toEqual(["wan2.7-image-pro"])
  })

  test("detects NotLogined as needsAuth", () => {
    const result = parseTokenPlanMediaModels(
      JSON.stringify({ data: { success: false, errorCode: "NotLogined", errorMsg: "Session expired" } }),
      1000,
    )
    expect(result.ok).toBe(false)
    expect(result.needsAuth).toBe(true)
    expect(result.models).toEqual([])
  })

  test("reports an error when no model list is returned", () => {
    const result = parseTokenPlanMediaModels(JSON.stringify({ data: { DataV2: { data: { data: {} } } } }), 1000)
    expect(result.ok).toBe(false)
    expect(result.models).toEqual([])
    expect(result.error).toContain("No Token Plan model list")
  })
})

describe("AlibabaUsagePlugin OAuth callback bind config", () => {
  test("defaults to ephemeral loopback when env vars are unset", () => {
    expect(resolveLoginCallbackConfig({})).toEqual({
      host: "127.0.0.1",
      port: 0,
    })
  })

  test("reads host, bind port, public port, and public host overrides for remote devcontainer tunnels", () => {
    expect(
      resolveLoginCallbackConfig({
        OPENCODE_ALIBABA_OAUTH_HOST: " 0.0.0.0 ",
        OPENCODE_ALIBABA_OAUTH_PORT: "49480",
        OPENCODE_ALIBABA_OAUTH_PUBLIC_PORT: "49481",
        OPENCODE_ALIBABA_OAUTH_PUBLIC_HOST: "192.168.1.50",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: 49480,
      publicPort: 49481,
      publicHost: "192.168.1.50",
    })
  })

  test("detects devcontainer and docker environments", () => {
    expect(detectContainerEnvironment({}, () => false)).toBe(false)
    expect(detectContainerEnvironment({ REMOTE_CONTAINERS: "true" }, () => false)).toBe(true)
    expect(detectContainerEnvironment({ DEVCONTAINER: "1" }, () => false)).toBe(true)
    expect(detectContainerEnvironment({}, () => true)).toBe(true)
  })

  test("detects remote host environments including SSH, named servers, and headless Linux", () => {
    expect(detectRemoteEnvironment({}, "darwin", () => false)).toBe(false)
    expect(detectRemoteEnvironment({ DISPLAY: ":0" }, "linux", () => false)).toBe(false)
    expect(detectRemoteEnvironment({ WAYLAND_DISPLAY: "wayland-0" }, "linux", () => false)).toBe(false)
    expect(detectRemoteEnvironment({}, "linux", () => false)).toBe(true)
    expect(detectRemoteEnvironment({ SSH_CONNECTION: "10.0.0.2 50000 10.0.0.1 22" }, "darwin", () => false)).toBe(true)
    expect(detectRemoteEnvironment({ OPENCODE_SERVER_NAME: "host" }, "darwin", () => false)).toBe(true)
    expect(detectRemoteEnvironment({}, "darwin", () => true)).toBe(true)
  })

  test("bridges main-channel Alibaba OAuth preflight and POST callbacks with origin checks", async () => {
    AlibabaOAuthBridge.clear()
    let receivedBody = ""
    const unregister = AlibabaOAuthBridge.register("state-123", async (req) => {
      receivedBody = req.body
      return {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
        body: "ok",
      }
    })

    expect(AlibabaOAuthBridge.hasPending("state-123")).toBe(true)
    expect(AlibabaOAuthBridge.hasPending("unknown")).toBe(false)

    const preflight = await AlibabaOAuthBridge.handle({
      state: "state-123",
      method: "OPTIONS",
      url: new URL("http://127.0.0.1:49390/?state=state-123"),
      origin: "https://modelstudio.console.alibabacloud.com",
      body: "",
      requestPrivateNetwork: true,
    })
    expect(preflight?.status).toBe(204)
    expect(preflight?.headers["Access-Control-Allow-Origin"]).toBe("https://modelstudio.console.alibabacloud.com")
    expect(preflight?.headers["Access-Control-Allow-Private-Network"]).toBe("true")

    const rejected = await AlibabaOAuthBridge.handle({
      state: "state-123",
      method: "POST",
      url: new URL("http://127.0.0.1:49390/?state=state-123"),
      origin: "https://evil.example.com",
      body: '{"access_token":"tok"}',
    })
    expect(rejected?.status).toBe(403)
    expect(receivedBody).toBe("")

    const accepted = await AlibabaOAuthBridge.handle({
      state: "state-123",
      method: "POST",
      url: new URL("http://127.0.0.1:49390/?state=state-123"),
      origin: "https://modelstudio.console.alibabacloud.com",
      body: '{"access_token":"tok_123456789012"}',
    })
    expect(accepted?.status).toBe(200)
    expect(accepted?.headers["Access-Control-Allow-Origin"]).toBe("https://modelstudio.console.alibabacloud.com")
    expect(receivedBody).toBe('{"access_token":"tok_123456789012"}')

    unregister()
    expect(AlibabaOAuthBridge.hasPending("state-123")).toBe(false)
  })

  test("ignores invalid or out-of-range port values", () => {
    expect(
      resolveLoginCallbackConfig({
        OPENCODE_ALIBABA_OAUTH_HOST: "   ",
        OPENCODE_ALIBABA_OAUTH_PORT: "0",
        OPENCODE_ALIBABA_OAUTH_PUBLIC_PORT: "70000",
      }),
    ).toEqual({
      host: "127.0.0.1",
      port: 0,
    })

    expect(
      resolveLoginCallbackConfig({
        OPENCODE_ALIBABA_OAUTH_PORT: "abc",
        OPENCODE_ALIBABA_OAUTH_PUBLIC_PORT: "-1",
      }),
    ).toEqual({
      host: "127.0.0.1",
      port: 0,
    })
  })
})
