import { createMemo, For, Match, onCleanup, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { AGY_USAGE_AUTH_HINT, AgyUsageRpc, summarizeGroup, type AgyQuotaPace, type AgyUsage } from "@opencode/schema/agy-usage"
import { AlibabaUsageRpc, computeBudgetBreakdown, formatQuotaPercent } from "@opencode/schema/alibaba-usage"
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
  paceTone,
  pollMinutesFromConfig,
  readSessionQuota,
  type LoadedSubscriptions,
  type SessionGroupBadge,
  type SessionQuotaBadges,
} from "./state"

// Web/Desktop mirror of the TUI sidebar's Subscriptions section. All pacing and budget math stays in the
// @opencode/schema contracts; this file only presents their output in compact cards. Each source fails
// independently: a rejected or unhealthy RPC shows its own line inside its card, never blanking the other.

type Tone = "danger" | "warning" | "success" | "neutral"

const pillClass: Record<Tone, string> = {
  danger: "bg-v2-state-bg-danger/15 text-v2-state-fg-danger",
  warning: "bg-v2-state-bg-warning/15 text-v2-state-fg-warning",
  success: "bg-v2-state-bg-success/15 text-v2-state-fg-success",
  neutral: "bg-surface-raised-base text-text-muted",
}

const fillClass: Record<Exclude<Tone, "neutral">, string> = {
  danger: "bg-v2-state-bg-danger",
  warning: "bg-v2-state-bg-warning",
  success: "bg-v2-state-bg-success",
}

const toneTextClass: Record<Tone, string> = {
  danger: "text-v2-state-fg-danger",
  warning: "text-v2-state-fg-warning",
  success: "text-v2-state-fg-success",
  neutral: "text-text-muted",
}

// Pace chips keep the TUI sidebar's marker vocabulary: "!" warns on under-pace, the up arrow alarms on
// over-pace and exhaustion, and fresh, on-pace and unknown stay unmarked.
const paceLabelKey: Record<AgyQuotaPace, string> = {
  "under-pace": "agy.pace.under",
  "on-pace": "agy.pace.on",
  "over-pace": "agy.pace.over",
  exhausted: "agy.pace.exhausted",
  fresh: "agy.pace.fresh",
  unknown: "agy.pace.unknown",
}

