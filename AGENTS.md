- After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client` (it also regenerates the Rust client's API files in `packages/cli-rs`, which needs `rustfmt`). Do not edit generated client files directly.
- Keep `@opencode/ai` (`packages/ai`) and `opencode-ai` (`packages/ai-rs`) in sync at all times; see `packages/ai/AGENTS.md` and `packages/ai-rs/AGENTS.md`.
- Keep runtime dependencies directed from Schema to Core and Protocol, then from Core and Protocol to Server. Client runtime code may depend on Schema and Protocol but never Core or Server; `sdk` composes Client, Core, and Server.
- This repository does not use Changesets. Do not add `.changeset` files; follow the existing release workflow instead.
- The default branch is `dev`. Base branches and worktrees on `origin/dev`, target PRs at `dev`, and diff against `origin/dev` unless told otherwise.

## Live TUI Testing

- Run `bun run dev:live` from a development worktree to test its TUI against the currently elected `opencode` background server and live sessions.
- Pass a directory after the script when needed, for example `bun run dev:live /path/to/project`.
- The script discovers the server with `opencode service status`, injects its private local credential from `opencode service get password`, and uses the `dev` TUI storage channel so tabs and other client-local state match the installed client.
- Prefer `dev:live` over plain `bun run dev` for this workflow. An implicit managed-service connection may replace the live server when the worktree client version differs; explicit `--server` warns and continues without replacing it.

## Live Desktop Diagnostics

- When attaching Playwright to a running desktop app, use `chromium.connectOverCDP(endpoint, { noDefaults: true })`.
- Without `noDefaults`, Playwright applies light-mode media emulation during attachment. An app following the system theme then flashes light until the connection closes. The option also preserves the existing focus and other media preferences.
- Do not emulate a color scheme or reduced-motion preference on the user's live window unless explicitly requested; use an isolated test context for those scenarios.

## TUI Stories

- When a user asks for a TUI story, add a fixture-driven story under `packages/tui/src/feature-plugins/system/storybook` and register it in `index.tsx`.
- Render the real production component rather than a visual copy. Keep submissions and other side effects local to the story so it is safe to explore repeatedly.
- Expose the meaningful state dimensions through story keybindings and list them in `StoryFooter`; include a reset command when combinations can leave the fixture in a confusing state.
- Run a specific story with `OPENCODE_STORY=<story-id> bun run dev:live` from the development worktree, and exercise narrow and wide terminal sizes when layout is relevant.

## TUI Theme Tokens

- Choose theme tokens by semantic role, not by their current color. Do not use raw `theme.hue` values or borrow an unrelated semantic token to achieve a preferred appearance.
- Use `text.feedback` and `background.feedback` only for outcome or status feedback such as errors, warnings, success messages, and informational messages. Use `formfield` states for form-control text, ordinals, and selection markers, and `action` states for actions.
- If the theme does not expose a token for the required semantic role, extend the theme schema, defaults, resolution, and types with that role before using it in a component. Do not repurpose the nearest-looking existing token.
- When changing the public theme token surface, verify the built-in light and dark defaults and the custom-theme fallback path in addition to the affected TUI component.

## Cross-Surface Coherence (TUI ↔ Web/Desktop)

- Every user-facing feature (slash commands and aliases, server-backed settings, session control workflows, and status/approval dialogs) must maintain functional parity across Terminal (`packages/tui`, `packages/cli`) and Web/Desktop (`packages/app`, `packages/gui-plugins`, `packages/desktop`), or declare an explicit platform exception in `packages/schema/src/surface-parity.ts` (`SLASH_COMMAND_PARITY` / `SHARED_SERVER_SETTINGS`).
- Shared contracts (`Rpc.define` definitions, `session.metadata.*` view schemas/normalizers, and parity manifests) belong in `@opencode/schema` (such as `antigravity.ts`, `dynamic-context.ts`, `objectives.ts`, `surface-parity.ts`). Never duplicate `Rpc.define` or `normalizePrimaryObjectiveView` inside UI packages (`tui`, `app`, `gui-plugins`, `desktop`).
- Never use `globalThis.__OPENCODE_*` variables to communicate backend state to any UI package. Propagate dynamic runtime state (such as dynamic context limits) via canonical `@opencode/protocol` / `Rpc` + SSE events (`model.updated`, `session.metadata.updated`, etc.) and `@opencode/client`.
- `bun script/check-surface-parity.ts` (included in `bun run lint` and `bun run check`) enforces slash command/alias parity, shared server setting coverage, and UI contract isolation. Run `bun run lint:changed` before finishing changes in GUI packages.

## Branch Names

Use a short branch name of at most three words, separated by hyphens. Do not use slashes or type prefixes such as `feat/` or `fix/`.

Examples: `session-recovery`, `fix-scroll-state`, `regenerate-sdk`.

## Commits and PR Titles

Use conventional commit-style messages and PR titles: `type(scope): summary`.

Valid types are `feat`, `fix`, `docs`, `chore`, `refactor`, and `test`. Scopes are optional and must be a single `[a-zA-Z0-9-]+` package or area name (for example `core`, `opencode`, `tui`, `app`, `desktop`, `sdk`, or `plugin`). Do not use comma-separated or multi-package scopes such as `feat(app,desktop):` — pick the primary package or omit the scope.

Examples: `fix(tui): simplify thinking toggle styling`, `docs: update contributing guide`, `chore(sdk): regenerate types`.

## Pull Requests

- Before opening or updating a PR, load the `pull-request` skill in `.opencode/skills/pull-request`.
- Always use `.github/pull_request_template.md` verbatim, keeping all five required `###` headings (`### Issue for this PR`, `### Type of change`, `### What does this PR do?`, `### How did you verify your code works?`, `### Checklist`), checking at least one `Type of change` box and both `Checklist` boxes. Keep the write-up brief.
- `fix`, `chore`, and `test` PRs must reference an existing issue (`Closes #<number>` or `Fixes #<number>`) under `### Issue for this PR`; `feat`, `docs`, and `refactor` PRs are exempt.
- Keep each PR focused on one logical change. Split large or multi-feature diffs before opening; review automation closes oversized multi-feature PRs.
- For UI changes, include before/after screenshots or a short recording when practical.

