/**
 * Builtin cross-surface plugin `opencode.alibaba.usage` for the Alibaba Cloud Model Studio
 * international Token Plan. It exposes two slash commands on both TUI and Web/Desktop:
 *
 * - `/alibabaUsage` — monthly quota usage with estimated daily/weekly consumption and
 *   pace verdicts derived statelessly from the monthly percentage, and cutoff date.
 * - `/alibabaDiscounts` — the Token Plan models currently running a promotion.
 * - `/alibabaLogin` — agent-driven console login through the user's real browser (browse
 *   tools), implementing spec `alibaba_token_plan_login_v2` rev 2. It starts the same local
 *   callback login, then hands the session precise instructions (see `alibaba-login.txt`):
 *   open the console-login URL, ensure the account is logged in FIRST (handoff for MFA),
 *   install the fetch/XHR interceptor only after login and immediately before the consent
 *   click (a document reload during sign-in would wipe it), then poll the captured token
 *   with bounded retries (10 × 1.5 s) instead of waiting for the unreliable "CLI Login
 *   successful!" page text. Extraction is field-driven (`extractCapturedToken`, spec §4.2)
 *   with a state-mismatch guard; when this server is remote and the browser's loopback POST
 *   cannot reach it, the agent submits the captured token via `completeLogin`. Both the
 *   automatic (agent click) and manual (user paste) modes converge on `completeLogin` +
 *   `tokenPlan` refresh verification, and every exit path releases the attempt
 *   (`cancelLogin`) and closes the `alibaba-login` tab group. In remote mode the token
 *   transits the agent's tool calls (browse eval results are not redacted), unlike local
 *   mode where it goes straight to the callback server; the instructions require keeping it
 *   out of visible responses, logs, and files.
 *
 * Data is read natively from the console gateway (`IntlBroadScopeAspnGateway`, product
 * `sfm_bailian`) with the OAuth console session token captured by the local `console-login`
 * callback and stored under `console-session`. The usage/discounts reads themselves need no
 * browser automation or `bl` CLI.
 *
 * Discounts come from `listTokenPlanModels` with `edition: "PERSONAL"`; each promoted model
 * carries `badgeLabel`/`badgeDescription`. `AlibabaUsage.parseBadgeDiscount` derives the real
 * percent-off from the Chinese "N折" notation (2折 = 80% off, 5折 = 50% off) and flags night-only
 * promotions, which apply during `NIGHT_WINDOW_LABEL` (22:00–08:00 UTC+8).
 */
export * as AlibabaUsagePlugin from "./alibaba-usage.js"

import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import http from "node:http"
import { Model } from "@opencode/core/model"
import { define } from "@opencode/plugin/effect/plugin"
import { AlibabaUsage, AlibabaUsageRpc, buildAlibabaLoginUrl, parseCallbackOrigin } from "@opencode/schema/alibaba-usage"
import { Session } from "@opencode/schema/session"
import { Clock, Effect, Option, Schema } from "effect"
import { ProviderRefresh } from "../provider/refresh.js"
import { AlibabaOAuthBridge } from "./alibaba-oauth-bridge.js"
import PROMPT_ALIBABA_LOGIN from "./alibaba-login.txt"

export const CONSOLE_ORIGIN = "https://modelstudio.console.alibabacloud.com"
export const GATEWAY_BASE = "https://bailian-singapore-cs.alibabacloud.com"
export const GATEWAY_ACTION = "IntlBroadScopeAspnGateway"
export const GATEWAY_PRODUCT = "sfm_bailian"
export const GATEWAY_REGION = "ap-southeast-1"
export const GATEWAY_SITE = "international"
export const TOKEN_PLAN_USAGE_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage"
export const TOKEN_PLAN_MODELS_API = "zeldaHttp.dashscopeModel./zelda/api/v1/modelCenter/listTokenPlanModels"
// The international Token Plan provider whose media models are discovered from the account list.
const TOKEN_PLAN_PROVIDER = "alibaba-token-plan"

const CACHE_TTL_MS = 60_000
const HTTP_TIMEOUT_MS = 15_000
const LOGIN_TIMEOUT_MS = 15 * 60_000
const STORAGE_KEY = "console-session"
const DISCOUNTS_CACHE_KEY = "discounts-cache"

const StoredSessionSchema = Schema.Struct({
  accessToken: Schema.String,
  region: Schema.optionalKey(Schema.String),
  switchAgent: optionalNumber(),
})

function optionalNumber() {
  return Schema.optionalKey(Schema.Number)
}

export type StoredSession = typeof StoredSessionSchema.Type

const decodeStoredSession = Schema.decodeUnknownOption(StoredSessionSchema)
const decodeCachedDiscounts = Schema.decodeUnknownOption(AlibabaUsage.DiscountedModelsSchema)

const UsageFieldsSchema = Schema.Struct({
  success: Schema.optionalKey(Schema.Boolean),
  errorCode: Schema.optionalKey(Schema.Unknown),
  errorMsg: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  per1MonthPercentage: Schema.optionalKey(Schema.Number),
  per1MonthResetTime: Schema.optionalKey(Schema.Number),
})

const DataV2InnerSchema = Schema.Struct({
  ...UsageFieldsSchema.fields,
  data: Schema.optionalKey(UsageFieldsSchema),
})

const GatewayResponseSchema = Schema.Struct({
  ...UsageFieldsSchema.fields,
  data: Schema.optionalKey(
    Schema.Struct({
      ...UsageFieldsSchema.fields,
      data: Schema.optionalKey(UsageFieldsSchema),
      DataV2: Schema.optionalKey(
        Schema.Struct({
          ...UsageFieldsSchema.fields,
          data: Schema.optionalKey(DataV2InnerSchema),
        }),
      ),
    }),
  ),
})

const decodeGatewayResponse = Schema.decodeUnknownOption(Schema.fromJsonString(GatewayResponseSchema))

const ModelItemSchema = Schema.Struct({
  modelId: Schema.String,
  provider: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  capabilities: Schema.optionalKey(Schema.Array(Schema.String)),
  isNew: Schema.optionalKey(Schema.Boolean),
  badgeLabel: Schema.optionalKey(Schema.String),
  badgeDescription: Schema.optionalKey(Schema.String),
})

const ModelsListSchema = Schema.Struct({
  ...UsageFieldsSchema.fields,
  total: Schema.optionalKey(Schema.Number),
  list: Schema.optionalKey(Schema.Array(ModelItemSchema)),
})

