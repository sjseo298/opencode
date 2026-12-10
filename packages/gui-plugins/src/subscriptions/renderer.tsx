import { lazy, onCleanup, Show, Suspense } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import { usePanel, type Plugin } from "@opencode/plugin/gui"
import { BuiltinPanel, onIdle, type BuiltinPanelTab } from "@opencode/plugin/gui/builtin"
import type definition from "./index"

// The Web/Desktop counterpart of the TUI sidebar's Subscriptions section
// (packages/tui/src/feature-plugins/sidebar/subscriptions.tsx); the unified /subscriptions slash command lives
// with the app's dialog, so this panel registers no command of its own.
const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const SubscriptionsTab = lazy(() => import("./tab"))
  // Compile the tab while the app idles, so the first open renders at once.
  onCleanup(onIdle(() => void SubscriptionsTab.preload()))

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
}

export default setup
