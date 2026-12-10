import { createMemo, createResource, createSignal } from "solid-js"
import { useConfig, useNewDesigns } from "../config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useRichMedia } from "../config/flag"
import { useThemes } from "../context/theme"
import { useDialog, type DialogContext } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect, DialogSelectChoice } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { DialogThemeList } from "./dialog-theme-list"
import { errorMessage } from "../util/error"
import { AntigravityAccountsRpc, type AntigravitySettings } from "@opencode/schema/antigravity"
import { HomeMemoryRpc, formatHomeMemoryBytes } from "@opencode/schema/home-memory"
import { ConfigCompaction } from "@opencode/schema/config/compaction"
import { ConfigSessionRetention } from "@opencode/schema/config/session-retention"
import { readSessionRoleModels } from "@opencode/schema/objectives"

function parseContextWindowTokens(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase().replaceAll(",", "").replaceAll("_", "")
  if (!trimmed) return undefined
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(trimmed)
  if (!match) return undefined
  const base = Number.parseFloat(match[1]!)
  if (!Number.isFinite(base) || base <= 0) return undefined
  const unit = match[2]
  const multiplier = unit === "m" ? 1_048_576 : unit === "k" ? 1_024 : 1
  const tokens = Math.round(base * multiplier)
  return tokens >= 8_192 ? tokens : undefined
}