const ModelsGatewayResponseSchema = Schema.Struct({
  ...UsageFieldsSchema.fields,
  data: Schema.optionalKey(
    Schema.Struct({
      ...UsageFieldsSchema.fields,
      data: Schema.optionalKey(ModelsListSchema),
      DataV2: Schema.optionalKey(
        Schema.Struct({
          ...UsageFieldsSchema.fields,
          data: Schema.optionalKey(
            Schema.Struct({
              ...UsageFieldsSchema.fields,
              data: Schema.optionalKey(ModelsListSchema),
            }),
          ),
        }),
      ),
    }),
  ),
})

const decodeModelsGatewayResponse = Schema.decodeUnknownOption(Schema.fromJsonString(ModelsGatewayResponseSchema))

const LocaleNameSchema = Schema.Struct({
  "en-US": Schema.optionalKey(Schema.String),
  "zh-CN": Schema.optionalKey(Schema.String),
})

const decodeLocaleName = Schema.decodeUnknownOption(Schema.fromJsonString(LocaleNameSchema))

function buildCornerstoneParam(switchAgent?: number) {
  return {
    protocol: "V2",
    console: "ONE_CONSOLE",
    productCode: "p_efm",
    switchUserType: 3,
    consoleSite: "BAILIAN_ALIYUN",
    ...(switchAgent !== undefined ? { switchAgent } : {}),
  }
}

export function buildGatewayParams(switchAgent?: number): string {
  return JSON.stringify({
    Api: TOKEN_PLAN_USAGE_API,
    V: "1.0",
    Data: {
      cornerstoneParam: buildCornerstoneParam(switchAgent),
    },
  })
}

export function buildGatewayEndpoint(): string {
  return `${GATEWAY_BASE}/cli/api.json?action=${GATEWAY_ACTION}&product=${GATEWAY_PRODUCT}&api=${encodeURIComponent(TOKEN_PLAN_USAGE_API)}`
}

export function buildModelsGatewayParams(switchAgent?: number): string {
  return JSON.stringify({
    Api: TOKEN_PLAN_MODELS_API,
    V: "1.0",
    Data: {
      input: { pageNo: 1, pageSize: 100, edition: "PERSONAL" },
      cornerstoneParam: buildCornerstoneParam(switchAgent),
    },
  })
}

export function buildModelsGatewayEndpoint(): string {
  return `${GATEWAY_BASE}/cli/api.json?action=${GATEWAY_ACTION}&product=${GATEWAY_PRODUCT}&api=${encodeURIComponent(TOKEN_PLAN_MODELS_API)}`
}

function unwrapGatewayUsage(parsed: typeof GatewayResponseSchema.Type) {
  const data = parsed.data
  if (!data) return parsed
  const dataV2 = data.DataV2
  if (dataV2) {
    const inner = dataV2.data
    return inner?.data ?? inner ?? dataV2
  }
  return data.data ?? data
}

export function parseGatewayUsageResponse(
  raw: string,
  checkedAt: number,
  region = GATEWAY_REGION,
): AlibabaUsage.TokenPlan {
  const parsed = Option.getOrUndefined(decodeGatewayResponse(raw))
  if (!parsed) {
    return {
      ok: false,
      hasQuotaData: false,
      usedPercent: 0,
      remainingPercent: 100,
      region,
      site: GATEWAY_SITE,
      checkedAt,
      error: "Unexpected response from Alibaba Model Studio gateway.",
    }
  }

  const topData = parsed.data
  if (topData?.success === false && topData.errorCode !== undefined) {
    const code = typeof topData.errorCode === "string" ? topData.errorCode : JSON.stringify(topData.errorCode)
    const notLoggedIn = code.includes("NotLogined")
    return {
      ok: false,
      hasQuotaData: false,
      needsAuth: notLoggedIn,
      usedPercent: 0,
      remainingPercent: 100,
      region,
      site: GATEWAY_SITE,
      checkedAt,
      error: notLoggedIn
        ? "Alibaba Cloud console session expired or is not connected."
        : topData.errorMsg || topData.message || `Gateway error (${code})`,
      hint: notLoggedIn ? "Connect your Alibaba Cloud international account to continue." : undefined,
    }
  }

  const inner = unwrapGatewayUsage(parsed)
  if (inner.success === false && inner.errorCode !== undefined) {
    const code = typeof inner.errorCode === "string" ? inner.errorCode : JSON.stringify(inner.errorCode)
    const notLoggedIn = code.includes("NotLogined")
    return {
      ok: false,
      hasQuotaData: false,
      needsAuth: notLoggedIn,
      usedPercent: 0,
      remainingPercent: 100,
      region,
      site: GATEWAY_SITE,
      checkedAt,
      error: notLoggedIn
        ? "Alibaba Cloud console session expired or is not connected."
        : inner.errorMsg || inner.message || `Gateway error (${code})`,
      hint: notLoggedIn ? "Connect your Alibaba Cloud international account to continue." : undefined,
    }
  }

  if (inner.per1MonthPercentage !== undefined) {
    // The gateway reports monthly usage as a 0–1 fraction (0.85 = 85% used, verified against
    // the live tokenplan/personal/v2/usage response and the official `bl usage token-plan`
    // output), so scale it to the 0–100 percentage the whole usage pipeline expects.
    const usedPercent = Math.min(100, Math.max(0, inner.per1MonthPercentage * 100))
    return {
      ok: true,
      hasQuotaData: true,
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
      ...(inner.per1MonthResetTime !== undefined ? { resetAt: inner.per1MonthResetTime } : {}),
      region,
      site: GATEWAY_SITE,
      checkedAt,
    }
  }

  return {
    ok: false,
    hasQuotaData: false,
    usedPercent: 0,
    remainingPercent: 100,
    region,
    site: GATEWAY_SITE,
    checkedAt,
    error: "No monthly quota data returned for this account.",
    hint: "Verify that your Token Plan subscription is active in the international Model Studio console.",
  }
}

export interface ParsedCallbackInput {
  readonly accessToken: string
  readonly region?: string
  readonly switchAgent?: number
  readonly state?: string
}

const NumberOrStringSchema = Schema.Union([Schema.Number, Schema.String])

const JsonCallbackSchema = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  accessToken: Schema.optionalKey(Schema.String),
  console_region: Schema.optionalKey(Schema.String),
  consoleRegion: Schema.optionalKey(Schema.String),
  console_switch_agent: Schema.optionalKey(NumberOrStringSchema),
  switchAgent: Schema.optionalKey(NumberOrStringSchema),
  state: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(
    Schema.Struct({
      access_token: Schema.optionalKey(Schema.String),
      accessToken: Schema.optionalKey(Schema.String),
      console_region: Schema.optionalKey(Schema.String),
      consoleRegion: Schema.optionalKey(Schema.String),
      console_switch_agent: Schema.optionalKey(NumberOrStringSchema),
      switchAgent: Schema.optionalKey(NumberOrStringSchema),
    }),
  ),
})

