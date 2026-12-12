export * as AlibabaUsage from "./alibaba-usage.js"

import { Option, Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

export const TokenPlanSchema = Schema.Struct({
  ok: Schema.Boolean,
  hasQuotaData: Schema.Boolean,
  needsAuth: optional(Schema.Boolean),
  usedPercent: Schema.Number,
  remainingPercent: Schema.Number,
  resetAt: optional(Schema.Number),
  region: optional(Schema.String),
  site: optional(Schema.String),
  checkedAt: Schema.Number,
  error: optional(Schema.String),
  hint: optional(Schema.String),
}).annotate({ identifier: "AlibabaUsage.TokenPlan" })

export type TokenPlan = typeof TokenPlanSchema.Type

/** A Token Plan model running a promotion, with the raw badge and derived savings. */
export const DiscountedModelSchema = Schema.Struct({
  provider: Schema.String,
  modelId: Schema.String,
  name: optional(Schema.String),
  capabilities: optional(Schema.Array(Schema.String)),
  isNew: optional(Schema.Boolean),
  badgeLabel: optional(Schema.String),
  badgeDescription: optional(Schema.String),
  percentOff: optional(Schema.Number),
  nightOnly: optional(Schema.Boolean),
}).annotate({ identifier: "AlibabaUsage.DiscountedModel" })

export type DiscountedModel = typeof DiscountedModelSchema.Type

/** Result of querying the Token Plan discounted-model list (`/alibabaDiscounts`). */
export const DiscountedModelsSchema = Schema.Struct({
  ok: Schema.Boolean,
  needsAuth: optional(Schema.Boolean),
  models: Schema.Array(DiscountedModelSchema),
  total: optional(Schema.Number),
  region: optional(Schema.String),
  site: optional(Schema.String),
  checkedAt: Schema.Number,
  error: optional(Schema.String),
  hint: optional(Schema.String),
}).annotate({ identifier: "AlibabaUsage.DiscountedModels" })

export type DiscountedModels = typeof DiscountedModelsSchema.Type

export const ALIBABA_CONSOLE_ORIGIN = "https://modelstudio.console.alibabacloud.com"

export const LoginCallbackModeSchema = Schema.Literals([
  "main-channel",
  "dedicated-tunnel",
  "local-ephemeral",
]).annotate({ identifier: "AlibabaUsage.LoginCallbackMode" })

export type LoginCallbackMode = typeof LoginCallbackModeSchema.Type

export const LoginStartSchema = Schema.Struct({
  url: Schema.String,
  state: Schema.String,
  port: Schema.Number,
  bindHost: optional(Schema.String),
  bindPort: optional(Schema.Number),
  isContainer: optional(Schema.Boolean),
  isRemote: optional(Schema.Boolean),
  tunnelConfigured: optional(Schema.Boolean),
  callbackMode: optional(LoginCallbackModeSchema),
}).annotate({ identifier: "AlibabaUsage.LoginStart" })

export type LoginStart = typeof LoginStartSchema.Type

/**
 * Parses an HTTP(S) origin or URL (e.g. `http://127.0.0.1:49390`) into a host and port
 * suitable for Alibaba's `notice=<host>:<port>` callback parameter. Normalizes `localhost`
 * to `127.0.0.1` so IPv4 SSH tunnels are reached reliably.
 */
export function parseCallbackOrigin(raw: string | undefined): { readonly host: string; readonly port: number } | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const parsed = URL.parse(trimmed)
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined
  const rawHost = parsed.hostname.trim()
  if (!rawHost || !/^[A-Za-z0-9.:_-]+$/.test(rawHost)) return undefined
  const host = rawHost.toLowerCase() === "localhost" ? "127.0.0.1" : rawHost
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { host, port }
}

/**
 * Builds an Alibaba Cloud Model Studio console-login URL targeting a specific callback
 * `host:port` (defaults to `127.0.0.1:<port>`). Useful both on the server and in UI
 * dialogs when a remote/devcontainer user needs to target an alternate forwarded port or IP.
 */
