import { createResource, createSignal, For, onMount, Show } from "solid-js"
import { useKeyboard } from "@opentui/solid"
import type { ExperimentalPruneOutput } from "@opencode/client"
import { Project } from "@opencode/schema/project"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { projectName } from "../util/project"

const DAY_MS = 24 * 60 * 60 * 1000
const AGE_PRESETS = [7, 14, 30, 60, 90] as const

type PruneScope = {
  olderThanDays: number
  currentProject: boolean
  archivedOnly: boolean
}

/**
 * Multi-step /prune flow: age preset → scope toggles → dry-run preview → confirm → result summary.
 * The preview resource refetches whenever its step opens, so it always reflects current server state.
 */
export function DialogPrune() {
  const dialog = useDialog()
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const route = useRoute()
  const theme = useTheme().surface("dialog")
  const toast = useToast()
  onMount(() => dialog.setSize("large"))
  const [step, setStep] = createSignal<"age" | "scope" | "preview">("age")
  const [scope, setScope] = createSignal<PruneScope>({ olderThanDays: 30, currentProject: true, archivedOnly: false })
  const [deleted, setDeleted] = createSignal<ExperimentalPruneOutput>()
  // Bumped on every delete so the preview resource refetches when returning to the preview step afterwards.
  const [revision, setRevision] = createSignal(0)

  // Mirrors DialogSessionList's scoping: the global project has no stable id to filter on, so it scopes by directory.
  const scopeInput = () => {
    if (!scope().currentProject) return {}
    const ref =
      (route.data.type === "session" ? data.session.get(route.data.sessionID)?.location : undefined) ??
      location.ref ??
      data.location.default()
    const current = data.location.info(ref)
    if (!current) return { directory: ref.directory }
    return current.project.id === Project.ID.global ? { directory: current.directory } : { project: current.project.id }
  }
  // Belt-and-suspenders next to the server-side active-claim exclusion: never offer the visible session for deletion.
  const excludedSessions = () =>
    route.data.type === "session" && data.session.get(route.data.sessionID) ? [route.data.sessionID] : []

  const [preview, { refetch: refetchPreview }] = createResource(
    () => (step() === "preview" ? { ...scope(), revision: revision(), done: Boolean(deleted()) } : undefined),
    async (current) => {
      if (current === undefined || current.done) return deleted()
      // The resource can settle after the user already went back; never show a stale preview then.
      if (step() !== "preview") return undefined
      return client.api.experimental.prune({
        olderThanDays: current.olderThanDays,
        archivedOnly: current.archivedOnly,
        dryRun: true,
        excludeSessionIDs: excludedSessions(),
        ...scopeInput(),
      })
    },
  )

  const runDelete = () => {
    const current = scope()
    void client.api.experimental
      .prune({
        olderThanDays: current.olderThanDays,
        archivedOnly: current.archivedOnly,
        dryRun: false,
        excludeSessionIDs: excludedSessions(),
        ...scopeInput(),
      })
      .then((result) => {
        setDeleted(result)
        setRevision((prev) => prev + 1)
        toast.show({
          message: `Pruned ${result.totalPruned} session${result.totalPruned === 1 ? "" : "s"}`,
          variant: "success",
          duration: 4000,
        })
      })
      .catch(toast.error)
  }

  const ageOptions = () =>
    AGE_PRESETS.map((days) => ({
      title: `Older than ${days} days`,
      value: String(days),
      category: "Age",
      footer: days === 30 ? "30d (default)" : `${days}d`,
    }))

  const scopeOptions = () => [
    {
      title: "Scope",
      description: scope().currentProject ? "Limit pruning to the current project" : "Prune across all projects",
      value: "project",
      category: "Filters",
      footer: scope().currentProject ? "current project" : "all projects",
    },
    {
      title: "Archived only",
      description: scope().archivedOnly ? "Only delete archived sessions" : "Delete archived and unarchived sessions",
      value: "archived",
      category: "Filters",
      footer: scope().archivedOnly ? "on" : "off",
    },
    {
      title: "Preview matching sessions",
      description: `Dry run for sessions older than ${scope().olderThanDays} days`,
      value: "preview",
      category: "Actions",
    },
  ]

  const matched = () => preview()?.pruned ?? []
  const sessionFooter = (session: ExperimentalPruneOutput["pruned"][number]) => {
    const name = projectName(data.project.get(session.projectID))
    return [
      `${Math.max(0, Math.floor((Date.now() - session.createdAt) / DAY_MS))}d old`,
      name,
      session.archived ? "archived" : undefined,
    ]
      .filter(Boolean)
      .join(" · ")
  }

  const previewOptions = () => {
    if (preview.loading) return [{ title: "Searching sessions…", value: "loading", onSelect: () => {} }]
    if (preview.error)
      return [
        {
          title: "Could not search sessions",
          description: errorMessage(preview.error),
          value: "retry",
          category: "Actions",
          footer: "retry",
        },
      ]
    const done = deleted()
    if (done)
      return [
        {
          title: `Deleted ${done.totalPruned} session${done.totalPruned === 1 ? "" : "s"}`,
          value: "done",
          category: "Result",
        },
      ]
    const rows = matched().map((session) => ({
      title: session.title || "Untitled session",
      value: session.id,
      category: `${matched().length} match${matched().length === 1 ? "" : "es"}`,
      footer: sessionFooter(session),
      // Disabled rows would be filtered out of the list entirely by DialogSelect; they are informational only.
      onSelect: () => {},
    }))
    return [
      ...(rows.length === 0
        ? [{ title: "No sessions match", description: "Nothing to delete", value: "empty", onSelect: () => {} }]
        : []),
      ...rows,
      ...(rows.length > 0
        ? [
            {
              title: `Delete ${rows.length} session${rows.length === 1 ? "" : "s"}?`,
              value: "delete",
              category: "Actions",
              footer: "enter",
              bg: theme.background.action.destructive.base,
              fg: theme.text.action.destructive.base,
              // The destructive row is committed with y, mirroring the confirmation it opens.
              onSelect: () => dialog.replace(() => <DialogPruneConfirm count={matched().length} onConfirm={runDelete} />),
            },
          ]
        : []),
      { title: "Back to filters", value: "back", category: "Actions" },
    ]
  }

  const back = () => {
    if (step() === "preview" && !deleted()) {
      setStep("scope")
      return
    }
    if (step() === "scope") {
      setStep("age")
      return
    }
    dialog.clear()
  }

  return (
    <DialogSelect
      title={step() === "age" ? "Prune sessions — age" : step() === "scope" ? "Prune sessions — filters" : "Prune sessions"}
      skipFilter
      renderFilter={false}
      options={step() === "age" ? ageOptions() : step() === "scope" ? scopeOptions() : previewOptions()}
      bindings={[{ bind: "escape", title: "Previous step", group: "Dialog", run: back }]}
      footerHints={[{ title: "back", label: "esc", side: "right" }]}
      onSelect={(option) => {
        if (step() === "age") {
          setScope((prev) => ({ ...prev, olderThanDays: Number(option.value) }))
          setStep("scope")
          return
        }
        if (step() === "scope") {
          if (option.value === "project") {
            setScope((prev) => ({ ...prev, currentProject: !prev.currentProject }))
            return
          }
          if (option.value === "archived") {
            setScope((prev) => ({ ...prev, archivedOnly: !prev.archivedOnly }))
            return
          }
          setStep("preview")
          return
        }
        if (deleted()) {
          dialog.clear()
          return
        }
        if (option.value === "retry") {
          refetchPreview()
          return
        }
        if (option.value === "back") {
          setStep("scope")
          return
        }
        if (option.value === "delete") {
          dialog.replace(() => <DialogPruneConfirm count={matched().length} onConfirm={runDelete} />)
        }
      }}
    />
  )
}

function DialogPruneConfirm(props: { count: number; onConfirm: () => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")

  useKeyboard((evt) => {
    if (evt.name === "y" || evt.name === "return") {
      props.onConfirm()
      dialog.clear()
      return
    }
    if (evt.name === "n" || evt.name === "escape") {
      dialog.clear()
    }
  })

  return (
    <box flexDirection="column" gap={1} paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET} paddingBottom={1}>
      <text fg={theme.text.base}>
        Delete {props.count} session{props.count === 1 ? "" : "s"}?
      </text>
      <Show when={props.count > 0}>
        <text fg={theme.text.feedback.warning.base}>This permanently removes them and their messages.</text>
        <text fg={theme.text.muted}>The session you are viewing is never deleted.</text>
      </Show>
      <box paddingTop={1}>
        <For each={[["y", "delete"], ["n", "cancel"]] as const}>
          {([key, label]) => (
            <text fg={key === "y" ? theme.text.action.destructive.base : theme.text.muted}>
              {" "}
              [{key}] {label}{" "}
            </text>
          )}
        </For>
      </box>
    </box>
  )
}