const decodeJsonCallback = Schema.decodeUnknownOption(Schema.fromJsonString(JsonCallbackSchema))

function parseAgentNumber(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined
  const num = typeof value === "number" ? value : Number(value)
  return Number.isFinite(num) && num > 0 ? num : undefined
}

function parseSearchParamsCallback(params: URLSearchParams): ParsedCallbackInput | undefined {
  const token = (params.get("access_token") ?? params.get("accessToken") ?? "").trim()
  if (!token) return undefined
  const region = (params.get("console_region") ?? params.get("consoleRegion") ?? "").trim() || undefined
  const switchAgent = parseAgentNumber(params.get("console_switch_agent") ?? params.get("switchAgent") ?? undefined)
  const state = params.get("state")?.trim() || undefined
  return { accessToken: token, region, switchAgent, state }
}

/** Extracts an access token from a pasted redirect URL, query string, JSON payload, or raw token. */
export function parseManualLoginInput(raw: string): ParsedCallbackInput | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined

  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = Option.getOrUndefined(
      Option.fromNullishOr(
        (() => {
          const url = new URL(trimmed)
          const hashParams = url.hash.startsWith("#") ? new URLSearchParams(url.hash.slice(1)) : undefined
          return (
            parseSearchParamsCallback(url.searchParams) ??
            (hashParams ? parseSearchParamsCallback(hashParams) : undefined)
          )
        })(),
      ),
    )
    if (parsed) return parsed
    return undefined
  }

  const fromJson = Option.getOrUndefined(decodeJsonCallback(trimmed))
  if (fromJson) {
    const token = (
      fromJson.access_token ??
      fromJson.accessToken ??
      fromJson.data?.access_token ??
      fromJson.data?.accessToken ??
      ""
    ).trim()
    if (token) {
      return {
        accessToken: token,
        region: fromJson.console_region ?? fromJson.consoleRegion ?? fromJson.data?.console_region ?? fromJson.data?.consoleRegion,
        switchAgent: parseAgentNumber(
          fromJson.console_switch_agent ??
            fromJson.switchAgent ??
            fromJson.data?.console_switch_agent ??
            fromJson.data?.switchAgent,
        ),
        state: fromJson.state,
      }
    }
  }

  if (trimmed.includes("access_token=") || trimmed.includes("accessToken=")) {
    const query = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed
    const parsed = parseSearchParamsCallback(new URLSearchParams(query))
    if (parsed) return parsed
  }

  // Raw token string fallback
  if (!/\s/.test(trimmed) && trimmed.length >= 12) {
    return { accessToken: trimmed }
  }
  return undefined
}

/**
 * Shape of the page-side capture object installed by the login interceptor
 * (`window.__ocAlibabaLogin`). The console page can mutate it into an array-like
 * object with spurious numeric keys, so consumers must extract by field, never
 * by object shape.
 */
export interface LoginCapture {
  readonly authorize?: string | null
  readonly callback?: ReadonlyArray<{ readonly url?: string; readonly body?: string }>
}

export interface CapturedToken {
  readonly token: string
  /** True when a captured payload carries a state that differs from the active attempt. */
  readonly mismatch: boolean
}

const CAPTURE_TOKEN_REGEX = /access_token["\:=]+["]?([A-Za-z0-9-_]+)/

