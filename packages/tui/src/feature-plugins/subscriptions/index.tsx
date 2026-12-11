import { Plugin } from "@opencode/plugin/tui"
import {
  AgyUsageRpc,
  AGY_USAGE_AUTH_HINT,
  summarizeGroup,
  type AgyQuotaHealth,
  type AgyQuotaPace,
  type AgyUsage,
} from "@opencode/schema/agy-usage"
import {
  AlibabaUsageRpc,
  computeBudgetBreakdown,
  formatQuotaPercent,
  type AlibabaUsage,
  type QuotaHealth,
} from "@opencode/schema/alibaba-usage"
import { CopilotUsage, CopilotUsageRpc, COPILOT_USAGE_AUTH_HINT } from "@opencode/schema/copilot-usage"
import { RGBA, TextAttributes } from "@opentui/core"
import { createSignal, For, onMount, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"

const BAR_WIDTH = 36

// Minimal structural view of the dialog theme surface so the presentational
// component stays independently testable without wiring the real theme provider.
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

interface ButtonAction {
  readonly id: string
  readonly label: string
  readonly primary?: boolean
  readonly run: () => void
}

interface LoadedSubscriptions {
  readonly alibaba?: AlibabaUsage.TokenPlan
  readonly agy?: AgyUsage.Result
  readonly copilot?: CopilotUsage.Result
  readonly alibabaError?: string
  readonly agyError?: string
  readonly copilotError?: string
}

/**
 * Fetches all subscriptions concurrently and isolates failures: an RPC that
 * rejects (or throws a non-Error wire payload) is captured as a per-section
 * error string without affecting the other sections' results.
 */
export async function loadSubscriptions(input: {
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
  const message = (error: unknown) =>
    error instanceof Error ? error.message : typeof error === "object" && error && "message" in error
      ? String((error as { message: unknown }).message)
      : String(error)
  return {
    ...(alibaba.status === "fulfilled" ? { alibaba: alibaba.value } : { alibabaError: message(alibaba.reason) }),
    ...(agy.status === "fulfilled" ? { agy: agy.value } : { agyError: message(agy.reason) }),
    ...(copilot.status === "fulfilled"
      ? copilot.value
        ? { copilot: copilot.value }
        : {}
      : { copilotError: message(copilot.reason) }),
  }
}

function healthBadge(health: QuotaHealth | AgyQuotaHealth): { label: string; tone: "error" | "warning" | "success" } {
  if (health === "critical") return { label: "CRITICAL", tone: "error" }
  if (health === "caution") return { label: "CAUTION", tone: "warning" }
  return { label: "HEALTHY", tone: "success" }
}

function toneColor(theme: QuotaSurface, tone: "error" | "warning" | "success") {
  if (tone === "error") return theme.text.feedback.error.base
  if (tone === "warning") return theme.text.feedback.warning.base
  return theme.text.feedback.success.base
}

function paceBadge(pace: AgyQuotaPace): { label: string; tone: "error" | "warning" | "success" | "muted" } {
  if (pace === "over-pace" || pace === "exhausted") return { label: "OVER PACE", tone: "error" }
  if (pace === "under-pace") return { label: "UNDER PACE", tone: "warning" }
  if (pace === "on-pace") return { label: "ON PACE", tone: "success" }
  if (pace === "fresh") return { label: "FRESH", tone: "muted" }
  return { label: "PACING UNKNOWN", tone: "muted" }
}

function bar(remainingPercent: number, color: RGBA, empty: RGBA) {
  const filled = Math.round((Math.min(100, Math.max(0, remainingPercent)) / 100) * BAR_WIDTH)
  return { filled: "█".repeat(filled), empty: "░".repeat(Math.max(0, BAR_WIDTH - filled)), color, emptyColor: empty }
}

function AlibabaSection(props: { theme: QuotaSurface; plan?: AlibabaUsage.TokenPlan; error?: string; now: number }) {
  const theme = () => props.theme
  const budget = () => {
    const plan = props.plan
    if (!plan?.ok || plan.resetAt === undefined) return undefined
    return computeBudgetBreakdown(plan.usedPercent, plan.resetAt, props.now)
  }
  const monthlyBar = () => {
    const plan = props.plan
    const remaining = plan?.ok ? plan.remainingPercent : 0
    return bar(remaining, theme().text.feedback.success.base, theme().text.muted)
  }
  const dailyPace = (b: NonNullable<ReturnType<typeof budget>>) => {
    if (b.dailyPace === "over-pace") return { label: "OVER PACE", tone: "error" as const }
    if (b.dailyPace === "within-budget") return { label: "IN BUDGET", tone: "success" as const }
    return { label: "USING WINDOW", tone: "warning" as const }
  }
  return (
    <box flexDirection="column" gap={0}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
          Alibaba Token Plan · Monthly
          <Show when={budget()}>
            {(b) => <span style={{ fg: toneColor(theme(), healthBadge(b().health).tone) }}> {"["}{healthBadge(b().health).label}{"]"}</span>}
          </Show>
        </text>
        <Show when={props.plan?.ok && (props.plan?.site || props.plan?.region)}>
          <text fg={theme().text.muted}>{[props.plan?.site, props.plan?.region].filter(Boolean).join(" · ")}</text>
        </Show>
      </box>

      <Show when={props.error}>
        {(err) => <text fg={theme().text.feedback.error.base}>{err()}</text>}
      </Show>

      <Show when={!props.error && props.plan}>
        {(plan) => (
          <Show
            when={plan().ok}
            fallback={
              <box flexDirection="column" gap={0}>
                <text fg={theme().text.feedback.warning.base}>Alibaba Token Plan is not connected.</text>
                <text fg={theme().text.muted} wrapMode="word">
                  Run /alibabaUsage to sign in, then refresh this view.
                </text>
                <Show when={plan().error && !plan().needsAuth}>
                  <text fg={theme().text.feedback.error.base}>{plan().error}</text>
                </Show>
              </box>
            }
          >
            <box flexDirection="row" gap={1}>
              <text fg={monthlyBar().color}>{monthlyBar().filled}</text>
              <text fg={monthlyBar().emptyColor}>{monthlyBar().empty}</text>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                {formatQuotaPercent(plan().usedPercent)} used
              </text>
              <text fg={theme().text.muted}>({formatQuotaPercent(plan().remainingPercent)} left)</text>
            </box>
            <Show when={budget()}>
              {(b) => {
                const pace = dailyPace(b())
                const cushion = b().cushionPercent >= 0
                  ? `+${formatQuotaPercent(b().cushionPercent)} cushion`
                  : `${formatQuotaPercent(Math.abs(b().cushionPercent))} over pace`
                return (
                  <box flexDirection="column" gap={0}>
                    <text fg={theme().text.base}>
                      Available today: <b>{formatQuotaPercent(b().dailyAvailablePercent)}</b> · this week:{" "}
                      <b>{formatQuotaPercent(b().weeklyAvailablePercent)}</b>
                    </text>
                    <text fg={theme().text.base}>
                      Daily allowance <span style={{ fg: toneColor(theme(), pace.tone) }}>[{pace.label}]</span> · base{" "}
                      {formatQuotaPercent(b().baseDailyPercent)}/day · adjusted{" "}
                      {formatQuotaPercent(b().adjustedDailyPercent)}/day ({cushion})
                    </text>
                    <text fg={theme().text.muted}>
                      Resets in {b().cycle.countdownLabel} · Day {b().cycle.elapsedDays}/{b().cycle.cycleDays} ·{" "}
                      {b().cycle.remainingDays}d left
                    </text>
                  </box>
                )
              }}
            </Show>
          </Show>
        )}
      </Show>
    </box>
  )
}

function AgyGroup(props: { theme: QuotaSurface; group: AgyUsage.Group; now: number }) {
  const theme = () => props.theme
  const summary = () => summarizeGroup(props.group, props.now)
  const weekly = () => summary().weekly
  const fiveHour = () => summary().fiveHour
  const guidance = () => {
    const w = weekly()
    if (!w) return undefined
    const p = w.pacing
    if (p.pace === "under-pace") {
      return {
        tone: "warning" as const,
        text: `Under-pace: ~${Math.round(p.projectedWastePercent)}% wasted at reset — spend ≥ ${Math.round(p.requiredDailyPercent)}%/day (observed ${Math.round(p.observedDailyPercent)}%/day)`,
      }
    }
    if (p.pace === "over-pace" || p.pace === "exhausted") {
      const days = p.daysUntilExhaustion !== undefined ? `~${p.daysUntilExhaustion.toFixed(1)}d to full at current pace` : "no allowance left this window"
      return { tone: "error" as const, text: `Over-pace: exhaustion risk — ${days}` }
    }
    if (p.pace === "on-pace") return { tone: "success" as const, text: "On-pace: quota lands near full use at reset." }
    if (p.pace === "fresh") return { tone: "muted" as const, text: "Fresh: full weekly quota untouched." }
    return { tone: "muted" as const, text: "Pacing unknown: no reset time reported by agy." }
  }
  return (
    <box flexDirection="column" gap={0}>
      <box flexDirection="row" gap={1}>
        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
          {props.group.name}
        </text>
        <Show when={weekly()}>
          {(w) => (
            <text fg={toneColor(theme(), healthBadge(w().pacing.health).tone)}>
              [{healthBadge(w().pacing.health).label}]
            </text>
          )}
        </Show>
      </box>
      <Show
        when={weekly()}
        fallback={<text fg={theme().text.muted}>No weekly bucket reported.</text>}
      >
        {(w) => {
          const pace = paceBadge(w().pacing.pace)
          return (
            <box flexDirection="column" gap={0}>
              <text fg={theme().text.base}>
                Weekly: {Math.round(w().pacing.remainingPercent)}% left · day ~
                {Math.round(w().pacing.availableDailyPercent)}%/d · {Math.round(w().pacing.usedPercent)}% used · resets
                in {w().pacing.resetsInLabel || "—"}
              </text>
              <text fg={pace.tone === "muted" ? theme().text.muted : toneColor(theme(), pace.tone)}>
                [{pace.label}]
                <Show when={guidance()}>
                  {(g) => <span> {g().text}</span>}
                </Show>
              </text>
            </box>
          )
        }}
      </Show>
      <Show when={fiveHour()}>
        {(f) => (
          <text fg={theme().text.muted}>
            5h: {Math.round(f().pacing.remainingPercent)}% left
            <Show when={f().pacing.resetsInLabel}>{(label) => <span>{` · ${label()}`}</span>}</Show>
          </text>
        )}
      </Show>
    </box>
  )
}

function AgySection(props: { theme: QuotaSurface; result?: AgyUsage.Result; error?: string; now: number }) {
  const theme = () => props.theme
  return (
    <box flexDirection="column" gap={0}>
      <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
        Antigravity (agy) · Weekly &amp; 5h quotas
      </text>
      <Show when={props.error}>
        {(err) => <text fg={theme().text.feedback.error.base}>{err()}</text>}
      </Show>
      <Show when={!props.error && props.result}>
        {(result) => (
          <Show
            when={result().ok}
            fallback={
              <box flexDirection="column" gap={0}>
                <Show when={result().needsAuth}>
                  <text fg={theme().text.feedback.warning.base}>Antigravity needs authentication.</text>
                  <text fg={theme().text.muted} wrapMode="word">
                    {result().hint ?? AGY_USAGE_AUTH_HINT}
                  </text>
                </Show>
                <Show when={!result().needsAuth}>
                  <text fg={theme().text.feedback.error.base}>{result().error ?? "agy usage failed."}</text>
                </Show>
              </box>
            }
          >
            <Show
              when={result().groups.length > 0}
              fallback={<text fg={theme().text.muted}>No quota groups reported.</text>}
            >
              <For each={result().groups}>{(group) => <AgyGroup theme={theme()} group={group} now={props.now} />}</For>
            </Show>
          </Show>
        )}
      </Show>
    </box>
  )
}

function CopilotSection(props: { theme: QuotaSurface; result?: CopilotUsage.Result; error?: string; now: number }) {
  const theme = () => props.theme
  const budget = () => (props.result ? CopilotUsage.computeBudget(props.result, props.now) : undefined)
  const monthlyBar = () => {
    const remaining = props.result?.ok && props.result.quota ? props.result.quota.percentRemaining : 0
    return bar(remaining, theme().text.feedback.success.base, theme().text.muted)
  }
  return (
    <box flexDirection="column" gap={0}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
          GitHub Copilot · Monthly
          <Show when={budget()}>
            {(b) => <span style={{ fg: toneColor(theme(), healthBadge(b().health).tone) }}> {"["}{healthBadge(b().health).label}{"]"}</span>}
          </Show>
        </text>
        <Show when={props.result?.ok && (props.result?.plan || props.result?.login)}>
          <text fg={theme().text.muted}>{[props.result?.plan, props.result?.login].filter(Boolean).join(" · ")}</text>
        </Show>
      </box>

      <Show when={props.error}>
        {(err) => <text fg={theme().text.feedback.error.base}>{err()}</text>}
      </Show>

      <Show when={!props.error && props.result}>
        {(result) => (
          <Show
            when={result().ok}
            fallback={
              <box flexDirection="column" gap={0}>
                <Show when={result().needsAuth}>
                  <text fg={theme().text.feedback.warning.base}>GitHub Copilot is not connected.</text>
                  <text fg={theme().text.muted} wrapMode="word">
                    {result().hint ?? COPILOT_USAGE_AUTH_HINT}
                  </text>
                </Show>
                <Show when={!result().needsAuth}>
                  <text fg={theme().text.feedback.error.base}>{result().error ?? "GitHub Copilot usage failed."}</text>
                </Show>
              </box>
            }
          >
            <Show
              when={result().quota}
              fallback={<text fg={theme().text.muted}>No quota reported.</text>}
            >
              {(quota) => (
                <Show
                  when={!quota().unlimited}
                  fallback={<text fg={theme().text.feedback.success.base}>Unlimited ({CopilotUsage.billingLabel(result())})</text>}
                >
                  <box flexDirection="row" gap={1}>
                    <text fg={monthlyBar().color}>{monthlyBar().filled}</text>
                    <text fg={monthlyBar().emptyColor}>{monthlyBar().empty}</text>
                    <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                      {formatQuotaPercent(quota().percentUsed)} used
                    </text>
                    <text fg={theme().text.muted}>({formatQuotaPercent(quota().percentRemaining)} left)</text>
                  </box>
                  <text fg={theme().text.base}>
                    {CopilotUsage.formatCreditsSummary(result())} ({CopilotUsage.billingLabel(result())})
                    <Show when={quota().overage > 0}>
                      <span> · overage {CopilotUsage.formatAmount(quota().overage)}</span>
                    </Show>
                  </text>
                  <Show when={budget()}>
                    {(b) => (
                      <box flexDirection="column" gap={0}>
                        <text fg={theme().text.base}>
                          Available today: <b>{formatQuotaPercent(b().dailyAvailablePercent)}</b> · this week:{" "}
                          <b>{formatQuotaPercent(b().weeklyAvailablePercent)}</b>
                        </text>
                        <text fg={theme().text.muted}>
                          Resets in {b().cycle.countdownLabel} · Day {b().cycle.elapsedDays}/{b().cycle.cycleDays} ·{" "}
                          {b().cycle.remainingDays}d left
                        </text>
                      </box>
                    )}
                  </Show>
                </Show>
              )}
            </Show>
          </Show>
        )}
      </Show>
    </box>
  )
}

export function SubscriptionsView(props: {
  theme: QuotaSurface
  loading: boolean
  data?: LoadedSubscriptions
  now: number
}) {
  const theme = () => props.theme
  const data = () => props.data
  return (
    <box flexDirection="column" gap={1}>
      <Show when={props.loading}>
        <text fg={theme().text.muted}>Loading subscriptions…</text>
      </Show>
      <Show when={!props.loading}>
        <AlibabaSection theme={theme()} plan={data()?.alibaba} error={data()?.alibabaError} now={props.now} />
        <CopilotSection theme={theme()} result={data()?.copilot} error={data()?.copilotError} now={props.now} />
        <AgySection theme={theme()} result={data()?.agy} error={data()?.agyError} now={props.now} />
      </Show>
    </box>
  )
}

function SubscriptionsDialog(props: { context: Plugin.Context }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const location = () => ({ location: props.context.location ?? props.context.data.location.default() })

  const [loading, setLoading] = createSignal(true)
  const [data, setData] = createSignal<LoadedSubscriptions>()
  const [now, setNow] = createSignal(Date.now())
  const [selectedAction, setSelectedAction] = createSignal<string>("refresh")

  async function load(refresh: boolean) {
    setLoading(true)
    const aliRpc = props.context.client.rpc(AlibabaUsageRpc)
    const agyRpc = props.context.client.rpc(AgyUsageRpc)
    const copilotRpc = props.context.client.rpc(CopilotUsageRpc)
    const result = await loadSubscriptions({
      refresh,
      tokenPlan: (value) => aliRpc.tokenPlan({ refresh: value }, location()),
      usage: (value) => agyRpc.usage({ refresh: value }, location()),
      copilot: (value) => copilotRpc.usage({ refresh: value }, location()),
    })
    setData(result)
    setNow(Date.now())
    setSelectedAction("refresh")
    setLoading(false)
  }

  const actions: () => readonly ButtonAction[] = () => [
    { id: "refresh", label: "Refresh", primary: true, run: () => void load(true) },
    { id: "close", label: "Close", run: () => dialog.clear() },
  ]

  function stepAction(by: number) {
    const list = actions()
    if (!list.length) return
    const idx = Math.max(0, list.findIndex((item) => item.id === selectedAction()))
    const next = list[(idx + by + list.length) % list.length]
    if (next) setSelectedAction(next.id)
  }

  function runSelected() {
    const list = actions()
    const target = list.find((item) => item.id === selectedAction()) ?? list[0]
    target?.run()
  }

  function renderButton(action: ButtonAction) {
    const active = () => selectedAction() === action.id
    return (
      <box
        paddingLeft={2}
        paddingRight={2}
        backgroundColor={active() ? theme.background.action.primary.focused : RGBA.fromInts(0, 0, 0, 0)}
        onMouseOver={() => setSelectedAction(action.id)}
        onMouseUp={action.run}
      >
        <text
          fg={active() ? theme.text.action.primary.focused : action.primary ? theme.text.base : theme.text.muted}
          attributes={active() ? TextAttributes.BOLD : undefined}
        >
          {action.label}
        </text>
      </box>
    )
  }

  onMount(() => {
    dialog.setSize("large")
    void load(false)
  })

  props.context.keymap.layer(() => ({
    commands: [
      { bind: "return", title: "Confirm", run: runSelected },
      { bind: "left", title: "Previous button", run: () => stepAction(-1) },
      { bind: "up", title: "Previous button", run: () => stepAction(-1) },
      { bind: "shift+tab", title: "Previous button", run: () => stepAction(-1) },
      { bind: "right", title: "Next button", run: () => stepAction(1) },
      { bind: "down", title: "Next button", run: () => stepAction(1) },
      { bind: "tab", title: "Next button", run: () => stepAction(1) },
      { bind: "r", title: "Refresh", run: () => void load(true) },
    ],
  }))

  return (
    <DialogLayout header={<DialogHeader title="Subscriptions" closeLabel="esc close" onClose={() => dialog.clear()} />}>
      <SubscriptionsView theme={theme} loading={loading()} data={data()} now={now()} />
      <Show when={!loading()}>
        <box flexDirection="row" gap={1} paddingTop={1}>
          <For each={actions()}>{renderButton}</For>
        </box>
      </Show>
    </DialogLayout>
  )
}

export default Plugin.define({
  id: "opencode.subscriptions",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "subscriptions.view",
          title: "View active subscriptions (Alibaba + Copilot + Antigravity)",
          group: "Provider",
          palette: true,
          slash: { name: "subscriptions" },
          run: () => context.ui.dialog.show(() => <SubscriptionsDialog context={context} />),
        },
      ],
    }))
  },
})