export function buildAlibabaLoginUrl(input: {
  state: string
  noticePort: number
  noticeHost?: string
}): string {
  const safePort = Math.max(1, Math.min(65535, Math.trunc(input.noticePort)))
  const rawHost = input.noticeHost?.trim() ?? ""
  const safeHost = rawHost && /^[A-Za-z0-9.:_-]+$/.test(rawHost) ? rawHost : "127.0.0.1"
  return `${ALIBABA_CONSOLE_ORIGIN}/console-login?notice=${safeHost}:${safePort}?state=${encodeURIComponent(input.state)}`
}

export const LoginStatusSchema = Schema.Struct({
  status: Schema.Literals(["pending", "complete", "expired", "error"]),
  message: optional(Schema.String),
}).annotate({ identifier: "AlibabaUsage.LoginStatus" })

export interface OAuthPortCommands {
  readonly port: number
  readonly unixCheck: string
  readonly unixFree: string
  readonly windowsCheck: string
  readonly windowsFree: string
}

/**
 * Builds local shell commands to verify and free the loopback OAuth callback port
 * before opening the Alibaba Cloud console login URL in a local browser.
 */
export function buildOAuthPortCommands(port: number): OAuthPortCommands {
  const safePort = Math.max(1, Math.min(65535, Math.trunc(port)))
  return {
    port: safePort,
    unixCheck: `lsof -nP -iTCP:${safePort} -sTCP:LISTEN`,
    unixFree: `lsof -tiTCP:${safePort} -sTCP:LISTEN | while read -r pid; do kill -9 "$pid"; done`,
    windowsCheck: `Get-NetTCPConnection -LocalPort ${safePort} -State Listen -ErrorAction SilentlyContinue`,
    windowsFree: `Get-NetTCPConnection -LocalPort ${safePort} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }`,
  }
}

/**
 * Durable per-session Alibaba Token Plan quota state stored under `session.metadata.alibabaQuota`.
 * Captures the monthly `usedPercent` baseline when the session starts using an Alibaba model and
 * updates `currentPercent` on each periodic poll while the session is active.
 */
export const SessionQuotaSchema = Schema.Struct({
  baselinePercent: Schema.Number,
  baselineAt: Schema.Number,
  baselineResetAt: optional(Schema.Number),
  currentPercent: Schema.Number,
  updatedAt: Schema.Number,
  resetAt: optional(Schema.Number),
}).annotate({ identifier: "AlibabaUsage.SessionQuota" })

export type SessionQuota = typeof SessionQuotaSchema.Type

export const SessionQuotaResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  needsAuth: optional(Schema.Boolean),
  snapshot: optional(SessionQuotaSchema),
  sessionUsedPercent: optional(Schema.Number),
  monthlyUsedPercent: optional(Schema.Number),
  error: optional(Schema.String),
}).annotate({ identifier: "AlibabaUsage.SessionQuotaResult" })

export type SessionQuotaResult = typeof SessionQuotaResultSchema.Type

export const AlibabaUsageRpc = Rpc.define({
  id: "alibaba.usage",
  methods: {
    tokenPlan: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ refresh: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(TokenPlanSchema),
    },
    sessionQuota: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          sessionID: Schema.String,
          refresh: optional(Schema.Boolean),
          minIntervalMs: optional(Schema.Number),
        }),
      ),
      output: Schema.toStandardSchemaV1(SessionQuotaResultSchema),
    },
    discountedModels: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ refresh: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(DiscountedModelsSchema),
    },
    startLogin: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          callbackOrigin: optional(Schema.String),
        }),
      ),
      output: Schema.toStandardSchemaV1(LoginStartSchema),
    },
    loginStatus: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ state: Schema.String })),
      output: Schema.toStandardSchemaV1(LoginStatusSchema),
    },
    completeLogin: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ state: Schema.String, input: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ ok: Schema.Boolean, message: optional(Schema.String) })),
    },
    cancelLogin: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ state: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ ok: Schema.Boolean })),
    },
    logout: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Schema.Struct({ ok: Schema.Boolean })),
    },
  },
  events: {},
})

export interface CycleProgress {
  readonly cycleDays: number
  readonly elapsedDays: number
  readonly remainingDays: number
  readonly expectedPercent: number
  readonly countdownLabel: string
  readonly startLabel: string
  readonly resetLabel: string
}

export type QuotaHealth = "healthy" | "caution" | "critical"