function captureStateFromUrl(url: string): string | undefined {
  const match = /[?&]state=([^&#]+)/.exec(url)
  return match?.[1] ? decodeURIComponent(match[1]).trim() : undefined
}

/**
 * Extracts an access token from the interceptor capture by field precedence
 * (spec alibaba_token_plan_login_v2 §4.2): authorize JSON → callback body JSON →
 * regex over authorize/callback url/body. Flags a state mismatch when any
 * captured callback URL or payload state differs from `expectedState`; callers
 * must abort and cancel the attempt on mismatch. Never logs the token.
 */
export function extractCapturedToken(capture: LoginCapture, expectedState: string): CapturedToken | undefined {
  const callbacks = Array.isArray(capture.callback) ? capture.callback : []
  const mismatch = callbacks.some((entry) => {
    const urlState = typeof entry.url === "string" ? captureStateFromUrl(entry.url) : undefined
    if (urlState && urlState !== expectedState) return true
    if (typeof entry.body !== "string") return false
    const parsed = Option.getOrUndefined(decodeJsonCallback(entry.body))
    return parsed?.state !== undefined && parsed.state !== expectedState
  })

  const authorize = typeof capture.authorize === "string" ? capture.authorize : undefined
  if (authorize) {
    const parsed = Option.getOrUndefined(decodeJsonCallback(authorize))
    const token = (parsed?.data?.access_token ?? parsed?.data?.accessToken ?? parsed?.access_token ?? parsed?.accessToken ?? "").trim()
    if (token) return { token, mismatch }
  }

  for (const entry of callbacks) {
    if (typeof entry.body !== "string") continue
    const parsed = Option.getOrUndefined(decodeJsonCallback(entry.body))
    const token = (parsed?.access_token ?? parsed?.accessToken ?? parsed?.data?.access_token ?? parsed?.data?.accessToken ?? "").trim()
    if (token) return { token, mismatch }
  }

  const sources = [authorize, ...callbacks.flatMap((entry) => [entry.url, entry.body])].filter(
    (value): value is string => typeof value === "string",
  )
  for (const source of sources) {
    const match = CAPTURE_TOKEN_REGEX.exec(source)
    if (match?.[1]) return { token: match[1], mismatch }
  }

  return mismatch ? { token: "", mismatch } : undefined
}

async function callTokenPlanGateway(
  session: StoredSession,
  endpoint = buildGatewayEndpoint(),
): Promise<AlibabaUsage.TokenPlan> {
  const region = session.region || GATEWAY_REGION
  const body = new URLSearchParams({
    params: buildGatewayParams(session.switchAgent),
    region,
  })
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "*/*",
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${session.accessToken}`,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const raw = await res.text()
  if (!res.ok) {
    return {
      ok: false,
      hasQuotaData: false,
      needsAuth: res.status === 401 || res.status === 403,
      usedPercent: 0,
      remainingPercent: 100,
      region,
      site: GATEWAY_SITE,
      checkedAt: Date.now(),
      error: `Alibaba gateway returned HTTP ${res.status} ${res.statusText}`,
    }
  }
  return parseGatewayUsageResponse(raw, Date.now(), region)
}

function modelsErrorResult(
  fields: typeof UsageFieldsSchema.Type,
  region: string,
  checkedAt: number,
): AlibabaUsage.DiscountedModels | undefined {
  if (fields.success !== false || fields.errorCode === undefined) return undefined
  const code = typeof fields.errorCode === "string" ? fields.errorCode : JSON.stringify(fields.errorCode)
  const notLoggedIn = code.includes("NotLogined")
  return {
    ok: false,
    models: [],
    needsAuth: notLoggedIn,
    region,
    site: GATEWAY_SITE,
    checkedAt,
    error: notLoggedIn
      ? "Alibaba Cloud console session expired or is not connected."
      : fields.errorMsg || fields.message || `Gateway error (${code})`,
    hint: notLoggedIn ? "Connect your Alibaba Cloud international account to continue." : undefined,
  }
}

function modelDisplayName(name: string | undefined): string | undefined {
  if (!name) return undefined
  const parsed = Option.getOrUndefined(decodeLocaleName(name))
  if (!parsed) return name
  return parsed["en-US"] ?? parsed["zh-CN"]
}

type ModelsListExtract =
  | { readonly list: readonly (typeof ModelItemSchema.Type)[]; readonly total?: number }
  | { readonly error: string; readonly hint?: string; readonly needsAuth?: boolean }

// Shared unwrap of the nested gateway envelope; both the discounts and media parses derive from it.
function extractModelsList(raw: string, region: string, checkedAt: number): ModelsListExtract {
  const parsed = Option.getOrUndefined(decodeModelsGatewayResponse(raw))
  if (!parsed) return { error: "Unexpected response from Alibaba Model Studio gateway." }
  const topData = parsed.data
  const inner = topData?.DataV2?.data
  const listData = inner?.data ?? topData?.data
  for (const fields of [topData, inner, listData]) {
    const failure = fields ? modelsErrorResult(fields, region, checkedAt) : undefined
    if (failure) return { error: failure.error ?? "Gateway error", hint: failure.hint, needsAuth: failure.needsAuth }
  }
  if (!listData?.list) {
    return {
      error: "No Token Plan model list returned for this account.",
      hint: "Verify that your Token Plan subscription is active in the international Model Studio console.",
    }
  }
  return { list: listData.list, total: listData.total }
}

export function parseGatewayModelsResponse(
  raw: string,
  checkedAt: number,
  region = GATEWAY_REGION,
): AlibabaUsage.DiscountedModels {
  const extracted = extractModelsList(raw, region, checkedAt)
  if ("error" in extracted) {
    return {
      ok: false,
      models: [],
      region,
      site: GATEWAY_SITE,
      checkedAt,
      error: extracted.error,
      ...(extracted.hint !== undefined ? { hint: extracted.hint } : {}),
      ...(extracted.needsAuth !== undefined ? { needsAuth: extracted.needsAuth } : {}),
    }
  }

  const models = extracted.list.flatMap((item) => {
    if (!item.badgeLabel) return []
    const badge = AlibabaUsage.parseBadgeDiscount(item.badgeLabel, item.badgeDescription)
    const name = modelDisplayName(item.name)
    return [
      {
        provider: item.provider ?? "unknown",
        modelId: item.modelId,
        ...(name ? { name } : {}),
        ...(item.capabilities ? { capabilities: item.capabilities } : {}),
        ...(item.isNew !== undefined ? { isNew: item.isNew } : {}),
        badgeLabel: item.badgeLabel,
        ...(item.badgeDescription ? { badgeDescription: item.badgeDescription } : {}),
        ...(badge.percentOff !== undefined ? { percentOff: badge.percentOff } : {}),
        nightOnly: badge.nightOnly,
      },
    ]
  })

  return {
    ok: true,
    models,
    ...(extracted.total !== undefined ? { total: extracted.total } : {}),
    region,
    site: GATEWAY_SITE,
    checkedAt,
  }
}

export type TokenPlanMediaModel = {
  readonly modelId: string
  readonly type: "image" | "video"
  readonly name?: string
  readonly provider?: string
}

export type TokenPlanMediaModels = {
  readonly ok: boolean
  readonly models: readonly TokenPlanMediaModel[]
  readonly region: string
  readonly site: string
  readonly checkedAt: number
  readonly needsAuth?: boolean
  readonly error?: string
  readonly hint?: string
}

// The account's image/video generation models, from the full list (not just promotions). Gateway
// capability codes: IG = image generation, VG = video generation (verified against listTokenPlanModels).
export function parseTokenPlanMediaModels(
  raw: string,
  checkedAt: number,
  region = GATEWAY_REGION,
): TokenPlanMediaModels {
  const extracted = extractModelsList(raw, region, checkedAt)
  if ("error" in extracted) {
    return {
      ok: false,
      models: [],
      region,
      site: GATEWAY_SITE,
      checkedAt,
      error: extracted.error,
      ...(extracted.hint !== undefined ? { hint: extracted.hint } : {}),
      ...(extracted.needsAuth !== undefined ? { needsAuth: extracted.needsAuth } : {}),
    }
  }
  const models = extracted.list.flatMap((item) => {
    const caps = item.capabilities ?? []
    const type = caps.includes("IG") ? ("image" as const) : caps.includes("VG") ? ("video" as const) : undefined
    if (!type) return []
    const name = modelDisplayName(item.name)
    return [
      {
        modelId: item.modelId,
        type,
        ...(name ? { name } : {}),
        ...(item.provider ? { provider: item.provider } : {}),
      },
    ]
  })
  return { ok: true, models, region, site: GATEWAY_SITE, checkedAt }
}

async function callTokenPlanModelsGateway(
  session: StoredSession,
  endpoint = buildModelsGatewayEndpoint(),
): Promise<AlibabaUsage.DiscountedModels> {
  const region = session.region || GATEWAY_REGION
  const body = new URLSearchParams({
    params: buildModelsGatewayParams(session.switchAgent),
    region,
  })
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "*/*",
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${session.accessToken}`,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const raw = await res.text()
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      needsAuth: res.status === 401 || res.status === 403,
      region,
      site: GATEWAY_SITE,
      checkedAt: Date.now(),
      error: `Alibaba gateway returned HTTP ${res.status} ${res.statusText}`,
    }
  }
  return parseGatewayModelsResponse(raw, Date.now(), region)
}

async function callTokenPlanMediaGateway(
  session: StoredSession,
  endpoint = buildModelsGatewayEndpoint(),
): Promise<TokenPlanMediaModels> {
  const region = session.region || GATEWAY_REGION
  const body = new URLSearchParams({
    params: buildModelsGatewayParams(session.switchAgent),
    region,
  })
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "*/*",
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Bearer ${session.accessToken}`,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const raw = await res.text()
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      needsAuth: res.status === 401 || res.status === 403,
      region,
      site: GATEWAY_SITE,
      checkedAt: Date.now(),
      error: `Alibaba gateway returned HTTP ${res.status} ${res.statusText}`,
    }
  }
  return parseTokenPlanMediaModels(raw, Date.now(), region)
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error("Callback payload too large"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function parseMultipartField(raw: string, contentType: string, name: string): string | undefined {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = match?.[1] ?? match?.[2]
  if (!boundary) return undefined
  for (const segment of raw.split(`--${boundary}`)) {
    if (!new RegExp(`name\\s*=\\s*["']${name}["']`, "i").test(segment)) continue
    const sep = /\r?\n\r?\n/.exec(segment)
    if (!sep || sep.index === undefined) continue
    const value = segment.slice(sep.index + sep[0].length).replace(/(?:\r?\n)+$/g, "").trim()
    if (value) return value
  }
  return undefined
}

