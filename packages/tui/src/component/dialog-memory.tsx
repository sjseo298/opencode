import { createMemo, createResource, createSignal, Show } from "solid-js"
import { useKeyboard } from "@opentui/solid"
import { HomeMemoryRpc } from "@opencode/schema/home-memory"
import { useClient } from "../context/client"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { DialogConfig } from "./dialog-config"

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function DialogMemoryFileViewer(props: { path: string; content: string; onBack: () => void }) {
  const theme = useTheme()

  useKeyboard((evt) => {
    if (evt.name === "escape" || evt.name === "backspace") {
      evt.preventDefault()
      props.onBack()
    }
  })

  return (
    <box flexDirection="column" gap={1} paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.base}>{props.path}</text>
        <text fg={theme.text.muted}>esc back</text>
      </box>
      <scrollbox maxHeight={26}>
        <text fg={theme.text.base}>{props.content || "(empty file)"}</text>
      </scrollbox>
    </box>
  )
}

export function DialogMemory() {
  const client = useClient()
  const location = useLocation()
  const route = useRoute()
  const dialog = useDialog()
  const toast = useToast()
  const [busy, setBusy] = createSignal(false)

  const [status, { refetch }] = createResource(async () => {
    try {
      return await client.api.rpc(HomeMemoryRpc).status({}, { location: location.ref })
    } catch {
      return undefined
    }
  })

  const runNow = () => {
    if (busy()) return
    setBusy(true)
    void client.api
      .rpc(HomeMemoryRpc)
      .runNow({}, { location: location.ref })
      .then((res) => {
        void refetch()
        if (res.started && res.sessionID) {
          dialog.clear()
          route.navigate({ type: "session", sessionID: res.sessionID })
          return
        }
        const msg =
          res.reason === "disabled"
            ? "Enable 'Daily memory maintenance' in Settings first."
            : res.reason === "already_ran_today"
              ? "Daily memory maintenance already ran today."
              : res.reason === "no_recent_conversations"
                ? "No recent conversations to review yet."
                : "Could not start memory review."
        toast.show({ message: msg, variant: "info", duration: 4000 })
      })
      .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
      .finally(() => setBusy(false))
  }

  const clearFiles = () => {
    if (busy()) return
    setBusy(true)
    void client.api
      .rpc(HomeMemoryRpc)
      .clear({}, { location: location.ref })
      .then((res) => {
        void refetch()
        toast.show({
          message: `Deleted ${res.deleted} memory file${res.deleted === 1 ? "" : "s"}.`,
          variant: "success",
          duration: 4000,
        })
      })
      .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
      .finally(() => setBusy(false))
  }

  const openFile = (relPath: string) => {
    void client.api
      .rpc(HomeMemoryRpc)
      .read({ path: relPath }, { location: location.ref })
      .then((res) => {
        dialog.replace(() => (
          <DialogMemoryFileViewer
            path={res.path}
            content={res.content}
            onBack={() => dialog.replace(() => <DialogMemory />)}
          />
        ))
      })
      .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
  }

  const options = createMemo(() => {
    const current = status()
    if (!current) {
      return [
        {
          value: "loading",
          title: "Loading memory status...",
          category: "Memory",
          disabled: true,
        },
      ]
    }

    const runDescription = !current.enabled
      ? "Disabled — enable in Settings → Memory"
      : !current.canRunManuallyToday
        ? "Already ran today (limited to once per day)"
        : current.recentConversations === 0
          ? "No new conversations since the last review"
          : `Analyze ${current.recentConversations} recent chat${current.recentConversations === 1 ? "" : "s"} interactively (idle window: ${current.idleMinutes} min)`

    const actions = [
      {
        value: "action:run",
        title: "Run interactive memory review now",
        description: runDescription,
        category: "Actions",
        footer:
          current.enabled && current.canRunManuallyToday && current.recentConversations > 0
            ? `${current.recentConversations} chat${current.recentConversations === 1 ? "" : "s"}`
            : "unavailable",
        onSelect: runNow,
      },
      ...(current.lastSessionID
        ? [
            {
              value: "action:last",
              title: "Open last memory review session",
              description: current.lastRunAt ? `Last run: ${new Date(current.lastRunAt).toLocaleString()}` : undefined,
              category: "Actions",
              onSelect: () => {
                const sessionID = current.lastSessionID
                if (!sessionID) return
                dialog.clear()
                route.navigate({ type: "session", sessionID })
              },
            },
          ]
        : []),
      {
        value: "action:settings",
        title: "Memory settings",
        description: `Toggle daily sensing (${current.enabled ? "on" : "off"}) and idle window (${current.idleMinutes} min)`,
        category: "Actions",
        onSelect: () => dialog.replace(() => <DialogConfig current="experimental.home_memory" />),
      },
      ...(current.files.length > 0
        ? [
            {
              value: "action:clear",
              title: "Clear all collected memory files",
              description: `Delete ${current.files.length} file${current.files.length === 1 ? "" : "s"} (${formatBytes(current.totalBytes)}) in ${current.directory}`,
              category: "Actions",
              onSelect: clearFiles,
            },
          ]
        : []),
    ]

    const files =
      current.files.length > 0
        ? current.files.map((file) => ({
            value: `file:${file.path}`,
            title: file.path,
            category: "Workspace files",
            footer: formatBytes(file.size),
            onSelect: () => openFile(file.path),
          }))
        : [
            {
              value: "file:empty",
              title: "No files collected yet",
              description: current.directory,
              category: "Workspace files",
              disabled: true,
            },
          ]

    return [...actions, ...files]
  })

  return (
    <Show when={true}>
      <DialogSelect
        title="Memory"
        searchInTitle
        titlePlaceholder="Filter memory actions or files"
        options={options()}
      />
    </Show>
  )
}
