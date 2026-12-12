import { Plugin } from "@opencode/plugin/tui"
import {
  AlibabaUsageRpc,
  formatFooterDiscountBadge,
  formatFooterQuota,
  hasAlibabaTokenPlanModel,
  isAlibabaTokenPlanProvider,
  normalizeSessionQuota,
  type DiscountedModel,
  type SessionQuota,
} from "@opencode/schema/alibaba-usage"
import { readSessionRoleModels } from "@opencode/schema/objectives"
import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import { contextUsage, formatContextUsage } from "../../util/session"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { TextAttributes } from "@opentui/core"
import { useInteractivity } from "../../context/interactivity"
import { stringWidth } from "../../util/string-width"
import { Locale } from "../../util/locale"
import { createGoal, GoalStatus } from "./goal"
import { busyCounts, busyTab } from "../../routes/session/composer/tabs"
import { useConfig } from "../../config"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function PromptFooter(props: {
  context: Plugin.Context
  sessionID?: string
  mode: "normal" | "shell"
  showDetails: boolean
  hints?: boolean
}) {
  const dimensions = useTerminalDimensions()
  const [liveHovered, setLiveHovered] = createSignal(false)

  const counts = createMemo(() =>
    props.sessionID
      ? busyCounts({ data: props.context.data, sessionID: props.sessionID, location: props.context.location })
      : { scripts: 0, subagents: 0, shells: 0 },
  )
  const scripts = createMemo(() => label(counts().scripts, "script"))
  const subagents = createMemo(() => label(counts().subagents, "subagent"))
  const shells = createMemo(() => label(counts().shells, "shell"))

  const session = createMemo(() => (props.sessionID ? props.context.data.session.get(props.sessionID) : undefined))
  const models = createMemo(() => {
    const current = session()
    return current ? props.context.data.location.model.list(current.location) : undefined
  })
  const usage = createMemo(() => {
    const current = session()
    if (!current) return undefined
    return contextUsage(props.context.data.session.message.list(props.sessionID!), models(), current.revert?.messageID)
  })
  const cost = createMemo(() => (props.sessionID ? props.context.data.session.cost(props.sessionID) : 0))
  const selected = createMemo(() => props.context.ui?.model?.current?.())
  const activeModel = createMemo(() => {
    const list = models()
    const current = session()
    const selection = selected()
    const sessionModel = current?.model
    return (
      (selection ? list?.find((m) => m.providerID === selection.providerID && m.id === selection.modelID) : undefined) ??
      (sessionModel ? list?.find((m) => m.providerID === sessionModel.providerID && m.id === sessionModel.id) : undefined) ??
      (usage()?.modelProviderID && usage()?.modelID
        ? list?.find((m) => m.providerID === usage()?.modelProviderID && m.id === usage()?.modelID)
        : undefined)
    )
  })

  const max = createMemo(() => {
    const contextLimit = activeModel()?.limit?.context ?? usage()?.contextLimit
    return contextLimit ? `max ${Locale.number(contextLimit)}` : undefined
  })

  // Token-plan quota indicator for the active Alibaba session. Only queries the gateway while the
  // session is running and its active, Plan, or Execution model belongs to Alibaba Token Plan;
  // otherwise it renders the "not active" state.
  // Displays both the global monthly usage and the current session consumption delta from baseline.
  const isActive = createMemo(() =>
    props.sessionID ? props.context.data.session.status(props.sessionID) === "running" : false,
  )
  const roleModels = createMemo(() => readSessionRoleModels(session()?.metadata))
  const isAlibaba = createMemo(() =>
    hasAlibabaTokenPlanModel({
      activeProviderID: activeModel()?.providerID ?? selected()?.providerID,
      planProviderID: roleModels().planModel?.providerID ?? props.context.ui?.model?.plan?.()?.providerID,
      executionProviderID:
        roleModels().executionModel?.providerID ?? props.context.ui?.model?.execution?.()?.providerID,
    }),
  )
  const location = () => props.context.location ?? props.context.data.location.default()
  const alibabaConfig = createMemo(() => {
    const data = props.context.data as {
      location?: {
        config?: { list?: (location?: unknown) => Array<{ type?: string; info?: unknown }> | undefined }
        default?: () => unknown
      }
    }
    const list = data.location?.config?.list
    if (typeof list !== "function") return undefined
    const loc = props.context.location ?? data.location?.default?.()
    if (!loc) return undefined
    let entries: Array<{ type?: string; info?: unknown }>
    try {
      entries = list(loc) ?? []
    } catch {
      return undefined
    }
    const merged: { usage_poll_minutes?: unknown; footer_indicator?: unknown } = {}
    let found = false
    for (const entry of entries) {
      if (entry?.type !== "document") continue
      const alibaba = (
        entry.info as { alibaba?: { usage_poll_minutes?: unknown; footer_indicator?: unknown } } | undefined
      )?.alibaba
      if (!alibaba) continue
      found = true
      if (alibaba.usage_poll_minutes !== undefined) merged.usage_poll_minutes = alibaba.usage_poll_minutes
      if (alibaba.footer_indicator !== undefined) merged.footer_indicator = alibaba.footer_indicator
    }
    return found ? merged : undefined
  })
  const pollMinutes = createMemo(() => {
    const value = alibabaConfig()?.usage_poll_minutes
    return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 10
  })
  const alibabaEnabled = createMemo(() => alibabaConfig()?.footer_indicator !== false)
  const gated = createMemo(() => Boolean(props.sessionID) && isActive() && isAlibaba() && alibabaEnabled())

  const persistedQuota = createMemo(() => normalizeSessionQuota(session()?.metadata?.alibabaQuota))
  const [polledQuota, setPolledQuota] = createSignal<SessionQuota | undefined>()
  const [quotaOffline, setQuotaOffline] = createSignal(false)
  const [quotaRefreshing, setQuotaRefreshing] = createSignal(false)
  const [manualQuotaVisible, setManualQuotaVisible] = createSignal(false)
  const [quotaHovered, setQuotaHovered] = createSignal(false)
  const [discountedModels, setDiscountedModels] = createSignal<readonly DiscountedModel[]>([])

  createEffect(() => {
    if (!isAlibaba()) {
      setDiscountedModels([])
      return
    }
    const rpc = props.context.client.rpc(AlibabaUsageRpc)
    if (typeof rpc?.discountedModels !== "function") return
    const loc = location()
    let cancelled = false
    void rpc
      .discountedModels({}, { location: loc })
      .then((result) => {
        if (cancelled) return
        setDiscountedModels(result.ok ? result.models : [])
      })
      .catch(() => {
        if (!cancelled) setDiscountedModels([])
      })
    onCleanup(() => {
      cancelled = true
    })
  })

  const discountBadge = createMemo(() => {
    const model = activeModel()
    const providerID = model?.providerID ?? selected()?.providerID
    const modelID = model?.id ?? selected()?.modelID
    if (!providerID || !modelID || !isAlibabaTokenPlanProvider(providerID)) return undefined
    return formatFooterDiscountBadge(discountedModels(), modelID)
  })

  let resetPollTimer: (() => void) | undefined

  const runQuotaPoll = async (options: { refresh?: boolean; minIntervalMs?: number; isCancelled?: () => boolean }) => {
    const sessionID = props.sessionID
    if (!sessionID) return
    const rpc = props.context.client.rpc(AlibabaUsageRpc)
    const loc = location()
    try {
      const result = await rpc.sessionQuota(
        {
          sessionID,
          ...(options.refresh ? { refresh: true } : {}),
          ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
        },
        { location: loc },
      )
      if (options.isCancelled?.()) return
      if (result.snapshot) setPolledQuota(result.snapshot)
      setQuotaOffline(!result.ok || Boolean(result.needsAuth))
    } catch {
      if (!options.isCancelled?.()) setQuotaOffline(true)
    }
  }

  const refreshQuotaNow = async () => {
    if (quotaRefreshing() || !props.sessionID || !isAlibaba() || !alibabaEnabled()) return
    setQuotaRefreshing(true)
    setManualQuotaVisible(true)
    resetPollTimer?.()
    try {
      await runQuotaPoll({ refresh: true })
    } finally {
      setQuotaRefreshing(false)
      resetPollTimer?.()
    }
  }

  createEffect(() => {
    setPolledQuota(undefined)
    setQuotaOffline(false)
    setManualQuotaVisible(false)
    resetPollTimer = undefined
    if (!gated()) return
    const sessionID = props.sessionID
    if (!sessionID) return
    const intervalMs = pollMinutes() * 60_000
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | undefined
    const scheduleTimer = () => {
      if (timer !== undefined) clearInterval(timer)
      if (cancelled) return
      timer = setInterval(
        () => void runQuotaPoll({ minIntervalMs: Math.max(1_000, intervalMs - 2_000), isCancelled: () => cancelled }),
        intervalMs,
      )
    }
    resetPollTimer = scheduleTimer
    void runQuotaPoll({ minIntervalMs: intervalMs, isCancelled: () => cancelled })
    scheduleTimer()
    onCleanup(() => {
      cancelled = true
      resetPollTimer = undefined
      if (timer !== undefined) clearInterval(timer)
    })
  })

  const activeQuota = createMemo(() => {
    const persisted = persistedQuota()
    const polled = polledQuota()
    if (!persisted) return polled
    if (!polled) return persisted
    return polled.updatedAt >= persisted.updatedAt ? polled : persisted
  })

  const quotaLabel = createMemo(() => {
    if (!alibabaEnabled() || !isAlibaba()) return undefined
    if (quotaRefreshing()) return "quota …"
    if (!isActive() && !manualQuotaVisible()) return "quota no activo"
    const current = activeQuota()
    if (quotaOffline() && !current) return "quota no conectado"
    if (!current) return "quota …"
    return formatFooterQuota(current)
  })

  const statusBeforeQuota = createMemo(() => {
    if (!props.sessionID || !session()) return []
    return [max()].filter((item): item is string => Boolean(item))
  })
  const statusAfterQuota = createMemo(() => {
    if (!props.sessionID || !session()) return []
    return [
      discountBadge(),
      usage() ? formatContextUsage(usage()!.tokens, usage()!.percent) : undefined,
      cost() > 0 ? money.format(cost()) : undefined,
    ].filter((item): item is string => Boolean(item))
  })
  const status = createMemo(() => {
    if (!props.sessionID) return []
    if (!session()) return []
    return [...statusBeforeQuota(), ...(quotaLabel() ? [quotaLabel()!] : []), ...statusAfterQuota()]
  })
  const live = createMemo(() => [scripts(), subagents(), shells()].filter((item): item is string => Boolean(item)))
  const goal = createGoal(props.context, () => props.sessionID)
  // Prompt hints read as disabled while the session does not own input, e.g. while a side panel is focused.
  const interactive = useInteractivity()
  const shortcut = (id: string) => props.context.keymap.shortcuts(id)[0]
  const layout = createMemo(() => {
    const hints = props.hints !== false
    const command = hints ? shortcut("command.palette.show") : undefined
    if (status().length === 0) return { usage: false, shortcuts: hints && dimensions().width >= 44 }
    return promptFooterLayout({
      width: Math.max(0, dimensions().width - 8),
      usage: status(),
      shortcuts: command ? [`${command} commands`] : [],
    })
  })

  return (
    <Switch>
      <Match when={props.mode === "normal"}>
        <Switch>
          <Match when={goal() || live().length > 0 || status().length > 0}>
            <box flexDirection="row" flexShrink={props.showDetails && layout().usage ? 0 : 1} minWidth={0}>
              <Show when={live().length > 0}>
                <box
                  flexShrink={0}
                  onMouseOver={() => setLiveHovered(true)}
                  onMouseOut={() => setLiveHovered(false)}
                  onMouseUp={() => props.context.keymap.dispatch("session.child.first", busyTab(counts()))}
                >
                  <text
                    fg={liveHovered() ? props.context.theme.text.base : props.context.theme.text.muted}
                    wrapMode="none"
                  >
                    <Show when={shortcut("session.child.first")}>
                      {(value) => <span style={{ fg: props.context.theme.text.base }}>{value()} </span>}
                    </Show>
                    {live().join(" · ")}
                  </text>
                </box>
              </Show>
              <Show when={props.sessionID && goal()}>
                <Show when={live().length > 0}>
                  <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {" · "}
                  </text>
                </Show>
                <GoalStatus context={props.context} sessionID={props.sessionID ?? ""} goal={goal} />
              </Show>
              <Show when={props.showDetails && layout().usage && status().length > 0}>
                <Show when={live().length > 0 || goal()}>
                  <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {" · "}
                  </text>
                </Show>
                <Show when={statusBeforeQuota().length > 0}>
                  <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {statusBeforeQuota().join(" · ")}
                  </text>
                </Show>
                <Show when={quotaLabel()}>
                  {(label) => (
                    <>
                      <Show when={statusBeforeQuota().length > 0}>
                        <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                          {" · "}
                        </text>
                      </Show>
                      <box
                        flexShrink={0}
                        onMouseOver={() => setQuotaHovered(true)}
                        onMouseOut={() => setQuotaHovered(false)}
                        onMouseUp={() => void refreshQuotaNow()}
                      >
                        <text
                          fg={quotaHovered() ? props.context.theme.text.base : props.context.theme.text.muted}
                          wrapMode="none"
                        >
                          {label()}
                        </text>
                      </box>
                    </>
                  )}
                </Show>
                <Show when={statusAfterQuota().length > 0}>
                  <Show when={statusBeforeQuota().length > 0 || quotaLabel()}>
                    <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                      {" · "}
                    </text>
                  </Show>
                  <text fg={props.context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {statusAfterQuota().join(" · ")}
                  </text>
                </Show>
              </Show>
            </box>
          </Match>
          <Match when={props.showDetails && layout().shortcuts}>
            <text
              fg={interactive() ? props.context.theme.text.base : props.context.theme.text.action.primary.disabled}
              attributes={interactive() ? 0 : TextAttributes.DIM}
              flexShrink={0}
            >
              {shortcut("agent.cycle")}{" "}
              <span style={interactive() ? { fg: props.context.theme.text.muted } : {}}>agents</span>
            </text>
          </Match>
        </Switch>
        <Show when={props.showDetails && layout().shortcuts}>
          <text
            marginLeft={status().length > 0 ? 1 : 0}
            fg={interactive() ? props.context.theme.text.base : props.context.theme.text.action.primary.disabled}
            attributes={interactive() ? 0 : TextAttributes.DIM}
            wrapMode="none"
            flexShrink={0}
          >
            {shortcut("command.palette.show")}{" "}
            <span style={interactive() ? { fg: props.context.theme.text.muted } : {}}>commands</span>
          </text>
        </Show>
      </Match>
      <Match when={props.mode === "shell"}>
        <text fg={props.context.theme.text.base} flexShrink={0}>
          esc{" "}
          <span style={{ fg: props.context.theme.text.muted }}>
            {dimensions().width < 44 ? "shell" : "exit shell mode"}
          </span>
        </text>
      </Match>
    </Switch>
  )
}

export default Plugin.define({
  id: "opencode.prompt.footer",
  setup(context) {
    context.ui.slot({
      append: "prompt.footer",
      render: (props) => {
        const config = useConfig().data
        return (
          <PromptFooter
            context={context}
            sessionID={props.sessionID}
            mode={props.mode}
            showDetails={props.showDetails}
            hints={config.prompt?.hints}
          />
        )
      },
    })
  },
})

function promptFooterLayout(input: { width: number; usage: string[]; shortcuts: string[] }) {
  const usage = input.usage.join(" · ")
  const shortcuts = input.shortcuts.join(" · ")
  const available = Math.max(0, input.width - Math.min(20, Math.floor(input.width / 3)))
  if (usage && shortcuts && stringWidth(`${usage} · ${shortcuts}`) <= available) {
    return { usage: true, shortcuts: true }
  }
  if (usage && stringWidth(usage) <= available) return { usage: true, shortcuts: false }
  if (!usage && shortcuts && stringWidth(shortcuts) <= available) return { usage: false, shortcuts: true }
  return { usage: false, shortcuts: false }
}

function label(count: number, noun: string) {
  return count ? `${count} ${noun}${count === 1 ? "" : "s"}` : undefined
}