## Style Guide

### General Principles

- Keep things in one function unless composable or reusable
- Validate unknown values once at the boundary that owns them. Pass typed values inward instead of repeating `typeof value === "object"` and property-existence checks. Do not defensively revalidate values already guaranteed by a schema, constructor, or internal type.
- Do not extract single-use helpers preemptively. Inline the logic at the call site unless the helper is reused, hides a genuinely complex boundary, or has a clear independent name that improves the caller.
- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Avoid `try`/`catch` where possible
- Avoid using the `any` type
- Use Bun APIs when possible, like `Bun.file()`
- Rely on type inference when possible; avoid explicit type annotations or interfaces unless necessary for exports or clarity
- Prefer functional array methods (flatMap, filter, map) over for loops; use type guards on filter to maintain type inference downstream
- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent.js"`) when adding a new config module.
- In Effect generators, bind services to named variables before calling methods. Do not use nested service yields such as `yield* (yield* Foo.Service).bar()`.

Reduce total variable count by inlining when a value is only used once.

```ts
// Good
const journal = await Bun.file(path.join(dir, "journal.json")).json()

// Bad
const journalPath = path.join(dir, "journal.json")
const journal = await Bun.file(journalPath).json()
```

### Destructuring

Avoid unnecessary destructuring. Use dot notation to preserve context.

```ts
// Good
obj.a
obj.b

// Bad
const { a, b } = obj
```

### Imports

- Never alias imports. Do not use `import { foo as bar } from "..."` or renamed imports like `resolve as pathResolve`.
- Never use type-position `import("...")` references such as `Schema.declare<import("@opencode/plugin/effect/plugin").Plugin["effect"]>`. Only when two imports genuinely collide on a name and no other option exists, an aliased type import (`import type { Plugin as PluginDefinition } from "..."`) is permitted as a last resort — still strongly preferred not to.
- Never use star imports. Do not use `import * as Foo from "..."` or `import type * as Foo from "..."`.
- If a namespace-style value is needed, import the module's own exported namespace by name, for example `import { Project } from "@opencode/core/project"`, then reference `Project.ID`.
- Prefer dynamic imports for heavy modules that are only needed in selected code paths, especially in startup-sensitive entrypoints. Destructure dynamic import bindings near the top of the narrowest scope that needs them so they read like normal imports. Avoid inline chains such as `await import("./module").then((mod) => mod.value())` or `(await import("./module")).value()`. Keep branch-specific imports inside the branch that needs them to preserve lazy loading.

### Variables

Prefer `const` over `let`. Use ternaries or early returns instead of reassignment.

```ts
// Good
const foo = condition ? 1 : 2

// Bad
let foo
if (condition) foo = 1
else foo = 2
```

### Control Flow

Avoid `else` statements. Prefer early returns.

```ts
// Good
function foo() {
  if (condition) return 1
  return 2
}

// Bad
function foo() {
  if (condition) return 1
  else return 2
}
```

### Complex Logic

When a function has several validation branches or supporting details, make the main function read as the happy path and move supporting details into small helpers below it.

```ts
// Good
export function loadThing(input: unknown) {
  const config = requireConfig(input)
  const metadata = readMetadata(input)
  return createThing({ config, metadata })
}

function requireConfig(input: unknown) {
  ...
}
```

- Keep helpers close to the code they support, below the main export when that improves readability.
- Do not over-abstract simple expressions into many single-use helpers; extract only when it names a real concept like `requireConfig` or `readMetadata`.
- Do not return `Effect` from helpers unless they actually perform effectful work. Synchronous parsing, validation, and option building should stay synchronous.
- Prefer Effect schema helpers such as `Schema.UnknownFromJsonString` and `Schema.decodeUnknownOption` over manual `JSON.parse` wrapped in `Effect.try` when parsing untrusted JSON strings.
- Add comments for non-obvious constraints and surprising behavior, not for obvious assignments or control flow.

