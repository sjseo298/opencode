import { Argument, Flag, GlobalFlag } from "effect/cli"
import { Schema } from "effect"
import { CliFlag } from "../framework/flag"
import { Spec } from "../framework/spec"
import { inferServerURL, parseServerURL } from "../services/service-urls"
import { Updater } from "../services/updater"

export const PrintLogs = GlobalFlag.Setting("print-logs")({
  flag: Flag.Boolean("print-logs").pipe(
    Flag.withDescription("Print logs to stderr (server logs require --standalone)"),
    Flag.withDefault(false),
  ),
})

export const Standalone = GlobalFlag.Setting("standalone")({
  flag: Flag.Boolean("standalone").pipe(
    Flag.withDescription("Run with a private server instead of the background service"),
    Flag.withDefault(false),
  ),
})

export const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withDescription("Connect to a server URL instead of the background service"),
    Flag.mapTryCatch(inferServerURL, () => "Expected an http(s) server URL or a host such as example.com"),
    Flag.optional,
  ),
})

const ServerFlags = [Standalone, Server] as const

declare const OPENCODE_CLI_NAME: string | undefined

const ServerParams = {
  standalone: Standalone.flag,
  server: Server.flag,
}

const serverURLFlag = (description: string) =>
  Flag.String("url").pipe(
    Flag.withDescription(description),
    Flag.mapTryCatch(
      parseServerURL,
      () => "Expected an HTTP(S) server URL without credentials, query parameters, or a fragment",
    ),
    Flag.optional,
  )

const PermissionParams = {
  auto: Flag.Boolean("auto").pipe(
    Flag.withDescription("Auto-approve permissions that are not explicitly denied"),
    Flag.withDefault(false),
  ),
  yolo: Flag.Boolean("yolo").pipe(Flag.withDefault(false), Flag.withHidden),
  dangerouslySkipPermissions: Flag.Boolean("dangerously-skip-permissions").pipe(
    Flag.withDefault(false),
    Flag.withHidden,
  ),
}

