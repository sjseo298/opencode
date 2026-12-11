import { Plugin } from "@opencode/plugin/tui"
import { AgyUsageRpc, summarizeGroup, type AgyQuotaHealth, type AgyUsage } from "@opencode/schema/agy-usage"
import {
  AlibabaUsageRpc,
  computeBudgetBreakdown,
  formatQuotaPercent,
  type AlibabaUsage,
  type QuotaHealth,
} from "@opencode/schema/alibaba-usage"
import { CopilotUsage, CopilotUsageRpc } from "@opencode/schema/copilot-usage"
import { SubscriptionQuota, SubscriptionQuotaRpc } from "@opencode/schema/subscription-quota"
import type { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { loadSubscriptions } from "../subscriptions"

/**
 * Compact, always-visible quota digest for the session sidebar. Pacing, health and
 * countdown math come exclusively from the shared @opencode/schema helpers so this
 * view never recomputes — and can never disagree with — the /subscriptions dialog.
 *
 * Alongside the global state it shows the delta consumed by the current session, read
 * from the reactive session store metadata (`session.metadata.subscriptionQuota`,
 * captured server-side by the `opencode.subscription.quota` builtin). The per-session
 * view comes only from `SubscriptionQuota.summarize`/`formatDelta`; when the session has
 * no usable state yet, nothing extra renders.
 */

const TICK_MS = 60_000
const DEFAULT_POLL_MINUTES = 10

type Loaded = Awaited<ReturnType<typeof loadSubscriptions>>

// Minimal structural view of the theme surface so the presentational component
// stays independently testable without wiring the real theme provider.
interface QuotaSurface {
  readonly text: {
    readonly base: RGBA
    readonly muted: RGBA
    readonly feedback: {
      readonly error: { readonly base: RGBA }
      readonly warning: { readonly base: RGBA }
      readonly success: { readonly base: RGBA }
    }
  }
}

/** Collapses a possibly multiline RPC/wire failure into one sidebar-safe line. */
function firstLine(message: string): string {
  return message.split("\n")[0]?.trim() || "unavailable"
}

function healthColor(theme: QuotaSurface, health: QuotaHealth | AgyQuotaHealth) {
  if (health === "critical") return theme.text.feedback.error.base
  if (health === "caution") return theme.text.feedback.warning.base
  return theme.text.feedback.success.base
}

/**
 * Owns the sidebar's subscription polling state, separated from rendering so the
 * interval wiring is testable without a renderer. One 60s tick (aligned with the
 * server-side agy cache TTL, so non-refresh ticks never spawn extra `agy`
 * processes) keeps countdown labels fresh; the data reload cadence mirrors the
 * existing `alibaba.usage_poll_minutes` config exactly like prompt/footer.tsx.
 */
export function createSubscriptionsState(context: Plugin.Context, sessionID?: () => string) {
  const [loading, setLoading] = createSignal(true)
  const [refreshing, setRefreshing] = createSignal(false)
  const [data, setData] = createSignal<Loaded | undefined>()
  const [now, setNow] = createSignal(Date.now())

  // Same structural read as packages/tui/src/feature-plugins/prompt/footer.tsx:
  // Context.data does not type location.config, so narrow defensively once here.
  const pollMinutes = createMemo(() => {
    const data = context.data as {
      location?: {
        default?: () => unknown
        config?: { list?: (location?: unknown) => Array<{ type?: string; info?: unknown }> | undefined }
      }
    }
    const list = data.location?.config?.list
    if (typeof list !== "function") return DEFAULT_POLL_MINUTES
    const loc = context.location ?? data.location?.default?.()
    if (!loc) return DEFAULT_POLL_MINUTES
    let entries: Array<{ type?: string; info?: unknown }>
    try {
      entries = list(loc) ?? []
    } catch {
      return DEFAULT_POLL_MINUTES
    }
    let value: unknown
    for (const entry of entries) {
      if (entry?.type !== "document") continue
      const alibaba = (entry.info as { alibaba?: { usage_poll_minutes?: unknown } } | undefined)?.alibaba
      if (alibaba?.usage_poll_minutes !== undefined) value = alibaba.usage_poll_minutes
    }
    return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_POLL_MINUTES
  })

  let inFlight = false
  async function load(forceRefresh = false) {
    if (inFlight) return
    inFlight = true
    if (forceRefresh) setRefreshing(true)
    try {
      const location = { location: context.location ?? context.data.location.default() }
      const targetSessionID = forceRefresh ? sessionID?.() : undefined
      if (targetSessionID) {
        const refreshed = await context.client
          .rpc(SubscriptionQuotaRpc)
          .refresh({ sessionID: targetSessionID }, location)
          .catch(() => undefined)
        if (refreshed && (refreshed.alibaba || refreshed.agy || refreshed.copilot)) {
          setData({
            ...(refreshed.alibaba ? { alibaba: refreshed.alibaba } : {}),
            ...(refreshed.agy ? { agy: refreshed.agy } : {}),
            ...(refreshed.copilot ? { copilot: refreshed.copilot } : {}),
          })
          setNow(Date.now())
          return
        }
      }
      const aliRpc = context.client.rpc(AlibabaUsageRpc)
      const agyRpc = context.client.rpc(AgyUsageRpc)
      const copilotRpc = context.client.rpc(CopilotUsageRpc)
      const result = await loadSubscriptions({
        refresh: forceRefresh,
        tokenPlan: (refresh) => aliRpc.tokenPlan({ refresh }, location),
        usage: (refresh) => agyRpc.usage({ refresh }, location),
        copilot: (refresh) => copilotRpc.usage({ refresh }, location),
      })
      setData(result)
      setNow(Date.now())
    } finally {
      inFlight = false
      setLoading(false)
      setRefreshing(false)
    }
  }

  createEffect(() => {
    const minutes = pollMinutes()
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      setNow(Date.now())
      if (ticks % minutes === 0) void load()
    }, TICK_MS)
    onCleanup(() => clearInterval(timer))
    void load()
  })

  return { loading, refreshing, data, now, refresh: () => void load(true) }
}