type PendingLogin = {
  state: string
  status: "pending" | "complete" | "expired" | "error"
  message?: string
  server?: http.Server
  timer: ReturnType<typeof setTimeout>
  close: () => void
}

export const Plugin = define({
  id: "opencode.alibaba.usage",
  effect: Effect.fn(function* (ctx) {
    let cached: AlibabaUsage.TokenPlan | undefined
    let cachedModels: AlibabaUsage.DiscountedModels | undefined
    let cachedMedia: TokenPlanMediaModels | undefined
    let mediaModels: readonly TokenPlanMediaModel[] = []
    let mediaLoaded = false
    let inFlightUsage: Promise<AlibabaUsage.TokenPlan> | undefined
    const pendingLogins = new Map<string, PendingLogin>()
    const seededSessions = new Set<string>()

    const readSession = Effect.fn("AlibabaUsagePlugin.readSession")(function* () {
      return Option.getOrUndefined(decodeStoredSession(yield* ctx.storage.get(STORAGE_KEY)))
    })

    const saveSession = Effect.fn("AlibabaUsagePlugin.saveSession")(function* (session: StoredSession) {
      yield* ctx.storage.set(STORAGE_KEY, session)
      cached = undefined
      cachedModels = undefined
      cachedMedia = undefined
      seededSessions.clear()
    })

    const fetchUsage = Effect.fn("AlibabaUsagePlugin.fetch")(function* (refresh?: boolean) {
      const now = yield* Clock.currentTimeMillis
      if (!refresh && cached?.ok && now - cached.checkedAt < CACHE_TTL_MS) {
        return cached
      }
      const session = yield* readSession()
      if (!session?.accessToken) {
        return {
          ok: false,
          hasQuotaData: false,
          needsAuth: true,
          usedPercent: 0,
          remainingPercent: 100,
          region: GATEWAY_REGION,
          site: GATEWAY_SITE,
          checkedAt: now,
          error: "Alibaba Cloud console session is not connected.",
          hint: "Connect your Alibaba Cloud international account to view Token Plan usage.",
        } satisfies AlibabaUsage.TokenPlan
      }

      const result = yield* Effect.tryPromise({
        try: () => {
          if (!inFlightUsage) {
            inFlightUsage = callTokenPlanGateway(session).finally(() => {
              inFlightUsage = undefined
            })
          }
          return inFlightUsage
        },
        catch: (error) =>
          ({
            ok: false,
            hasQuotaData: false,
            usedPercent: 0,
            remainingPercent: 100,
            region: session.region ?? GATEWAY_REGION,
            site: GATEWAY_SITE,
            checkedAt: Date.now(),
            error: error instanceof Error ? error.message : String(error),
          }) satisfies AlibabaUsage.TokenPlan,
      }).pipe(Effect.catch((err) => Effect.succeed(err)))

      if (result.ok) cached = result
      return result
    })

    const pollSessionQuota = Effect.fn("AlibabaUsagePlugin.pollSessionQuota")(function* (input: {
      sessionID: string
      refresh?: boolean
      minIntervalMs?: number
    }): Effect.fn.Return<AlibabaUsage.SessionQuotaResult> {
      const sessionID = Session.ID.make(input.sessionID)
      const now = yield* Clock.currentTimeMillis
      const session = Option.getOrUndefined(yield* ctx.session.get({ sessionID }).pipe(Effect.option))
      const existing = AlibabaUsage.normalizeSessionQuota(session?.metadata?.alibabaQuota)
      const throttleMs = input.minIntervalMs !== undefined && input.minIntervalMs > 0 ? input.minIntervalMs : 0

      if (existing && !input.refresh && throttleMs > 0 && now - existing.updatedAt < throttleMs) {
        return {
          ok: true,
          snapshot: existing,
          sessionUsedPercent: AlibabaUsage.computeSessionQuotaDelta(existing),
          monthlyUsedPercent: existing.currentPercent,
        }
      }

      // Global rate-limit across all open clients and concurrent sessions: reuse the cached
      // gateway reading if it is still within the configured poll interval.
      const usage: AlibabaUsage.TokenPlan =
        !input.refresh && throttleMs > 0 && cached?.ok && cached.hasQuotaData && now - cached.checkedAt < throttleMs
          ? cached
          : yield* fetchUsage(true)
      if (!usage.ok || usage.needsAuth || !usage.hasQuotaData) {
        return {
          ok: false,
          ...(usage.needsAuth ? { needsAuth: true } : {}),
          ...(usage.error ? { error: usage.error } : {}),
          ...(existing
            ? {
                snapshot: existing,
                sessionUsedPercent: AlibabaUsage.computeSessionQuotaDelta(existing),
                monthlyUsedPercent: existing.currentPercent,
              }
            : {}),
        }
      }

      const next = AlibabaUsage.reconcileSessionQuota(existing, usage)
      if (session) {
        yield* ctx.session
          .update({
            sessionID,
            metadata: {
              ...(session.metadata ?? {}),
              alibabaQuota: next,
            },
          })
          .pipe(Effect.ignore)
      }

      return {
        ok: true,
        snapshot: next,
        sessionUsedPercent: AlibabaUsage.computeSessionQuotaDelta(next),
        monthlyUsedPercent: next.currentPercent,
      }
    })

    const readCachedDiscounts = Effect.fn("AlibabaUsagePlugin.readCachedDiscounts")(function* () {
      return Option.getOrUndefined(decodeCachedDiscounts(yield* ctx.storage.get(DISCOUNTS_CACHE_KEY)))
    })

    const fetchDiscountedModels = Effect.fn("AlibabaUsagePlugin.fetchDiscountedModels")(function* (refresh?: boolean) {
      const now = yield* Clock.currentTimeMillis
      if (!refresh && cachedModels?.ok && now - cachedModels.checkedAt < AlibabaUsage.DISCOUNTS_DAILY_TTL_MS) {
        return cachedModels
      }
      if (!refresh && !cachedModels) {
        const stored = yield* readCachedDiscounts()
        if (stored?.ok && now - stored.checkedAt < AlibabaUsage.DISCOUNTS_DAILY_TTL_MS) {
          cachedModels = stored
          return stored
        }
      }
      const session = yield* readSession()
      if (!session?.accessToken) {
        return {
          ok: false,
          models: [],
          needsAuth: true,
          region: GATEWAY_REGION,
          site: GATEWAY_SITE,
          checkedAt: now,
          error: "Alibaba Cloud console session is not connected.",
          hint: "Connect your Alibaba Cloud international account to view Token Plan discounts.",
        } satisfies AlibabaUsage.DiscountedModels
      }

      const result = yield* Effect.tryPromise({
        try: () => callTokenPlanModelsGateway(session),
        catch: (error) =>
          ({
            ok: false,
            models: [],
            region: session.region ?? GATEWAY_REGION,
            site: GATEWAY_SITE,
            checkedAt: Date.now(),
            error: error instanceof Error ? error.message : String(error),
          }) satisfies AlibabaUsage.DiscountedModels,
      }).pipe(Effect.catch((err) => Effect.succeed(err)))

      if (result.ok) {
        cachedModels = result
        yield* ctx.storage.set(DISCOUNTS_CACHE_KEY, result).pipe(Effect.ignore)
        yield* ctx.provider.reload().pipe(Effect.ignore)
      }
      return result
    })

    const fetchMediaModels = Effect.fn("AlibabaUsagePlugin.fetchMediaModels")(function* (refresh?: boolean) {
      const now = yield* Clock.currentTimeMillis
      if (!refresh && cachedMedia?.ok && now - cachedMedia.checkedAt < CACHE_TTL_MS) {
        return cachedMedia
      }
      const session = yield* readSession()
      if (!session?.accessToken) {
        return {
          ok: false,
          models: [],
          needsAuth: true,
          region: GATEWAY_REGION,
          site: GATEWAY_SITE,
          checkedAt: now,
          error: "Alibaba Cloud console session is not connected.",
          hint: "Connect your Alibaba Cloud international account to list Token Plan image and video models.",
        } satisfies TokenPlanMediaModels
      }
      const result = yield* Effect.tryPromise({
        try: () => callTokenPlanMediaGateway(session),
        catch: (error) =>
          ({
            ok: false,
            models: [],
            region: session.region ?? GATEWAY_REGION,
            site: GATEWAY_SITE,
            checkedAt: Date.now(),
            error: error instanceof Error ? error.message : String(error),
          }) satisfies TokenPlanMediaModels,
      }).pipe(Effect.catch((err) => Effect.succeed(err)))
      if (result.ok) cachedMedia = result
      return result
    })

    // Publish the account's media models only after a successful fetch, so a missing session or a gateway
    // error leaves the static catalog untouched. Chat models are never touched. Refreshed on demand by the
    // image, video and models tools through ProviderRefresh.refreshDemand (no periodic polling).
    yield* ctx.provider.transform((providers) => {
      if (mediaLoaded) {
        for (const model of providers.get(TOKEN_PLAN_PROVIDER)?.models.values() ?? []) {
          if (model.type === "image" || model.type === "video") providers.models.remove(TOKEN_PLAN_PROVIDER, model.id)
        }
        for (const item of mediaModels) {
          providers.models.update(TOKEN_PLAN_PROVIDER, item.modelId, (model) => {
            model.modelID = Model.ID.make(item.modelId)
            model.name = item.name || item.modelId
            model.type = item.type
            model.package =
              item.type === "image" ? "@opencode/ai/providers/alibaba/images" : "@opencode/ai/providers/alibaba/videos"
            model.capabilities = { tools: false, input: ["text"], output: [item.type] }
          })
        }
      }

      // Annotate Alibaba Token Plan model names with their active daily-cached discount percentage.
      const discounts = cachedModels?.ok ? cachedModels.models : undefined
      if (!discounts?.length) return
      const now = Date.now()
      for (const providerID of [TOKEN_PLAN_PROVIDER, "alibaba-token-plan-cn"] as const) {
        const record = providers.get(providerID)
        if (!record) continue
        for (const model of record.models.values()) {
          const resolved = AlibabaUsage.resolveModelDiscount(discounts, model.id, now)
          const suffix = AlibabaUsage.formatDiscountNameSuffix(resolved)
          if (!suffix) continue
          providers.models.update(providerID, model.id, (draft) => {
            const baseName = AlibabaUsage.stripDiscountNameSuffix(draft.name || model.id)
            draft.name = `${baseName} ${suffix}`
          })
        }
      }
    })

    // Seed daily discounts from disk cache on startup, then refresh once per 24h in the background if connected.
    const storedDiscounts = yield* readCachedDiscounts().pipe(Effect.orElseSucceed(() => undefined))
    const startupNow = yield* Clock.currentTimeMillis
    if (storedDiscounts?.ok && startupNow - storedDiscounts.checkedAt < AlibabaUsage.DISCOUNTS_DAILY_TTL_MS) {
      cachedModels = storedDiscounts
    } else {
      yield* Effect.forkDetach(fetchDiscountedModels(false).pipe(Effect.ignore))
    }

    const refreshMedia = Effect.fn("AlibabaUsagePlugin.refreshMedia")(function* () {
      const result = yield* fetchMediaModels()
      if (!result.ok) return
      mediaModels = result.models
      mediaLoaded = true
      yield* ctx.provider.reload()
    })
    yield* ProviderRefresh.registerDemand(TOKEN_PLAN_PROVIDER, refreshMedia())

    const startLogin = Effect.fn("AlibabaUsagePlugin.startLogin")(function* (input?: { callbackOrigin?: string }) {
      const previous = [...pendingLogins.values()]
      pendingLogins.clear()
      if (previous.length > 0) {
        yield* Effect.tryPromise({
          try: () =>
            Promise.all(
              previous.map(
                (existing) =>
                  new Promise<void>((resolve) => {
                    clearTimeout(existing.timer)
                    AlibabaOAuthBridge.unregister(existing.state)
                    if (!existing.server) {
                      resolve()
                      return
                    }
                    existing.server.close(() => resolve())
                    existing.server.closeAllConnections()
                  }),
              ),
            ),
          catch: () => undefined,
        }).pipe(Effect.ignore)
      }

      const callbackConfig = resolveLoginCallbackConfig()
      const isContainer = detectContainerEnvironment()
      const isRemote = detectRemoteEnvironment()
      const state = randomBytes(16).toString("hex")

      const parseCallbackPayload = (url: URL, rawBody: string, contentType: string) =>
        parseSearchParamsCallback(url.searchParams) ??
        parseManualLoginInput(rawBody) ??
        (() => {
          const mpToken =
            parseMultipartField(rawBody, contentType, "access_token") ??
            parseMultipartField(rawBody, contentType, "accessToken")
          if (!mpToken) return undefined
          const mpAgent =
            parseMultipartField(rawBody, contentType, "console_switch_agent") ??
            parseMultipartField(rawBody, contentType, "switchAgent")
          return {
            accessToken: mpToken,
            region:
              parseMultipartField(rawBody, contentType, "console_region") ??
              parseMultipartField(rawBody, contentType, "consoleRegion"),
            switchAgent: parseAgentNumber(mpAgent),
          }
        })()

      const completeFromCallback = async (
        url: URL,
        rawBody: string,
        contentType: string,
      ): Promise<{ status: number; contentType: string; body: string }> => {
        if (url.searchParams.get("state") !== state) {
          return { status: 400, contentType: "text/plain; charset=utf-8", body: "Invalid state" }
        }
        const parsed = parseCallbackPayload(url, rawBody, contentType)
        if (!parsed?.accessToken) {
          return { status: 400, contentType: "text/plain; charset=utf-8", body: "Missing access token" }
        }

        const sessionToSave: StoredSession = {
          accessToken: parsed.accessToken,
          region: parsed.region || GATEWAY_REGION,
          ...(parsed.switchAgent !== undefined ? { switchAgent: parsed.switchAgent } : {}),
        }
        await Effect.runPromise(saveSession(sessionToSave))

        const entry = pendingLogins.get(state)
        if (entry) {
          entry.status = "complete"
          clearTimeout(entry.timer)
          AlibabaOAuthBridge.unregister(state)
          const server = entry.server
          if (server) {
            setTimeout(() => {
              server.close()
              server.closeAllConnections()
            }, 250)
          }
        }

        return {
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<html><body><h3>Alibaba Cloud connected to OpenCode. You can close this window.</h3></body></html>",
        }
      }

      const mainChannelOrigin = callbackConfig.port === 0 ? parseCallbackOrigin(input?.callbackOrigin) : undefined
      if (mainChannelOrigin) {
        const unregister = AlibabaOAuthBridge.register(state, async (request) => {
          const result = await completeFromCallback(request.url, request.body, request.contentType ?? "")
          return {
            status: result.status,
            headers: { "Content-Type": result.contentType },
            body: result.body,
          }
        })

        const entry: PendingLogin = {
          state,
          status: "pending",
          timer: setTimeout(() => {
            if (entry.status === "pending") entry.status = "expired"
            entry.close()
          }, LOGIN_TIMEOUT_MS),
          close: () => {
            clearTimeout(entry.timer)
            unregister()
          },
        }
        pendingLogins.set(state, entry)

        const url = buildAlibabaLoginUrl({
          state,
          noticePort: mainChannelOrigin.port,
          noticeHost: mainChannelOrigin.host,
        })
        return {
          url,
          state,
          port: mainChannelOrigin.port,
          isContainer,
          isRemote,
          tunnelConfigured: true,
          callbackMode: "main-channel" as const,
        }
      }

      const server = http.createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store")
        res.setHeader("Vary", "Origin, Access-Control-Request-Private-Network")
        const origin = req.headers.origin
        if (!AlibabaOAuthBridge.isAllowedAlibabaOrigin(origin)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
          res.end("Origin not allowed")
          return
        }
        if (origin) {
          res.setHeader("Access-Control-Allow-Origin", origin)
        }
        if (req.method === "OPTIONS") {
          if (origin && req.headers["access-control-request-private-network"] === "true") {
            res.setHeader("Access-Control-Allow-Private-Network", "true")
          }
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
          })
          res.end()
          return
        }

        const url = new URL(req.url ?? "/", "http://127.0.0.1")
        const rawBody =
          req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
            ? await readRequestBody(req).catch(() => "")
            : ""
        const contentType = String(req.headers["content-type"] ?? "")
        const result = await completeFromCallback(url, rawBody, contentType)
        res.writeHead(result.status, { "Content-Type": result.contentType })
        res.end(result.body)
      })

      const boundPort = yield* Effect.tryPromise({
        try: () =>
          new Promise<number>((resolve, reject) => {
            server.once("error", reject)
            server.listen({ port: callbackConfig.port, host: callbackConfig.host, exclusive: true }, () => {
              const addr = server.address()
              if (!addr || typeof addr === "string") {
                reject(new Error("Failed to bind local login callback server"))
                return
              }
              resolve(addr.port)
            })
          }),
        catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.orDie)

      const entry: PendingLogin = {
        state,
        status: "pending",
        server,
        timer: setTimeout(() => {
          if (entry.status === "pending") entry.status = "expired"
          entry.close()
        }, LOGIN_TIMEOUT_MS),
        close: () => {
          clearTimeout(entry.timer)
          server.close()
          server.closeAllConnections()
        },
      }
      pendingLogins.set(state, entry)

      const port = callbackConfig.publicPort ?? boundPort
      const url = buildAlibabaLoginUrl({
        state,
        noticePort: port,
        noticeHost: callbackConfig.publicHost,
      })
      const tunnelConfigured = callbackConfig.port > 0
      return {
        url,
        state,
        port,
        bindHost: callbackConfig.host,
        bindPort: boundPort,
        isContainer,
        isRemote,
        tunnelConfigured,
        callbackMode: tunnelConfigured ? ("dedicated-tunnel" as const) : ("local-ephemeral" as const),
      }
    })

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const entry of pendingLogins.values()) entry.close()
        pendingLogins.clear()
      }),
    )

    yield* ctx.rpc
      .register(AlibabaUsageRpc, {
        tokenPlan: (input) => fetchUsage(input.refresh),
        sessionQuota: (input) => pollSessionQuota(input),
        discountedModels: (input) => fetchDiscountedModels(input.refresh),
        startLogin: (input) => startLogin(input),
        loginStatus: (input) =>
          Effect.sync(() => {
            const entry = pendingLogins.get(input.state)
            if (!entry) return { status: "expired" as const }
            return {
              status: entry.status,
              ...(entry.message ? { message: entry.message } : {}),
            }
          }),
        completeLogin: (input) =>
          Effect.gen(function* () {
            // A failed completion releases the pending attempt so the caller can
            // start fresh without a stale callback server (spec §8 failure matrix).
            const releaseAttempt = () => {
              const entry = pendingLogins.get(input.state)
              if (!entry) return
              entry.close()
              pendingLogins.delete(input.state)
            }
            const parsed = parseManualLoginInput(input.input)
            if (!parsed?.accessToken) {
              releaseAttempt()
              return { ok: false, message: "Could not find an access token in the pasted URL or value." }
            }
            if (parsed.state && parsed.state !== input.state) {
              releaseAttempt()
              return { ok: false, message: "Callback state does not match this login attempt." }
            }
            const candidate: StoredSession = {
              accessToken: parsed.accessToken,
              region: parsed.region || GATEWAY_REGION,
              ...(parsed.switchAgent !== undefined ? { switchAgent: parsed.switchAgent } : {}),
            }
            const check = yield* Effect.tryPromise({
              try: () => callTokenPlanGateway(candidate),
              catch: (error): AlibabaUsage.TokenPlan => ({
                ok: false,
                hasQuotaData: false,
                usedPercent: 0,
                remainingPercent: 100,
                checkedAt: Date.now(),
                error: error instanceof Error ? error.message : String(error),
              }),
            }).pipe(Effect.catch((err) => Effect.succeed(err)))

            if (!check.ok && check.needsAuth) {
              releaseAttempt()
              return { ok: false, message: check.error ?? "Invalid or expired Alibaba Cloud access token." }
            }

            yield* saveSession(candidate)
            cached = check.ok ? check : undefined
            cachedModels = undefined
            yield* Effect.forkDetach(fetchDiscountedModels(true).pipe(Effect.ignore))
            const entry = pendingLogins.get(input.state)
            if (entry) {
              entry.status = "complete"
              entry.close()
              pendingLogins.delete(input.state)
            }
            return { ok: true }
          }),
        cancelLogin: (input) =>
          Effect.sync(() => {
            const entry = pendingLogins.get(input.state)
            if (entry) {
              entry.close()
              pendingLogins.delete(input.state)
            }
            return { ok: true }
          }),
        logout: () =>
          ctx.storage.remove(STORAGE_KEY).pipe(
            Effect.tap(() => ctx.storage.remove(DISCOUNTS_CACHE_KEY).pipe(Effect.ignore)),
            Effect.tap(() =>
              Effect.sync(() => {
                cached = undefined
                cachedModels = undefined
                cachedMedia = undefined
              }),
            ),
            Effect.tap(() => ctx.provider.reload().pipe(Effect.ignore)),
            Effect.as({ ok: true }),
          ),
      })
      .pipe(Effect.orDie)

    // Seed the session's Alibaba Token Plan quota baseline asynchronously on its first primary
    // Alibaba model request so session-delta tracking starts accurately without adding request latency.
    yield* ctx.session.hook("model.request", (event) =>
      Effect.gen(function* () {
        if (event.kind !== "primary") return
        if (!AlibabaUsage.isAlibabaTokenPlanProvider(event.model.providerID)) return
        if (seededSessions.has(event.sessionID)) return
        seededSessions.add(event.sessionID)
        yield* Effect.forkDetach(
          Effect.gen(function* () {
            const session = Option.getOrUndefined(
              yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option),
            )
            if (AlibabaUsage.normalizeSessionQuota(session?.metadata?.alibabaQuota)) return
            yield* pollSessionQuota({ sessionID: event.sessionID, minIntervalMs: CACHE_TTL_MS })
          }).pipe(Effect.ignore),
        )
      }),
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "alibabaLogin",
        description: "connect Alibaba Cloud Token Plan via automatic agent-driven browser login (manual paste fallback)",
        execute: (input) =>
          Effect.gen(function* () {
            // Fresh attempt: startLogin closes any pending callback server and mints a new state.
            const started = yield* startLogin()
            yield* ctx.session.prompt({
              ...input.prompt,
              sessionID: input.sessionID,
              text: buildAgentLoginPrompt(started, input.prompt.text),
              delivery: input.delivery,
            })
          }).pipe(Effect.asVoid),
      })
    })
  }),
})