### Schema Definitions (Drizzle)

Use snake_case for field names so column names don't need to be redefined as strings.

```ts
// Good
const table = sqliteTable("session", {
  id: text().primaryKey(),
  project_id: text().notNull(),
  created_at: integer().notNull(),
})

// Bad
const table = sqliteTable("session", {
  id: text("id").primaryKey(),
  projectID: text("project_id").notNull(),
  createdAt: integer("created_at").notNull(),
})
```

### Experimental API

- An experimental endpoint lives at `/api/experimental/<group>/...`, its OpenAPI identifier is `experimental.<group>.<method>`, and it lands in the SDK as `client.experimental.<group>.<method>`. Its description says "Experimental: may change without compatibility guarantees."
- `packages/protocol/test/experimental-identifiers.test.ts` enforces the path and identifier match in both directions; the SDK namespace follows from the path.
- An experimental field or parameter on a stable endpoint goes under an `experimental` key (`experimental.<name>`), the same way config does (`config.experimental.*`).
- New endpoints and new default behaviors start experimental.
- To graduate one, move the route out of `/api/experimental`, drop the `experimental.` prefix, and note it in `CHANGELOG.md`.
- Experimental HTTP routes change without aliases: rename or remove the route, then update the callers.
- A breaking move of shipped SDK or plugin API (including moving it under `experimental`) keeps the old path and type names as deprecated aliases of the new ones until the next minor, each marked `@deprecated` with the replacement and "Removed in the next minor". Generated SDK moves get them from the codegen (`compile(..., { aliases: true })` in `packages/client/script/generate.ts`), not by hand.
- Experimental plugin hooks are named `experimental.*` (`experimental.ws.handshake`).

### Feature Flags

- When you open a PR, decide whether the change needs a flag: new user-visible behavior, risky core changes, and anything not ready to release get one; fixes, refactors, docs and tests do not.
- Gate risky behavior, or behavior that lands over several PRs, with a key and a description in `packages/schema/src/config/flag.ts`, and read it with `Flag.enabled("<key>")` from `@opencode/core/flag`.
- Flags default to on in local and dev builds and off in releases, except `optInOnly` flags (such as `todo`), which require an explicit `OPENCODE_FLAGS=<key>` or `experimental.<key>: true` in every build.
- Say in the PR body which flag guards the change. The reserved switches `OPENCODE_FLAGS=all` and `experimental.all_flags: true` skip opt-in-only flags; use `all,-<key>` or `experimental.<key>: false` to opt out within the respective source.
- Ship a feature by deleting its flag and the checks that read it.

## Testing

- Avoid mocks as much as possible, you shouldn't be using globalThis.\* at all unless it's the only option.
- Test actual implementation, do not duplicate logic into tests
- Tests cannot run from repo root (guard: `do-not-run-tests-from-root`); run from package directories such as `packages/core`.
- Before writing or changing tests, read the matching skill in `.opencode/skills`: `unit-tests` (bun test), `tui-tests` (OpenTUI renderer tests), `app-e2e-tests` (Playwright in `packages/app/e2e`) or `component-tests` (Playwright on Lab pages, `packages/lab`). They cover what has made tests slow or flaky in CI.

## Checks

