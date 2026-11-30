import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import {
  AlibabaUsageRpc,
  computeSessionQuotaDelta,
  formatFooterDiscountBadge,
  formatQuotaPercent,
  formatSessionQuotaDelta,
  hasAlibabaTokenPlanModel,
  isAlibabaTokenPlanProvider,
  normalizeSessionQuota,
  type DiscountedModel,
  type SessionQuota,
} from "@opencode/schema/alibaba-usage"
import { readSessionRoleModels } from "@opencode/schema/objectives"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { Tooltip } from "@opencode/ui/tooltip"
import { formatContextLimitCompact, resolveModelContextLimit } from "@/providers/models/context-limit"
import { getExecutionModelDefault, getPlanModelDefault } from "@/providers/models/role-models"
import type { ModelSelection } from "@/providers/models/selection"
import { useLanguage } from "@/runtime/i18n/language"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { useWorkspaceLocation } from "@/workspaces/location"

export function ComposerStatusBar(props: {
  model: ModelSelection
  sessionID?: string
  tokens?: number
  autoApprove?: {
    active: boolean
    onToggle: () => void
  }
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const data = useData()
  const sdk = useServerSDK()
  const workspace = useWorkspaceLocation()

  const activeModel = createMemo(() => props.model.current())

  const contextLimit = createMemo(() => resolveModelContextLimit(activeModel()))

  // Token-plan quota indicator for the active Alibaba session, mirroring the TUI footer. Only
  // queries the gateway while the session is running and its active, Plan, or Execution model
  // belongs to Alibaba Token Plan; otherwise it renders the "not active" state without querying.
  // Shows both global monthly usage and session delta.
  const isRunning = createMemo(() => (props.sessionID ? data.session.status(props.sessionID) === "running" : false))
  const session = createMemo(() => (props.sessionID ? data.session.get(props.sessionID) : undefined))
  const roleModels = createMemo(() => readSessionRoleModels(session()?.metadata))

  const isAlibaba = createMemo(() =>
    hasAlibabaTokenPlanModel({
      activeProviderID: activeModel()?.provider.id,
      planProviderID: roleModels().planModel?.providerID ?? getPlanModelDefault()?.providerID,
      executionProviderID: roleModels().executionModel?.providerID ?? getExecutionModelDefault()?.providerID,
    }),
  )

  const documents = createMemo(() => data.location.config.list({ directory: workspace().directory }))

  const alibabaConfig = createMemo(() => {
    const docs = documents()

    if (docs === undefined) return undefined

    let usagePollMinutes: number | undefined
    let footerIndicator: boolean | undefined
    let found = false

    for (const entry of docs) {
      if (entry.type !== "document" || entry.info.alibaba === undefined) continue
      found = true

      if (entry.info.alibaba.usage_poll_minutes !== undefined) {
        usagePollMinutes = entry.info.alibaba.usage_poll_minutes
      }

      if (entry.info.alibaba.footer_indicator !== undefined) {
        footerIndicator = entry.info.alibaba.footer_indicator
      }
    }

    if (!found) return undefined

    return { usage_poll_minutes: usagePollMinutes, footer_indicator: footerIndicator }
  })

  const pollMinutes = createMemo(() => {
    const value = alibabaConfig()?.usage_poll_minutes

    return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 10
  })

  const footerEnabled = createMemo(() => alibabaConfig()?.footer_indicator !== false)
  const gated = createMemo(() => Boolean(props.sessionID) && isRunning() && isAlibaba() && footerEnabled())

  const persistedQuota = createMemo(() => normalizeSessionQuota(session()?.metadata?.alibabaQuota))
  const [polledQuota, setPolledQuota] = createSignal<SessionQuota | undefined>()
  const [quotaOffline, setQuotaOffline] = createSignal(false)
  const [quotaRefreshing, setQuotaRefreshing] = createSignal(false)
  const [manualQuotaVisible, setManualQuotaVisible] = createSignal(false)
  const [discountedModels, setDiscountedModels] = createSignal<readonly DiscountedModel[]>([])

  createEffect(() => {
    if (!isAlibaba()) {
      setDiscountedModels([])

      return
    }

    const rpc = sdk.api.rpc(AlibabaUsageRpc)
    const directory = workspace().directory
    let cancelled = false

    void rpc
      .discountedModels({}, { location: { directory } })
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

    if (!model || !isAlibabaTokenPlanProvider(model.provider.id)) return undefined

    return formatFooterDiscountBadge(discountedModels(), model.id)
  })

  let resetPollTimer: (() => void) | undefined

  const runQuotaPoll = async (options: { refresh?: boolean; minIntervalMs?: number; isCancelled?: () => boolean }) => {
    const sessionID = props.sessionID

    if (!sessionID) return

    const rpc = sdk.api.rpc(AlibabaUsageRpc)
    const directory = workspace().directory

    try {
      const payload = options.refresh
        ? { sessionID, refresh: true }
        : { sessionID, minIntervalMs: options.minIntervalMs }

      const result = await rpc.sessionQuota(payload, { location: { directory } })

      if (options.isCancelled?.()) return

      if (result.snapshot) setPolledQuota(result.snapshot)
      setQuotaOffline(!result.ok || Boolean(result.needsAuth))
    } catch {
      if (!options.isCancelled?.()) setQuotaOffline(true)
    }
  }

  const refreshQuotaNow = async () => {
    if (quotaRefreshing() || !props.sessionID || !isAlibaba() || !footerEnabled()) return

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
    if (!props.sessionID) return undefined

    if (!footerEnabled() || !isAlibaba()) return undefined

    if (quotaRefreshing()) return language.t("composer.footer.quotaPending")

    if (!isRunning() && !manualQuotaVisible()) return language.t("composer.footer.quotaNotActive")
    const current = activeQuota()

    if (quotaOffline() && !current) return language.t("composer.footer.quotaOffline")

    if (!current) return language.t("composer.footer.quotaPending")

    return language.t("composer.footer.quota", {
      monthly: formatQuotaPercent(current.currentPercent),
      session: formatSessionQuotaDelta(computeSessionQuotaDelta(current)),
    })
  })

  const quotaTooltip = createMemo(() => {
    const current = activeQuota()

    if ((!isRunning() && !manualQuotaVisible()) || !current) return language.t("composer.footer.quota.clickToRefresh")

    return language.t("composer.footer.quota.tooltip", {
      monthly: formatQuotaPercent(current.currentPercent),
      session: formatSessionQuotaDelta(computeSessionQuotaDelta(current)),
      baseline: formatQuotaPercent(current.baselinePercent),
      minutes: String(pollMinutes()),
    })
  })

  const percent = createMemo(() => {
    const limit = contextLimit()
    const used = props.tokens

    if (!limit || !used) return null

    return Math.round((used / limit) * 100)
  })

  const visible = createMemo(() => Boolean(contextLimit() || props.autoApprove?.active || (props.tokens ?? 0) > 0 || quotaLabel()))

  const openContextLimit = async () => {
    const current = activeModel()
    const activeModelKey = current ? `${current.provider.id}/${current.id}` : undefined
    const { DialogSetContextLimit } = await import("@/session/commands/session-control-dialogs")
    void dialog.show(() => <DialogSetContextLimit activeModelKey={activeModelKey} sessionID={props.sessionID} />)
  }

  return (
    <Show when={visible()}>
      <div
        data-slot="composer-status-footer"
        class="flex min-h-7 shrink-0 items-center justify-between gap-2 border-t border-v2-border-border-base/60 px-3 py-1 text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-faint"
      >
        <div class="flex min-w-0 items-center gap-2">
          <Show when={contextLimit()}>
            {(limit) => (
              <Tooltip
                placement="top"
                value={language.t("composer.footer.maxContext.tooltip", {
                  limit: limit().toLocaleString(language.intl()),
                })}
              >
                <button
                  type="button"
                  data-action="composer-context-limit"
                  class="inline-flex h-5 items-center gap-1 rounded-[4px] px-1 font-mono text-[12px] leading-[var(--line-height-compact)] text-v2-text-text-muted transition-colors hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:text-v2-text-text-base focus-visible:outline-none"
                  onClick={() => void openContextLimit()}
                >
                  {language.t("composer.footer.maxContext", {
                    limit: formatContextLimitCompact(limit(), language.intl()),
                  })}
                </button>
              </Tooltip>
            )}
          </Show>
          <Show when={quotaLabel()}>
            {(label) => (
              <>
                <Show when={contextLimit()}>
                  <span aria-hidden="true" class="text-v2-text-text-faint">
                    ·
                  </span>
                </Show>
                <Tooltip placement="top" value={quotaTooltip()}>
                  <button
                    type="button"
                    data-slot="composer-alibaba-quota"
                    data-action="composer-alibaba-quota"
                    disabled={quotaRefreshing()}
                    class="inline-flex h-5 cursor-pointer items-center whitespace-nowrap rounded-[4px] px-1 font-mono text-[12px] leading-[var(--line-height-compact)] tabular-nums text-v2-text-text-faint transition-colors hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:text-v2-text-text-base focus-visible:outline-none disabled:cursor-wait disabled:opacity-60"
                    onClick={() => void refreshQuotaNow()}
                  >
                    {label()}
                  </button>
                </Tooltip>
              </>
            )}
          </Show>
          <Show when={discountBadge()}>
            {(badge) => (
              <>
                <Show when={contextLimit() || quotaLabel()}>
                  <span aria-hidden="true" class="text-v2-text-text-faint">
                    ·
                  </span>
                </Show>
                <span
                  data-slot="composer-alibaba-discount"
                  class="inline-flex h-5 items-center whitespace-nowrap font-mono text-[12px] font-medium leading-[var(--line-height-compact)] tabular-nums text-v2-state-fg-success"
                >
                  {badge()}
                </span>
              </>
            )}
          </Show>
          <Show when={(props.tokens ?? 0) > 0}>
            <Show when={contextLimit() || quotaLabel()}>
              <span aria-hidden="true" class="text-v2-text-text-faint">
                ·
              </span>
            </Show>
            <span class="font-mono tabular-nums text-v2-text-text-faint">
              {formatContextLimitCompact(props.tokens ?? 0, language.intl())}
              <Show when={percent() !== null}>{` (${percent()}%)`}</Show>
            </span>
          </Show>
        </div>

        <Show when={props.autoApprove?.active}>
          <Tooltip placement="top" value={language.t("composer.footer.autoApprove.tooltip")}>
            <button
              type="button"
              data-action="composer-auto-approve"
              class="ms-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-[5px] border border-v2-state-border-warning bg-v2-state-bg-warning px-1.5 text-[12px] font-medium leading-[var(--line-height-compact)] text-v2-state-fg-warning transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-v2-state-border-warning"
              onClick={() => props.autoApprove?.onToggle()}
            >
              <Icon name="warning" size="small" class="size-3 shrink-0" />
              <span>{language.t("composer.footer.autoApprove")}</span>
            </button>
          </Tooltip>
        </Show>
      </div>
    </Show>
  )
}