const COL_QUOTA = 13
const COL_USED = 6
const COL_SESS = 7

function padRight(text: string, width: number): string {
  if (text.length >= width) return `${text.slice(0, Math.max(1, width - 1))}…`
  return text.padEnd(width)
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text : text.padStart(width)
}

function shortGroupName(name: string): string {
  const cleaned = name
    .replace(/\s+models?$/i, "")
    .replace(/\s+and\s+/i, "/")
    .trim()
  return cleaned || name.trim()
}

function rowLabel(base: string, suffix: string): string {
  const maxBase = COL_QUOTA - suffix.length - 1
  const trimmed = base.length > maxBase ? `${base.slice(0, Math.max(1, maxBase - 1))}…` : base
  return padRight(`${trimmed} ${suffix}`, COL_QUOTA)
}

type QuotaTableRow = {
  readonly label: string
  readonly used: string
  readonly usedColor: (theme: QuotaSurface) => RGBA
  readonly session: string
  readonly target: string
  readonly targetColor: (theme: QuotaSurface) => RGBA
}

type QuotaHint = {
  readonly text: string
  readonly color: (theme: QuotaSurface) => RGBA
}

function buildAlibabaEntries(
  plan: AlibabaUsage.TokenPlan | undefined,
  error: string | undefined,
  now: number,
  session: SubscriptionQuota.TrackerSummary | undefined,
): { rows: QuotaTableRow[]; hints: QuotaHint[]; status?: QuotaHint } {
  if (error) {
    return {
      rows: [],
      hints: [],
      status: { text: `alibaba: ${firstLine(error)}`, color: (theme) => theme.text.muted },
    }
  }
  if (!plan) return { rows: [], hints: [] }
  if (!plan.ok) {
    return {
      rows: [],
      hints: [],
      status: plan.needsAuth
        ? { text: "alibaba: sign in", color: (theme) => theme.text.feedback.warning.base }
        : { text: `alibaba: ${firstLine(plan.error ?? "unavailable")}`, color: (theme) => theme.text.muted },
    }
  }

  const budget = plan.resetAt !== undefined ? computeBudgetBreakdown(plan.usedPercent, plan.resetAt, now) : undefined
  const dailyTarget = budget ? `${formatQuotaPercent(budget.dailyAvailablePercent)}/d` : "—"
  const rows: QuotaTableRow[] = [
    {
      label: rowLabel("Alibaba", "mo"),
      used: formatQuotaPercent(plan.usedPercent),
      usedColor: (theme) => (budget ? healthColor(theme, budget.health) : theme.text.base),
      session: session ? SubscriptionQuota.formatDelta(session) : "—",
      target: dailyTarget,
      targetColor: (theme) =>
        !budget
          ? theme.text.muted
          : budget.dailyAvailablePercent <= 0
            ? theme.text.feedback.warning.base
            : theme.text.feedback.success.base,
    },
  ]
  const hints: QuotaHint[] = budget
    ? [{ text: `Alibaba resets in ${budget.cycle.countdownLabel}`, color: (theme) => theme.text.muted }]
    : []
  return { rows, hints }
}

