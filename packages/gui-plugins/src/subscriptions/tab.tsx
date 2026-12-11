import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { AGY_USAGE_AUTH_HINT, AgyUsageRpc, summarizeGroup } from "@opencode/schema/agy-usage"
import { AlibabaUsageRpc, computeBudgetBreakdown, formatQuotaPercent } from "@opencode/schema/alibaba-usage"
import { COPILOT_USAGE_AUTH_HINT, CopilotUsage, CopilotUsageRpc } from "@opencode/schema/copilot-usage"
import { SubscriptionQuotaRpc } from "@opencode/schema/subscription-quota"
import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { ProviderIcon } from "@opencode/ui/provider-icon"
import { createKeyed, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type definition from "./index"
import {
  DEFAULT_POLL_MINUTES,
  TICK_MS,
  fetchSubscriptions,
  firstLine,
  healthTone,
  pollMinutesFromConfig,
  readSessionQuota,
  type LoadedSubscriptions,
  type SessionQuotaBadges,
} from "./state"

// Web/Desktop mirror of the TUI sidebar's Subscriptions table. All pacing and budget math stays in the
// @opencode/schema contracts; this file renders every quota uniformly as "% used", session delta,
// daily spend target, and reset countdown. Each source still reports auth/RPC errors independently.

type Tone = "danger" | "warning" | "success" | "neutral"

const toneTextClass: Record<Tone, string> = {
  danger: "text-v2-state-fg-danger",
  warning: "text-v2-state-fg-warning",
  success: "text-v2-state-fg-success",
  neutral: "text-text-muted",
}

const barFillClass: Record<Exclude<Tone, "neutral">, string> = {
  danger: "bg-v2-state-bg-danger",
  warning: "bg-v2-state-bg-warning",
  success: "bg-v2-state-bg-success",
}

const hintBoxClass: Record<"warning" | "danger", string> = {
  warning: "border-v2-state-bg-warning/30 bg-v2-state-bg-warning/10 text-v2-state-fg-warning",
  danger: "border-v2-state-bg-danger/30 bg-v2-state-bg-danger/10 text-v2-state-fg-danger",
}

interface PanelState {
  loading: boolean
  attached: boolean
  now: number
  pollMinutes: number
  loaded?: LoadedSubscriptions
}

export default function SubscriptionsTab(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof definition>()

  // Session-consumed deltas for the mounted session, read from the synced session metadata the same way the
  // objectives tab reads its tree: the client reconciles it on every `session.metadata.updated` capture.
  const quota = createMemo(() => readSessionQuota(props.session))

  const [state, setState] = createStore<PanelState>({
    loading: true,
    attached: false,
    now: Date.now(),
    pollMinutes: DEFAULT_POLL_MINUTES,
  })

  // Everything one attach starts (its fetches, its timers) ends when its key changes: results check their
  // generation before they write, so an older server's slower answer never lands in the newer target's cards.
  let generation = 0
  let refreshNow: (() => void) | undefined

  // The quota is location-level, like the TUI sidebar and the app dialog: one attach per live server and
  // directory, re-attached when the session moves or its server reconnects (changes missed meanwhile).
  createKeyed(
    () => {
      const session = props.session

      if (!session.server.connected) return undefined

      return { serverID: session.server.id, directory: session.directory }
    },
    (target) => {
      const gen = ++generation
      const controller = new AbortController()
      const directory = target.directory

      setState({ loading: true, attached: true, now: Date.now() })

      const load = async (refresh: boolean) => {
        if (controller.signal.aborted || gen !== generation) return
        // A restarted or re-authenticated server gets a new client under the same id: read the live ref per call.
        const client = props.session.server.client

        if (refresh) {
          const refreshed = await client
            .rpc(SubscriptionQuotaRpc)
            .refresh({ sessionID: props.session.id }, { location: { directory }, signal: controller.signal })
            .catch(() => undefined)

          if (controller.signal.aborted || gen !== generation) return

          if (refreshed && (refreshed.alibaba || refreshed.agy || refreshed.copilot)) {
            const loaded: LoadedSubscriptions = {
              alibaba: refreshed.alibaba,
              agy: refreshed.agy,
              copilot: refreshed.copilot,
            }

            setState({
              loaded,
              now: Date.now(),
              loading: false,
            })

            return
          }
        }

        const loaded = await fetchSubscriptions({
          refresh,
          tokenPlan: (value) =>
            client
              .rpc(AlibabaUsageRpc)
              .tokenPlan({ refresh: value }, { location: { directory }, signal: controller.signal }),
          usage: (value) =>
            client.rpc(AgyUsageRpc).usage({ refresh: value }, { location: { directory }, signal: controller.signal }),
          copilot: (value) =>
            client.rpc(CopilotUsageRpc).usage({ refresh: value }, { location: { directory }, signal: controller.signal }),
        })

        if (controller.signal.aborted || gen !== generation) return
        setState({ loaded, now: Date.now(), loading: false })
      }

      refreshNow = () => void load(true)

      // The reload cadence comes from `alibaba.usage_poll_minutes`; a failed read keeps the default instead of
      // retrying — the next attach or the interval's next reload will have the value.
      void props.session.server.client
        .config.get({ location: { directory } }, { signal: controller.signal })
        .then(
          (entries) => {
            if (controller.signal.aborted || gen !== generation) return
            setState("pollMinutes", pollMinutesFromConfig(entries))
          },
          () => setState("pollMinutes", DEFAULT_POLL_MINUTES),
        )

      // One 60s tick keeps every countdown label fresh without touching the network; each `pollMinutes`-th tick
      // reloads the data with `refresh: false`, so the server's 60s cache TTL still guards its process spawns.
      let ticks = 0

      const timer = setInterval(() => {
        ticks += 1
        setState("now", Date.now())

        if (ticks % state.pollMinutes === 0) void load(false)
      }, TICK_MS)

      void load(false)

      onCleanup(() => {
        controller.abort()
        clearInterval(timer)
        refreshNow = undefined
      })
    },
    {
      // A suspended server is not a failure: the panel keeps rendering, without carrying the old target's data
      // or error forward. Reconnecting re-attaches and reloads below.
      otherwise: () => {
        generation += 1
        refreshNow = undefined
        setState({ attached: false, loading: false, loaded: undefined })
      },
      equals: (a, b) => a.serverID === b.serverID && a.directory === b.directory,
    },
  )

  return (
    <div class="@container h-full overflow-y-auto" data-scrollable>
      <div data-slot="subscriptions-content" class="px-4 pt-4 pb-6 flex flex-col gap-4 md:px-6 md:pb-10">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2">
            <span class="text-12-medium text-text-muted">{ctx.t("tab.title")}</span>
            <span class="text-[11px] text-text-muted tabular-nums">
              {ctx.t("pollCadence", { minutes: state.pollMinutes })}
            </span>
          </div>
          <Button
            size="small"
            variant="outline"
            disabled={state.loading || !state.attached}
            onClick={() => refreshNow?.()}
          >
            {ctx.t("refresh")}
          </Button>
        </div>

        <Show when={!state.loading} fallback={<LoadingCards />}>
          <Show
            when={state.attached || state.loaded}
            fallback={<span class="text-12-regular text-text-muted">{ctx.t("disconnected")}</span>}
          >
            <QuotaSummaryTable loaded={state.loaded} now={state.now} session={quota()} />
            <AlibabaStatusCard loaded={state.loaded} />
            <CopilotStatusCard loaded={state.loaded} />
            <AgyStatusCard loaded={state.loaded} />
          </Show>
        </Show>
      </div>
    </div>
  )
}

function LoadingCards() {
  const ctx = usePlugin<typeof definition>()

  return (
    <div class="flex flex-col gap-4">
      <div class="flex h-24 flex-col items-center justify-center gap-2 rounded-lg border border-border-base bg-surface-base">
        <Loader class="size-4 text-text-muted" />
        <span class="text-12-regular text-text-muted">{ctx.t("loading")}</span>
      </div>
      <div class="h-20 rounded-lg border border-border-base bg-surface-base" aria-hidden="true" />
    </div>
  )
}

function SourceLine(props: { tone: "danger" | "warning"; text: string }) {
  return (
    <div class={`text-12-regular ${toneTextClass[props.tone]}`} dir="auto">
      {props.text}
    </div>
  )
}

interface QuotaRow {
  readonly id: string
  readonly label: string
  readonly sublabel?: string
  readonly usedPercent: number
  readonly usedText: string
  readonly usedTone: Exclude<Tone, "neutral">
  readonly sessionText: string
  readonly targetText: string
  readonly targetTone: Tone
  readonly resetText: string
}

interface GuidanceHint {
  readonly id: string
  readonly tone: "warning" | "danger"
  readonly text: string
}

function QuotaSummaryTable(props: { loaded?: LoadedSubscriptions; now: number; session?: SessionQuotaBadges }) {
  const ctx = usePlugin<typeof definition>()

  const entries = createMemo(() => {
    const rows: QuotaRow[] = []
    const hints: GuidanceHint[] = []
    const plan = props.loaded?.alibaba

    if (!props.loaded?.alibabaError && plan?.ok) {
      const budget = plan.resetAt !== undefined ? computeBudgetBreakdown(plan.usedPercent, plan.resetAt, props.now) : undefined
      const usedTone = budget ? healthTone(budget.health) : "success"
      const targetTone: Tone = !budget ? "neutral" : budget.dailyAvailablePercent <= 0 ? "warning" : "success"

      rows.push({
        id: "alibaba-monthly",
        label: ctx.t("table.alibabaMonthly"),
        usedPercent: Math.min(100, Math.max(0, plan.usedPercent)),
        usedText: formatQuotaPercent(plan.usedPercent),
        usedTone,
        sessionText: props.session?.alibaba ?? "—",
        targetText: budget ? `${formatQuotaPercent(budget.dailyAvailablePercent)}/d` : "—",
        targetTone,
        resetText: budget ? budget.cycle.countdownLabel : "—",
      })
    }

    const copilot = props.loaded?.copilot

    if (!props.loaded?.copilotError && copilot?.ok && copilot.quota) {
      if (copilot.quota.unlimited) {
        rows.push({
          id: "copilot-monthly",
          label: ctx.t("table.copilotMonthly"),
          usedPercent: 0,
          usedText: ctx.t("copilot.unlimited"),
          usedTone: "success",
          sessionText: "—",
          targetText: "—",
          targetTone: "neutral",
          resetText: "—",
        })
      }

      if (!copilot.quota.unlimited) {
        const budget = CopilotUsage.computeBudget(copilot, props.now)
        const usedTone = budget ? healthTone(budget.health) : "success"
        const targetTone: Tone = !budget ? "neutral" : budget.dailyAvailablePercent <= 0 ? "warning" : "success"

        rows.push({
          id: "copilot-monthly",
          label: ctx.t("table.copilotMonthly"),
          sublabel: CopilotUsage.formatCreditsSummary(copilot),
          usedPercent: Math.min(100, Math.max(0, copilot.quota.percentUsed)),
          usedText: formatQuotaPercent(copilot.quota.percentUsed),
          usedTone,
          sessionText: props.session?.copilot ?? "—",
          targetText: budget ? `${formatQuotaPercent(budget.dailyAvailablePercent)}/d` : "—",
          targetTone,
          resetText: budget ? budget.cycle.countdownLabel : "—",
        })
      }
    }

    const agy = props.loaded?.agy

    if (!props.loaded?.agyError && agy?.ok) {
      for (const group of agy.groups) {
        const summary = summarizeGroup(group, props.now)
        const groupSession = props.session?.groups.find((entry) => entry.name === group.name)

        if (summary.weekly) {
          const pacing = summary.weekly.pacing
          const isUnder = pacing.pace === "under-pace"
          const isOver = pacing.pace === "over-pace" || pacing.pace === "exhausted"

          const targetText = isUnder
            ? `≥${Math.round(pacing.requiredDailyPercent)}%/d !`
            : isOver
              ? `${Math.round(pacing.availableDailyPercent)}%/d ↑`
              : `${Math.round(pacing.availableDailyPercent)}%/d`

          const targetTone: Tone = isUnder ? "warning" : isOver ? "danger" : "neutral"

          rows.push({
            id: `${group.name}-weekly`,
            label: `${group.name} (${ctx.t("table.weeklySuffix")})`,
            usedPercent: Math.min(100, Math.max(0, pacing.usedPercent)),
            usedText: formatQuotaPercent(pacing.usedPercent),
            usedTone: healthTone(pacing.health),
            sessionText: groupSession?.weekly ?? "—",
            targetText,
            targetTone,
            resetText: pacing.resetsInLabel ?? "—",
          })

          if (isUnder) {
            hints.push({
              id: `${group.name}-under`,
              tone: "warning",
              text: ctx.t("table.underPaceHint", {
                name: group.name,
                required: Math.round(pacing.requiredDailyPercent),
              }),
            })
          }

          if (isOver) {
            hints.push({
              id: `${group.name}-over`,
              tone: "danger",
              text: ctx.t("table.overPaceHint", { name: group.name }),
            })
          }
        }

        if (summary.fiveHour) {
          const pacing = summary.fiveHour.pacing

          rows.push({
            id: `${group.name}-5h`,
            label: `${group.name} (${ctx.t("table.fiveHourSuffix")})`,
            usedPercent: Math.min(100, Math.max(0, pacing.usedPercent)),
            usedText: formatQuotaPercent(pacing.usedPercent),
            usedTone: healthTone(pacing.health),
            sessionText: groupSession?.fiveHour ?? "—",
            targetText: "—",
            targetTone: "neutral",
            resetText: pacing.resetsInLabel ?? "—",
          })
        }
      }
    }

    return { rows, hints }
  })

  return (
    <Show when={entries().rows.length > 0}>
      <div class="flex flex-col gap-2.5">
        <div class="overflow-x-auto rounded-lg border border-border-base bg-surface-base">
          <table class="w-full border-collapse text-left text-12-regular tabular-nums">
            <thead>
              <tr class="border-b border-border-base text-[11px] font-medium text-text-muted">
                <th class="px-3 py-2 font-medium">{ctx.t("table.quota")}</th>
                <th class="px-2 py-2 text-right font-medium">{ctx.t("table.used")}</th>
                <th class="px-2 py-2 text-right font-medium">{ctx.t("table.session")}</th>
                <th class="px-2 py-2 text-right font-medium">{ctx.t("table.target")}</th>
                <th class="px-3 py-2 text-right font-medium">{ctx.t("table.reset")}</th>
              </tr>
            </thead>
            <tbody>
              <For each={entries().rows}>
                {(row) => (
                  <tr class="border-b border-border-base/60 last:border-b-0">
                    <td class="px-3 py-2 text-text-base" dir="auto">
                      <div class="flex flex-col gap-1">
                        <span class="truncate font-medium">{row.label}</span>
                        <Show when={row.sublabel}>
                          {(sub) => <span class="truncate text-[11px] text-text-muted">{sub()}</span>}
                        </Show>
                        <div class="h-1 w-24 overflow-hidden rounded-full bg-surface-raised-base">
                          <div
                            class={`h-full rounded-full ${barFillClass[row.usedTone]}`}
                            style={{ width: `${row.usedPercent}%` }}
                          />
                        </div>
                      </div>
                    </td>
                    <td class={`px-2 py-2 text-right font-medium ${toneTextClass[row.usedTone]}`}>{row.usedText}</td>
                    <td class="px-2 py-2 text-right text-text-muted">{row.sessionText}</td>
                    <td class={`px-2 py-2 text-right font-medium ${toneTextClass[row.targetTone]}`}>{row.targetText}</td>
                    <td class="px-3 py-2 text-right text-text-muted">{row.resetText}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>

        <Show when={entries().hints.length > 0}>
          <div class="flex flex-col gap-1.5">
            <For each={entries().hints}>
              {(hint) => (
                <div class={`rounded-md border px-3 py-2 text-12-regular ${hintBoxClass[hint.tone]}`} dir="auto">
                  {hint.text}
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  )
}

function AlibabaStatusCard(props: { loaded?: LoadedSubscriptions }) {
  const ctx = usePlugin<typeof definition>()
  const plan = createMemo(() => props.loaded?.alibaba)
  const hasIssue = createMemo(() => Boolean(props.loaded?.alibabaError) || Boolean(plan() && !plan()?.ok))

  return (
    <Show when={hasIssue()}>
      <div class="flex flex-col gap-2 rounded-lg border border-border-base bg-surface-base p-3.5">
        <div class="flex min-w-0 items-center gap-2 text-12-medium text-text-base">
          <ProviderIcon id="alibaba" class="!size-4 shrink-0 text-v2-icon-icon-base" aria-hidden="true" />
          <span class="truncate" dir="auto">{ctx.t("alibaba.heading")}</span>
        </div>

        <Show when={props.loaded?.alibabaError}>
          {(error) => <SourceLine tone="danger" text={`alibaba: ${firstLine(error()) ?? ctx.t("unavailable")}`} />}
        </Show>

        <Show when={!props.loaded?.alibabaError && plan() && !plan()?.ok}>
          <Show
            when={plan()?.needsAuth}
            fallback={
              <SourceLine
                tone="danger"
                text={`alibaba: ${firstLine(plan()?.error ?? "") ?? ctx.t("unavailable")}`}
              />
            }
          >
            <SourceLine tone="warning" text={ctx.t("alibaba.signIn")} />
            <span class="text-12-regular text-text-muted" dir="auto">
              {plan()?.hint ?? ctx.t("alibaba.connectHint")}
            </span>
            <Button
              size="small"
              variant="outline"
              class="self-start mt-1"
              onClick={() => ctx.commands.run("alibaba.usage")}
            >
              {ctx.t("alibaba.signInAction")}
            </Button>
          </Show>
        </Show>
      </div>
    </Show>
  )
}

function CopilotStatusCard(props: { loaded?: LoadedSubscriptions }) {
  const ctx = usePlugin<typeof definition>()

  const status = createMemo(() => {
    if (props.loaded?.copilotError) return "rpc-error"
    const result = props.loaded?.copilot

    if (!result) return "ok"

    if (!result.ok) return result.needsAuth ? "auth" : "failed"

    return result.quota ? "ok" : "empty"
  })

  return (
    <Show when={status() !== "ok"}>
      <div class="flex flex-col gap-2 rounded-lg border border-border-base bg-surface-base p-3.5">
        <div class="flex min-w-0 items-center gap-2 text-12-medium text-text-base">
          <ProviderIcon id="github-copilot" class="!size-4 shrink-0 text-v2-icon-icon-base" aria-hidden="true" />
          <span class="truncate" dir="auto">{ctx.t("copilot.heading")}</span>
        </div>
        <Show when={status() === "rpc-error"}>
          <SourceLine tone="danger" text={`copilot: ${firstLine(props.loaded?.copilotError ?? "") ?? ctx.t("unavailable")}`} />
        </Show>
        <Show when={status() === "failed"}>
          <SourceLine tone="danger" text={`copilot: ${firstLine(props.loaded?.copilot?.error ?? "") ?? ctx.t("unavailable")}`} />
        </Show>
        <Show when={status() === "auth"}>
          <SourceLine tone="warning" text={ctx.t("copilot.signIn")} />
          <span class="text-12-regular text-text-muted" dir="auto">
            {props.loaded?.copilot?.hint ?? COPILOT_USAGE_AUTH_HINT}
          </span>
        </Show>
        <Show when={status() === "empty"}>
          <span class="text-12-regular text-text-muted">{ctx.t("copilot.noQuota")}</span>
        </Show>
      </div>
    </Show>
  )
}

function AgyStatusCard(props: { loaded?: LoadedSubscriptions }) {
  const ctx = usePlugin<typeof definition>()

  const status = createMemo(() => {
    if (props.loaded?.agyError) return "rpc-error"
    const result = props.loaded?.agy

    if (!result) return "ok"

    if (!result.ok) return result.needsAuth ? "auth" : "failed"

    return result.groups.length > 0 ? "ok" : "empty"
  })

  return (
    <Show when={status() !== "ok"}>
      <div class="flex flex-col gap-2 rounded-lg border border-border-base bg-surface-base p-3.5">
        <div class="text-12-medium text-text-muted">{ctx.t("agy.heading")}</div>
        <Show when={status() === "rpc-error"}>
          <SourceLine tone="danger" text={`agy: ${firstLine(props.loaded?.agyError ?? "") ?? ctx.t("unavailable")}`} />
        </Show>
        <Show when={status() === "failed"}>
          <SourceLine tone="danger" text={`agy: ${firstLine(props.loaded?.agy?.error ?? "") ?? ctx.t("unavailable")}`} />
        </Show>
        <Show when={status() === "auth"}>
          <SourceLine tone="warning" text={ctx.t("agy.signIn")} />
          <span class="text-12-regular text-text-muted" dir="auto">
            {props.loaded?.agy?.hint ?? AGY_USAGE_AUTH_HINT}
          </span>
        </Show>
        <Show when={status() === "empty"}>
          <span class="text-12-regular text-text-muted">{ctx.t("agy.noGroups")}</span>
        </Show>
      </div>
    </Show>
  )
}