const paceMarker: Record<AgyQuotaPace, string> = {
  "under-pace": "! ",
  "on-pace": "",
  "over-pace": "\u2191 ",
  exhausted: "\u2191 ",
  fresh: "",
  unknown: "",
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

          if (refreshed && (refreshed.alibaba || refreshed.agy)) {
            const loaded: LoadedSubscriptions = {
              alibaba: refreshed.alibaba,
              agy: refreshed.agy,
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
            <AlibabaCard loaded={state.loaded} now={state.now} session={quota()?.alibaba} />
            <AgySection loaded={state.loaded} now={state.now} session={quota()} />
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

function Pill(props: { tone: Tone; label: string }) {
  return (
    <span class={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${pillClass[props.tone]}`}>{props.label}</span>
  )
}

function SourceLine(props: { tone: "danger" | "warning"; text: string }) {
  return (
    <div class={`text-12-regular ${toneTextClass[props.tone]}`} dir="auto">
      {props.text}
    </div>
  )
}

function AlibabaCard(props: { loaded?: LoadedSubscriptions; now: number; session?: string }) {
  const ctx = usePlugin<typeof definition>()
  const plan = createMemo(() => props.loaded?.alibaba)

  const budget = createMemo(() => {
    const current = plan()

    if (!current?.ok || current.resetAt === undefined) return undefined

    return computeBudgetBreakdown(current.usedPercent, current.resetAt, props.now)
  })

  // Same fallback as the /subscriptions dialog: without a reported reset the bar still reads as healthy.
  const fill = () => {
    const breakdown = budget()

    return breakdown ? fillClass[healthTone(breakdown.health)] : fillClass.success
  }

  const places = createMemo(() => [plan()?.site, plan()?.region].filter(Boolean).join(" · "))

  return (
    <div class="flex flex-col gap-2 rounded-lg border border-border-base bg-surface-base p-3.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2 text-12-medium text-text-base">
          <ProviderIcon id="alibaba" class="!size-4 shrink-0 text-v2-icon-icon-base" aria-hidden="true" />
          <span class="truncate" dir="auto">{ctx.t("alibaba.heading")}</span>
        </div>
        <Show when={budget()}>{(b) => <Pill tone={healthTone(b().health)} label={ctx.t(`health.${b().health}`)} />}</Show>
      </div>

      <Show when={props.loaded?.alibabaError}>
        {(error) => <SourceLine tone="danger" text={`alibaba: ${firstLine(error()) ?? ctx.t("unavailable")}`} />}
      </Show>

      <Show when={!props.loaded?.alibabaError && plan()}>
        {(current) => (
          <Show
            when={current().ok}
            fallback={
              <Show
                when={current().needsAuth}
                fallback={
                  <SourceLine
                    tone="danger"
                    text={`alibaba: ${firstLine(current().error ?? "") ?? ctx.t("unavailable")}`}
                  />
                }
              >
                <SourceLine tone="warning" text={ctx.t("alibaba.signIn")} />
                <span class="text-12-regular text-text-muted" dir="auto">
                  {current().hint ?? ctx.t("alibaba.connectHint")}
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
            }
          >
            <span class="text-[15px] font-medium leading-[var(--line-height-base)] tabular-nums text-text-strong">
              {ctx.t("alibaba.used", { used: formatQuotaPercent(current().usedPercent) })}
              {" · "}
              <span class="text-text-muted font-normal">
                {ctx.t("alibaba.remaining", { value: formatQuotaPercent(current().remainingPercent) })}
              </span>
              {/* The delta consumed while this session ran, beside the monthly figure, mirroring the TUI's
                  ` · session +0.45%`. The text comes straight from the contract's formatDelta. */}
              <Show when={props.session}>
                {(delta) => (
                  <span class="text-text-muted font-normal">{` · ${ctx.t("alibaba.sessionDelta", { delta: delta() })}`}</span>
                )}
              </Show>
            </span>
            <div
              class="h-2 w-full overflow-hidden rounded-full bg-surface-raised-base"
              role="progressbar"
              aria-label={ctx.t("alibaba.monthly")}
              aria-valuenow={Math.round(Math.min(100, Math.max(0, current().usedPercent)))}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                class={`h-full rounded-full ${fill()}`}
                style={{ width: `${Math.min(100, Math.max(0, current().usedPercent))}%` }}
              />
            </div>
            <Show when={budget()}>
              {(b) => (
                <div class="flex flex-wrap items-center justify-between gap-x-3 text-12-regular tabular-nums">
                  <span class={b().dailyAvailablePercent <= 0 ? "text-v2-state-fg-warning" : "text-v2-state-fg-success"}>
                    {ctx.t("alibaba.availableTodayWeek", {
                      today: formatQuotaPercent(b().dailyAvailablePercent),
                      week: formatQuotaPercent(b().weeklyAvailablePercent),
                    })}
                  </span>
                  <span class="text-text-muted">{ctx.t("alibaba.resetsIn", { countdown: b().cycle.countdownLabel })}</span>
                </div>
              )}
            </Show>
            <Show when={places()}>
              <span class="text-12-regular text-text-muted" dir="auto">{places()}</span>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  )
}

function AgySection(props: { loaded?: LoadedSubscriptions; now: number; session?: SessionQuotaBadges }) {
  const ctx = usePlugin<typeof definition>()

  // One selector decides the section's state, the same collapse as the TUI sidebar's status memo.
  const status = createMemo(() => {
    if (props.loaded?.agyError) return "rpc-error"
    const result = props.loaded?.agy

    if (!result) return "missing"

    if (!result.ok) return result.needsAuth ? "auth" : "failed"

    return result.groups.length > 0 ? "ok" : "empty"
  })

  return (
    <div class="flex flex-col gap-3">
      <div class="text-12-medium text-text-muted">{ctx.t("agy.heading")}</div>

      <Switch>
        <Match when={status() === "rpc-error"}>
          <SourceLine tone="danger" text={`agy: ${firstLine(props.loaded?.agyError ?? "") ?? ctx.t("unavailable")}`} />
        </Match>
        <Match when={status() === "failed"}>
          <SourceLine tone="danger" text={`agy: ${firstLine(props.loaded?.agy?.error ?? "") ?? ctx.t("unavailable")}`} />
        </Match>
        <Match when={status() === "auth"}>
          <SourceLine tone="warning" text={ctx.t("agy.signIn")} />
          <span class="text-12-regular text-text-muted" dir="auto">
            {props.loaded?.agy?.hint ?? AGY_USAGE_AUTH_HINT}
          </span>
        </Match>
        <Match when={status() === "empty"}>
          <span class="text-12-regular text-text-muted">{ctx.t("agy.noGroups")}</span>
        </Match>
        <Match when={status() === "ok"}>
          <For each={props.loaded?.agy?.groups ?? []}>
            {(group) => (
              <AgyGroupCard
                group={group}
                now={props.now}
                session={props.session?.groups.find((entry) => entry.name === group.name)}
              />
            )}
          </For>
        </Match>
      </Switch>
    </div>
  )
}

function AgyGroupCard(props: { group: AgyUsage.Group; now: number; session?: SessionGroupBadge }) {
  const ctx = usePlugin<typeof definition>()
  const summary = createMemo(() => summarizeGroup(props.group, props.now))
  const weekly = createMemo(() => summary().weekly)
  const fiveHour = createMemo(() => summary().fiveHour)

  return (
    <div class="flex flex-col gap-1.5 rounded-lg border border-border-base bg-surface-base p-3.5">
      <div class="flex items-center justify-between gap-2">
        <span class="min-w-0 truncate text-12-medium text-text-base" dir="auto">{props.group.name}</span>
        <Show when={weekly()}>
          {(w) => <Pill tone={healthTone(w().pacing.health)} label={ctx.t(`health.${w().pacing.health}`)} />}
        </Show>
      </div>

      <Show when={weekly()} fallback={<span class="text-12-regular text-text-muted">{ctx.t("agy.noWeekly")}</span>}>
        {(w) => {
          const paceText = () => `${paceMarker[w().pacing.pace]}${ctx.t(paceLabelKey[w().pacing.pace])}`

          // The short spend guidance for under-pace and the exhaustion line for danger, same facts as the TUI.
          const guidance = () => {
            const pacing = w().pacing

            if (pacing.pace === "under-pace")
              return {
                tone: "warning" as const,
                text: ctx.t("agy.spendPerDay", { required: Math.round(pacing.requiredDailyPercent) }),
              }

            if (pacing.pace === "over-pace" || pacing.pace === "exhausted")
              return pacing.daysUntilExhaustion !== undefined
                ? { tone: "danger" as const, text: ctx.t("agy.exhaustionDays", { days: pacing.daysUntilExhaustion.toFixed(1) }) }
                : undefined

            return undefined
          }

          return (
            <>
              <div class="flex flex-wrap items-center justify-between gap-x-3 text-12-regular tabular-nums">
                <span class="flex items-center gap-1.5">
                  <span class="text-text-base">
                    {ctx.t("agy.weeklyAndDaily", {
                      remaining: Math.round(w().pacing.remainingPercent),
                      daily: Math.round(w().pacing.availableDailyPercent),
                    })}
                  </span>
                  {/* The session-consumed share of the weekly window, the TUI's `(+X%)` suffix. */}
                  <Show when={props.session?.weekly}>
                    {(delta) => <span class="text-text-muted">{`(${delta()})`}</span>}
                  </Show>
                </span>
                <Show when={w().pacing.resetsInLabel}>
                  <span class="text-text-muted">{ctx.t("agy.resetsIn", { label: w().pacing.resetsInLabel })}</span>
                </Show>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <Pill tone={paceTone(w().pacing.pace)} label={paceText()} />
                {/* Concatenation, not a template literal: bun check cannot parse one used as a class inside a
                    nested arrow child (the guidance() callback under the weekly Show). */}
                <Show when={guidance()}>{(g) => <span class={"text-12-regular " + toneTextClass[g().tone]}>{g().text}</span>}</Show>
              </div>
            </>
          )
        }}
      </Show>

      <Show when={fiveHour()}>
        {(f) => (
          <div class="flex flex-wrap items-center gap-1.5 text-12-regular tabular-nums">
            <span class="text-text-muted">
              {f().pacing.resetsInLabel
                ? ctx.t("agy.fiveHourLine", {
                    remaining: Math.round(f().pacing.remainingPercent),
                    resets: f().pacing.resetsInLabel,
                  })
                : ctx.t("agy.fiveHourOnly", { remaining: Math.round(f().pacing.remainingPercent) })}
            </span>
            <Show when={props.session?.fiveHour}>
              {(delta) => <span class="text-text-muted">{`(${delta()})`}</span>}
            </Show>
          </div>
        )}
      </Show>
    </div>
  )
}