function buildAgyEntries(
  result: AgyUsage.Result | undefined,
  error: string | undefined,
  now: number,
  session: SubscriptionQuota.Summary | undefined,
): { rows: QuotaTableRow[]; hints: QuotaHint[]; status?: QuotaHint } {
  if (error) {
    return {
      rows: [],
      hints: [],
      status: { text: `agy: ${firstLine(error)}`, color: (theme) => theme.text.muted },
    }
  }
  if (!result) return { rows: [], hints: [] }
  if (!result.ok) {
    return {
      rows: [],
      hints: [],
      status: result.needsAuth
        ? { text: "agy: sign in", color: (theme) => theme.text.feedback.warning.base }
        : { text: `agy: ${firstLine(result.error ?? "unavailable")}`, color: (theme) => theme.text.muted },
    }
  }
  if (result.groups.length === 0) {
    return {
      rows: [],
      hints: [],
      status: { text: "agy: no quotas", color: (theme) => theme.text.muted },
    }
  }

  const rows: QuotaTableRow[] = []
  const hints: QuotaHint[] = []
  for (const group of result.groups) {
    const short = shortGroupName(group.name)
    const summary = summarizeGroup(group, now)
    const groupSession = session?.groups.find((entry) => entry.name === group.name)

    if (summary.weekly) {
      const pacing = summary.weekly.pacing
      const pace = pacing.pace
      const isUnder = pace === "under-pace"
      const isOver = pace === "over-pace" || pace === "exhausted"
      const target = isUnder
        ? `≥${Math.round(pacing.requiredDailyPercent)}%/d !`
        : isOver
          ? `${Math.round(pacing.availableDailyPercent)}%/d ↑`
          : `${Math.round(pacing.availableDailyPercent)}%/d`
      rows.push({
        label: rowLabel(short, "wk"),
        used: formatQuotaPercent(pacing.usedPercent),
        usedColor: (theme) => healthColor(theme, pacing.health),
        session: groupSession?.weekly ? SubscriptionQuota.formatDelta(groupSession.weekly) : "—",
        target,
        targetColor: (theme) =>
          isUnder
            ? theme.text.feedback.warning.base
            : isOver
              ? theme.text.feedback.error.base
              : theme.text.muted,
      })

      if (isUnder) {
        const suffix = pacing.resetsInLabel ? ` (${pacing.resetsInLabel})` : ""
        hints.push({
          text: `! ${short}: spend ≥${Math.round(pacing.requiredDailyPercent)}%/d${suffix}`,
          color: (theme) => theme.text.feedback.warning.base,
        })
      } else if (isOver) {
        const suffix = pacing.resetsInLabel ? ` (${pacing.resetsInLabel})` : ""
        hints.push({
          text: `↑ ${short}: over pace${suffix}`,
          color: (theme) => theme.text.feedback.error.base,
        })
      }
    }

    if (summary.fiveHour) {
      const pacing = summary.fiveHour.pacing
      rows.push({
        label: rowLabel(short, "5h"),
        used: formatQuotaPercent(pacing.usedPercent),
        usedColor: (theme) => healthColor(theme, pacing.health),
        session: groupSession?.fiveHour ? SubscriptionQuota.formatDelta(groupSession.fiveHour) : "—",
        target: "—",
        targetColor: (theme) => theme.text.muted,
      })
    }
  }
  return { rows, hints }
}

function buildCopilotEntries(
  result: CopilotUsage.Result | undefined,
  error: string | undefined,
  now: number,
  session: SubscriptionQuota.TrackerSummary | undefined,
): { rows: QuotaTableRow[]; hints: QuotaHint[]; status?: QuotaHint } {
  if (error) {
    return {
      rows: [],
      hints: [],
      status: { text: `copilot: ${firstLine(error)}`, color: (theme) => theme.text.muted },
    }
  }
  if (!result) return { rows: [], hints: [] }
  if (!result.ok) {
    return {
      rows: [],
      hints: [],
      status: result.needsAuth
        ? { text: "copilot: sign in", color: (theme) => theme.text.feedback.warning.base }
        : { text: `copilot: ${firstLine(result.error ?? "unavailable")}`, color: (theme) => theme.text.muted },
    }
  }
  if (!result.quota) {
    return {
      rows: [],
      hints: [],
      status: { text: "copilot: no quota", color: (theme) => theme.text.muted },
    }
  }
  if (result.quota.unlimited) {
    return {
      rows: [
        {
          label: rowLabel("Copilot", "mo"),
          used: "unlim",
          usedColor: (theme) => theme.text.feedback.success.base,
          session: "—",
          target: "—",
          targetColor: (theme) => theme.text.muted,
        },
      ],
      hints: [],
    }
  }

  const budget = CopilotUsage.computeBudget(result, now)
  const credits = CopilotUsage.formatCreditsSummary(result)
  const rows: QuotaTableRow[] = [
    {
      label: rowLabel("Copilot", "mo"),
      used: formatQuotaPercent(result.quota.percentUsed),
      usedColor: (theme) => (budget ? healthColor(theme, budget.health) : theme.text.base),
      session: session ? SubscriptionQuota.formatDelta(session) : "—",
      target: budget ? `${formatQuotaPercent(budget.dailyAvailablePercent)}/d` : "—",
      targetColor: (theme) =>
        !budget
          ? theme.text.muted
          : budget.dailyAvailablePercent <= 0
            ? theme.text.feedback.warning.base
            : theme.text.feedback.success.base,
    },
  ]
  const hintParts = [credits, budget ? `resets in ${budget.cycle.countdownLabel}` : undefined].filter(Boolean)
  const hints: QuotaHint[] = hintParts.length > 0
    ? [{ text: `Copilot ${hintParts.join(" · ")}`, color: (theme) => theme.text.muted }]
    : []
  return { rows, hints }
}

