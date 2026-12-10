import { createMemo, lazy, onCleanup, Show, Suspense } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Tooltip } from "@opencode/ui/tooltip"
import { Command, MenuItem, Slot, usePanel, type MountedSession, type Plugin } from "@opencode/plugin/gui"
import { BuiltinPanel, onIdle, type BuiltinPanelTab } from "@opencode/plugin/gui/builtin"
import type definition from "./index"

// The Web/Desktop counterpart of the TUI sidebar's Subscriptions section
// (packages/tui/src/feature-plugins/sidebar/subscriptions.tsx); the unified /subscriptions slash command lives
// with the app's dialog, so this panel registers its own palette toggle command (without slash) plus panel
// menu and header/toolbar triggers so the persistent side panel is directly reachable on Web/Desktop.
const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const key = `${ctx.id}:main`
  const SubscriptionsTab = lazy(() => import("./tab"))
  // Compile the tab while the app idles, so the first open renders at once.
  onCleanup(onIdle(() => void SubscriptionsTab.preload()))

  const open = (session: MountedSession) => {
    ctx.layout.open(key, session, ctx.layout.narrow() ? undefined : { tab: "select" })
  }

  const toggle = (session: MountedSession) => {
    if (!ctx.layout.narrow() && ctx.layout.state(key, session) === "visible") {
      ctx.layout.close(key, session)

      return
    }

    open(session)
  }

  const tab: BuiltinPanelTab = {
    id: "main",
    get title() {
      return ctx.t("tab.title")
    },
    label: () => (
      <div class="flex items-center gap-1.5">
        <Icon name="credit-card" size="small" class="shrink-0 text-v2-icon-icon-muted" />
        <span>{ctx.t("tab.title")}</span>
      </div>
    ),
  }

  ctx.add(
    BuiltinPanel,
    (): BuiltinPanel => ({
      id: "main",
      region: "side",
      mobile: { title: ctx.t("mobile.title"), order: 46, kind: "menu", icon: "credit-card" },
      list: (input) => (input.open.includes("main") ? [tab] : []),
      closed: () => ({ icon: "credit-card" }),
      render: (props) => {
        const panel = usePanel()

        return (
          <Show
            when={panel.placement() !== "mobile"}
            fallback={
              <Suspense>
                <SubscriptionsTab session={props.session} />
              </Suspense>
            }
          >
            <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
              <Suspense>
                <SubscriptionsTab session={props.session} />
              </Suspense>
            </div>
          </Show>
        )
      },
    }),
  )

  ctx.add(
    Command,
    (): Command => ({
      id: "toggle",
      title: ctx.t("command.toggle"),
      description: ctx.t("command.toggle.description"),
      group: ctx.t("command.category.view"),
      enabled: !!ctx.sessions.current(),
      run() {
        const session = ctx.sessions.current()

        if (session) toggle(session)
      },
    }),
  )

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current()

    if (!session || ctx.layout.narrow()) return undefined

    return {
      menu: "session.panel",
      id: "open",
      title: ctx.t("tab.title"),
      opened: ctx.layout.state(key, session) !== "closed",
      icon: "credit-card",
      order: 46,
      run: () => open(session),
    }
  })

  ctx.add(Slot, {
    at: "session.header",
    order: 25,
    render: (input) => {
      const visible = createMemo(() => ctx.layout.state(key, input.session) === "visible")

      return (
        <Tooltip value={ctx.t("command.toggle")} placement="bottom">
          <IconButton
            type="button"
            variant="ghost-muted"
            size="large"
            icon={<Icon name="credit-card" />}
            aria-label={ctx.t("command.toggle")}
            aria-pressed={visible()}
            onClick={() => toggle(input.session)}
          />
        </Tooltip>
      )
    },
  })

  ctx.add(Slot, {
    at: "session.panel.end",
    render: (input) => {
      const visible = createMemo(() => ctx.layout.state(key, input.session) === "visible")

      return (
        <Tooltip value={ctx.t("command.toggle")} placement="bottom">
          <IconButton
            type="button"
            variant="ghost-muted"
            size="large"
            icon={<Icon name="credit-card" />}
            aria-label={ctx.t("command.toggle")}
            aria-pressed={visible()}
            onClick={() => toggle(input.session)}
          />
        </Tooltip>
      )
    },
  })
}

export default setup
