import {
  AgyUsageRpc,
  AGY_USAGE_AUTH_HINT,
  summarizeGroup,
  type AgyQuotaHealth,
  type AgyQuotaPace,
  type AgyUsage,
  type BucketPacing,
} from "@opencode/schema/agy-usage"
import {
  AlibabaUsageRpc,
  computeBudgetBreakdown,
  formatQuotaPercent,
  type AlibabaUsage,
  type QuotaHealth,
  type QuotaPace,
} from "@opencode/schema/alibaba-usage"
import { COPILOT_USAGE_AUTH_HINT, CopilotUsage, CopilotUsageRpc } from "@opencode/schema/copilot-usage"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogTitle } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { ProviderIcon } from "@opencode/ui/provider-icon"
import { For, Show, createMemo, createSignal, onMount } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"

// Web/Desktop mirror of the TUI /subscriptions dialog
// (packages/tui/src/feature-plugins/subscriptions). All pacing and budget math
// stays in the @opencode/schema contracts; this file only presents their output.
// Each source fails independently: a rejected or unhealthy RPC blanks its own
// section, never the other one.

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

function Pill(props: { tone: Tone; label: string }) {
  return <span class={`rounded px-1.5 py-0.5 text-[11px] font-medium ${pillClass[props.tone]}`}>{props.label}</span>
}

// Shared by both sources: the health vocabulary is the same three-state union,
// with the alibaba dialog's label copy ("Low Quota" rather than "Critical").
function useHealthBadge() {
  const language = useLanguage()

  return (health: QuotaHealth | AgyQuotaHealth) => {
    if (health === "critical")
      return { label: language.t("dialog.subscriptions.health.critical"), tone: "danger" as const }

    if (health === "caution")
      return { label: language.t("dialog.subscriptions.health.caution"), tone: "warning" as const }

    return { label: language.t("dialog.subscriptions.health.healthy"), tone: "success" as const }
  }
}

function SectionError(props: { message: string }) {
  return (
    <div class="rounded-md border border-border-base bg-surface-base px-3 py-2 text-12-regular text-v2-state-fg-danger">
      <span dir="auto">{props.message}</span>
    </div>
  )
}