/**
 * Stateless pace verdict for the current day or cycle-week, derived only from the
 * server-reported cumulative monthly percentage (identical across machines).
 * - `within-budget`: usage still fits inside the allowance of all elapsed days
 *   before the current window, so the window's base is untouched (cushion saved).
 * - `using-window`: the window's own scheduled allowance is being consumed.
 * - `over-pace`: usage exceeds everything scheduled through the end of the window;
 *   consumption is now eating into future days' budgets.
 */
export type QuotaPace = "within-budget" | "using-window" | "over-pace"

export interface BudgetBreakdown {
  readonly cycle: CycleProgress
  readonly usedPercent: number
  readonly remainingPercent: number
  readonly baseDailyPercent: number
  readonly adjustedDailyPercent: number
  readonly maxTodayWithCushion: number
  /** Quota still available to spend today without exceeding the scheduled pace through end of today (0 when over-pace). */
  readonly dailyAvailablePercent: number
  readonly baseWeeklyPercent: number
  readonly adjustedWeeklyPercent: number
  /** Quota still available to spend this cycle-week without exceeding the scheduled pace through end of the week (0 when over-pace). */
  readonly weeklyAvailablePercent: number
  readonly cushionPercent: number
  readonly health: QuotaHealth
  /** Average monthly-quota percentage consumed per elapsed cycle day (used ÷ exact days). */
  readonly estimatedDailyPercent: number
  /** Same average scaled to 7 days; may exceed the weekly base. */
  readonly estimatedWeeklyPercent: number
  readonly dailyPace: QuotaPace
  readonly weeklyPace: QuotaPace
  /** Days left at the average consumption pace before the full quota is used; undefined when unused. */
  readonly daysUntilCycleExhaustion?: number
}

const DAY_MS = 86_400_000

function subtractOneCalendarMonth(date: Date): Date {
  const targetYear = date.getMonth() === 0 ? date.getFullYear() - 1 : date.getFullYear()
  const targetMonth = date.getMonth() === 0 ? 11 : date.getMonth() - 1
  const lastDayOfTargetMonth = new Date(targetYear, targetMonth + 1, 0).getDate()
  const clampedDay = Math.min(date.getDate(), lastDayOfTargetMonth)
  return new Date(
    targetYear,
    targetMonth,
    clampedDay,
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
    date.getMilliseconds(),
  )
}

function formatDateTime(date: Date): string {
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
}

/** Computes where the current moment sits inside the calendar-month billing cycle ending at `resetAt`. */
export function formatCycleProgress(resetAt: number, now = Date.now()): CycleProgress {
  const remainingMs = Math.max(0, resetAt - now)
  const totalMinutes = Math.floor(remainingMs / 60_000)
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor(totalMinutes / 60) % 24
  const minutes = totalMinutes % 60
  const countdownLabel = remainingMs <= 0 ? "reset due" : `${days}d ${hours}h ${minutes}m`

  const cycleEnd = new Date(resetAt)
  const cycleStartDate = subtractOneCalendarMonth(cycleEnd)
  const cycleStart = cycleStartDate.getTime()
  const totalCycleMs = Math.max(DAY_MS, resetAt - cycleStart)
  const cycleDays = Math.max(1, Math.round(totalCycleMs / DAY_MS))

  const elapsedMs = Math.min(totalCycleMs, Math.max(0, now - cycleStart))
  const elapsedDays = Math.min(cycleDays, Math.max(1, Math.floor(elapsedMs / DAY_MS) + 1))
  const remainingDays = Math.max(0, Math.ceil(remainingMs / DAY_MS))
  const expectedPercent = Math.min(100, Math.max(0, (elapsedMs / totalCycleMs) * 100))

  return {
    cycleDays,
    elapsedDays,
    remainingDays,
    expectedPercent,
    countdownLabel,
    startLabel: formatDateTime(cycleStartDate),
    resetLabel: formatDateTime(cycleEnd),
  }
}

/**
 * Computes daily/weekly budgets, the accumulated cushion from unused days, an
 * average-pace estimate (used ÷ elapsed days, scaled to day and week), a stateless
 * pace verdict per window, a projection of days until exhaustion, and quota health.
 *
 * Everything derives purely from the server-reported monthly percentage, the reset
 * time, and the current moment, so the result is identical across machines with no
 * locally persisted history.
 */
