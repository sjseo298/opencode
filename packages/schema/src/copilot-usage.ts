export * as CopilotUsage from "./copilot-usage.js"

import { Option, Schema } from "effect"
import { AlibabaUsage } from "./alibaba-usage.js"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

/** Hint surfaced over the RPC result when GitHub Copilot is not connected or needs re-authentication. */
export const COPILOT_USAGE_AUTH_HINT = "Connect GitHub Copilot in Providers/Settings, then refresh."

/** Headers expected by GitHub's `/copilot_internal/user` endpoint. */
export const COPILOT_USAGE_HEADERS = {
  Accept: "application/json",
  "User-Agent": "GitHubCopilotChat/0.26.7",
  "Editor-Version": "vscode/1.96.2",
  "Editor-Plugin-Version": "copilot-chat/0.26.7",
  "X-GitHub-Api-Version": "2025-04-01",
} as const

/** Resolves the GitHub API origin for public GitHub or a GitHub Enterprise Server host. */
export function apiBase(enterpriseUrl?: string): string {
  const trimmed = enterpriseUrl?.trim()
  if (!trimmed) return "https://api.github.com"
  return `https://api.${trimmed.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`
}

/** Normalized quota snapshot for GitHub Copilot premium interactions (or chat fallback). */
export const QuotaSnapshotSchema = Schema.Struct({
  entitlement: Schema.Number,
  remaining: Schema.Number,
  used: Schema.Number,
  percentUsed: Schema.Number,
  percentRemaining: Schema.Number,
  unlimited: Schema.Boolean,
  overage: Schema.Number,
  overagePermitted: Schema.Boolean,
}).annotate({ identifier: "CopilotUsage.QuotaSnapshot" })

export type QuotaSnapshot = typeof QuotaSnapshotSchema.Type

/** Normalized result of one GitHub Copilot quota check, served by `CopilotUsageRpc.usage`. */
export const ResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  needsAuth: optional(Schema.Boolean),
  login: optional(Schema.String),
  plan: optional(Schema.String),
  tokenBasedBilling: Schema.Boolean,
  quotaType: optional(Schema.Literal("chat")),
  /** Epoch millis when the monthly quota cycle resets, when reported by GitHub. */
  resetAt: optional(Schema.Number),
  /** Raw reset date string from GitHub (`quota_reset_date_utc` or `quota_reset_date`). */
  resetDate: optional(Schema.String),
  quota: optional(QuotaSnapshotSchema),
  checkedAt: Schema.Number,
  error: optional(Schema.String),
  hint: optional(Schema.String),
}).annotate({ identifier: "CopilotUsage.Result" })

export type Result = typeof ResultSchema.Type

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown)
const decodeRecordOption = Schema.decodeUnknownOption(UnknownRecord)
const decodeJsonValueOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return Option.getOrUndefined(decodeRecordOption(value))
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function firstNum(raw: Record<string, unknown>, keys: ReadonlyArray<string>): number | undefined {
  for (const key of keys) {
    const value = asFiniteNumber(raw[key])
    if (value !== undefined) return value
  }
  return undefined
}