function AlibabaSection(props: {
  plan?: AlibabaUsage.TokenPlan
  error?: string
  now: number
  onConnect: () => void
}) {
  const language = useLanguage()
  const healthBadge = useHealthBadge()

  const budget = createMemo(() => {
    const plan = props.plan

    if (!plan?.ok || plan.resetAt === undefined) return undefined

    return computeBudgetBreakdown(plan.usedPercent, plan.resetAt, props.now)
  })

  // Same mapping as the alibaba usage dialog: within-budget reads as under pace,
  // using-window sits inside quota unless it already burned the cushion.
  const paceBadge = (pace: QuotaPace) => {
    if (pace === "over-pace")
      return { label: language.t("dialog.subscriptions.alibaba.pace.over"), tone: "danger" as const }

    if (pace === "within-budget")
      return { label: language.t("dialog.subscriptions.alibaba.pace.under"), tone: "success" as const }

    return {
      label: language.t("dialog.subscriptions.alibaba.pace.inQuota"),
      tone: (budget()?.cushionPercent ?? 0) < 0 ? ("warning" as const) : ("success" as const),
    }
  }

  return (
    <div class="flex flex-col gap-3 rounded-lg border border-border-base bg-surface-base p-4">
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-2 text-12-medium text-text-base">
          <ProviderIcon id="alibaba" class="!size-5 shrink-0 text-v2-icon-icon-base" aria-hidden="true" />
          <span dir="auto">{language.t("dialog.subscriptions.alibaba.heading")}</span>
          <Show when={budget()}>{(b) => <Pill tone={healthBadge(b().health).tone} label={healthBadge(b().health).label} />}</Show>
        </div>
        <Show when={props.plan?.ok && (props.plan?.site || props.plan?.region)}>
          <span class="text-12-regular text-text-muted" dir="auto">
            {[props.plan?.site, props.plan?.region].filter(Boolean).join(" · ")}
          </span>
        </Show>
      </div>

      <Show when={props.error}>{(error) => <SectionError message={error()} />}</Show>

      <Show when={!props.error && props.plan}>
        {(plan) => (
          <Show
            when={plan().ok}
            fallback={
              <div class="flex flex-col gap-1 text-12-regular">
                <span class="text-v2-state-fg-warning">{language.t("dialog.subscriptions.alibaba.notConnected")}</span>
                <span class="text-text-muted">{language.t("dialog.subscriptions.alibaba.connectHint")}</span>
                <Show when={plan().error && !plan().needsAuth}>
                  <span class="text-v2-state-fg-danger" dir="auto">
                    {plan().error}
                  </span>
                </Show>
                <Button variant="outline" size="small" class="self-start mt-1" onClick={props.onConnect}>
                  {language.t("dialog.subscriptions.alibaba.signInAction")}
                </Button>
              </div>
            }
          >
            <div class="flex flex-col gap-2">
              <div class="h-2.5 w-full overflow-hidden rounded-full bg-surface-raised-base">
                <div
                  class={`h-full rounded-full ${budget() ? fillClass[healthBadge(budget()!.health).tone] : fillClass.success}`}
                  style={{ width: `${Math.min(100, Math.max(0, plan().usedPercent))}%` }}
                />
              </div>
              <div class="flex items-center justify-between text-12-regular tabular-nums">
                <span class="text-text-base">
                  {language.t("dialog.subscriptions.alibaba.monthlyUsed", { used: formatQuotaPercent(plan().usedPercent) })}
                </span>
                <span class="text-text-muted">
                  {language.t("dialog.subscriptions.alibaba.monthlyLeft", {
                    left: formatQuotaPercent(plan().remainingPercent),
                  })}
                </span>
              </div>
            </div>
            <Show when={budget()}>
              {(b) => {
                const pace = () => paceBadge(b().dailyPace)

                return (
                  <div class="flex flex-col gap-1 text-12-regular text-text-muted">
                    <div class="flex items-center gap-2">
                      <span class="text-text-base">{language.t("dialog.subscriptions.alibaba.dailyAllowance")}</span>
                      <Pill tone={pace().tone} label={pace().label} />
                    </div>
                    <div class="tabular-nums text-text-base">
                      {language.t("dialog.subscriptions.alibaba.availableTodayWeek", {
                        today: formatQuotaPercent(b().dailyAvailablePercent),
                        week: formatQuotaPercent(b().weeklyAvailablePercent),
                      })}
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-x-3 tabular-nums">
                      <span>
                        {language.t("dialog.subscriptions.alibaba.dailySummary", {
                          base: formatQuotaPercent(b().baseDailyPercent),
                          adjusted: formatQuotaPercent(b().adjustedDailyPercent),
                        })}
                      </span>
                      <span>
                        {b().cushionPercent >= 0
                          ? language.t("dialog.subscriptions.alibaba.cushionPositive", {
                              value: formatQuotaPercent(b().cushionPercent),
                            })
                          : language.t("dialog.subscriptions.alibaba.cushionNegative", {
                              value: formatQuotaPercent(Math.abs(b().cushionPercent)),
                            })}
                      </span>
                    </div>
                    <span class="tabular-nums">
                      {language.t("dialog.subscriptions.alibaba.resetsIn", {
                        countdown: b().cycle.countdownLabel,
                        elapsed: b().cycle.elapsedDays,
                        cycle: b().cycle.cycleDays,
                        remaining: b().cycle.remainingDays,
                      })}
                    </span>
                  </div>
                )
              }}
            </Show>
          </Show>
        )}
      </Show>
    </div>
  )
}