export function computeBudgetBreakdown(
  usedPercent: number,
  resetAt: number,
  now = Date.now(),
): BudgetBreakdown {
  const clampedUsed = Math.min(100, Math.max(0, usedPercent))
  const remainingPercent = Math.max(0, 100 - clampedUsed)
  const cycle = formatCycleProgress(resetAt, now)

  const baseDailyPercent = 100 / cycle.cycleDays
  const baseWeeklyPercent = Math.min(100, baseDailyPercent * 7)

  const effectiveRemainingDays = Math.max(1, cycle.remainingDays)
  const adjustedDailyPercent = remainingPercent / effectiveRemainingDays
  const adjustedWeeklyPercent =
    effectiveRemainingDays <= 7 ? remainingPercent : Math.min(remainingPercent, adjustedDailyPercent * 7)

  const cushionPercent = cycle.expectedPercent - clampedUsed
  const maxTodayWithCushion = Math.min(remainingPercent, baseDailyPercent + Math.max(0, cushionPercent))

  const health: QuotaHealth =
    remainingPercent <= 15 || adjustedDailyPercent < baseDailyPercent * 0.5
      ? "critical"
      : remainingPercent <= 35 || cushionPercent < -2
        ? "caution"
        : "healthy"

  const estimatedDailyPercent = clampedUsed / elapsedCycleDays(cycle)
  const estimatedWeeklyPercent = estimatedDailyPercent * 7
  const daysUntilCycleExhaustion =
    estimatedDailyPercent > 0 ? remainingPercent / estimatedDailyPercent : undefined

  const dailyBounds = windowBounds(cycle.elapsedDays, 1, baseDailyPercent)
  const weeklyBounds = windowBounds(Math.ceil(cycle.elapsedDays / 7), 7, baseDailyPercent)
  const dailyAvailablePercent = Math.min(remainingPercent, Math.max(0, dailyBounds[1] - clampedUsed))
  const weeklyAvailablePercent = Math.min(remainingPercent, Math.max(0, weeklyBounds[1] - clampedUsed))

  return {
    cycle,
    usedPercent: clampedUsed,
    remainingPercent,
    baseDailyPercent,
    adjustedDailyPercent,
    maxTodayWithCushion,
    dailyAvailablePercent,
    baseWeeklyPercent,
    adjustedWeeklyPercent,
    weeklyAvailablePercent,
    cushionPercent,
    health,
    estimatedDailyPercent,
    estimatedWeeklyPercent,
    dailyPace: paceInWindow(clampedUsed, dailyBounds),
    weeklyPace: paceInWindow(clampedUsed, weeklyBounds),
    ...(daysUntilCycleExhaustion !== undefined ? { daysUntilCycleExhaustion } : {}),
  }
}

/**
 * Fractional cycle days elapsed. Floored at one hour so a just-started cycle cannot
 * divide by ~0 and explode the average-pace estimate.
 */
function elapsedCycleDays(cycle: CycleProgress): number {
  return Math.max(1 / 24, (cycle.expectedPercent / 100) * cycle.cycleDays)
}

/** Cumulative quota boundaries for the current window: fully-scheduled-before, scheduled-through-end. */
function windowBounds(windowIndex: number, windowDays: number, baseDailyPercent: number): [number, number] {
  const size = baseDailyPercent * windowDays
  return [(windowIndex - 1) * size, Math.min(100, windowIndex * size)]
}

function paceInWindow(usedPercent: number, [scheduledBefore, scheduledThroughEnd]: [number, number]): QuotaPace {
  if (usedPercent <= scheduledBefore) return "within-budget"
  if (usedPercent <= scheduledThroughEnd) return "using-window"
  return "over-pace"
}

/** Formats a 0-100 percentage cleanly without hiding tiny non-zero usage as 0%. */
export function formatQuotaPercent(value: number): string {
  const clamped = Math.min(100, Math.max(0, value))
  if (clamped === 0) return "0%"
  if (clamped === 100) return "100%"
  if (clamped < 0.01) return "<0.01%"
  return `${clamped.toFixed(2)}%`
}

/** Returns true when the given provider ID belongs to Alibaba Token Plan. */
export function isAlibabaTokenPlanProvider(providerID: string | undefined): boolean {
  return providerID === "alibaba-token-plan" || providerID === "alibaba-token-plan-cn"
}