- Run `bun run check` from the repository root as the canonical full lint and type-check verification.
- When changing files in GUI packages (`packages/app`, `packages/desktop`, `packages/gui-plugins`, `packages/plugin/src/gui`, `packages/ui`, `packages/session-ui`), also run `bun run lint:changed`. `bun run check` does not run it, while CI's `typecheck` job runs `bun run lint:changed HEAD^1` and fails on warn-level `anti-slop` oxlint diagnostics.
- During focused iteration, run `bun typecheck` from the affected package directory (for example, `packages/core`). Never run `tsc` directly.
- Local `typecheck` scripts use `bun check`. CI and package publishing run `typecheck:tsc`, which uses the official TypeScript compiler (`@typescript/native`). When the two disagree, `tsc` is the source of truth; reproduce with `bun run typecheck:tsc` from the package directory.
- `bun check` aims to match TypeScript 7.1, not the `7.0.2` that `process.versions.typescript` reports (oven-sh/bun#46536). When `bun check` and `tsc` from the pinned `@typescript/native` report different errors, file a minimal, dependency-free repro at https://github.com/oven-sh/bun/issues, with the output of both. `bun check` writes no declaration files, so declaration-emit errors such as TS5088 or TS2883 are expected to appear only in `tsc`; do not report those.

## Plugin Loading

- Plugins load asynchronously. Server handlers never wait for them (`Plugin.awaitActivation`), never retry until something appears, and never turn slow plugins into a timeout or 503. This applies to reads and to actions such as `generate.*`, `rpc.call`, `vcs.init` and `websearch.query`.
- The server answers with what is loaded now: lists may be empty or partial on a cold Location, and an action whose model, provider or RPC hasn't loaded yet fails with not-found. That is expected, not a bug to fix on the server.
- Clients are responsible for making sure what they need is loaded before they call. Long-lived clients refresh on the matching `*.updated` event (`model.updated`, `agent.updated`, `skill.updated`, `integration.updated`, `plugin.updated`, ...). One-shot clients (CLI commands, ACP, SDK callers) wait on their side, for example by polling `plugin.list` or the entry they need. See `packages/cli/src/services/plugin-startup.ts`.
- Running the hooks that are registered and waiting for their result is fine (for example `hooks.trigger("session", "http.request", ...)`). What is not allowed is waiting for plugins to load first: if the plugin that adds a hook hasn't loaded yet, the call runs without that hook.

## Session Core

- Keep durable events minimal: record irreducible new facts and do not repeat state derivable by folding the ordered aggregate history. Enrich projections and read models with previous or derived state when consumers need self-contained views.
- Keep durable prompt admission separate from model execution. `Session.prompt(...)` publishes `session.inbox.enqueued`, whose projection inserts one durable `session_inbox` row, before scheduling advisory `SessionExecution.wake(sessionID)` unless `resume: false` requests admit-only behavior. Delivery publishes `session.inbox.delivered`; its projection consumes the inbox row and inserts the visible message in the same transaction. `session_inbox` stores only unconsumed work.
- Reusing a Session ID adopts the existing Session. Reusing a user or synthetic inbox item ID is idempotent when Session and type match: the first admission wins and the retried payload, metadata, and delivery mode are ignored, whether the item is still pending or already delivered (reconciled from the projected message without retained enqueue history). Cross-Session or cross-type reuse fails. Control items keep their operation-specific conflict behavior.
- Keep `SessionExecution` process-global and Session-ID based. Its local implementation owns the process-local Session coordinator and discovers placement through `SessionStore` plus `LocationServiceMap.get(session.location)` only when a drain starts; no layer should take a Session ID. Interruption targets the active process-local ownership chain for that Session; interruption of a known but idle or locally unowned Session is a no-op, while the public API rejects an unknown Session.
- Keep `SessionRunner`, model resolution, tool registry, permissions, and filesystem Location-scoped. Omitted `Location.workspaceID` means implicit-local placement; explicit workspace identity remains reserved for future placement semantics.
- Each step is one explicit `llm.stream` call that continues from reloaded history. Do not add an in-memory tool loop.
- Keep local Session drains process-local until clustering is implemented. `SessionRunCoordinator` joins explicit same-Session resumes, coalesces prompt wakeups, and allows different Sessions to run concurrently. A write-ahead execution claim marks a process-local busy period for restart recovery: terminal completion, failure, or user interruption releases it, while shutdown interruption and process death preserve it. Startup recovery resumes claimed Sessions with durable per-execution attempt accounting. Running subagent Jobs own recovery of the children they represent. The claim is a recovery marker, not clustered ownership, fencing, or an exactly-once guarantee.
- Keep delivery vocabulary explicit. Prompts steer by default. At safe step boundaries, steered compaction takes priority up to the first steered move control; other steers retain enqueue order. At an idle boundary, steers take priority; otherwise exactly one queued item delivers before the runner reevaluates continuation. Inbox items may be cancelled or changed between queue and steer before delivery. Promoting new user input resets the selected agent's step allowance; a batch of steers resets it once.
- One step is one logical LLM call; its durable record covers only the model-visible span. Do not write "provider turn", and do not use bare "turn" for a single call: "turn" is reserved for the future assistant-turn unit containing all steps from prompt promotion until the session would go idle.
- Keep event replay ownership separate from clustered Session execution ownership.

---

## Fork Maintenance & Upstream Sync (`sjseo298/opencode`)

> **Mandatory Reading Before Sync or Fork Changes:**
> - [`ARCHITECTURE.md`](ARCHITECTURE.md) — Monorepo layers, Effect 4 architecture, HttpApi codegen, and Session Core event sourcing.
> - [`UPSTREAM_SYNC.md`](UPSTREAM_SYNC.md) — Living divergence index (A1–A15), conflict hotspots (§4), and automated snapshot generator (`scripts/update-sync-guide.sh`).
> - [`AGENT_METHODOLOGY.md`](AGENT_METHODOLOGY.md) — Full specification of the fork's Objectives Protocol (*Protocolo de Objetivos*).

### Fork Identity

| Item | Value |
|---|---|
| Fork (`origin`) | `https://github.com/sjseo298/opencode.git` |
| Upstream (`upstream`) | `https://github.com/anomalyco/opencode.git` |
| Tracking branch | `dev` (tracks `origin/dev`, syncs from `upstream/dev`) |
| Orchestrator | `llamacppselector` (`OpenCodeBridge` + `EngineUpdater.Component.opencode`) |

### Fork Improvements Over Upstream (MUST BE PRESERVED)

Every upstream sync MUST preserve all fork capabilities listed below (see [`UPSTREAM_SYNC.md`](UPSTREAM_SYNC.md) §2 for the full file-level map):

1. **Protocolo de Objetivos (Hierarchical Objectives Engine — Core + TUI + Web)**:
   - Mandatory planning rule, strict plan-before-execute order, dynamic secondary/tertiary objective discovery, `objective_manage` tool using `Schema.Union` for all actions (`set_primary` with batch `secondaries`, `add_secondary`, `update_secondary`, `list`, `update_dod`, `complete_primary`) and states (`pending`, `exploring`, `blocked`, `resolved`, `discarded`, `cancelled`), plan-approval dialog (`dialog-plan-approval.tsx`), unattended mode (`--objectives-unattended`, `OPENCODE_UNATTENDED=true`, `OPENCODE_OBJECTIVES_UNATTENDED=true`), and post-compaction resilience (`ctx.session.hook("compaction")` + `ctx.session.hook("context")`).
   - Key files: `packages/core/src/plugin/builtin/{hierarchical-objectives.ts,objectives-model.ts,objectives-embeddings.ts,objectives-persistence.ts,objectives-external.ts,compaction-todo.ts,subagent-mandatory-instruction.ts,loop-guard.ts}`, `packages/core/src/mcp/objectives-server.ts`, `packages/server/src/objectives-mcp-route.ts`, `packages/cli/src/commands/handlers/mcp/serve.ts`, `packages/core/src/session/system-prompt.ts`, `packages/tui/src/feature-plugins/sidebar/objectives.tsx` (`SidebarObjectives` registered in `packages/tui/src/plugin/builtins.ts`), `packages/gui-plugins/src/objectives/tab.tsx`, `AGENT_METHODOLOGY.md`.
2. **Subagent Concurrency Policy**:
   - Subagent delegation guidance (`subagent-mandatory-instruction.ts`, `llamacpp-context.ts`, `system-prompt.ts`) enforcing `max_subagents = slots - 1` reported via `/props` and `/status`, delegating medium/divisible subtasks to avoid exhausting subagent context.
3. **Embedded Plugin Build Pipeline & V2 Plugin API**:
   - `packages/cli/script/embed-plugins.ts` MUST preserve `EMBEDDED_PLUGINS` (`["loop-guard", "hierarchical-objectives", "compaction-todo", "subagent-mandatory-instruction", "llamacpp-context"]`) and detection for `export default Plugin.define(...)`.
   - All plugins in `.opencode/plugins/` MUST use the V2 `@opencode/plugin` API (`Plugin.define({ id, setup })`) — never bare exported functions or legacy `@opencode-ai/plugin` imports — and must not be duplicated as relative file paths in `opencode.jsonc`.
4. **Dynamic `llama.cpp` / Local Provider Integration, Unified KV & Compaction**:
   - `llamacpp-context.ts`, `unified-kv.ts`, `context_budget` & `session_compact` tools, 256k Qwen default context window, reasoning variants & thinking toggle imported from `/v1/models`, KV prefix preservation & context-capped compaction recovery, and live context usage display in the TUI footer (`packages/tui/src/feature-plugins/prompt/footer.tsx`, `subagent-footer.tsx`).
5. **Local Multimodal Image/Video Generation, Remote Media Gate & Alibaba Token Plan Integration**:
   - Keyless local image generation (`llamacppselector` SD proxy) with progress/cancellation, `generate_image` explicit `width`/`height`, required explicit `model` selection on `generate_image`/`generate_video`, mechanical remote media approval gate (`packages/schema/src/media-gate.ts`, `packages/core/src/tool/media-remote-gate.ts`, local-only session/config enforcement with edit-vs-create model preference, YOLO `autoApproveAnswer` parity in TUI/Web, and `OPENCODE_MEDIA_DIR` / `Downloads` / repo default output path), on-demand image/video model discovery, and Alibaba Token Plan commands (`/alibabaLogin`, `/alibabaUsage`, `/alibabaDiscounts`, video generation).
6. **Cross-Surface Coherence (TUI ↔ Web/Desktop) & Shared Contracts**:
   - Single-source contracts in `packages/schema/src/{dynamic-context.ts,objectives.ts,surface-parity.ts}`, machine host badge in Web titlebar/tab title, and automated enforcement via `bun script/check-surface-parity.ts`.
7. **Fork Tooling & Build Scripts**:
   - `build.sh`, `scripts/opencodeplus` (`opencodeplus.py`, including auto-starting local `browse` relay in web mode), `scripts/resolve-conflicts.py`, `scripts/llm_monitor.py`, `scripts/update-sync-guide.sh`, `scripts/config/opencode.jsonc`, and `UPSTREAM_SYNC.md`.
8. **`home_memory` (Memory maintenance) Passive Idle Sensing, Visual Prompt & Interactive Review (SYNC WATCHPOINT)**:
   - Upstream spawns a hidden silent daily background `"Memory maintenance"` session that unexpectedly occupies a local `llama-server` slot and edits files behind the user's back.
   - **MUST BE PRESERVED ON EVERY UPSTREAM SYNC**:
     - Keep `"home_memory"` enabled by default in `dev`/local builds (NOT in `optInOnly` in `packages/schema/src/config/flag.ts`), because the fork removes the silent background execution completely and replaces it with zero-cost passive idle sensing.
     - Keep the silent background auto-prompt loop removed from `packages/core/src/plugin/home-memory.ts`; instead preserve continuous passive sensing against the configurable idle window (`experimental.home_memory_idle_minutes`, default `10` min, requiring zero active sessions and no session activity for the full window), the daily visual prompt (`promptPending` + `dismissPrompt`), the once-per-day manual trigger (`runNow`), and the visible non-archived interactive proposal-first review session (which lists proposed additions/omissions across Memory, Docs, Scripts, and Skills and never modifies files until the user confirms).
     - Keep `HomeMemoryRpc` in `packages/schema/src/home-memory.ts`, `experimental.home_memory` and `experimental.home_memory_idle_minutes` in `Config.Patch` (`packages/schema/src/config.ts` + `packages/core/src/config.ts`) and `SHARED_SERVER_SETTINGS` (`packages/schema/src/surface-parity.ts`), and the visual prompt + Settings controls (toggle, idle window selector, manual run, file inspector & cleaner) in both TUI (`packages/tui/src/app.tsx`, `packages/tui/src/component/dialog-config.tsx`) and Web/Desktop (`packages/app/src/shell/shell.tsx`, `packages/app/src/settings/general/{controllers.ts,general.tsx}`).
9. **Antigravity CLI (`agy`) Usage & Unified Subscriptions Views (SYNC WATCHPOINT)**:
   - The builtin `opencode.agy.usage` (`packages/core/src/plugin/builtin/agy-usage.ts`) runs the local `agy usage --json` CLI (60s TTL cache, 15s timeout, missing-binary/needsAuth total error handling) and is fully independent from the OAuth `antigravity` builtin; the contract `AgyUsageRpc` (`id: "agy.usage"`, method `usage`) plus the weekly + 5h pacing math (remaining/used %, reset countdowns, anti-waste daily/hourly targets, pace verdicts) live only in `packages/schema/src/agy-usage.ts` — UI packages must consume `AgyUsage.summarizeGroup`/`computeBucketPacing`/`formatCountdown` unchanged and never recompute pacing.
   - **MUST BE PRESERVED ON EVERY UPSTREAM SYNC**:
     - Keep the registrations union-merged: `AgyUsagePlugin` and `CopilotUsagePlugin` in `packages/core/src/plugin/builtin/index.ts` and `AgyUsagePlugin.Plugin` / `CopilotUsagePlugin.Plugin` in `packages/core/src/plugin/internal.ts` (`pre` array, next to `AlibabaUsagePlugin.Plugin`). `opencode.copilot.usage` (`packages/core/src/plugin/builtin/copilot-usage.ts`, contract `packages/schema/src/copilot-usage.ts` with `CopilotUsageRpc`) reads the active `github-copilot` integration credential (`refresh || access` + `enterpriseUrl`), queries `/copilot_internal/user` (60s TTL cache, 10s timeout, total error/`needsAuth` handling), and reuses `AlibabaUsage.computeBudgetBreakdown` for monthly pacing across all 4 Subscriptions surfaces (TUI `/subscriptions`, TUI `SidebarSubscriptions`, Web `DialogSubscriptions`, and Web `packages/gui-plugins/src/subscriptions`).
     - Keep the `subscriptions.view` entry in `SLASH_COMMAND_PARITY` (`packages/schema/src/surface-parity.ts`) at `surfaces: ["tui", "web"]`, and the four surfaces intact: TUI `/subscriptions` dialog (`packages/tui/src/feature-plugins/subscriptions/`) + always-visible `SidebarSubscriptions` (`packages/tui/src/feature-plugins/sidebar/subscriptions.tsx`, slot `sidebar.content`, registered in `packages/tui/src/plugin/builtins.ts`), Web/Desktop `DialogSubscriptions` (`packages/app/src/providers/subscriptions/`, `providerCommand` in `packages/app/src/composer/commands.tsx`, en/es i18n keys) and the persistent `subscriptions` side panel (`packages/gui-plugins/src/subscriptions/`, `BuiltinPanel` registered in `packages/gui-plugins/src/renderer.ts`).
     - Whenever `renderer.ts` builtins change, update the source-checked `<!-- source: src/renderer.ts#builtins -->` block in `packages/gui-plugins/README.md` in the same commit — `bun script/sdk-docs.ts` (part of `bun run check` and the husky pre-push hook) fails on drift.
     - Alibaba Token Plan keeps its own monthly algorithm (`AlibabaUsage.computeBudgetBreakdown`); do not replace or share it with the `agy` weekly/5h pacing — the unified views call both unchanged.
     - The `/terminalAgy` parity command and Web UI menu entries must also survive upstream syncs: keep `AGY_TERMINAL_TITLE` / `AGY_TERMINAL_COMMAND` in `packages/schema/src/persistent-pty.ts`, the `terminal.agy` entry in `SLASH_COMMAND_PARITY`, the TUI command in `packages/tui/src/component/session-frame.tsx` (with `newTerminal({ title, initialInput })` in `context/session-terminals.tsx` and the `!restored || !size` pending-input drain in `component/terminal-pane.tsx`, suite `packages/tui/test/session-terminal-agy.test.tsx`), and the Web/Desktop counterpart in `packages/gui-plugins/src/terminal/{renderer.tsx,model.ts,terminal.tsx,props.ts,panel.tsx,i18n/en.ts,i18n/es.ts}` (`AGY_TERMINAL_OPTIONS` shared across the `/terminalAgy` slash command, `session.panel` `+` menu item `id: "agy"`, `home.project.menu`, and `session.location.branch.menu`, plus the one-shot per-PTY initial input queue on top of `connection-machine.ts`'s native `pendingInput` buffer, suite `agy terminal` in `model.test.ts`).
10. **Per-Session Subscription Quota Tracking (`session.metadata.subscriptionQuota`) (SYNC WATCHPOINT)**:
    - The builtin `opencode.subscription.quota` (`packages/core/src/plugin/builtin/subscription-quota.ts`, registered in `packages/core/src/plugin/builtin/index.ts` and `internal.ts` next to `AlibabaUsagePlugin`/`AgyUsagePlugin`/`CopilotUsagePlugin`) persists per-root-session quota consumption automatically: hooks `prompt` -> `spanStart` and `experimental.idle` -> `spanEnd`, subscribes to `PersistentPty.Added`/`Updated`/`Removed` on `Bus.Service` to capture the Antigravity baseline immediately when `/terminalAgy` opens (independent of any plan or OpenCode LLM turn) and the final delta when it closes, supports `minIntervalMs` throttling on `SubscriptionQuotaRpc.refresh` (guaranteeing immediate capture when `agy` baseline is missing), and is triggered fire-and-forget from `ObjectivesMcpRoute` on session-scoped MCP calls (`createSession`, `getStatus`, `getConversation`, `postMessage`, `applyPlanningAction`, `exportReport`). RPC reads run via `ctx.rpc(AlibabaUsageRpc).tokenPlan` + `ctx.rpc(AgyUsageRpc).usage` + `ctx.rpc(CopilotUsageRpc).usage` in parallel with per-provider failure isolation, one serialized writer per `sessionID` (`KeyedMutex` + fork-detached capture), subagent sessions (`parentID`) excluded, and pre-existing metadata keys merged back because `MetadataUpdated` replaces the whole object.
    - ALL span/anchor/reset math lives ONLY in the shared contract `packages/schema/src/subscription-quota.ts` (`SubscriptionQuota.normalize/capture/observeTracker/summarize/formatDelta`, versioned `InfoSchema`). Core, TUI and Web/Desktop views must consume it unchanged and never recompute deltas, clamps or pacing.
    - Views render the session delta from the synced store without new endpoints: TUI `SidebarSubscriptions` reads `context.data.session.get(props.sessionID)?.metadata?.subscriptionQuota` (`packages/tui/src/feature-plugins/sidebar/subscriptions.tsx`) and Web/Desktop `SubscriptionsTab` reads `props.session.server.data.session.get(props.session.id)?.metadata` (`packages/gui-plugins/src/subscriptions/{state,tab}.tsx`, i18n key `alibaba.sessionDelta` in en/es); keep TUI <-> Web parity and identical `formatDelta` strings on every upstream sync.
    - It coexists with (does not replace) `session.metadata.alibabaQuota` and the footer's existing Alibaba polling.
11. **Canonical `GEMINI.md` Auto-Sync for Antigravity (SYNC WATCHPOINT)**:
    - The fork owns the machine-level Antigravity rules as an embedded canonical copy in `packages/core/src/antigravity/gemini-rules.ts` (`GEMINI_RULES_MARKDOWN`, `targets()`, idempotent `sync()`), covering: mandatory OpenCode connection via MCP `opencode-objectives`, mandatory full `AGENTS.md` + main architecture documentation reading before proposing code changes in new sessions, offering the most recent session as the first choice when connecting, always writing informative messages into the OpenCode session with `objectives_post_message` (especially during planning), and the session self-identification clause: OpenCode-created persistent terminals receive `OPENCODE_SESSION_ID` / `OPENCODE_SESSION_DIRECTORY` (injected by `PersistentPty.create` in `packages/core/src/persistent-pty/index.ts`, injection wins over caller env), which must be checked FIRST to determine the owning session before falling back to `objectives_list_sessions`, with `objectives_get_conversation` (budgeted MCP conversation reader: `scope since_compaction|full`, `tools none|summary|bash|all`, pure formatter `packages/core/src/mcp/conversation-format.ts`, handler `adapter.getConversation` in `packages/server/src/objectives-mcp-route.ts` reusing `followHandoff` via `resolveTargetSessionID`, documented in the live guide `objectives-external.ts`) for resuming pending work.
    - **MUST BE PRESERVED ON EVERY UPSTREAM SYNC**: keep the startup hooks in `packages/server/src/process.ts` (`ServerProcess.start` calls `GeminiRules.sync()` and `UnwantedSkills.prune()` via `Effect.tryPromise` before binding, skipped under `simulation`, failures degraded to `Effect.logWarning`), the `OPENCODE_GEMINI_SYNC=off|0|false` opt-out, the write targets `~/.gemini/config/GEMINI.md` (primary, created if missing) and `~/.gemini/GEMINI.md` (only when already present), the unwanted-skill pruner in `packages/core/src/antigravity/unwanted-skills.ts` (`UNWANTED_SKILL_PREFIXES = ["bailian"]`, `OPENCODE_PRUNE_BAILIAN_SKILLS=off|0|false` opt-out, removing `bailian*` symlinks/directories from OpenCode and Antigravity/Gemini skill folders without touching `~/.bailian/skills` or unrelated skills), and the unit suites `packages/core/test/antigravity/{gemini-rules,unwanted-skills}.test.ts`.
    - TUI companion behavior: the right docked pane in `packages/tui/src/component/session-frame.tsx` (Objectives sidebar alone, Sidebar/Terminal tabs, plugin panels) is always resizable through one `PaneResizeHandle` (`id="right-pane-resize-handle"`) sharing `layout.paneWidth` persistence; preserve this in every upstream sync of `session-frame.tsx`, `ui/pane-resize-handle.tsx` and `test/component/right-pane-tabs.test.tsx`.

### Upstream Sync Procedure (Mandatory for Any Agent)

1. **Pre-Flight (Bun Version + Fast-Exit Check)**:
   ```sh
   git status --short
   git fetch upstream dev
   git rev-list --count HEAD..upstream/dev
   ```
   - Check `packageManager` in `upstream/dev:package.json`; upgrade Bun first if upstream requires a newer version.
   - **Fast-exit**: If commit count is `0` and `./packages/cli/dist/cli-darwin-arm64/bin/opencode --version` + `./scripts/opencode --version` are healthy and aligned with `HEAD`, stop immediately.
2. **Merge & Conflict Resolution**:
   ```sh
   git merge --no-edit upstream/dev
   ```
   Follow [`UPSTREAM_SYNC.md`](UPSTREAM_SYNC.md) §4 strictly:
   - `bun.lock`: take upstream, then run `bun install`. Never hand-merge lockfiles.
   - `packages/client/src/**/generated/*`: **never hand-edit** — run `bun run generate` from `packages/client`.
   - Registries (`packages/core/src/plugin/internal.ts`, `packages/tui/src/plugin/builtins.ts`) and config surface (`packages/core/src/config.ts`, `normalize.ts`, `packages/schema/src/config.ts`): **Union merge** (keep both upstream and fork entries).
   - Fork-only files (`UPSTREAM_SYNC.md` §2 `FORK-NEW`) and this `Fork Maintenance & Upstream Sync` section in `AGENTS.md`: **Fork wins**.
   - Ensure zero conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) remain.
3. **Mandatory Build — Ready-to-Use Binary**:
   **Never finish a sync with only a git merge.** Always run `build.sh --skip-sync` so `packages/cli/dist/cli-darwin-arm64/bin/opencode` and `./scripts/opencode` are freshly compiled, linked, and ready to use for the new `HEAD`:
   ```sh
   bash ./build.sh --skip-sync
   ```
4. **Mandatory Verification & Tests**:
   ```sh
   ./packages/cli/dist/cli-darwin-arm64/bin/opencode --version && ./scripts/opencode --version
   bun run check
   (cd packages/tui && bun test test/feature-plugins/sidebar-objectives.test.tsx)
   ```
   (Note: `bash ./build.sh --skip-sync` automatically runs the builtin plugin test suite — 238+ tests — and typecheck.)
   Confirm zero failed plugins when running `opencode` / `/plugins`.
   If `bun run check` reports a new upstream TUI slash command missing from `SLASH_COMMAND_PARITY`, add it to `packages/schema/src/surface-parity.ts`.
5. **Refresh Sync Guide & Commit**:
   - Optionally run `bash scripts/update-sync-guide.sh` to refresh `UPSTREAM_SYNC.md` snapshot markers.
   - Leave the merge commit cleanly committed on local `dev`.
   - **Do NOT run `git push`** when invoked by `llamacppselector`'s `EngineUpdater` (the host pushes to `origin/dev` after its APFS binary snapshot smoke test passes). Only push manually when explicitly requested by the user.