export interface LoginCallbackConfig {
  readonly host: string
  readonly port: number
  readonly publicPort?: number
  readonly publicHost?: string
}

// Resolves the bind host, bind port, and announced loopback host/port for the temporary
// Alibaba OAuth callback server. Defaults to `127.0.0.1:0` (ephemeral loopback) for local
// runs; remote/devcontainer setups can set `OPENCODE_ALIBABA_OAUTH_HOST=0.0.0.0` and
// `OPENCODE_ALIBABA_OAUTH_PORT=<port>` (plus optional `OPENCODE_ALIBABA_OAUTH_PUBLIC_PORT` /
// `OPENCODE_ALIBABA_OAUTH_PUBLIC_HOST`) so an SSH tunnel can forward the browser's
// `127.0.0.1:<port>` callback into the container.
export function resolveLoginCallbackConfig(
  env: Record<string, string | undefined> = process.env,
): LoginCallbackConfig {
  const host = env.OPENCODE_ALIBABA_OAUTH_HOST?.trim() || "127.0.0.1"
  const port = parseCallbackPort(env.OPENCODE_ALIBABA_OAUTH_PORT) ?? 0
  const publicPort = parseCallbackPort(env.OPENCODE_ALIBABA_OAUTH_PUBLIC_PORT)
  const rawPublicHost = env.OPENCODE_ALIBABA_OAUTH_PUBLIC_HOST?.trim()
  const publicHost = rawPublicHost && /^[A-Za-z0-9.:_-]+$/.test(rawPublicHost) ? rawPublicHost : undefined
  return {
    host,
    port,
    ...(publicPort !== undefined ? { publicPort } : {}),
    ...(publicHost !== undefined ? { publicHost } : {}),
  }
}