const ObjectivesParams = {
  objectivesConfig: Flag.String("objectives-config").pipe(
    Flag.withDescription(
      "JSON string or path to a .json file (e.g. session .json or config .json) overriding Protocolo de Objetivos parameters",
    ),
    Flag.optional,
  ),
  objectivesMaxActionsWithoutSync: Flag.Int("objectives-max-actions-without-sync").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    Flag.withDescription(
      "Max consecutive tool operations (reads, searches, commands, edits) allowed without synchronizing the objective tree before throwing Objective Sync Warning (default: 15)",
    ),
    Flag.optional,
  ),
  objectivesRepeatedActionThreshold: Flag.Int("objectives-repeated-action-threshold").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    Flag.withDescription(
      "Identical read actions on the same Secondary Objective before emitting a repeated-action warning (default: 2)",
    ),
    Flag.optional,
  ),
  objectivesSearchAttachThreshold: Flag.String("objectives-search-attach-threshold").pipe(
    Flag.mapTryCatch(
      (value) => {
        const num = Number(value)
        if (!Number.isFinite(num) || num < 0 || num > 1) throw new Error("Invalid threshold")
        return num
      },
      () => "Expected a number between 0.0 and 1.0",
    ),
    Flag.withDescription(
      "Similarity threshold (0.0-1.0) at or above which add_finding rejects duplicates and requires update_finding (default: 0.68)",
    ),
    Flag.optional,
  ),
  objectivesSearchNovelThreshold: Flag.String("objectives-search-novel-threshold").pipe(
    Flag.mapTryCatch(
      (value) => {
        const num = Number(value)
        if (!Number.isFinite(num) || num < 0 || num > 1) throw new Error("Invalid threshold")
        return num
      },
      () => "Expected a number between 0.0 and 1.0",
    ),
    Flag.withDescription(
      "Similarity threshold (0.0-1.0) at or above which add_finding emits a similarity warning and links seeAlso (default: 0.55)",
    ),
    Flag.optional,
  ),
  objectivesFindingMinChars: Flag.Int("objectives-finding-min-chars").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    Flag.withDescription(
      "Minimum characters required for finding title, result, and nextAction (default: 15)",
    ),
    Flag.optional,
  ),
  objectivesDelegationMinChars: Flag.Int("objectives-delegation-min-chars").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    Flag.withDescription(
      "Minimum characters required for delegation.justification (default: 10)",
    ),
    Flag.optional,
  ),
  objectivesFreshSessionPercent: Flag.Int("objectives-fresh-session-percent").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    Flag.withDescription(
      "Context percentage consumed during planning at which present_plan recommends a Fresh Session (default: 35)",
    ),
    Flag.optional,
  ),
  objectivesFreshSessionTokens: Flag.Int("objectives-fresh-session-tokens").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000))),
    Flag.withDescription(
      "Tokens consumed during planning at which present_plan recommends a Fresh Session (default: 30000)",
    ),
    Flag.optional,
  ),
  objectivesRelevanceCooldownMs: Flag.Int("objectives-relevance-cooldown-ms").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    Flag.withDescription(
      "Cooldown in ms between isolated documentation relevance evaluations on llama.cpp (default: 3000)",
    ),
    Flag.optional,
  ),
  objectivesPrimaryCompactionThreshold: Flag.Int("objectives-primary-compaction-threshold").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 100 }))),
    Flag.withDescription(
      "Context ceiling percentage at which the primary session receives a pre-compaction advisory (default: 85)",
    ),
    Flag.optional,
  ),
  objectivesSubagentCompactionThreshold: Flag.Int("objectives-subagent-compaction-threshold").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 100 }))),
    Flag.withDescription(
      "Context ceiling percentage at which a subagent receives a pre-compaction advisory (default: 90)",
    ),
    Flag.optional,
  ),
  objectivesMinSubagentBudget: Flag.Int("objectives-min-subagent-budget").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000))),
    Flag.withDescription(
      "Minimum token budget required in context_budget to allow subagent delegation (default: 16000)",
    ),
    Flag.optional,
  ),
  objectivesEmbeddings: Flag.Boolean("objectives-embeddings").pipe(
    Flag.withDescription(
      "Enable or disable local LM Studio semantic embeddings for findings (default: true; disable with --no-objectives-embeddings)",
    ),
    Flag.optional,
  ),
  objectivesUnattended: Flag.Boolean("objectives-unattended").pipe(
    Flag.withDescription(
      "Enable unattended mode where plans auto-approve without freezing for user confirmation (default: false)",
    ),
    Flag.optional,
  ),
  objectivesLlamacppKvOffload: Flag.Boolean("objectives-llamacpp-kv-offload").pipe(
    Flag.withDescription(
      "Enable or disable llama.cpp KV cache offload to disk on parallel=2 (default: true; disable with --no-objectives-llamacpp-kv-offload)",
    ),
    Flag.optional,
  ),
  objectivesLlamacppSlotSavePath: Flag.String("objectives-llamacpp-slot-save-path").pipe(
    Flag.withDescription(
      "Optional directory path for llama-server slot KV cache save/restore snapshots",
    ),
    Flag.optional,
  ),
  objectivesSubagentModel: Flag.String("objectives-subagent-model").pipe(
    Flag.withDescription(
      "Model identifier override for child subagents (e.g. provider/model)",
    ),
    Flag.optional,
  ),
}

const LoginParams = {
  target: Argument.String("target").pipe(
    Argument.withDescription("Integration ID, name, or well-known provider URL"),
    Argument.optional,
  ),
  method: Flag.String("method").pipe(Flag.withDescription("Authentication method ID"), Flag.optional),
  answer: Flag.String("answer").pipe(
    Flag.withDescription("Provider form answer (key=value; repeat for multiple fields)"),
    Flag.atMost(100),
  ),
}