function clean(value: number): number {
  return Number(value.toPrecision(12))
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

/**
 * Parses one `quota_snapshots.*` entry from GitHub's `/copilot_internal/user` payload.
 * Supports both token-based billing (`credits_used`) and request-based plans.
 */
export function parseSnapshot(raw: unknown): QuotaSnapshot | undefined {
  const record = asRecord(raw)
  if (!record) return undefined
  const rawEntitlement = firstNum(record, ["entitlement", "entitlement_requests", "entitlementRequests"])
  const unlimited = record.unlimited === true || rawEntitlement === -1
  const entitlement = rawEntitlement !== undefined && rawEntitlement >= 0 ? rawEntitlement : 0
  const reportedCreditsUsed = firstNum(record, ["credits_used"])
  const reportedUsedRequests = firstNum(record, ["used_requests", "usedRequests"])
  const reportedRemaining = firstNum(record, [
    "quota_remaining",
    "remaining",
    "remaining_requests",
    "remainingRequests",
  ])
  const reportedPercent = firstNum(record, ["percent_remaining", "remaining_percentage", "remainingPercentage"])
  const remaining =
    reportedRemaining ??
    (reportedUsedRequests !== undefined
      ? Math.max(0, entitlement - reportedUsedRequests)
      : reportedPercent !== undefined
        ? (entitlement * reportedPercent) / 100
        : 0)
  const percentRemaining = clampPercent(
    reportedPercent ?? (entitlement > 0 ? (remaining / entitlement) * 100 : 100),
  )
  const used =
    reportedCreditsUsed ??
    (reportedRemaining !== undefined
      ? clean(Math.max(0, entitlement - reportedRemaining))
      : reportedUsedRequests ?? Math.max(0, entitlement - remaining))

  return {
    entitlement,
    remaining,
    used,
    percentRemaining,
    percentUsed: clampPercent(100 - percentRemaining),
    unlimited,
    overage: firstNum(record, ["overage_count", "overageCount"]) ?? 0,
    overagePermitted: record.overage_permitted === true,
  }
}

/**
 * Normalizes a `/copilot_internal/user` JSON body (object or raw JSON string) into a wire `Result`.
 * Total: never throws, returning an `ok: false` Result on invalid JSON or unexpected shapes.
 */
export function parseUserResponse(raw: unknown, checkedAt: number): Result {
  const value = typeof raw === "string" ? Option.getOrUndefined(decodeJsonValueOption(raw)) : raw
  const body = asRecord(value)
  if (!body) {
    return failureResult(checkedAt, "Unexpected JSON shape from GitHub Copilot user endpoint.")
  }

  const snapshots = asRecord(body.quota_snapshots)
  const premium = parseSnapshot(snapshots?.premium_interactions)
  const chat = parseSnapshot(snapshots?.chat)
  const hasPremiumQuota = premium?.unlimited === true || (premium?.entitlement ?? 0) > 0
  const useChatQuota = !hasPremiumQuota && chat !== undefined && (chat.unlimited || chat.entitlement > 0)
  const selected = useChatQuota ? chat : premium
  const quota =
    useChatQuota && chat && !chat.unlimited
      ? { ...chat, used: clean(Math.max(0, chat.entitlement - chat.remaining)) }
      : selected

  const login = asNonEmptyString(body.login)
  const plan = asNonEmptyString(body.copilot_plan) ?? asNonEmptyString(body.access_type_sku)
  const resetDate = asNonEmptyString(body.quota_reset_date_utc) ?? asNonEmptyString(body.quota_reset_date)
  const parsedResetAt = resetDate ? Date.parse(resetDate) : Number.NaN

  return {
    ok: true,
    tokenBasedBilling: body.token_based_billing === true,
    checkedAt,
    ...(login ? { login } : {}),
    ...(plan ? { plan } : {}),
    ...(useChatQuota ? { quotaType: "chat" as const } : {}),
    ...(resetDate ? { resetDate } : {}),
    ...(Number.isFinite(parsedResetAt) ? { resetAt: parsedResetAt } : {}),
    ...(quota ? { quota } : {}),
  }
}

/** Builds a total `ok: false` Result for auth or transport failures. */
export function failureResult(
  checkedAt: number,
  error: string,
  options?: { readonly needsAuth?: boolean; readonly hint?: string },
): Result {
  const needsAuth = options?.needsAuth === true
  const hint = options?.hint ?? (needsAuth ? COPILOT_USAGE_AUTH_HINT : undefined)
  return {
    ok: false,
    tokenBasedBilling: false,
    checkedAt,
    error,
    ...(needsAuth ? { needsAuth: true } : {}),
    ...(hint ? { hint } : {}),
  }
}

/** Formats a credit/request amount cleanly across TUI and Web. */
export function formatAmount(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 })
}

/** Short unit suffix (`cr` for AI credits, `req` for premium/chat requests). */
export function unitLabel(result: Pick<Result, "tokenBasedBilling" | "quotaType">): string {
  return result.tokenBasedBilling && result.quotaType !== "chat" ? "cr" : "req"
}

/** Human-readable billing mode description. */
export function billingLabel(result: Pick<Result, "tokenBasedBilling" | "quotaType">): string {
  if (result.quotaType === "chat") return "chat requests"
  return result.tokenBasedBilling ? "AI credits" : "premium requests"
}

/** Compact used/entitlement summary, e.g. `125 / 300 cr` or `unlimited`. */
export function formatCreditsSummary(result: Result): string | undefined {
  if (!result.ok || !result.quota) return undefined
  if (result.quota.unlimited) return "unlimited"
  return `${formatAmount(result.quota.used)} / ${formatAmount(result.quota.entitlement)} ${unitLabel(result)}`
}

/**
 * Computes monthly budget/pacing breakdown for a finite Copilot quota with a reported reset date,
 * reusing Alibaba's monthly budget algorithm so both monthly subscriptions stay mathematically consistent.
 */
export function computeBudget(result: Result, now = Date.now()): AlibabaUsage.BudgetBreakdown | undefined {
  if (!result.ok || !result.quota || result.quota.unlimited || result.resetAt === undefined) return undefined
  return AlibabaUsage.computeBudgetBreakdown(result.quota.percentUsed, result.resetAt, now)
}

export const CopilotUsageRpc = Rpc.define({
  id: "copilot.usage",
  methods: {
    usage: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ refresh: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(ResultSchema),
    },
  },
  events: {},
})