// Detects whether the OpenCode server is running inside a devcontainer or Docker/Podman
// container, where `127.0.0.1` inside the container is isolated from the user's host browser.
export function detectContainerEnvironment(
  env: Record<string, string | undefined> = process.env,
  hasDockerEnv: () => boolean = () => existsSync("/.dockerenv"),
): boolean {
  if (env.REMOTE_CONTAINERS || env.DEVCONTAINER || env.CODESPACES || env.container) return true
  return hasDockerEnv()
}

// Detects whether the OpenCode server is running in any remote or headless environment
// (container, SSH session, explicitly named remote server, or headless Linux without a display),
// where an ephemeral loopback callback port on the server cannot be reached by the user's browser.
export function detectRemoteEnvironment(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  hasDockerEnv: () => boolean = () => existsSync("/.dockerenv"),
): boolean {
  if (detectContainerEnvironment(env, hasDockerEnv)) return true
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return true
  if (env.OPENCODE_SERVER_NAME?.trim() || env.OPENCODE_MACHINE_NAME?.trim()) return true
  if (platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) return true
  return false
}

function parseCallbackPort(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  if (!Number.isInteger(value) || value < 1 || value > 65535) return undefined
  return value
}

export function buildAgentLoginPrompt(started: { url: string; state: string }, userText: string) {
  const template = PROMPT_ALIBABA_LOGIN.replaceAll("${url}", () => started.url).replaceAll(
    "${state}",
    () => started.state,
  )
  const extra = userText.trim()
  return extra ? `${template}\n\nAdditional instruction from the user: ${extra}` : template
}