function CopilotSection(props: { result?: CopilotUsage.Result; error?: string; now: number }) {
  const language = useLanguage()
  const healthBadge = useHealthBadge()

  const budget = createMemo(() => (props.result ? CopilotUsage.computeBudget(props.result, props.now) : undefined))

  return (
    <div class="flex flex-col gap-3 rounded-lg border border-border-base bg-surface-base p-4">
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-2 text-12-medium text-text-base">
          <ProviderIcon id="github-copilot" class="!size-5 shrink-0 text-v2-icon-icon-base" aria-hidden="true" />
          <span dir="auto">{language.t("dialog.subscriptions.copilot.heading")}</span>
          <Show when={budget()}>{(b) => <Pill tone={healthBadge(b().health).tone} label={healthBadge(b().health).label} />}</Show>
        </div>
        <Show when={props.result?.ok && (props.result?.plan || props.result?.login)}>
          <span class="text-12-regular text-text-muted" dir="auto">
            {[props.result?.plan, props.result?.login].filter(Boolean).join(" · ")}
          </span>
        </Show>
      </div>

      <Show when={props.error}>{(error) => <SectionError message={error()} />}</Show>

      <Show when={!props.error && props.result}>
        {(result) => (
          <Show
            when={result().ok}
            fallback={
              <div class="flex flex-col gap-1 text-12-regular">
                <Show
                  when={result().needsAuth}
                  fallback={
                    <span class="text-v2-state-fg-danger" dir="auto">
                      {result().error ?? language.t("dialog.subscriptions.copilot.failed")}
                    </span>
                  }
                >
                  <span class="text-v2-state-fg-warning">{language.t("dialog.subscriptions.copilot.notConnected")}</span>
                  <span class="text-text-muted" dir="auto">
                    {result().hint ?? COPILOT_USAGE_AUTH_HINT}
                  </span>
                </Show>
              </div>
            }
          >
            <Show
              when={result().quota}
              fallback={<span class="text-12-regular text-text-muted">{language.t("dialog.subscriptions.copilot.noQuota")}</span>}
            >
              {(quota) => (
                <Show
                  when={!quota().unlimited}
                  fallback={
                    <span class="text-12-regular text-v2-state-fg-success">
                      {language.t("dialog.subscriptions.copilot.unlimited", {
                        billing: CopilotUsage.billingLabel(result()),
                      })}
                    </span>
                  }
                >
                  <div class="flex flex-col gap-2">
                    <div class="h-2.5 w-full overflow-hidden rounded-full bg-surface-raised-base">
                      <div
                        class={`h-full rounded-full ${budget() ? fillClass[healthBadge(budget()!.health).tone] : fillClass.success}`}
                        style={{ width: `${Math.min(100, Math.max(0, quota().percentUsed))}%` }}
                      />
                    </div>
                    <div class="flex items-center justify-between text-12-regular tabular-nums">
                      <span class="text-text-base">
                        {language.t("dialog.subscriptions.alibaba.monthlyUsed", {
                          used: formatQuotaPercent(quota().percentUsed),
                        })}
                      </span>
                      <span class="text-text-muted">
                        {language.t("dialog.subscriptions.alibaba.monthlyLeft", {
                          left: formatQuotaPercent(quota().percentRemaining),
                        })}
                      </span>
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center justify-between gap-x-3 text-12-regular tabular-nums text-text-base">
                    <span>
                      {CopilotUsage.formatCreditsSummary(result())} ({CopilotUsage.billingLabel(result())})
                    </span>
                    <Show when={quota().overage > 0}>
                      <span class="text-v2-state-fg-warning">
                        {language.t("dialog.subscriptions.copilot.overage", {
                          amount: CopilotUsage.formatAmount(quota().overage),
                        })}
                      </span>
                    </Show>
                  </div>
                  <Show when={budget()}>
                    {(b) => (
                      <div class="flex flex-col gap-1 text-12-regular text-text-muted">
                        <div class="tabular-nums text-text-base">
                          {language.t("dialog.subscriptions.alibaba.availableTodayWeek", {
                            today: formatQuotaPercent(b().dailyAvailablePercent),
                            week: formatQuotaPercent(b().weeklyAvailablePercent),
                          })}
                        </div>
                        <span class="tabular-nums">
                          {language.t("dialog.subscriptions.alibaba.resetsIn", {
                            countdown: b().cycle.countdownLabel,
                            elapsed: b().cycle.elapsedDays,
                            cycle: b().cycle.cycleDays,
                            remaining: b().cycle.remainingDays,
                          })}
                        </span>
                      </div>
                    )}
                  </Show>
                </Show>
              )}
            </Show>
          </Show>
        )}
      </Show>
    </div>
  )
}