/**
 * Returns true when any of the session's active, Plan, or Execution models belongs to
 * Alibaba Token Plan.
 */
export function hasAlibabaTokenPlanModel(input: {
  activeProviderID?: string
  planProviderID?: string
  executionProviderID?: string
}): boolean {
  return (
    isAlibabaTokenPlanProvider(input.activeProviderID) ||
    isAlibabaTokenPlanProvider(input.planProviderID) ||
    isAlibabaTokenPlanProvider(input.executionProviderID)
  )
}

/** Form metadata key tagging a Core-emitted mechanical Alibaba OAuth gate form. */
export const ALIBABA_AUTH_GATE_FORM_KEY = "alibabaAuthGate" as const

/** Boolean field key answered by TUI/Web once OAuth login completes. */
export const ALIBABA_AUTH_GATE_ANSWER_FIELD = "authenticated" as const

export const AuthGateFormMetadataSchema = Schema.Struct({
  providerID: Schema.String,
  modelID: optional(Schema.String),
  reason: optional(Schema.String),
}).annotate({ identifier: "AlibabaUsage.AuthGateFormMetadata" })

export type AuthGateFormMetadata = typeof AuthGateFormMetadataSchema.Type

const decodeAuthGateFormContainer = Schema.decodeUnknownOption(
  Schema.Struct({
    [ALIBABA_AUTH_GATE_FORM_KEY]: AuthGateFormMetadataSchema,
  }),
)

/** Builds the `Form.Info.metadata` payload for a Core-level Alibaba OAuth gate. */
export function buildAlibabaAuthGateFormMetadata(input: AuthGateFormMetadata): {
  readonly [ALIBABA_AUTH_GATE_FORM_KEY]: AuthGateFormMetadata
} {
  return {
    [ALIBABA_AUTH_GATE_FORM_KEY]: {
      providerID: input.providerID,
      ...(input.modelID !== undefined ? { modelID: input.modelID } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    },
  }
}

/** Extracts validated Alibaba OAuth gate metadata from `form.metadata`, or undefined for normal forms. */
export function readAlibabaAuthGateFormMetadata(metadata: unknown): AuthGateFormMetadata | undefined {
  return Option.getOrUndefined(decodeAuthGateFormContainer(metadata))?.[ALIBABA_AUTH_GATE_FORM_KEY]
}

export interface ObjectivesAuthConfigEntryLike {
  readonly type: string
  readonly info?: {
    readonly objectives?: {
      readonly require_alibaba_auth_for_quota?: boolean
    }
  }
}

/** Reads `objectives.require_alibaba_auth_for_quota` from server config documents (default: `true`). */
export function readObjectivesAlibabaAuthRequired(
  docs: readonly ObjectivesAuthConfigEntryLike[] | undefined,
): boolean {
  if (!docs) return true
  const last = docs
    .filter(
      (entry) =>
        entry.type === "document" && entry.info?.objectives?.require_alibaba_auth_for_quota !== undefined,
    )
    .at(-1)
  return last?.info?.objectives?.require_alibaba_auth_for_quota ?? true
}

const decodeSessionQuotaOption = Schema.decodeUnknownOption(SessionQuotaSchema)

/** Safely decodes a persisted `session.metadata.alibabaQuota` value. */
export function normalizeSessionQuota(raw: unknown): SessionQuota | undefined {
  return Option.getOrUndefined(decodeSessionQuotaOption(raw))
}

/**
 * Reconciles an existing per-session quota snapshot with a fresh `TokenPlan` reading.
 * Preserves the initial session baseline across polls, and re-anchors the baseline if the
 * monthly billing cycle resets or the cumulative percentage rolls over.
 */
export function reconcileSessionQuota(existing: SessionQuota | undefined, next: TokenPlan): SessionQuota {
  const cycleChanged =
    existing?.baselineResetAt !== undefined &&
    next.resetAt !== undefined &&
    existing.baselineResetAt !== next.resetAt
  const rolledOver = existing !== undefined && next.usedPercent < existing.baselinePercent

  if (!existing || cycleChanged || rolledOver) {
    return {
      baselinePercent: next.usedPercent,
      baselineAt: next.checkedAt,
      ...(next.resetAt !== undefined ? { baselineResetAt: next.resetAt } : {}),
      currentPercent: next.usedPercent,
      updatedAt: next.checkedAt,
      ...(next.resetAt !== undefined ? { resetAt: next.resetAt } : {}),
    }
  }

  return {
    baselinePercent: existing.baselinePercent,
    baselineAt: existing.baselineAt,
    ...(existing.baselineResetAt !== undefined
      ? { baselineResetAt: existing.baselineResetAt }
      : next.resetAt !== undefined
        ? { baselineResetAt: next.resetAt }
        : {}),
    currentPercent: next.usedPercent,
    updatedAt: next.checkedAt,
    ...(next.resetAt !== undefined ? { resetAt: next.resetAt } : {}),
  }
}

/** Computes the quota percentage consumed during this session since its baseline was captured. */
export function computeSessionQuotaDelta(snapshot: SessionQuota): number {
  return Math.min(100, Math.max(0, snapshot.currentPercent - snapshot.baselinePercent))
}

/** Formats the session consumption delta with a leading `+`, e.g. `+0%`, `+<0.01%`, `+0.45%`. */
export function formatSessionQuotaDelta(delta: number): string {
  return `+${formatQuotaPercent(delta)}`
}

/** Formats both global monthly usage and current session delta for compact footer bars. */
export function formatFooterQuota(snapshot: SessionQuota): string {
  const monthly = formatQuotaPercent(snapshot.currentPercent)
  const session = formatSessionQuotaDelta(computeSessionQuotaDelta(snapshot))
  return `quota ${monthly} (${session})`
}

/** Night-window promotion hours used by Token Plan discounts, in UTC+8. */
export const NIGHT_WINDOW_LABEL = "22:00–08:00 (UTC+8)"

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** Night window in UTC: every day from 14:00 to 00:00 next day (10 hours). */
const WINDOW_START_UTC_HOUR = 14
const WINDOW_DURATION_HOURS = 10

/** Dynamic night-window status converted to the user's local timezone. */
export interface NightWindowInfo {
  /** Local start time, e.g. "09:00". */
  readonly localStart: string
  /** Local end time, e.g. "19:00". */
  readonly localEnd: string
  /** Combined label like "09:00–19:00". */
  readonly label: string
  /** Whether the current moment falls inside the 10-hour discount window. */
  readonly isActive: boolean
  /** Human-readable countdown: "2h 45m left" when active, "3h 15m" when waiting. */
  readonly countdown: string
}

function formatLocalTime(utcMs: number): string {
  return new Date(utcMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })
}