const Root = Spec.make(typeof OPENCODE_CLI_NAME === "string" ? OPENCODE_CLI_NAME : "opencode", {
  description: "OpenCode command line interface",
  params: {
    ...ServerParams,
    ...PermissionParams,
    ...ObjectivesParams,
    directory: Argument.String("directory").pipe(
      Argument.withDescription("Directory to start OpenCode in"),
      Argument.optional,
    ),
    continue: Flag.Boolean("continue").pipe(
      Flag.withAlias("c"),
      Flag.withDescription("Continue the last session"),
      Flag.withDefault(false),
    ),
    session: Flag.String("session").pipe(
      Flag.withAlias("s"),
      Flag.withDescription("Session ID to continue, or to create if it does not exist"),
      Flag.optional,
    ),
    prompt: Flag.String("prompt").pipe(Flag.withAlias("p"), Flag.withDescription("Prompt to use"), Flag.optional),
  },
  commands: [
    Spec.make("upgrade", {
      description: "Upgrade OpenCode to the latest or a specific version",
      aliases: ["update"],
      params: {
        target: Argument.String("target").pipe(
          Argument.withDescription("Version to upgrade to (with or without a leading v)"),
          Argument.optional,
        ),
        method: Flag.Literals("method", Updater.methods).pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Installation method to use"),
          Flag.optional,
        ),
      },
    }),
    Spec.make("uninstall", {
      description: "Uninstall OpenCode, keeping session data, configuration, and state",
      params: {
        dryRun: Flag.Boolean("dry-run").pipe(
          Flag.withDescription("Show what would be removed without removing"),
          Flag.withDefault(false),
        ),
        force: Flag.Boolean("force").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("Skip confirmation prompts"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("acp", {
      description: "Start an Agent Client Protocol server",
      params: {
        login: Flag.Boolean("login").pipe(
          Flag.withDescription("Run auth login instead of starting the server"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("api", {
      description: "Make a request to the running server",
      globalFlags: ServerFlags,
      params: {
        request: Argument.String("operation | method path").pipe(
          Argument.withDescription("OpenAPI operation ID, or an HTTP method followed by a path"),
          Argument.variadic({ min: 1, max: 2 }),
        ),
        data: Flag.String("data").pipe(Flag.withAlias("d"), Flag.withDescription("Request body"), Flag.optional),
        header: Flag.String("header").pipe(
          Flag.withAlias("H"),
          Flag.withDescription("Request header in name:value form"),
          Flag.atMost(100),
        ),
        param: Flag.KeyValuePair("param").pipe(Flag.withDescription("OpenAPI path or query parameter"), Flag.optional),
      },
    }),
    Spec.make("debug", {
      description: "Debugging and troubleshooting tools",
      commands: [
        Spec.make("agents", { description: "List all agents", globalFlags: ServerFlags }),
        Spec.make("config", { description: "List configuration sources", globalFlags: ServerFlags }),
        Spec.make("heap-dump", {
          description: "Write a heap snapshot of the running server and print its path",
          globalFlags: [Server],
          params: {
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory to write the snapshot into instead of the server's log directory"),
              Flag.optional,
            ),
          },
        }),
        Spec.make("paths", {
          description: "Show global paths (data, config, cache, state)",
          params: {
            name: Argument.Literals("name", [
              "db",
              "home",
              "data",
              "config",
              "cache",
              "state",
              "tmp",
              "bin",
              "log",
              "repos",
            ]).pipe(
              Argument.withDescription(
                "Print only one path: db, home, data, config, cache, state, tmp, bin, log, repos",
              ),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("auth", {
      description: "manage integrations and credentials",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "list integrations and credentials",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("login", {
          description: "connect an integration",
          params: LoginParams,
        }),
        Spec.make("logout", {
          description: "log out of a saved account",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("export", {
          description: "print stored credentials, including secrets, as JSON",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name (exports every integration when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("import", {
          description: "import credentials exported by auth export",
          params: {
            file: Argument.String("file").pipe(
              Argument.withDescription("JSON file to import (reads stdin when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("switch", {
          description: "switch the active account for an integration",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("login", {
      description: "Connect an integration (alias for auth login)",
      hidden: true,
      globalFlags: ServerFlags,
      params: LoginParams,
    }),
    Spec.make("mcp", {
      description: "Manage MCP (Model Context Protocol) servers",
      commands: [
        Spec.make("list", {
          description: "List configured MCP servers and their status",
          globalFlags: ServerFlags,
        }),
        Spec.make("add", {
          description: "Add an MCP server to your configuration",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")),
            command: Argument.String("command").pipe(
              Argument.withDescription("Command and arguments for a local server, passed after --"),
              Argument.variadic({ min: 0 }),
            ),
            url: Flag.String("url").pipe(Flag.withDescription("URL for a remote MCP server"), Flag.optional),
            header: Flag.KeyValuePair("header").pipe(
              Flag.withDescription("HTTP header for a remote server, as name=value"),
              Flag.optional,
            ),
            env: Flag.KeyValuePair("env").pipe(
              Flag.withDescription("Environment variable for a local server, as name=value"),
              Flag.optional,
            ),
            global: Flag.Boolean("global").pipe(
              Flag.withDescription("Write to the global config instead of the project config"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("auth", {
          description: "Authenticate with an OAuth-capable remote MCP server",
          globalFlags: ServerFlags,
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server"), Argument.optional),
          },
        }),
        Spec.make("logout", {
          description: "Remove stored OAuth credentials for an MCP server",
          globalFlags: ServerFlags,
          params: { name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")) },
        }),
        Spec.make("serve", {
          description:
            "Expose OpenCode's Objectives Protocol, Skills, Instructions, and Downstream MCP Proxy as a stdio MCP server",
          globalFlags: ServerFlags,
          params: {
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Default project directory for OpenCode sessions (defaults to current directory)"),
              Flag.optional,
            ),
            exposeMcpTools: Flag.Boolean("expose-mcp-tools").pipe(
              Flag.withDescription(
                "Also expose downstream MCP server tools directly in tools/list as mcp_<server>__<tool> (in addition to on-demand opencode_mcp_* tools)",
              ),
              Flag.withDefault(false),
            ),
          },
        }),
      ],
    }),
    Spec.make("plugin", {
      description: "Manage plugins",
      commands: [
        Spec.make("list", {
          description: "List plugins",
          globalFlags: ServerFlags,
          params: {
            builtin: Flag.Boolean("builtin").pipe(
              Flag.withDescription("Include built-in server plugins"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("add", {
          description: "Install a plugin and add it to the global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("npm registry or Git package specifier")),
          },
        }),
        Spec.make("check", {
          description: "Check package plugins for updates",
          globalFlags: ServerFlags,
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("update", {
          description: "Update package plugins",
          globalFlags: ServerFlags,
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target; omit to update all outdated plugins"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("remove", {
          description: "Remove a plugin from global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("configured package specifier")),
          },
        }),
      ],
    }),
    Spec.make("models", {
      description: "List all available models",
      globalFlags: ServerFlags,
    }),
    Spec.make("stats", {
      description: "Show shareable usage statistics",
      globalFlags: ServerFlags,
      params: {
        days: Flag.Int("days").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          Flag.withDescription("Show the last N days; 0 means today"),
          Flag.optional,
        ),
        year: Flag.Int("year").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1970, maximum: 9_999 }))),
          Flag.withDescription("Show a calendar year"),
          Flag.optional,
        ),
        all: Flag.Boolean("all").pipe(Flag.withDescription("Show lifetime statistics"), Flag.withDefault(false)),
        project: Flag.String("project").pipe(
          Flag.withDescription('Filter by project ID, or use "." for the current project'),
          Flag.optional,
        ),
        models: Flag.Boolean("models").pipe(Flag.withDescription("Show model usage"), Flag.withDefault(false)),
        tools: Flag.Boolean("tools").pipe(Flag.withDescription("Show tool reliability"), Flag.withDefault(false)),
        cost: Flag.Boolean("cost").pipe(Flag.withDescription("Show cost and token details"), Flag.withDefault(false)),
        full: Flag.Boolean("full").pipe(Flag.withDescription("Show every detailed section"), Flag.withDefault(false)),
        limit: Flag.Int("limit").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
          Flag.withDescription("Number of rows in detailed sections"),
          Flag.withDefault(5),
        ),
        json: Flag.Boolean("json").pipe(Flag.withDescription("Output statistics as JSON"), Flag.withDefault(false)),
      },
    }),
    Spec.make("mini", {
      description: "Start the minimal interactive interface",
      globalFlags: ServerFlags,
      params: {
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session when continuing"),
          Flag.withDefault(false),
        ),
        replay: Flag.Boolean("replay").pipe(
          Flag.withDescription("Restore session history on resume and resize (disable with --no-replay)"),
          Flag.optional,
        ),
        replayLimit: Flag.Int("replay-limit").pipe(
          Flag.withDescription("Limit replay to the newest N messages (default: 200)"),
          Flag.optional,
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        prompt: Flag.String("prompt").pipe(Flag.withAlias("p"), Flag.withDescription("Prompt to use"), Flag.optional),
        demo: Flag.Boolean("demo").pipe(Flag.withDefault(false), Flag.withHidden),
      },
    }),
    Spec.make("run", {
      description: "Run OpenCode with a message",
      globalFlags: ServerFlags,
      params: {
        message: Argument.String("message").pipe(
          Argument.withDescription("Message to send"),
          Argument.variadic({ min: 0 }),
        ),
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session before continuing"),
          Flag.withDefault(false),
        ),
        worktree: CliFlag.optionalValue("worktree", "name").pipe(
          Flag.withAlias("w"),
          Flag.withDescription("Start a new session in a new git worktree, optionally with this name"),
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model#variant"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        format: Flag.Literals("format", ["default", "json"]).pipe(
          Flag.withDescription("Output format"),
          Flag.withDefault("default"),
        ),
        file: Flag.String("file").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("File to attach to the message"),
          Flag.atMost(100),
        ),
        title: Flag.String("title").pipe(Flag.withDescription("Session title"), Flag.optional),
        archived: Flag.Boolean("archived").pipe(
          Flag.withDescription(
            "Create the session archived so it stays out of session lists (useful for scripted or CI runs)",
          ),
          Flag.withDefault(false),
        ),
        thinking: Flag.Boolean("thinking").pipe(Flag.withDescription("Show thinking blocks"), Flag.withDefault(false)),
        ...PermissionParams,
        ...ObjectivesParams,
      },
    }),
    Spec.make("session", {
      description: "Manage sessions",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("list", {
          description: "List top-level sessions in the current project, newest first",
          params: {
            maxCount: Flag.Int("max-count").pipe(
              Flag.withAlias("n"),
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Limit to N most recent sessions (default: 100)"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("delete", {
          description: "Delete a session and its child sessions",
          params: {
            sessionID: Argument.String("sessionID").pipe(Argument.withDescription("Session ID to delete")),
          },
        }),
        Spec.make("prune", {
          description: "Prune old sessions",
          params: {
            olderThan: Flag.Int("older-than").pipe(
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Delete sessions older than N days (minimum: 1)"),
            ),
            allProjects: Flag.Boolean("all-projects").pipe(
              Flag.withDescription("Prune across all projects (default: current project only)"),
              Flag.withDefault(false),
            ),
            archivedOnly: Flag.Boolean("archived-only").pipe(
              Flag.withDescription("Prune only archived sessions"),
              Flag.withDefault(false),
            ),
            dryRun: Flag.Boolean("dry-run").pipe(
              Flag.withDescription("Preview without deleting"),
              Flag.withDefault(false),
            ),
            yes: Flag.Boolean("yes").pipe(
              Flag.withDescription("Skip confirmation prompt"),
              Flag.withDefault(false),
            ),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("export", {
          description: "Export session data as JSON",
          params: {
            session: Argument.String("session").pipe(
              Argument.withDescription("Session ID to export"),
              Argument.optional,
            ),
            sanitize: Flag.Boolean("sanitize").pipe(
              Flag.withDescription("Redact sensitive transcript and file data"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("import", {
          description: "Import session data from a JSON file or URL",
          params: {
            file: Argument.String("file").pipe(Argument.withDescription("JSON file or URL to import")),
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory in which to import the session"),
              Flag.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("service", {
      description: "Manage the background server",
      commands: [
        Spec.make("start", { description: "Start the background server" }),
        Spec.make("restart", { description: "Restart the background server" }),
        Spec.make("status", { description: "Show background server status" }),
        Spec.make("stop", { description: "Stop the background server" }),
        Spec.make("get", {
          description: "Get service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env"), Argument.optional),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("set", {
          description: "Set service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            value: Argument.String("value").pipe(
              Argument.withDescription("Setting value or environment variable name"),
            ),
            nestedValue: Argument.String("env-value").pipe(
              Argument.withDescription("Environment variable value"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("unset", {
          description: "Unset service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("reload", {
      description: "Reload configuration",
      globalFlags: ServerFlags,
    }),
    Spec.make("machine", {
      description: "Manage remote machines",
      globalFlags: ServerFlags,
      commands: [
        Spec.make("add", {
          description: "Add a machine and print a one-time join string",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine")),
            url: serverURLFlag("Use an external HTTP(S) server URL in the join string"),
            replace: Flag.Boolean("replace").pipe(
              Flag.withDescription("Replace the key of an already-paired machine"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("list", {
          description: "List machines",
        }),
        Spec.make("remove", {
          description: "Remove a machine",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine")),
          },
        }),
        Spec.make("update", {
          description: "Update a machine's worker",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the machine"), Argument.optional),
            all: Flag.Boolean("all").pipe(Flag.withDescription("Update every online machine"), Flag.withDefault(false)),
            to: Flag.String("to").pipe(
              Flag.withDescription(
                "Worker version to update to, such as 0.2.0 (default: the one this server recommends)",
              ),
              Flag.optional,
            ),
            force: Flag.Boolean("force").pipe(
              Flag.withDescription("Stop running commands and port forwards instead of waiting for them"),
              Flag.withDefault(false),
            ),
            wait: Flag.Boolean("wait").pipe(
              Flag.withDescription("Wait until each machine reconnects on the new version"),
              Flag.withDefault(false),
            ),
          },
        }),
      ],
    }),
    Spec.make("pair", {
      description: "Print one-time links to connect a browser or app",
      params: {
        url: serverURLFlag("Use an external HTTP(S) server URL in pairing links"),
        remote: Flag.Boolean("remote").pipe(
          Flag.withDescription(
            "Pair through the OpenTunnel remote address, enabling remote access if needed (exposes the server to the internet)",
          ),
          Flag.withDefault(false),
        ),
        yes: Flag.Boolean("yes").pipe(
          Flag.withAlias("y"),
          Flag.withDescription(
            "Accept exposing the server to the internet when --remote enables remote access for the first time (required without an interactive terminal)",
          ),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("serve", {
      description: "Start the v2 API and web server",
      params: {
        hostname: Flag.String("hostname").pipe(Flag.optional),
        port: Flag.Int("port").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }))),
          Flag.optional,
        ),
        cors: Flag.String("cors").pipe(
          Flag.withSchema(Schema.NonEmptyString),
          Flag.withDescription("Additional allowed CORS origin (repeat for multiple origins)"),
          Flag.atLeast(0),
        ),
        service: Flag.Boolean("service").pipe(Flag.withDefault(false)),
        stdio: Flag.Boolean("stdio").pipe(Flag.withDefault(false)),
        ...ObjectivesParams,
      },
    }),
  ],
})

export const Commands = Root
