import type { ConfigEntry, SessionInfo } from "@opencode/client"
import type { AgyQuotaHealth, AgyQuotaPace, AgyUsage } from "@opencode/schema/agy-usage"
import type { AlibabaUsage, QuotaHealth } from "@opencode/schema/alibaba-usage"
import type { CopilotUsage } from "@opencode/schema/copilot-usage"
import { SubscriptionQuota } from "@opencode/schema/subscription-quota"
import type { MountedSession } from "@opencode/plugin/gui"

/** Data reload cadence when the location config sets none, or an unusable one. */
export const DEFAULT_POLL_MINUTES = 10

/** Millis between countdown-freshness ticks: one minute, the TUI sidebar's cadence and the server's agy cache TTL. */
export const TICK_MS = 60_000

/**
 * One merged reading of both subscription sources. A source that fails keeps only its own error line; the other
 * source's data is never blanked by it, mirroring `loadSubscriptions` in the TUI sidebar section this panel
 * mirrors.
 */
export interface LoadedSubscriptions {
  readonly alibaba?: AlibabaUsage.TokenPlan
  readonly agy?: AgyUsage.Result
  readonly copilot?: CopilotUsage.Result
  readonly alibabaError?: string
  readonly agyError?: string
  readonly copilotError?: string
}

/**
 * Fetches all sources concurrently and isolates failures: a rejection (or a non-`Error` wire payload) is kept as
 * that source's error string without affecting the other sources' results.
 */
export async function fetchSubscriptions(input: {
  readonly tokenPlan: (refresh: boolean) => Promise<AlibabaUsage.TokenPlan>
  readonly usage: (refresh: boolean) => Promise<AgyUsage.Result>
  readonly copilot?: (refresh: boolean) => Promise<CopilotUsage.Result>
  readonly refresh?: boolean
}): Promise<LoadedSubscriptions> {
  const refresh = input.refresh ?? false

  const [alibaba, agy, copilot] = await Promise.allSettled([
    input.tokenPlan(refresh),
    input.usage(refresh),
    input.copilot ? input.copilot(refresh) : Promise.resolve(undefined),
  ])

  return {
    ...(alibaba.status === "fulfilled" ? { alibaba: alibaba.value } : { alibabaError: errorMessage(alibaba.reason) }),
    ...(agy.status === "fulfilled" ? { agy: agy.value } : { agyError: errorMessage(agy.reason) }),
    ...(copilot.status === "fulfilled"
      ? copilot.value
        ? { copilot: copilot.value }
        : {}
      : { copilotError: errorMessage(copilot.reason) }),
  }
}

/** Narrows an unknown RPC rejection payload once, at this boundary. */
function errorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- narrowing an unknown RPC rejection payload at the boundary
  if (typeof cause === "object" && cause !== null && "message" in cause) return String(cause.message)

  return String(cause)
}

/** Collapses a possibly multiline RPC/wire failure into one panel-safe line; undefined when there is nothing to show. */
export function firstLine(message: string): string | undefined {
  return message.split("\n")[0]?.trim() || undefined
}

/**
 * The location's data reload cadence from `alibaba.usage_poll_minutes`: the last document entry that sets it wins,
 * the same merge semantics as the TUI sidebar and the app status footer. A non-finite value or one below 1 keeps
 * the default.
 */
export function pollMinutesFromConfig(entries: readonly ConfigEntry[]): number {
  let configured: number | undefined

  for (const entry of entries) {
    if (entry.type !== "document") continue
    const minutes = entry.info.alibaba?.usage_poll_minutes

    if (minutes !== undefined) configured = minutes
  }

  return configured !== undefined && Number.isFinite(configured) && configured >= 1
    ? Math.floor(configured)
    : DEFAULT_POLL_MINUTES
}

/**
 * Chip tone of one weekly pace, identical to the TUI sidebar markers: under-pace warns ("!"), over-pace and
 * exhaustion alarm ("\u2191"), fresh, on-pace and unknown stay neutral.
 */
export function paceTone(pace: AgyQuotaPace): "warning" | "danger" | "neutral" {
  if (pace === "under-pace") return "warning"

  if (pace === "over-pace" || pace === "exhausted") return "danger"

  return "neutral"
}

/** Badge tone of either source's health vocabulary: the same three-state union on both surfaces. */
export function healthTone(health: QuotaHealth | AgyQuotaHealth): "danger" | "warning" | "success" {
  if (health === "critical") return "danger"

  if (health === "caution") return "warning"

  return "success"
}

/**
 * One agy model group's session-consumed deltas, keyed by the group name the usage result reports.
 * A window is absent when the session has no tracker for it, so the card renders no badge for it.
 */
export interface SessionGroupBadge {
  readonly name: string
  readonly weekly?: string
  readonly fiveHour?: string
}

/** The panel's compact `+X%` session-consumed badge texts, ready to render without further math. */
export interface SessionQuotaBadges {
  readonly alibaba?: string
  readonly copilot?: string
  readonly groups: readonly SessionGroupBadge[]
}

/**
 * The display-ready session deltas from a session's persisted metadata. All decoding and formatting stay
 * in the shared contract (`normalize` yields undefined for absent or legacy values, so nothing renders, and
 * `formatDelta` clamps and prints the exact strings the TUI sidebar prints).
 */
export function sessionQuotaBadges(metadata: SessionInfo["metadata"]): SessionQuotaBadges | undefined {
  const summary = SubscriptionQuota.summarize(SubscriptionQuota.normalize(metadata?.subscriptionQuota))

  if (!summary) return undefined

  return {
    alibaba: summary.alibaba ? SubscriptionQuota.formatDelta(summary.alibaba) : undefined,
    copilot: summary.copilot ? SubscriptionQuota.formatDelta(summary.copilot) : undefined,
    groups: summary.groups.map(groupBadge),
  }
}

function groupBadge(group: SubscriptionQuota.GroupSummary): SessionGroupBadge {
  return {
    name: group.name,
    weekly: group.weekly ? SubscriptionQuota.formatDelta(group.weekly) : undefined,
    fiveHour: group.fiveHour ? SubscriptionQuota.formatDelta(group.fiveHour) : undefined,
  }
}

/**
 * Reads the mounted session's badges from the synced client data layer, following `readSessionObjectives`:
 * the store reconciles `session.metadata` on every `session.metadata.updated`, so a memo over this re-runs
 * on each server-side capture.
 */
export function readSessionQuota(session: MountedSession): SessionQuotaBadges | undefined {
  if (!session.id) return undefined

  return sessionQuotaBadges(session.server.data.session.get(session.id)?.metadata)
}
