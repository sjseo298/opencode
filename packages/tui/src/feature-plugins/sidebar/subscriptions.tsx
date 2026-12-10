import { Plugin } from "@opencode/plugin/tui"
import { AgyUsageRpc, summarizeGroup, type AgyQuotaHealth, type AgyUsage } from "@opencode/schema/agy-usage"
import {
  AlibabaUsageRpc,
  computeBudgetBreakdown,
  formatQuotaPercent,
  type AlibabaUsage,
  type QuotaHealth,
} from "@opencode/schema/alibaba-usage"
import { SubscriptionQuota, SubscriptionQuotaRpc } from "@opencode/schema/subscription-quota"
import type { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, Switch, Match } from "solid-js"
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
        if (refreshed && (refreshed.alibaba || refreshed.agy)) {
          setData({
            ...(refreshed.alibaba ? { alibaba: refreshed.alibaba } : {}),
            ...(refreshed.agy ? { agy: refreshed.agy } : {}),
          })
          setNow(Date.now())
          return
        }
      }
      const aliRpc = context.client.rpc(AlibabaUsageRpc)
      const agyRpc = context.client.rpc(AgyUsageRpc)
      const result = await loadSubscriptions({
        refresh: forceRefresh,
        tokenPlan: (refresh) => aliRpc.tokenPlan({ refresh }, location),
        usage: (refresh) => agyRpc.usage({ refresh }, location),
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

function AlibabaLine(props: {
  theme: QuotaSurface
  plan?: AlibabaUsage.TokenPlan
  error?: string
  now: number
  session?: SubscriptionQuota.TrackerSummary
}) {
  const theme = () => props.theme
  const budget = createMemo(() => {
    const plan = props.plan
    if (!plan?.ok || plan.resetAt === undefined) return undefined
    return computeBudgetBreakdown(plan.usedPercent, plan.resetAt, props.now)
  })
  const usedText = createMemo(() => `${formatQuotaPercent(props.plan?.usedPercent ?? 0)} used`)
  const remainingText = createMemo(() => `${formatQuotaPercent(props.plan?.remainingPercent ?? 0)} left`)
  const healthToneColor = createMemo(() => {
    const budgetNow = budget()
    return budgetNow ? healthColor(theme(), budgetNow.health) : theme().text.base
  })
  const fallbackText = createMemo(() => {
    if (props.error) return `alibaba: ${firstLine(props.error)}`
    const plan = props.plan
    return `alibaba: ${firstLine(plan?.ok ? "unavailable" : (plan?.error ?? "unavailable"))}`
  })
  return (
    <Switch
      fallback={
        <Show when={props.error || props.plan}>
          <text fg={theme().text.muted} wrapMode="none" truncate>{fallbackText()}</text>
        </Show>
      }
    >
      <Match when={!props.error && props.plan?.ok}>
        <box gap={0}>
          <text fg={theme().text.base} wrapMode="none" truncate>
            <b>Alibaba</b>{" "}
            <span style={{ fg: healthToneColor() }}>{usedText()}</span>
            <span style={{ fg: theme().text.muted }}>{` (${remainingText()})`}</span>
            <Show when={props.session}>
              {(delta) => (
                <span style={{ fg: theme().text.muted }}>{` · session ${SubscriptionQuota.formatDelta(delta())}`}</span>
              )}
            </Show>
          </text>
          <Show when={budget()}>
            {(b) => (
              <text fg={theme().text.muted} wrapMode="none" truncate>
                {"  today "}
                <span
                  style={{
                    fg:
                      b().dailyAvailablePercent <= 0
                        ? theme().text.feedback.warning.base
                        : theme().text.feedback.success.base,
                  }}
                >
                  {formatQuotaPercent(b().dailyAvailablePercent)}
                </span>
                {` · wk ${formatQuotaPercent(b().weeklyAvailablePercent)} · ${b().cycle.countdownLabel}`}
              </text>
            )}
          </Show>
        </box>
      </Match>
      <Match when={!props.error && props.plan && !props.plan.ok && props.plan.needsAuth}>
        <text fg={theme().text.feedback.warning.base} wrapMode="none" truncate>alibaba: sign in</text>
      </Match>
    </Switch>
  )
}

function AgyGroupLine(props: {
  theme: QuotaSurface
  group: AgyUsage.Group
  now: number
  session?: SubscriptionQuota.GroupSummary
}) {
  const theme = () => props.theme
  const summary = summarizeGroup(props.group, props.now)
  const weekly = summary.weekly
  const fiveHour = summary.fiveHour
  const pace = weekly?.pacing.pace
  // Wasted-quota risk must read without opening /subscriptions: "!" marks an
  // under-pace weekly window, "↑" marks over-pace/exhaustion; fresh/unknown stay neutral.
  const marker =
    pace === "under-pace"
      ? { char: "!", color: theme().text.feedback.warning.base }
      : pace === "over-pace" || pace === "exhausted"
        ? { char: "↑", color: theme().text.feedback.error.base }
        : undefined
  const weeklyText = weekly ? `wk ${Math.round(weekly.pacing.remainingPercent)}%` : "wk --"
  const dailyText = weekly ? `day ${Math.round(weekly.pacing.availableDailyPercent)}%/d` : undefined
  const fiveHourText = fiveHour ? `5h ${Math.round(fiveHour.pacing.remainingPercent)}%` : undefined
  return (
    <box gap={0}>
      <text fg={theme().text.base} wrapMode="none" truncate>
        <span style={{ fg: theme().text.muted }}>agy </span>
        {props.group.name}
        <Show when={marker}>
          <span style={{ fg: marker?.color }}>{` ${marker?.char ?? ""}`}</span>
        </Show>
      </text>
      <text fg={theme().text.muted} wrapMode="none" truncate>
        {"  "}
        <span style={{ fg: weekly ? healthColor(theme(), weekly.pacing.health) : theme().text.muted }}>
          {weeklyText}
        </span>
        <Show when={props.session?.weekly}>
          {(delta) => <span style={{ fg: theme().text.muted }}>{` (${SubscriptionQuota.formatDelta(delta())})`}</span>}
        </Show>
        <Show when={dailyText}>
          <span>{` · ${dailyText ?? ""}`}</span>
        </Show>
        <Show when={fiveHourText}>
          <span>{` · ${fiveHourText ?? ""}`}</span>
        </Show>
        <Show when={props.session?.fiveHour}>
          {(delta) => <span style={{ fg: theme().text.muted }}>{` (${SubscriptionQuota.formatDelta(delta())})`}</span>}
        </Show>
        <Show when={weekly?.pacing.resetsInLabel}>
          <span>{` · ${weekly?.pacing.resetsInLabel ?? ""}`}</span>
        </Show>
      </text>
    </box>
  )
}

function AgyLines(props: {
  theme: QuotaSurface
  result?: AgyUsage.Result
  error?: string
  now: number
  session?: SubscriptionQuota.Summary
}) {
  const theme = () => props.theme
  const status = createMemo(() => {
    if (props.error) return "rpc-error"
    const result = props.result
    if (!result) return "missing"
    if (!result.ok) return result.needsAuth ? "auth" : "failed"
    return result.groups.length > 0 ? "ok" : "empty"
  })
  const errorText = createMemo(() => {
    if (props.error) return `agy: ${firstLine(props.error)}`
    return `agy: ${firstLine(props.result?.error ?? "unavailable")}`
  })
  const groups = createMemo(() => props.result?.groups ?? [])
  return (
    <Switch
      fallback={
        <Show when={props.error || props.result}>
          <text fg={theme().text.muted} wrapMode="none" truncate>{errorText()}</text>
        </Show>
      }
    >
      <Match when={status() === "auth"}>
        <text fg={theme().text.feedback.warning.base} wrapMode="none" truncate>agy: sign in</text>
      </Match>
      <Match when={status() === "empty"}>
        <text fg={theme().text.muted} wrapMode="none" truncate>agy: no quotas</text>
      </Match>
      <Match when={status() === "ok"}>
        <For each={groups()}>
          {(group) => (
            <AgyGroupLine
              theme={theme()}
              group={group}
              now={props.now}
              session={props.session?.groups.find((entry) => entry.name === group.name)}
            />
          )}
        </For>
      </Match>
    </Switch>
  )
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
  // Single summarize boundary: lines only ever receive the contract's ready view.
  const session = createMemo(() => (props.sessionQuota ? SubscriptionQuota.summarize(props.sessionQuota) : undefined))
  return (
    <box gap={0} onMouseUp={() => props.onRefresh?.()}>
      <text fg={theme().text.base}>
        <b>Subscriptions</b>
        <Show when={props.refreshing}>
          <span style={{ fg: theme().text.muted }}>{" refreshing…"}</span>
        </Show>
      </text>
      <Show when={!props.loading} fallback={<text fg={theme().text.muted}>Loading…</text>}>
        <AlibabaLine
          theme={theme()}
          plan={props.data?.alibaba}
          error={props.data?.alibabaError}
          now={props.now}
          session={session()?.alibaba}
        />
        <AgyLines
          theme={theme()}
          result={props.data?.agy}
          error={props.data?.agyError}
          now={props.now}
          session={session()}
        />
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