import type { PersistentPtyInfo } from "@opencode/client"
import type { PrimaryObjectiveView } from "@opencode/schema/objectives"
import { TextAttributes } from "@opentui/core"
import { createMemo, For, Show } from "solid-js"
import { useTheme } from "../context/theme"

const MAX_TERMINAL_LABEL_LENGTH = 16

export function formatTerminalTabLabel(terminal: PersistentPtyInfo, index: number, total: number): string {
  const raw = terminal.userTitle?.trim() || terminal.foregroundProcess?.trim() || terminal.title?.trim()
  const label = !raw || raw === "Terminal" ? (total > 1 ? `Term ${index + 1}` : "Terminal") : raw
  if (label.length <= MAX_TERMINAL_LABEL_LENGTH) return label
  return `${label.slice(0, MAX_TERMINAL_LABEL_LENGTH - 1)}…`
}

export function RightPaneTabs(props: {
  activeTab: "sidebar" | "terminal"
  activeTerminalID?: string
  showSidebarTab: boolean
  objectives?: PrimaryObjectiveView
  terminals: readonly PersistentPtyInfo[]
  onSelectSidebar: () => void
  onSelectTerminal: (ptyID: string) => void
  onNewTerminal: () => void
}) {
  const theme = useTheme()

  const objectivesSummary = createMemo(() => {
    const po = props.objectives
    if (!po) return undefined
    const total = po.secondaries.length
    const resolved = po.secondaries.filter((s) => s.status === "resolved").length
    const blocked = po.secondaries.some((s) => s.status === "blocked")
    const exploring = po.secondaries.some((s) => s.status === "exploring")
    return { status: po.status, total, resolved, blocked, exploring }
  })

  const objectivesBadge = createMemo(() => {
    const summary = objectivesSummary()
    if (!summary) return undefined
    if (summary.blocked) return { symbol: "!", color: theme.text.feedback.error.base }
    if (summary.status === "resolved") return { symbol: "✓", color: theme.text.feedback.success.base }
    if (summary.exploring) return { symbol: "•", color: theme.text.feedback.warning.base }
    return undefined
  })

  return (
    <box
      id="right-pane-tabs"
      height={1}
      flexShrink={0}
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      backgroundColor={theme.background.base}
      overflow="hidden"
    >
      <box flexDirection="row" flexGrow={1} minWidth={0} overflow="hidden">
        <Show when={props.showSidebarTab}>
          <box
            id="right-pane-tab-sidebar"
            flexShrink={0}
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={props.activeTab === "sidebar" ? theme.background.raised.base : undefined}
            onMouseUp={props.onSelectSidebar}
          >
            <text
              fg={props.activeTab === "sidebar" ? theme.text.base : theme.text.muted}
              attributes={props.activeTab === "sidebar" ? TextAttributes.BOLD : undefined}
              wrapMode="none"
            >
              <Show when={objectivesBadge()}>
                {(badge) => <span style={{ fg: badge().color }}>{badge().symbol} </span>}
              </Show>
              <Show when={objectivesSummary()} fallback="Sidebar">
                {(summary) => (summary().total > 0 ? `Objectives (${summary().resolved}/${summary().total})` : "Objectives")}
              </Show>
            </text>
          </box>
        </Show>

        <For each={props.terminals}>
          {(terminal, index) => {
            const active = () => props.activeTab === "terminal" && props.activeTerminalID === terminal.id
            return (
              <box
                id={`right-pane-tab-terminal-${terminal.id}`}
                flexShrink={0}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active() ? theme.background.raised.base : undefined}
                onMouseUp={() => props.onSelectTerminal(terminal.id)}
              >
                <text
                  fg={active() ? theme.text.base : theme.text.muted}
                  attributes={active() ? TextAttributes.BOLD : undefined}
                  wrapMode="none"
                >
                  {formatTerminalTabLabel(terminal, index(), props.terminals.length)}
                </text>
              </box>
            )
          }}
        </For>
      </box>

      <box
        id="right-pane-tab-new-terminal"
        flexShrink={0}
        paddingLeft={1}
        paddingRight={1}
        onMouseUp={props.onNewTerminal}
      >
        <text fg={theme.text.muted} wrapMode="none">
          +
        </text>
      </box>
    </box>
  )
}