function formatCountdown(totalMs: number, suffix: string): string {
  const totalMinutes = Math.floor(totalMs / MINUTE_MS)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return `${hours}h ${minutes}m ${suffix}`
}

/**
 * Computes the night discount window status in the user's local timezone.
 * The Alibaba Token Plan night window runs daily from 22:00 to 08:00 next day
 * in UTC+8, which maps to 14:00–00:00 UTC (a fixed 10-hour span every day).
 */
export function computeNightWindowInfo(nowMs = Date.now()): NightWindowInfo {
  const utcNow = nowMs
  // Midnight UTC of the current date
  const utcMidnight = new Date(Date.UTC(new Date(utcNow).getUTCFullYear(), new Date(utcNow).getUTCMonth(), new Date(utcNow).getUTCDate())).getTime()

  // Most recent 14:00 UTC boundary
  let windowStartUtc = utcMidnight + WINDOW_START_UTC_HOUR * HOUR_MS

  // If we haven't reached 14:00 UTC today, the relevant window started yesterday
  if (utcNow < windowStartUtc) {
    windowStartUtc -= 24 * HOUR_MS
  }

  const windowEndUtc = windowStartUtc + WINDOW_DURATION_HOURS * HOUR_MS
  const isActive = utcNow >= windowStartUtc && utcNow < windowEndUtc

  // windowStartUtc is the most recent 14:00 UTC boundary (today's if already reached,
  // otherwise yesterday's), so the next start is always one full day after it. Using it
  // directly while waiting would point at a past boundary and yield a negative countdown.
  const nextStartUtc = windowStartUtc + 24 * HOUR_MS

  const localStart = formatLocalTime(windowStartUtc)
  const localEnd = formatLocalTime(windowEndUtc)

  const countdown = isActive
    ? formatCountdown(windowEndUtc - utcNow, "left")
    : formatCountdown(nextStartUtc - utcNow, "")

  return {
    localStart,
    localEnd,
    label: `${localStart}–${localEnd}`,
    isActive,
    countdown,
  }
}