function formatContextShort(tokens: number): string {
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`
  if (tokens >= 1_024 && tokens % 1_024 === 0) return `${tokens / 1_024}k`
  return `${Math.round(tokens / 1_000)}k`
}

type Setting = {
  title: string
  category: string
  path: string[]
  /** Shown below the list while the setting is selected, under the "new-designs" experiment. */
  description: string
  default: unknown
  /** The default under the `rich_media` flag, when it differs. */
  richMediaDefault?: unknown
  values?: readonly unknown[]
  labels?: readonly string[]
  step?: number
  min?: number
  max?: number
  format?: (value: unknown) => string
  keywords?: readonly string[]
  /** Under the "new-designs" experiment, enter opens this picker instead of cycling. ←/→ still cycle. */
  open?: (dialog: DialogContext) => void
}

export const settings: Setting[] = [
  {
    title: "Theme",
    category: "Appearance",
    path: ["theme", "name"],
    description: "Color theme used across the interface",
    default: "opencode",
    keywords: ["color scheme", "colors"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogThemeList onClose={() => dialog.replace(() => <DialogConfig current="theme.name" />)} />
      )),
  },
  {
    title: "Color mode",
    category: "Appearance",
    path: ["theme", "mode"],
    description: "Dark or light variant, or follow the system",
    default: "system",
    values: ["system", "dark", "light"],
    keywords: ["dark mode", "light mode", "system theme"],
  },
  {
    title: "Animations",
    category: "Appearance",
    path: ["animations"],
    description: "Whether spinners and transitions animate",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["motion", "effects"],
  },
  {
    title: "Sidebar",
    category: "Session",
    path: ["session", "sidebar"],
    description: "Whether the sidebar shows when there is room",
    default: "auto",
    values: ["hide", "auto"],
    keywords: ["side panel"],
  },
  {
    title: "Scrollbar",
    category: "Session",
    path: ["session", "scrollbar"],
    description: "Whether a scrollbar is shown next to the chat",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["scroll bar"],
  },
  {
    title: "Scroll on send",
    category: "Session",
    path: ["session", "submit_scroll"],
    description: "Whether sending a prompt jumps to the latest message",
    default: "bottom",
    values: ["bottom", "keep"],
    labels: ["jump to latest", "keep position"],
    keywords: ["submit", "scroll position", "jump to latest", "follow"],
  },
  {
    title: "Thinking",
    category: "Session",
    path: ["session", "thinking"],
    description: "Whether model thinking is shown in the chat",
    default: "hide",
    values: ["hide", "show"],
    keywords: ["reasoning", "chain of thought"],
  },
  {
    title: "Markdown",
    category: "Session",
    path: ["session", "markdown"],
    description: "Whether chat markdown is rendered or shown as source",
    default: "rendered",
    values: ["source", "rendered"],
    keywords: ["syntax", "concealment", "rendering"],
  },
  {
    title: "Tool grouping",
    category: "Session",
    path: ["session", "grouping"],
    description: "Whether consecutive reads and searches are grouped",
    default: "auto",
    values: ["none", "auto"],
    keywords: ["transcript", "messages", "reads", "searches"],
  },
  {
    title: "Verbosity",
    category: "Session",
    path: ["session", "verbosity"],
    description: "How much tool activity is shown in the chat",
    default: "low",
    values: ["low", "medium", "high"],
    keywords: ["detail", "activity", "summary", "transcript"],
  },
  {
    title: "Transcript images",
    category: "Session",
    path: ["session", "image_preview"],
    description: "Whether images are shown in the chat",
    default: false,
    richMediaDefault: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["attachments", "images", "tool output"],
  },
  {
    title: "TPS",
    category: "Session",
    path: ["session", "tps"],
    description: "Whether tokens per second are shown for responses",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["tokens per second", "throughput"],
  },
  {
    title: "New session location",
    category: "Session",
    path: ["session", "new_location"],
    description: "Directory new sessions start in",
    default: "launch",
    values: ["launch", "inherit"],
    labels: ["launch directory", "active session"],
    keywords: ["directory", "cwd", "inherit"],
  },
  {
    title: "Permissions",
    category: "Session",
    path: ["session", "permissions"],
    description: "Whether permission requests ask you or auto accept",
    default: "prompt",
    values: ["prompt", "autoaccept"],
    labels: ["prompt", "auto accept"],
    keywords: ["approve", "accept", "permission requests"],
  },
  {
    title: "Compaction model",
    category: "Session",
    path: ["compaction", "model"],
    description:
      "Model used for conversation compaction, subagents included; an unavailable configured model fails compaction instead of falling back",
    default: "active",
    format: (value) => (!value || value === "active" ? "executor model (default)" : String(value)),
    keywords: ["compact", "summary", "llm", "compaction model"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogCompactionModel onClose={() => dialog.replace(() => <DialogConfig current="compaction.model" />)} />
      )),
  },
  {
    title: "Compaction context window",
    category: "Session",
    path: ["compaction", "context_window"],
    description:
      "Available context window in tokens for the dedicated compaction model (default: 262144 = 256k)",
    default: ConfigCompaction.DEFAULT_CONTEXT_WINDOW,
    values: [65_536, 131_072, ConfigCompaction.DEFAULT_CONTEXT_WINDOW, 524_288, 1_048_576],
    format: (value) => {
      const n = Number(value) || ConfigCompaction.DEFAULT_CONTEXT_WINDOW
      return `${formatContextShort(n)} (${n.toLocaleString()})${n === ConfigCompaction.DEFAULT_CONTEXT_WINDOW ? " (default)" : ""}`
    },
    keywords: ["compact", "context", "window", "compaction.context_window", "256k"],
  },
  {
    title: "Mode",
    category: "Tabs",
    path: ["tabs", "mode"],
    description: "Whether sessions open in tabs",
    default: "auto",
    values: ["off", "on", "auto"],
  },
  {
    title: "Scope",
    category: "Tabs",
    path: ["tabs", "scope"],
    description: "Whether tabs are per directory or shared everywhere",
    default: "cwd",
    values: ["cwd", "global"],
    labels: ["current directory", "global"],
  },
  {
    title: "Layout",
    category: "Tabs",
    path: ["tabs", "layout"],
    description: "Whether tabs run along the top or down the side",
    default: "horizontal",
    values: ["horizontal", "vertical"],
    keywords: ["sidebar", "orientation", "left"],
  },
  {
    title: "Indicators",
    category: "Tabs",
    path: ["tabs", "indicators"],
    description: "Whether tabs show status icons or always numbers",
    default: "status",
    values: ["status", "numbers"],
    labels: ["status icons", "always show numbers"],
    keywords: ["tab numbers", "number mode", "status icons"],
  },
  {
    title: "Layout",
    category: "Diffs",
    path: ["diffs", "view"],
    description: "Whether diffs are side by side or in one column",
    default: "auto",
    values: ["auto", "split", "unified"],
    keywords: ["diff layout", "split diff", "unified diff"],
  },
  {
    title: "Wrapping",
    category: "Diffs",
    path: ["diffs", "wrap"],
    description: "Whether long lines in diffs wrap",
    default: "word",
    values: ["none", "word"],
    keywords: ["diff wrap", "word wrap", "line wrap"],
  },
  {
    title: "File tree",
    category: "Diffs",
    path: ["diffs", "tree"],
    description: "Whether a file tree is shown next to diffs",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["diff files"],
  },
  {
    title: "Single patch",
    category: "Diffs",
    path: ["diffs", "single"],
    description: "Whether diffs show one file at a time",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["one file", "selected file"],
  },
  {
    title: "Scroll speed",
    category: "Input",
    path: ["scroll", "speed"],
    description: "How far each scroll step moves",
    default: 3,
    step: 0.25,
    min: 0.25,
    max: 10,
    format: (value) => Number(value).toFixed(2),
    keywords: ["scrolling"],
  },
  {
    title: "Acceleration",
    category: "Input",
    path: ["scroll", "acceleration"],
    description: "Whether scrolling speeds up the faster you scroll",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["scroll acceleration"],
  },
  {
    title: "Mouse",
    category: "Input",
    path: ["mouse"],
    description: "Whether the interface responds to the mouse",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["mouse capture"],
  },
  {
    title: "Editor context",
    category: "Input",
    path: ["prompt", "editor"],
    description: "Whether your editor's selection is added to prompts",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["file context", "prompt context", "editor selection"],
  },
  {
    title: "Large pastes",
    category: "Input",
    path: ["prompt", "paste"],
    description: "Whether large pastes are summarized or shown in full",
    default: "compact",
    values: ["compact", "full"],
    keywords: ["paste summary", "clipboard", "pasted content"],
  },
  {
    title: "Image previews",
    category: "Input",
    path: ["prompt", "image_preview"],
    description: "Whether attached images are previewed in the prompt",
    default: false,
    richMediaDefault: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["attachments", "clipboard", "images", "prompt"],
  },
  {
    title: "Shortcut hints",
    category: "Input",
    path: ["prompt", "hints"],
    description: "Whether agent and command shortcuts are shown under the prompt",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["footer hints", "keybind hints", "tab agents", "ctrl+p commands", "prompt"],
  },
  {
    title: "Leader timeout",
    category: "Input",
    path: ["leader", "timeout"],
    description: "How long the leader key waits for the next key",
    default: 2000,
    step: 250,
    min: 250,
    max: 10000,
    format: (value) => `${value} ms`,
    keywords: ["leader key", "shortcut timeout"],
  },
  {
    title: "Notifications",
    category: "Alerts",
    path: ["attention", "notifications"],
    description: "Whether to notify when a session needs attention",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["system notifications", "desktop notifications", "alerts"],
  },
  {
    title: "Sounds",
    category: "Alerts",
    path: ["attention", "sound"],
    description: "Whether a sound plays when a session needs attention",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["audio", "sound effects", "alerts"],
  },
  {
    title: "Volume",
    category: "Alerts",
    path: ["attention", "volume"],
    description: "Volume of alert sounds",
    default: 0.4,
    step: 0.1,
    min: 0,
    max: 1,
    format: (value) => `${Math.round(Number(value) * 100)}%`,
    keywords: ["sound volume", "audio volume"],
  },
  {
    title: "Release highlights",
    category: "Alerts",
    path: ["highlights"],
    description: "Whether release highlights are shown after an update",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["what's new", "changelog", "release notes"],
  },
  {
    title: "Window title",
    category: "Terminal",
    path: ["terminal", "title"],
    description: "Whether the window title shows the current session",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["terminal title", "tab title"],
  },
  {
    title: "Copy behavior",
    category: "Terminal",
    path: ["terminal", "copy"],
    description: "Whether selecting text copies it",
    default: process.platform === "win32" ? "manual" : "select",
    values: ["manual", "select"],
    keywords: ["selection", "clipboard"],
  },
  {
    title: "Developer tools",
    category: "Debug",
    path: ["debug", "devtools"],
    description: "Whether the developer tools bar is shown",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["debug bar", "developer tools"],
  },
  {
    title: "Max actions without sync",
    category: "Objectives Protocol",
    path: ["objectives", "max_actions_without_sync"],
    description:
      "Consecutive tool operations (reads, searches, commands, edits) allowed without synchronizing the objective tree before emitting Objective Sync Warning (default: 15)",
    default: 15,
    step: 1,
    min: 1,
    max: 100,
    format: (value) => `${value} actions (def: 15)`,
    keywords: ["objectives", "objetivos", "sync", "warning", "reads", "anti-loop", "max_actions_without_sync"],
  },
  {
    title: "Repeated action threshold",
    category: "Objectives Protocol",
    path: ["objectives", "repeated_action_warning_threshold"],
    description:
      "Identical normalized read calls on the same active Secondary Objective before emitting a repeated-action warning (default: 2)",
    default: 2,
    step: 1,
    min: 1,
    max: 20,
    format: (value) => `${value} repetitions (def: 2)`,
    keywords: ["objectives", "objetivos", "repeated", "repeated_action_warning_threshold"],
  },
  {
    title: "Duplicate finding threshold",
    category: "Objectives Protocol",
    path: ["objectives", "search_attach_threshold"],
    description:
      "Similarity score (0.0–1.0) at or above which add_finding rejects duplicates and requires update_finding (default: 0.68)",
    default: 0.68,
    step: 0.02,
    min: 0.1,
    max: 1,
    format: (value) => `${Number(value).toFixed(2)} (def: 0.68)`,
    keywords: ["objectives", "objetivos", "finding", "similarity", "search_attach_threshold"],
  },
  {
    title: "Novel finding warning threshold",
    category: "Objectives Protocol",
    path: ["objectives", "search_novel_threshold"],
    description:
      "Similarity score (0.0–1.0) at or above which add_finding warns and links seeAlso automatically (default: 0.55)",
    default: 0.55,
    step: 0.02,
    min: 0.05,
    max: 0.98,
    format: (value) => `${Number(value).toFixed(2)} (def: 0.55)`,
    keywords: ["objectives", "objetivos", "finding", "novel", "search_novel_threshold"],
  },
  {
    title: "Min finding length",
    category: "Objectives Protocol",
    path: ["objectives", "finding_min_chars"],
    description:
      "Minimum character length required in finding title, result, and nextAction against placeholders (default: 15)",
    default: 15,
    step: 1,
    min: 3,
    max: 100,
    format: (value) => `${value} chars (def: 15)`,
    keywords: ["objectives", "objetivos", "finding", "placeholder", "finding_min_chars"],
  },
  {
    title: "Min delegation justification",
    category: "Objectives Protocol",
    path: ["objectives", "delegation_justification_min_chars"],
    description:
      "Minimum character length required in delegation.justification for main or subagent execution (default: 10)",
    default: 10,
    step: 1,
    min: 3,
    max: 100,
    format: (value) => `${value} chars (def: 10)`,
    keywords: ["objectives", "objetivos", "delegation", "delegation_justification_min_chars"],
  },
  {
    title: "Fresh Session % threshold",
    category: "Objectives Protocol",
    path: ["objectives", "fresh_session_percent_threshold"],
    description:
      "Context window percentage consumed during planning at or above which present_plan recommends Fresh Session (default: 35%)",
    default: 35,
    step: 5,
    min: 5,
    max: 95,
    format: (value) => `${value}% (def: 35%)`,
    keywords: ["objectives", "objetivos", "fresh session", "fresh_session_percent_threshold"],
  },
  {
    title: "Fresh Session token threshold",
    category: "Objectives Protocol",
    path: ["objectives", "fresh_session_tokens_threshold"],
    description:
      "Tokens consumed during planning at or above which present_plan recommends Fresh Session (default: 30000)",
    default: 30000,
    step: 5000,
    min: 5000,
    max: 200000,
    format: (value) => `${Number(value).toLocaleString()} tokens (def: 30,000)`,
    keywords: ["objectives", "objetivos", "fresh session", "tokens", "fresh_session_tokens_threshold"],
  },
  {
    title: "Docs relevance cooldown",
    category: "Objectives Protocol",
    path: ["objectives", "relevance_cooldown_ms"],
    description:
      "Minimum time in ms between one-shot documentation relevance evaluations on llama.cpp (default: 3000 ms)",
    default: 3000,
    step: 500,
    min: 0,
    max: 30000,
    format: (value) => `${value} ms (def: 3000 ms)`,
    keywords: ["objectives", "objetivos", "cooldown", "llamacpp", "relevance_cooldown_ms"],
  },
  {
    title: "Primary pre-compaction threshold",
    category: "Objectives Protocol",
    path: ["objectives", "primary_pre_compaction_threshold"],
    description:
      "Context ceiling percentage at which the primary session receives CRITICAL PRE-COMPACTION ADVISORY to consolidate objectives and call session_compact (default: 85%)",
    default: 85,
    step: 5,
    min: 50,
    max: 99,
    format: (value) => `${value}% (def: 85%)`,
    keywords: ["objectives", "objetivos", "compaction", "primary_pre_compaction_threshold"],
  },
  {
    title: "Subagent pre-compaction threshold",
    category: "Objectives Protocol",
    path: ["objectives", "subagent_pre_compaction_threshold"],
    description:
      "Context ceiling percentage at which subagents receive CRITICAL PRE-COMPACTION ADVISORY to stop exploration and return <OUTPUT> (default: 90%)",
    default: 90,
    step: 5,
    min: 50,
    max: 99,
    format: (value) => `${value}% (def: 90%)`,
    keywords: ["objectives", "objetivos", "subagent", "subagent_pre_compaction_threshold"],
  },
  {
    title: "Min subagent token budget",
    category: "Objectives Protocol",
    path: ["objectives", "min_subagent_budget"],
    description:
      "Minimum free token headroom required in context_budget to allow subagent delegation (default: 16000)",
    default: 16000,
    step: 2000,
    min: 2000,
    max: 100000,
    format: (value) => `${Number(value).toLocaleString()} tokens (def: 16,000)`,
    keywords: ["objectives", "objetivos", "budget", "subagent", "min_subagent_budget"],
  },
  {
    title: "Subagent model override",
    category: "Objectives Protocol",
    path: ["objectives", "subagent_model"],
    description: "Model used when spawning child subagents; defaults to the parent session's active model",
    default: "",
    format: (value) => (!value ? "parent session model (default)" : String(value)),
    keywords: ["objectives", "objetivos", "subagent", "model", "subagent_model"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogSubagentModel onClose={() => dialog.replace(() => <DialogConfig current="objectives.subagent_model" />)} />
      )),
  },
  {
    title: "Semantic embeddings (LM Studio)",
    category: "Objectives Protocol",
    path: ["objectives", "embeddings_enabled"],
    description: "Enable local LM Studio semantic embeddings for add_finding and search_findings (default: on)",
    default: true,
    values: [false, true],
    labels: ["off", "on (def)"],
    keywords: ["objectives", "objetivos", "embeddings", "lmstudio", "embeddings_enabled"],
  },
  {
    title: "Unattended mode (auto-approve)",
    category: "Objectives Protocol",
    path: ["objectives", "unattended"],
    description:
      "Automatically approve presented plans without freezing the session awaiting human confirmation (default: off)",
    default: false,
    values: [false, true],
    labels: ["off (def)", "on"],
    keywords: ["objectives", "objetivos", "unattended", "auto-approve"],
  },
  {
    title: "llama.cpp KV cache disk offload",
    category: "Objectives Protocol",
    path: ["objectives", "llamacpp_kv_offload"],
    description:
      "Save KV cache to disk and clear slot when dispatching subagents under parallel=2 to avoid VRAM OOM (default: on)",
    default: true,
    values: [false, true],
    labels: ["off", "on (def)"],
    keywords: ["objectives", "objetivos", "llamacpp", "kv", "offload", "subagent", "parallel"],
  },
  {
    title: "llama.cpp slot save path",
    category: "Objectives Protocol",
    path: ["objectives", "llamacpp_slot_save_path"],
    description: "Optional directory path where llama-server saves and restores slot KV cache snapshots",
    default: "",
    format: (value) => (!value ? "default" : String(value)),
    keywords: ["objectives", "objetivos", "llamacpp", "slot", "save", "path", "llamacpp_slot_save_path"],
    open: (dialog) =>
      dialog.replace(() => (
        <DialogSlotSavePath
          onClose={() => dialog.replace(() => <DialogConfig current="objectives.llamacpp_slot_save_path" />)}
        />
      )),
  },
  {
    title: "Local model switch delay",
    category: "Objectives Protocol",
    path: ["objectives", "local_model_switch_delay_ms"],
    description:
      "Cooldown delay (ms) before loading a different local model (Plan/Compaction/Execution) to prevent OOM (default: 5000 ms)",
    default: 5000,
    step: 1000,
    min: 0,
    max: 60000,
    format: (value) => `${Math.round(Number(value) / 1000)} s (def: 5 s)`,
    keywords: ["objectives", "local", "model", "switch", "delay", "oom", "vram", "local_model_switch_delay_ms"],
  },
  {
    title: "Local model ready timeout",
    category: "Objectives Protocol",
    path: ["objectives", "local_model_ready_timeout_ms"],
    description:
      "Max wait (ms) for a local model endpoint (/health or /props) to report ready after switching models (default: 90000 ms)",
    default: 90000,
    step: 15000,
    min: 0,
    max: 300000,
    format: (value) => `${Math.round(Number(value) / 1000)} s (def: 90 s)`,
    keywords: ["objectives", "local", "model", "ready", "timeout", "health", "local_model_ready_timeout_ms"],
  },
  {
    title: "Compaction & handoff timeout",
    category: "Objectives Protocol",
    path: ["objectives", "compaction_handoff_timeout_ms"],
    description:
      "Max wait (ms) for compaction and model handoff during plan approval or replanning (default: 1800000 ms = 30 min)",
    default: 1_800_000,
    step: 300_000,
    min: 60_000,
    max: 3_600_000,
    format: (value) => `${Math.round(Number(value) / 60_000)} min (def: 30 min)`,
    keywords: ["objectives", "compaction", "handoff", "timeout", "plan", "replan", "compaction_handoff_timeout_ms"],
  },
  {
    title: "Require Alibaba OAuth for quota",
    category: "Objectives Protocol",
    path: ["objectives", "require_alibaba_auth_for_quota"],
    description:
      "Interrupt sending messages to Alibaba models and open OAuth login if not connected, so session quota % is tracked (default: true)",
    default: true,
    keywords: [
      "objectives",
      "alibaba",
      "oauth",
      "auth",
      "quota",
      "require_alibaba_auth_for_quota",
    ],
  },
  {
    title: "Token-plan poll interval",
    category: "Alibaba Token Plan",
    path: ["alibaba", "usage_poll_minutes"],
    description: "Minutes between token-plan quota usage polls while the session is active (default: 10 min)",
    default: 10,
    step: 1,
    min: 1,
    max: 120,
    format: (value) => `${value} min (def: 10 min)`,
    keywords: ["alibaba", "token-plan", "quota", "usage", "poll", "interval", "usage_poll_minutes"],
  },
  {
    title: "Token-plan quota indicator",
    category: "Alibaba Token Plan",
    path: ["alibaba", "footer_indicator"],
    description: "Show the token-plan quota consumption in the footer next to the max context (default: on)",
    default: true,
    values: [false, true],
    labels: ["off", "on (def)"],
    keywords: ["alibaba", "token-plan", "quota", "indicator", "footer", "footer_indicator"],
  },
  {
    title: "Daily memory maintenance",
    category: "Memory",
    path: ["experimental", "home_memory"],
    description:
      "Passively sense when the environment is idle and visually prompt once a day to review and update memory, docs, scripts, and skills interactively (default: on — never runs silently)",
    default: true,
    values: [false, true],
    labels: ["off", "on (def)"],
    keywords: ["memory", "home_memory", "maintenance", "daily", "workspace", "files"],
  },
  {
    title: "Idle window before prompting",
    category: "Memory",
    path: ["experimental", "home_memory_idle_minutes"],
    description:
      "Continuous idle minutes (zero active sessions and no session activity) required before proposing the daily interactive memory review (default: 10 min)",
    default: 10,
    values: [5, 10, 15, 20, 30, 45, 60],
    format: (value) => `${value} min${value === 10 ? " (def)" : ""}`,
    keywords: ["memory", "home_memory", "idle", "window", "minutes", "quiet", "delay"],
  },
  {
    title: "Run memory maintenance now",
    category: "Memory",
    path: ["memory", "run_now"],
    description:
      "Launch an interactive review session now (once per day) to inspect proposed memory, docs, scripts, and skills before anything is saved",
    default: "disabled",
    values: ["disabled"],
    keywords: ["memory", "home_memory", "run", "review", "maintenance", "now", "force"],
  },
  {
    title: "Collected memory files",
    category: "Memory",
    path: ["memory", "files_inspect"],
    description:
      "Inspect documents collected by daily memory maintenance in ~/.local/share/opencode/files/ (press Enter to view files)",
    default: "0 files",
    values: ["0 files"],
    keywords: ["memory", "home_memory", "files", "view", "inspect", "documents"],
    open: (dialog) => {
      dialog.replace(() => <DialogHomeMemoryFiles />)
    },
  },
  {
    title: "Clear collected memory files",
    category: "Memory",
    path: ["memory", "files_clear"],
    description:
      "Delete all files collected by daily memory maintenance in ~/.local/share/opencode/files/ (press Enter to clear)",
    default: "empty",
    values: ["empty"],
    keywords: ["memory", "home_memory", "files", "clear", "delete", "remove", "clean"],
  },
  {
    title: "Auto-retention enabled",
    category: "Retention",
    path: ["session_retention", "enabled"],
    description:
      "Periodically delete old sessions on the server without asking (default: on — use /prune for a manual dry-run)",
    default: ConfigSessionRetention.DEFAULTS.enabled,
    values: [false, true],
    labels: ["off", "on (def)"],
    keywords: ["retention", "prune", "delete", "old sessions", "auto", "session_retention"],
  },
  {
    title: "Max age (days)",
    category: "Retention",
    path: ["session_retention", "max_age_days"],
    description: "Sessions older than this many days are eligible for automatic deletion (default: 60 days)",
    default: ConfigSessionRetention.DEFAULTS.max_age_days,
    values: [7, 14, 30, 60, 90],
    format: (value) => `${value}d${value === ConfigSessionRetention.DEFAULTS.max_age_days ? " (def)" : ""}`,
    keywords: ["retention", "prune", "age", "days", "max_age_days"],
  },
  {
    title: "Archived only",
    category: "Retention",
    path: ["session_retention", "archived_only"],
    description: "Only delete archived sessions during automatic retention (default: off)",
    default: ConfigSessionRetention.DEFAULTS.archived_only,
    values: [false, true],
    labels: ["off (def)", "on"],
    keywords: ["retention", "prune", "archive", "archived_only"],
  },
  {
    title: "Check interval",
    category: "Retention",
    path: ["session_retention", "check_interval_minutes"],
    description: "How often the server checks for old sessions to delete while retention is enabled (default: 1440 min)",
    default: ConfigSessionRetention.DEFAULTS.check_interval_minutes,
    values: [60, 360, 720, 1440],
    format: (value) => `${value} min${value === ConfigSessionRetention.DEFAULTS.check_interval_minutes ? " (def)" : ""}`,
    keywords: ["retention", "prune", "interval", "schedule", "check_interval_minutes"],
  },
  {
    title: "Local-only image generation",
    category: "Media Generation",
    path: ["experimental", "image_generate", "remote_policy"],
    description:
      "Permanently force local-only image generation models and block remote image APIs (default: off — ask per session)",
    default: false,
    values: [false, true],
    labels: ["off (def)", "on (local only)"],
    keywords: ["image", "local", "remote", "generate_image", "media", "remote_policy", "llamacpp"],
  },
  {
    title: "Max image batch prompts",
    category: "Media Generation",
    path: ["experimental", "image_generate", "max_batch_prompts"],
    description:
      "Maximum prompts accepted in one multi-prompt generate_image call (creation or edit, default: 8; scales batch timeout)",
    default: 8,
    step: 1,
    min: 1,
    max: 32,
    format: (value) => `${value} prompts (def: 8)`,
    keywords: ["image", "batch", "prompts", "generate_image", "media", "max_batch_prompts", "llamacpp"],
  },
  {
    title: "Image timeout per image",
    category: "Media Generation",
    path: ["experimental", "image_generate", "timeout_per_image_minutes"],
    description:
      "Timeout budget in minutes per image in generate_image (multiplied by prompt count, e.g. 8 × 5 min = 40 min; default: 5 min)",
    default: 5,
    step: 1,
    min: 1,
    max: 60,
    format: (value) => `${value} min/img (def: 5 min)`,
    keywords: ["image", "timeout", "batch", "generate_image", "media", "timeout_per_image_minutes", "llamacpp"],
  },
  {
    title: "Local-only video generation",
    category: "Media Generation",
    path: ["experimental", "video_generate", "remote_policy"],
    description:
      "Permanently force local-only video generation models and block remote video APIs (default: off — ask per session)",
    default: false,
    values: [false, true],
    labels: ["off (def)", "on (local only)"],
    keywords: ["video", "local", "remote", "generate_video", "media", "remote_policy", "llamacpp"],
  },
  {
    title: "Initial connection timeout",
    category: "Antigravity",
    path: ["antigravity", "connection_timeout_seconds"],
    description:
      "Maximum time in seconds to wait for HTTP headers from Google after sending a prompt (default: 120s for long contexts)",
    default: 120,
    step: 10,
    min: 5,
    max: 300,
    format: (value) => `${value} s (def: 120 s)`,
    keywords: ["antigravity", "timeout", "connection", "google", "headers", "connection_timeout_seconds"],
  },
  {
    title: "SSE stream idle timeout",
    category: "Antigravity",
    path: ["antigravity", "stream_idle_timeout_seconds"],
    description:
      "Maximum silence in seconds during streaming before aborting the connection (default: 180s under high load)",
    default: 180,
    step: 15,
    min: 10,
    max: 600,
    format: (value) => `${value} s (def: 180 s)`,
    keywords: ["antigravity", "timeout", "idle", "stream", "sse", "stream_idle_timeout_seconds"],
  },
  {
    title: "Capacity exhaustion retries",
    category: "Antigravity",
    path: ["antigravity", "max_capacity_retries"],
    description:
      "Maximum exponential-backoff retries when Google reports server overload or 503/529 capacity exhausted (default: 4)",
    default: 4,
    step: 1,
    min: 0,
    max: 5,
    format: (value) => `${value} (def: 4)`,
    keywords: ["antigravity", "retries", "capacity", "503", "529", "max_capacity_retries"],
  },
  {
    title: "Max cumulative capacity wait",
    category: "Antigravity",
    path: ["antigravity", "max_capacity_delay_seconds"],
    description: "Maximum cumulative wait time in seconds across capacity retries before failing (default: 30s)",
    default: 30,
    step: 5,
    min: 1,
    max: 60,
    format: (value) => `${value} s (def: 30 s)`,
    keywords: ["antigravity", "delay", "capacity", "max_capacity_delay_seconds"],
  },
  {
    title: "Split large systemInstruction",
    category: "Antigravity",
    path: ["antigravity", "split_system_instruction"],
    description:
      "Splits systemInstruction >14,000 chars into contents to avoid 429 rate limits on Gemini (default: on)",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["antigravity", "system", "instruction", "split", "429", "split_system_instruction"],
  },
]

export function settingID(setting: Setting) {
  return setting.path.join(".")
}

export function DialogConfig(props: { current?: string }) {
  const config = useConfig()
  const newDesigns = useNewDesigns()
  const richMedia = useRichMedia()
  const dialog = useDialog()
  const toast = useToast()
  const themes = useThemes()
  let data: ReturnType<typeof useData> | undefined
  let location: ReturnType<typeof useLocation> | undefined
  let client: ReturnType<typeof useClient> | undefined
  let route: ReturnType<typeof useRoute> | undefined
  try {
    data = useData()
  } catch {}
  try {
    location = useLocation()
  } catch {}
  try {
    client = useClient()
  } catch {}
  try {
    route = useRoute()
  } catch {}
  const current = Math.max(
    0,
    settings.findIndex((setting) => settingID(setting) === props.current),
  )
  const [selected, setSelected] = createSignal(current)
  const [saving, setSaving] = createSignal(false)

  const serverCompactionModel = createMemo(() => {
    const entries = data && location ? (data.location.config.list(location.ref) ?? []) : []
    return entries
      .flatMap((entry) => {
        if (entry.type !== "document" || !entry.info.compaction?.model) return []
        const m = entry.info.compaction.model
        return typeof m === "string"
          ? [m]
          : [`${m.providerID}/${m.model}${m.variant ? `#${m.variant}` : ""}`]
      })
      .at(-1)
  })

  const serverCompactionContextWindow = createMemo(() => {
    const entries = data && location ? (data.location.config.list(location.ref) ?? []) : []
    return entries
      .flatMap((entry) => {
        if (entry.type !== "document" || entry.info.compaction?.context_window === undefined) return []
        return [entry.info.compaction.context_window]
      })
      .at(-1)
  })

  const serverAlibabaConfig = createMemo(() => {
    const entries = data && location ? (data.location.config.list(location.ref) ?? []) : []
    const merged: Record<string, unknown> = {}
    for (const entry of entries) {
      if (entry.type !== "document" || !entry.info.alibaba) continue
      for (const [k, v] of Object.entries(entry.info.alibaba)) {
        if (v !== undefined) merged[k] = v
      }
    }
    return merged
  })

  const serverObjectivesConfig = createMemo(() => {
    const entries = data && location ? (data.location.config.list(location.ref) ?? []) : []
    const merged: Record<string, unknown> = {}
    for (const entry of entries) {
      if (entry.type !== "document" || !entry.info.objectives) continue
      for (const [k, v] of Object.entries(entry.info.objectives)) {
        if (v !== undefined) merged[k] = v
      }
    }
    return merged
  })

  const serverSessionRetentionConfig = createMemo(() => {
    const entries = data && location ? (data.location.config.list(location.ref) ?? []) : []
    const merged: Record<string, unknown> = {}
    for (const entry of entries) {
      if (entry.type !== "document" || !entry.info.session_retention) continue
      for (const [k, v] of Object.entries(entry.info.session_retention)) {
        if (v !== undefined) merged[k] = v
      }
    }
    return merged
  })

  const serverMediaLocalOnly = createMemo(() => {
    const entries = data && location ? (data.location.config.list(location.ref) ?? []) : []
    let image = false
    let imageMaxBatchPrompts = 8
    let imageTimeoutPerImageMinutes = 5
    let video = false
    let homeMemory = true
    let homeMemoryIdleMinutes = 10
    for (const entry of entries) {
      if (entry.type !== "document" || !entry.info.experimental) continue
      const img = entry.info.experimental.image_generate
      if (typeof img === "object") {
        if (img.remote_policy !== undefined) image = img.remote_policy === "local_only"
        if (img.max_batch_prompts !== undefined) imageMaxBatchPrompts = img.max_batch_prompts
        if (img.timeout_per_image_minutes !== undefined)
          imageTimeoutPerImageMinutes = img.timeout_per_image_minutes
      }
      const vid = entry.info.experimental.video_generate
      if (typeof vid === "object" && vid.remote_policy !== undefined) video = vid.remote_policy === "local_only"
      if (entry.info.experimental.home_memory !== undefined) homeMemory = entry.info.experimental.home_memory === true
      if (entry.info.experimental.home_memory_idle_minutes !== undefined)
        homeMemoryIdleMinutes = entry.info.experimental.home_memory_idle_minutes
    }
    return {
      image_generate: image,
      image_max_batch_prompts: imageMaxBatchPrompts,
      image_timeout_per_image_minutes: imageTimeoutPerImageMinutes,
      video_generate: video,
      home_memory: homeMemory,
      home_memory_idle_minutes: homeMemoryIdleMinutes,
    }
  })

  const [localAntigravity, setLocalAntigravity] = createSignal<Partial<AntigravitySettings>>({
    connection_timeout_seconds: 120,
    stream_idle_timeout_seconds: 180,
    max_capacity_retries: 4,
    max_capacity_delay_seconds: 30,
    split_system_instruction: true,
  })

  const [antigravityConfig, { mutate: setAntigravityConfig }] = createResource(async () => {
    if (!client || !location) return null
    try {
      const result = await client.api.rpc(AntigravityAccountsRpc).getConfig({}, { location: location.ref })
      if (result) {
        setLocalAntigravity((prev) => ({ ...prev, ...result }))
      }
      return result
    } catch {
      return null
    }
  })

  const [homeMemoryStatus, { refetch: refetchHomeMemoryStatus }] = createResource(async () => {
    if (!client || !location) return null
    try {
      return await client.api.rpc(HomeMemoryRpc).status({}, { location: location.ref })
    } catch {
      return null
    }
  })

  const availableModels = createMemo(() =>
    (data && location ? (data.location.model.list(location.ref) ?? []) : [])
      .map((item) => `${item.providerID}/${item.id}`)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })),
  )

  const value = (setting: Setting) => {
    const current = setting.path.reduce<unknown>((result, key) => {
      if (!result || typeof result !== "object") return undefined
      return (result as Record<string, unknown>)[key]
    }, config.data)
    // The theme context resolves aliases and missing themes, so it names what is actually shown.
    if (setting.path.join(".") === "theme.name") return themes.selected
    // Server-backed settings must reflect the server's opencode.jsonc only (never stale cli.json).
    if (setting.path.join(".") === "compaction.model") return serverCompactionModel() ?? setting.default
    if (setting.path.join(".") === "compaction.context_window") {
      return serverCompactionContextWindow() ?? setting.default
    }
    if (setting.path[0] === "objectives" && setting.path[1]) {
      return serverObjectivesConfig()[setting.path[1]] ?? setting.default
    }
    if (setting.path[0] === "session_retention" && setting.path[1]) {
      return serverSessionRetentionConfig()[setting.path[1]] ?? setting.default
    }
    if (setting.path[0] === "alibaba" && setting.path[1]) {
      return serverAlibabaConfig()[setting.path[1]] ?? setting.default
    }
    if (setting.path.join(".") === "experimental.home_memory") {
      return serverMediaLocalOnly().home_memory
    }
    if (setting.path.join(".") === "experimental.home_memory_idle_minutes") {
      return serverMediaLocalOnly().home_memory_idle_minutes
    }
    if (setting.path.join(".") === "memory.run_now") {
      const status = homeMemoryStatus()
      if (!status) return "loading..."
      if (!status.enabled) return "disabled"
      if (status.recentConversations === 0) return "no recent chats"
      return `run now (${status.recentConversations} chat${status.recentConversations === 1 ? "" : "s"})`
    }
    if (setting.path.join(".") === "memory.files_inspect") {
      const status = homeMemoryStatus()
      if (!status) return "loading..."
      if (status.files.length === 0) return "0 files (empty)"
      return `${status.files.length} file${status.files.length === 1 ? "" : "s"} (${formatHomeMemoryBytes(status.totalBytes)})`
    }
    if (setting.path.join(".") === "memory.files_clear") {
      const status = homeMemoryStatus()
      if (!status) return "loading..."
      if (status.files.length === 0) return "empty"
      return `delete ${status.files.length} file${status.files.length === 1 ? "" : "s"}`
    }
    if (
      setting.path[0] === "experimental" &&
      (setting.path[1] === "image_generate" || setting.path[1] === "video_generate") &&
      setting.path[2] === "remote_policy"
    ) {
      return serverMediaLocalOnly()[setting.path[1]]
    }
    if (setting.path.join(".") === "experimental.image_generate.max_batch_prompts") {
      return serverMediaLocalOnly().image_max_batch_prompts
    }
    if (setting.path.join(".") === "experimental.image_generate.timeout_per_image_minutes") {
      return serverMediaLocalOnly().image_timeout_per_image_minutes
    }
    if (setting.path[0] === "antigravity" && setting.path[1]) {
      const field = setting.path[1] as keyof AntigravitySettings
      return localAntigravity()[field] ?? antigravityConfig()?.[field] ?? setting.default
    }
    return current ?? (richMedia() && "richMediaDefault" in setting ? setting.richMediaDefault : setting.default)
  }
  const values = (setting: Setting) => {
    const id = setting.path.join(".")
    if (id === "theme.name")
      return Object.keys(themes.all()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
    if (id === "compaction.model") return ["active", ...availableModels()]
    if (id === "objectives.subagent_model") return ["", ...availableModels()]
    return setting.values
  }
  const display = (setting: Setting) => {
    const current = value(setting)
    if (setting.format) return setting.format(current)
    const index = setting.values?.indexOf(current)
    return index === undefined || index < 0 ? String(current) : (setting.labels?.[index] ?? String(current))
  }
  const options = createMemo(() =>
    settings.map((setting, index) => ({
      title: setting.title,
      category: setting.category,
      searchText: setting.keywords?.join(" "),
      footer: newDesigns() ? (
        <DialogSelectChoice value={display(setting)} active={selected() === index} open={setting.open !== undefined} />
      ) : (
        display(setting)
      ),
      footerOverhang: newDesigns() ? 2 : undefined,
      detail: newDesigns() ? setting.description : undefined,
      value: index,
    })),
  )

  async function change(direction: number, index = selected()) {
    if (saving()) return
    const setting = settings[index]
    const current = value(setting)
    const choices = values(setting)
    if (setting.open && !choices && setting.step === undefined) {
      setting.open(dialog)
      return
    }
    const rawNext = choices
      ? choices[(choices.indexOf(current) + direction + choices.length) % choices.length]
      : Math.min(setting.max!, Math.max(setting.min!, Number(current) + direction * setting.step!))
    const next = typeof rawNext === "number" && !Number.isInteger(setting.step ?? 1) ? Number(rawNext.toFixed(2)) : rawNext
    if (next === current) return
    setSaving(true)
    const isCompactionModel = setting.path.join(".") === "compaction.model"
    const isCompactionContextWindow = setting.path.join(".") === "compaction.context_window"
    const isObjectivesSetting = setting.path[0] === "objectives" && Boolean(setting.path[1])
    const isAlibabaSetting = setting.path[0] === "alibaba" && Boolean(setting.path[1])
    const isRetentionSetting = setting.path[0] === "session_retention" && Boolean(setting.path[1])
    const isHomeMemorySetting = setting.path.join(".") === "experimental.home_memory"
    const isHomeMemoryIdleSetting = setting.path.join(".") === "experimental.home_memory_idle_minutes"
    const isMediaLocalOnlySetting =
      setting.path[0] === "experimental" &&
      (setting.path[1] === "image_generate" || setting.path[1] === "video_generate") &&
      setting.path[2] === "remote_policy"
    const isImageMaxBatchSetting = setting.path.join(".") === "experimental.image_generate.max_batch_prompts"
    const isImageTimeoutSetting = setting.path.join(".") === "experimental.image_generate.timeout_per_image_minutes"
    const isAntigravitySetting = setting.path[0] === "antigravity" && Boolean(setting.path[1])
    if (isAntigravitySetting) {
      const field = setting.path[1] as keyof AntigravitySettings
      setLocalAntigravity((prev) => ({ ...prev, [field]: next }))
      if (!client || !location) {
        setSaving(false)
        return
      }
      try {
        const updated = await client.api
          .rpc(AntigravityAccountsRpc)
          .updateConfig({ [field]: next }, { location: location.ref })
        setAntigravityConfig(updated)
      } catch (err) {
        toast.show({
          message: `Failed to update Antigravity setting: ${errorMessage(err)}`,
          variant: "error",
          duration: 5000,
        })
      } finally {
        setSaving(false)
      }
      return
    }

    await Promise.all([
      config.update((draft) => {
        const parent = setting.path.slice(0, -1).reduce<Record<string, unknown>>((result, key) => {
          if (!result[key] || typeof result[key] !== "object") result[key] = {}
          return result[key] as Record<string, unknown>
        }, draft)
        parent[setting.path.at(-1)!] = next
      }),
      ...(isCompactionModel && client
        ? [
            client.api.experimental.config.update({
              compaction: { model: next === "active" ? null : String(next) },
            }),
          ]
        : []),
      ...(isCompactionContextWindow && client
        ? [
            client.api.experimental.config.update({
              compaction: { context_window: Number(next) },
            }),
          ]
        : []),
      ...(isObjectivesSetting && client
        ? [
            client.api.experimental.config.update({
              objectives: { [setting.path[1]!]: next === "" ? null : next },
            }),
          ]
        : []),
      ...(isAlibabaSetting && client
        ? [
            client.api.experimental.config.update({
              alibaba: { [setting.path[1]!]: next === "" ? null : next },
            }),
          ]
        : []),
      ...(isRetentionSetting && client
        ? [
            client.api.experimental.config.update({
              session_retention: { [setting.path[1]!]: next },
            }),
          ]
        : []),
      ...(isHomeMemorySetting && client
        ? [
            client.api.experimental.config
              .update({
                experimental: {
                  home_memory: next === true,
                },
              })
              .then(() => void refetchHomeMemoryStatus()),
          ]
        : []),
      ...(isHomeMemoryIdleSetting && client
        ? [
            client.api.experimental.config
              .update({
                experimental: {
                  home_memory_idle_minutes: Number(next),
                },
              })
              .then(() => void refetchHomeMemoryStatus()),
          ]
        : []),
      ...(isMediaLocalOnlySetting && client
        ? [
            client.api.experimental.config.update({
              experimental: {
                [setting.path[1]!]: { remote_policy: next === true ? "local_only" : "ask" },
              },
            }),
          ]
        : []),
      ...(isImageMaxBatchSetting && client
        ? [
            client.api.experimental.config.update({
              experimental: {
                image_generate: { max_batch_prompts: Number(next) },
              },
            }),
          ]
        : []),
      ...(isImageTimeoutSetting && client
        ? [
            client.api.experimental.config.update({
              experimental: {
                image_generate: { timeout_per_image_minutes: Number(next) },
              },
            }),
          ]
        : []),
    ])
      .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
      .finally(() => setSaving(false))
  }

  return (
    <DialogSelect
      title="Settings"
      searchInTitle
      titlePlaceholder="Search settings"
      options={options()}
      // Under new designs the opening setting is focused without the current-item marker; changing a value keeps the
      // selection where it is.
      current={newDesigns() ? undefined : current}
      focusTarget={newDesigns() ? current : undefined}
      preserveSelection={newDesigns()}
      filterThreshold={0.7}
      onMove={(option) => setSelected(option.value)}
      onSelect={(option) => {
        const setting = settings[option.value]
        const open = setting.open
        const id = settingID(setting)
        if (id === "memory.run_now") {
          if (!client || !location) return
          setSaving(true)
          void client.api
            .rpc(HomeMemoryRpc)
            .runNow({}, { location: location.ref })
            .then((res) => {
              void refetchHomeMemoryStatus()
              if (res.started && res.sessionID) {
                dialog.clear()
                route?.navigate({ type: "session", sessionID: res.sessionID })
                return
              }
              const msg =
                res.reason === "disabled"
                  ? "Enable 'Daily memory maintenance' first."
                  : res.reason === "already_ran_today"
                    ? "Daily memory maintenance already ran today."
                    : "No recent conversations to review yet."
              toast.show({ message: msg, variant: "info", duration: 4000 })
            })
            .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
            .finally(() => setSaving(false))
          return
        }
        if (id === "memory.files_clear") {
          if (!client || !location) return
          const count = homeMemoryStatus()?.files.length ?? 0
          if (count === 0) {
            toast.show({ message: "No collected memory files to delete.", variant: "info", duration: 3000 })
            return
          }
          setSaving(true)
          void client.api
            .rpc(HomeMemoryRpc)
            .clear({}, { location: location.ref })
            .then((res) => {
              void refetchHomeMemoryStatus()
              toast.show({
                message: `Deleted ${res.deleted} memory file${res.deleted === 1 ? "" : "s"}.`,
                variant: "success",
                duration: 4000,
              })
            })
            .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
            .finally(() => setSaving(false))
          return
        }
        if (
          (newDesigns() ||
            id === "compaction.model" ||
            id === "objectives.subagent_model" ||
            id === "objectives.llamacpp_slot_save_path" ||
            id === "memory.files_inspect") &&
          open
        )
          return open(dialog)
        void change(1, option.value)
      }}
      footerHints={newDesigns() ? [] : [{ title: "change", label: "←/→" }]}
      bindings={[
        {
          bind: "left",
          title: "Previous value",
          group: "Settings",
          run: () => void change(-1),
        },
        {
          bind: "right",
          title: "Next value",
          group: "Settings",
          run: () => void change(1),
        },
      ]}
    />
  )
}

export function DialogCompactionModel(props: { onClose?: () => void; sessionID?: string }) {
  const config = useConfig()
  const data = useData()
  const location = useLocation()
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()

  const globalModel = createMemo(() => {
    const entries = data.location.config.list(location.ref) ?? []
    const fromServer = entries
      .flatMap((entry) => {
        if (entry.type !== "document" || !entry.info.compaction?.model) return []
        const m = entry.info.compaction.model
        return typeof m === "string"
          ? [m]
          : [`${m.providerID}/${m.model}${m.variant ? `#${m.variant}` : ""}`]
      })
      .at(-1)
    return fromServer ?? "active"
  })

  const currentModel = createMemo(() => {
    if (props.sessionID) {
      const roles = readSessionRoleModels(data.session.get(props.sessionID)?.metadata)
      if (roles.compactionModel === "auto") return "active"
      if (roles.compactionModel) return `${roles.compactionModel.providerID}/${roles.compactionModel.id}`
    }
    return globalModel()
  })

  const options = createMemo(() => {
    const providers = new Map((data.location.provider.list(location.ref) ?? []).map((item) => [item.id, item]))
    const models = (data.location.model.list(location.ref) ?? [])
      .map((model) => {
        const key = `${model.providerID}/${model.id}`
        return {
          title: model.name || model.id,
          category: providers.get(model.providerID)?.name ?? model.providerID,
          footer: key,
          searchText: `${model.providerID} ${model.id} ${model.name}`,
          value: key,
        }
      })
      .sort((a, b) => a.value.localeCompare(b.value, undefined, { sensitivity: "base" }))
    return [
      {
        title: "Automatic (executor model)",
        category: "Default",
        footer: "Uses the session's execution model, falling back to the active model",
        searchText: "active auto default current executor model",
        value: "active",
      },
      ...models,
    ]
  })

  const currentContextWindow = createMemo(() => {
    if (props.sessionID) {
      const roles = readSessionRoleModels(data.session.get(props.sessionID)?.metadata)
      if (roles.compactionContextWindow !== undefined) return roles.compactionContextWindow
    }
    const entries = data.location.config.list(location.ref) ?? []
    return (
      entries
        .flatMap((entry) => {
          if (entry.type !== "document" || entry.info.compaction?.context_window === undefined) return []
          return [entry.info.compaction.context_window]
        })
        .at(-1) ?? ConfigCompaction.DEFAULT_CONTEXT_WINDOW
    )
  })

  const saveCompaction = (modelValue: string, contextWindow?: number) => {
    if (props.sessionID) {
      const session = data.session.get(props.sessionID)
      const { compactionContextWindow: _prevCtx, ...baseMeta } = session?.metadata ?? {}
      const slash = modelValue.indexOf("/")
      const providerID = slash > 0 ? modelValue.slice(0, slash) : ""
      const id = slash > 0 ? modelValue.slice(slash + 1) : modelValue
      const nextMeta =
        modelValue === "active"
          ? { ...baseMeta, compactionModel: "auto" }
          : contextWindow !== undefined
            ? { ...baseMeta, compactionModel: { providerID, id }, compactionContextWindow: contextWindow }
            : { ...baseMeta, compactionModel: { providerID, id } }
      void client.api.session
        .update({ sessionID: props.sessionID, metadata: nextMeta })
        .catch(toast.error)
        .finally(() => {
          if (props.onClose) return props.onClose()
          dialog.clear()
        })
      return
    }

    const patch =
      contextWindow !== undefined
        ? { model: modelValue === "active" ? null : modelValue, context_window: contextWindow }
        : { model: modelValue === "active" ? null : modelValue }
    void client.api.experimental.config
      .update({ compaction: patch })
      .then(() =>
        Promise.all([
          config
            .update((draft) => {
              if (!draft.compaction || typeof draft.compaction !== "object") draft.compaction = {}
              draft.compaction.model = modelValue
              if (contextWindow !== undefined) draft.compaction.context_window = contextWindow
            })
            .catch(() => undefined),
          (() => {
            data.location.config.invalidate(location.ref)
            return data.location.config.sync(location.ref).catch(() => undefined)
          })(),
        ]),
      )
      .catch(toast.error)
      .finally(() => {
        if (props.onClose) return props.onClose()
        dialog.clear()
      })
  }

  return (
    <DialogSelect
      title={props.sessionID ? "Compaction model (session)" : "Compaction model (global)"}
      searchInTitle
      titlePlaceholder="Search models"
      options={options()}
      current={currentModel()}
      onCancel={props.onClose}
      onSelect={(opt) => {
        const next = opt.value
        if (next === "active") {
          saveCompaction("active")
          return
        }
        const matched = (data.location.model.list(location.ref) ?? []).find(
          (m) => `${m.providerID}/${m.id}` === next,
        )
        const suggested =
          matched?.limit?.context && matched.limit.context > 0 ? matched.limit.context : currentContextWindow()

        dialog.replace(() => (
          <DialogPrompt
            title={`Context window for ${opt.title} (required)`}
            placeholder="e.g. 262144 or 256k (min 8192)"
            value={String(suggested)}
            onConfirm={(raw) => {
              const tokens = parseContextWindowTokens(raw)
              if (!tokens) {
                toast.show({
                  message: "Invalid context window. Enter at least 8192 tokens (e.g. 128k, 256k, 262144).",
                  variant: "error",
                  duration: 4000,
                })
                return
              }
              saveCompaction(next, tokens)
            }}
            onCancel={() => {
              if (props.onClose) return props.onClose()
              dialog.clear()
            }}
          />
        ))
      }}
    />
  )
}

function DialogSubagentModel(props: { onClose?: () => void }) {
  const config = useConfig()
  const data = useData()
  const location = useLocation()
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()

  const currentModel = createMemo(() => {
    const entries = data.location.config.list(location.ref) ?? []
    const fromServer = entries
      .flatMap((entry) => {
        if (entry.type !== "document" || !entry.info.objectives?.subagent_model) return []
        return [entry.info.objectives.subagent_model]
      })
      .at(-1)
    return fromServer ?? (config.data.objectives as { subagent_model?: string } | undefined)?.subagent_model ?? ""
  })

  const options = createMemo(() => {
    const providers = new Map((data.location.provider.list(location.ref) ?? []).map((item) => [item.id, item]))
    const models = (data.location.model.list(location.ref) ?? [])
      .map((model) => {
        const key = `${model.providerID}/${model.id}`
        return {
          title: model.name || model.id,
          category: providers.get(model.providerID)?.name ?? model.providerID,
          footer: key,
          searchText: `${model.providerID} ${model.id} ${model.name}`,
          value: key,
        }
      })
      .sort((a, b) => a.value.localeCompare(b.value, undefined, { sensitivity: "base" }))
    return [
      {
        title: "Parent session model (default)",
        category: "Default",
        footer: "Uses the parent session's active model",
        searchText: "default parent session model",
        value: "",
      },
      ...models,
    ]
  })

  return (
    <DialogSelect
      title="Subagent model override"
      searchInTitle
      titlePlaceholder="Search models"
      options={options()}
      current={currentModel()}
      onCancel={props.onClose}
      onSelect={(opt) => {
        const next = opt.value
        void Promise.all([
          config.update((draft) => {
            if (!draft.objectives || typeof draft.objectives !== "object") draft.objectives = {}
            ;(draft.objectives as Record<string, unknown>).subagent_model = next
          }),
          client.api.experimental.config.update({
            objectives: { subagent_model: next || null },
          }),
        ])
          .catch(toast.error)
          .finally(() => {
            if (props.onClose) return props.onClose()
            dialog.clear()
          })
      }}
    />
  )
}

function DialogSlotSavePath(props: { onClose?: () => void }) {
  const config = useConfig()
  const data = useData()
  const location = useLocation()
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()

  const currentPath = createMemo(() => {
    const entries = data.location.config.list(location.ref) ?? []
    const fromServer = entries
      .flatMap((entry) => {
        if (entry.type !== "document" || entry.info.objectives?.llamacpp_slot_save_path === undefined) return []
        return [entry.info.objectives.llamacpp_slot_save_path]
      })
      .at(-1)
    return (
      fromServer ??
      (config.data.objectives as { llamacpp_slot_save_path?: string } | undefined)?.llamacpp_slot_save_path ??
      ""
    )
  })

  const finish = () => {
    if (props.onClose) return props.onClose()
    dialog.clear()
  }

  return (
    <DialogPrompt
      title="llama.cpp slot save path"
      placeholder="/path/to/kv-slots (leave empty for default)"
      value={currentPath()}
      onCancel={finish}
      onConfirm={(input) => {
        const next = input.trim()
        void Promise.all([
          config.update((draft) => {
            if (!draft.objectives || typeof draft.objectives !== "object") draft.objectives = {}
            ;(draft.objectives as Record<string, unknown>).llamacpp_slot_save_path = next
          }),
          client.api.experimental.config.update({
            objectives: { llamacpp_slot_save_path: next || null },
          }),
        ])
          .catch(toast.error)
          .finally(finish)
      }}
    />
  )
}

function DialogHomeMemoryFiles() {
  const dialog = useDialog()
  const client = useClient()
  const location = useLocation()
  const toast = useToast()

  const [status, { refetch }] = createResource(async () => {
    if (!client || !location) return null
    try {
      return await client.api.rpc(HomeMemoryRpc).status({}, { location: location.ref })
    } catch {
      return null
    }
  })

  const [preview, setPreview] = createSignal<{ path: string; lines: string[] } | undefined>(undefined)

  const options = createMemo(() => {
    const activePreview = preview()
    if (activePreview) {
      return [
        {
          title: "← Back to collected files",
          value: "__back__",
          category: activePreview.path,
        },
        ...activePreview.lines.map((line, index) => ({
          title: line.length > 0 ? line : " ",
          value: `line:${index}`,
          category: activePreview.path,
        })),
      ]
    }
    const current = status()
    if (!current) {
      return [{ title: "Loading...", value: "__noop__", disabled: true }]
    }
    if (current.files.length === 0) {
      return [
        {
          title: "No files collected yet",
          description: current.directory,
          value: "__back_settings__",
          category: "Memory",
        },
      ]
    }
    return [
      {
        title: `Clear all ${current.files.length} file${current.files.length === 1 ? "" : "s"} (${formatHomeMemoryBytes(current.totalBytes)})`,
        description: `Deletes everything inside ${current.directory}`,
        value: "__clear__",
        category: "Actions",
      },
      ...current.files.map((file) => ({
        title: file.path,
        value: file.path,
        footer: formatHomeMemoryBytes(file.size),
        category: "Collected files",
      })),
    ]
  })

  return (
    <DialogSelect
      title={preview() ? preview()!.path : "Collected Memory Files"}
      options={options()}
      onSelect={(option) => {
        if (option.value === "__back__") {
          setPreview(undefined)
          return
        }
        if (option.value === "__back_settings__" || option.value === "__noop__") {
          dialog.replace(() => <DialogConfig />)
          return
        }
        if (option.value === "__clear__") {
          if (!client || !location) return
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
          return
        }
        if (option.value.startsWith("line:") || !client || !location) return
        void client.api
          .rpc(HomeMemoryRpc)
          .read({ path: option.value }, { location: location.ref })
          .then((res) => {
            const lines = (res.content || "(empty file)").split(/\r?\n/)
            setPreview({ path: res.path, lines })
          })
          .catch((err) => toast.show({ message: errorMessage(err), variant: "error", duration: 5000 }))
      }}
    />
  )
}