function AgyGroupRow(props: { group: AgyUsage.Group; now: number }) {
  const language = useLanguage()
  const healthBadge = useHealthBadge()
  const summary = () => summarizeGroup(props.group, props.now)

  const paceBadge = (pace: AgyQuotaPace) => {
    if (pace === "over-pace" || pace === "exhausted")
      return { tone: "danger" as const, label: language.t("dialog.subscriptions.agy.pace.over") }

    if (pace === "under-pace")
      return { tone: "warning" as const, label: language.t("dialog.subscriptions.agy.pace.under") }

    if (pace === "on-pace") return { tone: "success" as const, label: language.t("dialog.subscriptions.agy.pace.on") }

    if (pace === "fresh") return { tone: "neutral" as const, label: language.t("dialog.subscriptions.agy.pace.fresh") }

    return { tone: "neutral" as const, label: language.t("dialog.subscriptions.agy.pace.unknown") }
  }

  // Anti-waste guidance, same wording logic as the TUI dialog.
  const guidance = (pacing: BucketPacing) => {
    if (pacing.pace === "under-pace")
      return {
        tone: "warning" as const,
        text: language.t("dialog.subscriptions.agy.guidance.underPace", {
          waste: Math.round(pacing.projectedWastePercent),
          required: Math.round(pacing.requiredDailyPercent),
          observed: Math.round(pacing.observedDailyPercent),
        }),
      }

    if (pacing.pace === "over-pace" || pacing.pace === "exhausted")
      return {
        tone: "danger" as const,
        text:
          pacing.daysUntilExhaustion !== undefined
            ? language.t("dialog.subscriptions.agy.guidance.overDays", { days: pacing.daysUntilExhaustion.toFixed(1) })
            : language.t("dialog.subscriptions.agy.guidance.overNone"),
      }

    if (pacing.pace === "on-pace")
      return { tone: "success" as const, text: language.t("dialog.subscriptions.agy.guidance.onPace") }

    if (pacing.pace === "fresh")
      return { tone: "neutral" as const, text: language.t("dialog.subscriptions.agy.guidance.fresh") }

    return { tone: "neutral" as const, text: language.t("dialog.subscriptions.agy.guidance.unknown") }
  }

  const weekly = summary().weekly

  return (
    <div class="flex flex-col gap-1 rounded-lg border border-border-base bg-surface-base p-3.5 text-12-regular">
      <div class="flex items-center gap-2">
        <span class="text-12-medium text-text-base" dir="auto">
          {props.group.name}
        </span>
        <Show when={weekly}>{(w) => <Pill tone={healthBadge(w().pacing.health).tone} label={healthBadge(w().pacing.health).label} />}</Show>
      </div>
      <Show
        when={weekly}
        fallback={<span class="text-text-muted">{language.t("dialog.subscriptions.agy.noWeekly")}</span>}
      >
        {(w) => {
          const pace = () => paceBadge(w().pacing.pace)
          const guide = () => guidance(w().pacing)

          return (
            <>
              <span class="text-text-base tabular-nums">
                {language.t("dialog.subscriptions.agy.weeklyLine", {
                  remaining: Math.round(w().pacing.remainingPercent),
                  daily: Math.round(w().pacing.availableDailyPercent),
                  used: Math.round(w().pacing.usedPercent),
                  resets: w().pacing.resetsInLabel || "—",
                })}
              </span>
              <div class="flex flex-wrap items-center gap-2">
                <Pill tone={pace().tone} label={pace().label} />
                <span class={toneTextClass[guide().tone]}>
                  {guide().text}
                </span>
              </div>
            </>
          )
        }}
      </Show>
      <Show when={summary().fiveHour}>
        {(f) => (
          <span class="text-text-muted tabular-nums">
            {f().pacing.resetsInLabel
              ? language.t("dialog.subscriptions.agy.fiveHourLine", {
                  remaining: Math.round(f().pacing.remainingPercent),
                  resets: f().pacing.resetsInLabel,
                })
              : language.t("dialog.subscriptions.agy.fiveHourOnly", {
                  remaining: Math.round(f().pacing.remainingPercent),
                })}
          </span>
        )}
      </Show>
    </div>
  )
}

function AgySection(props: { result?: AgyUsage.Result; error?: string; now: number }) {
  const language = useLanguage()

  return (
    <div class="flex flex-col gap-3 rounded-lg border border-border-base bg-surface-base p-4">
      <div class="text-12-medium text-text-base">{language.t("dialog.subscriptions.agy.heading")}</div>

      <Show when={props.error}>{(error) => <SectionError message={error()} />}</Show>

      <Show when={!props.error && props.result}>
        {(result) => (
          <Show
            when={result().ok}
            fallback={
              <div class="flex flex-col gap-1 text-12-regular">
                <Show
                  when={result().needsAuth}
                  fallback={
                    <span class="text-v2-state-fg-danger" dir="auto">
                      {result().error ?? language.t("dialog.subscriptions.agy.failed")}
                    </span>
                  }
                >
                  <span class="text-v2-state-fg-warning">{language.t("dialog.subscriptions.agy.needsAuth")}</span>
                  <span class="text-text-muted" dir="auto">
                    {result().hint ?? AGY_USAGE_AUTH_HINT}
                  </span>
                </Show>
              </div>
            }
          >
            <Show
              when={result().groups.length > 0}
              fallback={<span class="text-12-regular text-text-muted">{language.t("dialog.subscriptions.agy.noGroups")}</span>}
            >
              <For each={result().groups}>{(group) => <AgyGroupRow group={group} now={props.now} />}</For>
            </Show>
          </Show>
        )}
      </Show>
    </div>
  )
}