export interface BadgeDiscount {
  readonly percentOff?: number
  readonly nightOnly: boolean
}

/**
 * Derives the real percent-off and night-only flag from a Token Plan promotion badge.
 * Chinese "N折" means paying N*10% of the price (2折 = 80% off, 5折 = 50% off); the
 * English UI sometimes mislabels 4折 as "40% Off", so prefer the raw 折 value.
 */
export function parseBadgeDiscount(badgeLabel: string, badgeDescription?: string): BadgeDiscount {
  const text = `${badgeLabel} ${badgeDescription ?? ""}`
  const nightOnly = /夜间|Night|22:00/i.test(text)
  const zhe = /(\d+(?:\.\d+)?)\s*折/.exec(text)
  if (zhe) return { percentOff: Math.round(100 - Number(zhe[1]) * 10), nightOnly }
  const off = /(\d+(?:\.\d+)?)\s*%\s*off/i.exec(text)
  if (off) return { percentOff: Math.round(Number(off[1])), nightOnly }
  return { nightOnly }
}

/** Daily refresh cadence (24 hours) for cached Alibaba Token Plan model discounts. */
export const DISCOUNTS_DAILY_TTL_MS = 24 * 60 * 60 * 1000

export interface ResolvedModelDiscount {
  readonly modelId: string
  readonly percentOff: number
  readonly nightOnly: boolean
  /** True when the discount is actively applying right now (24/7 or currently inside the night window). */
  readonly activeNow: boolean
}

function normalizeModelLookupId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase()
  const slash = trimmed.lastIndexOf("/")
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/** Finds a matching discounted model entry for a given catalog model ID. */
export function findModelDiscount(
  models: ReadonlyArray<DiscountedModel> | undefined,
  modelId: string | undefined,
): DiscountedModel | undefined {
  if (!models?.length || !modelId) return undefined
  const target = normalizeModelLookupId(modelId)
  if (!target) return undefined
  return models.find((item) => normalizeModelLookupId(item.modelId) === target)
}

/** Resolves whether a given Alibaba model has a percentage discount and whether it applies right now. */
export function resolveModelDiscount(
  models: ReadonlyArray<DiscountedModel> | undefined,
  modelId: string | undefined,
  nowMs = Date.now(),
): ResolvedModelDiscount | undefined {
  const match = findModelDiscount(models, modelId)
  if (!match || !match.percentOff || match.percentOff <= 0) return undefined
  const nightOnly = Boolean(match.nightOnly)
  const activeNow = !nightOnly || computeNightWindowInfo(nowMs).isActive
  return {
    modelId: match.modelId,
    percentOff: Math.round(match.percentOff),
    nightOnly,
    activeNow,
  }
}

/** Strips any previously appended discount suffix from a catalog model display name. */
export function stripDiscountNameSuffix(name: string): string {
  return name.replace(/\s+\(-\d+%(?:\s+night(?:\s+only)?)?\)$/u, "").trimEnd()
}

/** Formats the suffix appended to an Alibaba model's display name in model pickers. */
export function formatDiscountNameSuffix(discount: ResolvedModelDiscount | undefined): string | undefined {
  if (!discount) return undefined
  if (!discount.nightOnly) return `(-${discount.percentOff}%)`
  return discount.activeNow ? `(-${discount.percentOff}% night)` : `(-${discount.percentOff}% night only)`
}

/**
 * Formats the compact footer badge when the active Alibaba model currently has an active discount.
 * Returns undefined when disconnected, when the model has no discount, or when a night-only discount is inactive.
 */
export function formatFooterDiscountBadge(
  models: ReadonlyArray<DiscountedModel> | undefined,
  modelId: string | undefined,
  nowMs = Date.now(),
): string | undefined {
  const resolved = resolveModelDiscount(models, modelId, nowMs)
  if (!resolved || !resolved.activeNow) return undefined
  return resolved.nightOnly ? `-${resolved.percentOff}% night` : `-${resolved.percentOff}%`
}