export function SidebarSubscriptionsView(props: {
  theme: QuotaSurface
  loading: boolean
  refreshing?: boolean
  data?: Loaded
  now: number
  sessionQuota?: SubscriptionQuota.Info
  onRefresh?: () => void
}) {
  const theme = () => props.theme
  // Single summarize boundary: rows only ever receive the contract's ready view.
  const session = createMemo(() => (props.sessionQuota ? SubscriptionQuota.summarize(props.sessionQuota) : undefined))
  const alibaba = createMemo(() =>
    buildAlibabaEntries(props.data?.alibaba, props.data?.alibabaError, props.now, session()?.alibaba),
  )
  const copilot = createMemo(() =>
    buildCopilotEntries(props.data?.copilot, props.data?.copilotError, props.now, session()?.copilot),
  )
  const agy = createMemo(() => buildAgyEntries(props.data?.agy, props.data?.agyError, props.now, session()))
  const rows = createMemo(() => [...alibaba().rows, ...copilot().rows, ...agy().rows])
  const hints = createMemo(() => [...agy().hints, ...alibaba().hints, ...copilot().hints])
  const statuses = createMemo(() =>
    [alibaba().status, copilot().status, agy().status].filter((entry): entry is QuotaHint => entry !== undefined),
  )

  const header = `${padRight("Quota", COL_QUOTA)} ${padLeft("Used", COL_USED)} ${padLeft("Sess", COL_SESS)} Spend/d`

  return (
    <box gap={0} onMouseUp={() => props.onRefresh?.()}>
      <text fg={theme().text.base}>
        <b>Subscriptions</b>
        <Show when={props.refreshing}>
          <span style={{ fg: theme().text.muted }}>{" refreshing…"}</span>
        </Show>
      </text>
      <Show when={!props.loading} fallback={<text fg={theme().text.muted}>Loading…</text>}>
        <Show when={rows().length > 0}>
          <text fg={theme().text.muted} wrapMode="none" truncate>
            {header}
          </text>
          <For each={rows()}>
            {(row) => (
              <text fg={theme().text.base} wrapMode="none" truncate>
                {row.label}
                {" "}
                <span style={{ fg: row.usedColor(theme()) }}>{padLeft(row.used, COL_USED)}</span>
                {" "}
                <span style={{ fg: theme().text.muted }}>{padLeft(row.session, COL_SESS)}</span>
                {" "}
                <span style={{ fg: row.targetColor(theme()) }}>{row.target}</span>
              </text>
            )}
          </For>
        </Show>
        <For each={hints()}>
          {(hint) => (
            <text fg={hint.color(theme())} wrapMode="none" truncate>
              {hint.text}
            </text>
          )}
        </For>
        <For each={statuses()}>
          {(status) => (
            <text fg={status.color(theme())} wrapMode="none" truncate>
              {status.text}
            </text>
          )}
        </For>
      </Show>
    </box>
  )
}

/** Always rendered while the sidebar is open — errors collapse to one line like per source. */
export function SidebarSubscriptions(props: { context: Plugin.Context; sessionID: string }) {
  const state = createSubscriptionsState(props.context, () => props.sessionID)
  // Same reactive read as sidebar/objectives.tsx: the client data layer reconciles
  // session.metadata on session.metadata.updated, so this memo re-runs on every capture.
  const sessionQuota = createMemo(() =>
    SubscriptionQuota.normalize(props.context.data.session.get(props.sessionID)?.metadata?.subscriptionQuota),
  )
  return (
    <SidebarSubscriptionsView
      theme={props.context.theme}
      loading={state.loading()}
      refreshing={state.refreshing()}
      data={state.data()}
      now={state.now()}
      sessionQuota={sessionQuota()}
      onRefresh={state.refresh}
    />
  )
}

export default Plugin.define({
  id: "opencode.sidebar.subscriptions",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarSubscriptions context={context} sessionID={props.sessionID} />,
    })
  },
})