export function DialogSubscriptions(props: { directory?: string; sessionID?: string }) {
  const sdk = useServerSDK()
  const dialog = useDialog()
  const language = useLanguage()

  const openAlibabaLogin = async () => {
    const { DialogAlibabaUsage } = await import("@/providers/alibaba/usage-dialog")
    void dialog.show(() => <DialogAlibabaUsage directory={props.directory} sessionID={props.sessionID} />)
  }

  const [loading, setLoading] = createSignal(true)
  const [alibaba, setAlibaba] = createSignal<AlibabaUsage.TokenPlan>()
  const [agy, setAgy] = createSignal<AgyUsage.Result>()
  const [copilot, setCopilot] = createSignal<CopilotUsage.Result>()
  const [alibabaError, setAlibabaError] = createSignal<string>()
  const [agyError, setAgyError] = createSignal<string>()
  const [copilotError, setCopilotError] = createSignal<string>()
  const [now, setNow] = createSignal(Date.now())

  const callOpts = () => (props.directory ? { location: { directory: props.directory } } : undefined)

  // Wire rejections may be plain objects carrying a message field; probe the unknown once here.
  const message = (cause: unknown) => {
    if (cause instanceof Error) return cause.message

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- narrowing an unknown RPC rejection payload at the boundary
    if (typeof cause === "object" && cause !== null && "message" in cause) return String(cause.message)

    return String(cause)
  }

  const load = async (refresh: boolean) => {
    setLoading(true)

    const [ali, agyResult, copilotResult] = await Promise.allSettled([
      sdk.api.rpc(AlibabaUsageRpc).tokenPlan({ refresh }, callOpts()),
      sdk.api.rpc(AgyUsageRpc).usage({ refresh }, callOpts()),
      sdk.api.rpc(CopilotUsageRpc).usage({ refresh }, callOpts()),
    ])

    if (ali.status === "fulfilled") {
      setAlibaba(ali.value)
      setAlibabaError(undefined)
    } else {
      setAlibaba(undefined)
      setAlibabaError(message(ali.reason))
    }

    if (agyResult.status === "fulfilled") {
      setAgy(agyResult.value)
      setAgyError(undefined)
    } else {
      setAgy(undefined)
      setAgyError(message(agyResult.reason))
    }

    if (copilotResult.status === "fulfilled") {
      setCopilot(copilotResult.value)
      setCopilotError(undefined)
    } else {
      setCopilot(undefined)
      setCopilotError(message(copilotResult.reason))
    }

    // One shared clock per fetch, so every countdown and pacing verdict agrees.
    setNow(Date.now())
    setLoading(false)
  }

  onMount(() => {
    void load(false)
  })

  return (
    <Dialog size="large" fit>
      <div class="flex flex-col gap-4 px-6 pb-6 pt-6 text-13-regular text-text-base">
        <div class="flex items-center justify-between gap-3">
          <DialogTitle>{language.t("dialog.subscriptions.title")}</DialogTitle>
          <Button variant="outline" size="small" disabled={loading()} onClick={() => void load(true)}>
            {language.t("dialog.subscriptions.refresh")}
          </Button>
        </div>

        <Show when={loading()}>
          <div class="flex items-center justify-center gap-2 py-6 text-12-regular text-text-muted">
            <Loader class="size-4" />
            <span>{language.t("dialog.subscriptions.loading")}</span>
          </div>
        </Show>

        <Show when={!loading()}>
          <div class="flex flex-col gap-4">
            <AlibabaSection
              plan={alibaba()}
              error={alibabaError()}
              now={now()}
              onConnect={() => void openAlibabaLogin()}
            />
            <CopilotSection result={copilot()} error={copilotError()} now={now()} />
            <AgySection result={agy()} error={agyError()} now={now()} />
          </div>
        </Show>

        <div class="flex items-center justify-end pt-1">
          <Button variant="contrast" size="small" onClick={() => dialog.close()}>
            {language.t("common.close")}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
