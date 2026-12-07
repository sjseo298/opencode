import { Title } from "@solidjs/meta"
import { useNavigate } from "@solidjs/router"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { ScrollView } from "@opencode/ui/scroll-view"
import { showToast } from "@opencode/ui/toast"
import { HomeMemoryRpc, type HomeMemoryStatus } from "@opencode/schema/home-memory"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useSettingsSurface } from "@/settings/surface"
import { sessionHref } from "@/shell/routes/session"

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`

  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatDateTime(ms: number | undefined, locale: string) {
  if (!ms) return undefined

  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms))
}

function runFailureMessage(reason: string | undefined, language: ReturnType<typeof useLanguage>) {
  switch (reason) {
    case "disabled":
      return language.t("settings.homeMemory.row.run.disabled")
    case "already_ran_today":
      return language.t("settings.homeMemory.row.run.alreadyRanToday")
    case "no_recent_conversations":
      return language.t("settings.homeMemory.row.run.noRecentChats")
    default:
      return language.t("common.requestFailed")
  }
}

export function MemoryScreen() {
  const global = useGlobal()
  const servers = useServers()
  const language = useLanguage()
  const navigate = useNavigate()
  const settings = useSettingsSurface()

  const serverConn = createMemo(() => servers.visible.find(servers.current) ?? servers.visible[0])

  const serverKey = createMemo(() => {
    const conn = serverConn()

    return conn ? ServerConnection.key(conn) : undefined
  })

  const serverCtx = createMemo(() => {
    const key = serverKey()

    return key ? global.serverCtx(key) : undefined
  })

  const [status, setStatus] = createSignal<HomeMemoryStatus | undefined>(undefined)
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [selectedPath, setSelectedPath] = createSignal<string | undefined>(undefined)
  const [fileContent, setFileContent] = createSignal("")
  const [loadingFile, setLoadingFile] = createSignal(false)

  const refresh = async () => {
    const ctx = serverCtx()

    if (!ctx) return

    const next = await ctx.sdk.api
      .rpc(HomeMemoryRpc)
      .status({})
      .catch(() => undefined)

    setStatus(next)
    setLoading(false)

    const current = selectedPath()

    if (next && current && !next.files.some((file) => file.path === current)) {
      setSelectedPath(undefined)
      setFileContent("")
    }

    if (next && !selectedPath() && next.files.length > 0) {
      void selectFile(next.files[0].path)
    }
  }

  const selectFile = async (relPath: string) => {
    const ctx = serverCtx()

    if (!ctx) return

    setSelectedPath(relPath)
    setLoadingFile(true)

    const res = await ctx.sdk.api
      .rpc(HomeMemoryRpc)
      .read({ path: relPath })
      .catch(() => ({ path: relPath, content: "" }))

    if (selectedPath() === relPath) {
      setFileContent(res.content)
      setLoadingFile(false)
    }
  }

  createEffect(() => {
    const ctx = serverCtx()

    if (!ctx || ctx.sdk.connection.status() !== "connected") return

    void refresh()
    const timer = setInterval(() => void refresh(), 30_000)

    onCleanup(() => clearInterval(timer))
  })

  const runNow = async () => {
    const ctx = serverCtx()
    const key = serverKey()

    if (!ctx || !key || busy()) return

    setBusy(true)

    try {
      const res = await ctx.sdk.api.rpc(HomeMemoryRpc).runNow({})
      await refresh()

      if (res.started && res.sessionID) {
        navigate(sessionHref(key, res.sessionID))

        return
      }

      const description = runFailureMessage(res.reason, language)

      showToast({
        variant: "default",
        title: language.t("memory.title"),
        description,
      })
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : language.t("common.requestFailed"),
      })
    } finally {
      setBusy(false)
    }
  }

  const openLastSession = () => {
    const key = serverKey()
    const sessionID = status()?.lastSessionID

    if (!key || !sessionID) return

    navigate(sessionHref(key, sessionID))
  }

  const clearFiles = async () => {
    const ctx = serverCtx()

    if (!ctx || busy()) return

    setBusy(true)

    try {
      const res = await ctx.sdk.api.rpc(HomeMemoryRpc).clear({})
      setSelectedPath(undefined)
      setFileContent("")
      await refresh()
      showToast({
        variant: "success",
        title: language.t("memory.title"),
        description: language.t("memory.cleared", { count: res.deleted }),
      })
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : language.t("common.requestFailed"),
      })
    } finally {
      setBusy(false)
    }
  }

  const canRunNow = () => {
    const current = status()

    if (!current || busy()) return false

    return current.enabled && current.canRunManuallyToday && current.recentConversations > 0
  }

  const statusLine = () => {
    const current = status()

    if (!current) return language.t("settings.homeMemory.row.files.loading")

    if (!current.enabled) return language.t("settings.homeMemory.row.run.disabled")

    if (!current.canRunManuallyToday) return language.t("settings.homeMemory.row.run.alreadyRanToday")

    if (current.recentConversations === 0) return language.t("settings.homeMemory.row.run.noRecentChats")

    if (current.idleRemainingMs > 0) {
      const mins = Math.ceil(current.idleRemainingMs / 60_000)

      return language.t("memory.status.waitingIdle", {
        count: current.recentConversations,
        remaining: mins,
        window: current.idleMinutes,
      })
    }

    return language.t("memory.status.ready", {
      count: current.recentConversations,
      window: current.idleMinutes,
    })
  }

  return (
    <div
      data-slot="memory-panel"
      class="mx-[var(--shell-inline-inset,8px)] mb-[var(--shell-bottom-inset,8px)] mt-[var(--shell-top-inset,8px)] flex min-h-0 flex-1 flex-col self-stretch overflow-hidden rounded-[10px] bg-v2-background-bg-base shadow-[var(--v2-elevation-raised)]"
    >
      <Title>{`${language.t("memory.title")} · OpenCode`}</Title>
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-v2-border-border-muted px-6 py-4">
        <div class="flex min-w-0 flex-col gap-1">
          <div class="flex items-center gap-2">
            <Icon name="brain" size="normal" class="text-v2-icon-icon-muted" />
            <h1 class="text-[16px] font-medium text-v2-text-text-base">{language.t("memory.title")}</h1>
          </div>
          <p class="text-[12px] text-v2-text-text-muted">{statusLine()}</p>
          <Show when={status()?.lastRunAt}>
            {(lastRun) => (
              <p class="text-[11px] text-v2-text-text-faint">
                {language.t("memory.lastRun", {
                  date: formatDateTime(lastRun(), language.intl()) ?? "",
                })}
              </p>
            )}
          </Show>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <Button
            size="small"
            variant="contrast"
            disabled={!canRunNow()}
            onClick={() => void runNow()}
            data-action="memory-run-now"
          >
            {language.t("settings.homeMemory.row.run.button")}
          </Button>
          <Show when={status()?.lastSessionID}>
            <Button size="small" variant="outline" onClick={openLastSession} data-action="memory-open-last-session">
              {language.t("memory.openLastSession")}
            </Button>
          </Show>
          <Button
            size="small"
            variant="outline"
            disabled={(status()?.files.length ?? 0) === 0 || busy()}
            onClick={() => void clearFiles()}
            data-action="memory-clear-files"
          >
            {language.t("settings.homeMemory.row.files.clear")}
          </Button>
          <Button size="small" variant="ghost" onClick={() => settings.open()} data-action="memory-open-settings">
            {language.t("sidebar.settings")}
          </Button>
        </div>
      </div>

      <div class="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[280px_minmax(0,1fr)]">
        <div class="flex min-h-0 flex-col border-b border-v2-border-border-muted md:border-b-0 md:border-e">
          <div class="flex items-center justify-between px-4 py-2.5 text-[11px] font-medium uppercase tracking-wide text-v2-text-text-faint">
            <span>{language.t("memory.filesHeader")}</span>
            <Show when={status()}>
              {(current) => (
                <span>
                  {current().files.length} · {formatBytes(current().totalBytes)}
                </span>
              )}
            </Show>
          </div>
          <ScrollView class="min-h-0 flex-1">
            <Show
              when={!loading()}
              fallback={
                <div class="px-4 py-6 text-[12px] text-v2-text-text-muted">
                  {language.t("settings.homeMemory.row.files.loading")}
                </div>
              }
            >
              <Show
                when={(status()?.files.length ?? 0) > 0}
                fallback={
                  <div class="px-4 py-6 text-[12px] text-v2-text-text-muted">
                    {language.t("settings.homeMemory.row.files.empty")}
                  </div>
                }
              >
                <div class="flex flex-col gap-0.5 px-2 pb-4">
                  <For each={status()?.files ?? []}>
                    {(file) => (
                      <button
                        type="button"
                        onClick={() => void selectFile(file.path)}
                        class="flex w-full items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 text-start text-[12px] transition-colors"
                        classList={{
                          "bg-v2-background-bg-layer-02 text-v2-text-text-base font-medium":
                            selectedPath() === file.path,
                          "text-v2-text-text-muted hover:bg-v2-background-bg-layer-01 hover:text-v2-text-text-base":
                            selectedPath() !== file.path,
                        }}
                      >
                        <span class="truncate">{file.path}</span>
                        <span class="shrink-0 text-[11px] text-v2-text-text-faint">{formatBytes(file.size)}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </ScrollView>
        </div>

        <div class="flex min-h-0 flex-col">
          <Show
            when={selectedPath()}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-[13px] text-v2-text-text-muted">
                <Icon name="brain" size="large" class="text-v2-icon-icon-muted opacity-50" />
                <p>{language.t("memory.selectFileHint")}</p>
                <Show when={status()?.directory}>
                  {(dir) => <code class="text-[11px] text-v2-text-text-faint">{dir()}</code>}
                </Show>
              </div>
            }
          >
            {(currentPath) => (
              <>
                <div class="flex items-center justify-between border-b border-v2-border-border-muted px-5 py-2.5">
                  <span class="truncate font-mono text-[12px] text-v2-text-text-base">{currentPath()}</span>
                  <Show when={status()?.directory}>
                    {(dir) => <span class="truncate text-[11px] text-v2-text-text-faint">{dir()}</span>}
                  </Show>
                </div>
                <ScrollView class="min-h-0 flex-1">
                  <Show
                    when={!loadingFile()}
                    fallback={<div class="p-5 text-[12px] text-v2-text-text-muted">{language.t("memory.loading")}</div>}
                  >
                    <pre class="p-5 font-mono text-[12px] leading-relaxed text-v2-text-text-base whitespace-pre-wrap">
                      {fileContent() || "(empty file)"}
                    </pre>
                  </Show>
                </ScrollView>
              </>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}
