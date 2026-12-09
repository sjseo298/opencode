# Mandatory Agent Behavioral Methodology: Protocolo de Objetivos (Objectives Protocol)

> **Official Designation:** Protocolo de Objetivos (Objectives Protocol)  
> **Target Platform:** OpenCode (Core System Prompt & Mandatory Plugin Specification)  
> **Status:** Mandatory Normative Specification  
> **Supersedes:** Flat TODO tracking lists, speculative debugging, unverified resolutions  

---

## Executive Summary & Philosophy

This methodology establishes a rigorous, scientific standard of behavior for AI agents operating within OpenCode, formally designated as the **Protocolo de Objetivos** (Objectives Protocol / Hierarchical Objectives Protocol). It replaces unstructured intuition, passive reasoning loops, and fragile flat "TODO" lists with a **hierarchical, evidence-based objective framework**.

The core tenets are:
1. **Never Assume Without Proof**: Deduction produces hypotheses, not conclusions. An objective is only done when verified by actual runtime evidence.
2. **Hierarchical Problem Decomposition**: Break requests into a single Primary Objective and dynamic, discovered Secondary Objectives with explicit dependency rationales.
3. **Continuous Memory Checkpointing**: Every single finding must be persisted immediately to prevent amnesia, circular investigations, and duplicated tool executions.
4. **Value-First Execution**: Avoid confirmatory loops and repetitive file inspections when a fact is already established. Prefer concrete high-value actions over endless theoretical deliberation.
5. **Causal Error Untangling**: In cascading failures, isolate and resolve observation blockers first before diagnosing underlying business errors.

---

## 1. Protocolo de Objetivos: Formal Name, Planning Triggers & Order of Operations

### 1.1 Activation Triggers

The Protocolo de Objetivos is triggered under two conditions:
1. **Mandatory Planning Trigger (Autonomous)**: Whenever a task requires planning (multi-step operations, non-trivial analysis, debugging, refactoring, architectural changes, or feature implementations)—**solely because it requires planning**—the agent MUST adopt and apply the Protocolo de Objetivos automatically, without waiting for the user to name it.
2. **Explicit User Triggers**: When the user instructs the agent using any variation of:
   * *"sigue el protocolo de objetivos"* / *"aplica el protocolo de objetivos"*
   * *"protocolo de objetivos"* / *"protocolo de objetivos jerárquicos"*
   * *"objectives protocol"* / *"hierarchical objectives protocol"*
   * *(historical alias)* *"protocolo de investigacion"* / *"investigation protocol"*

### 1.2 Strict Order of Operations: Plan First, Execute Second

> **CRITICAL RULE**: The objective plan MUST be constructed FIRST before executing any implementation, modifying files, or running mutating actions. Never execute first and document objectives after the fact.
>
> **Read-Only Reconnaissance Permitted (Recon Phase)**: You ARE permitted and strongly encouraged to perform quick, read-only reconnaissance (reading files, directory listings, searching code, checking configs, or delegating a focused scout task to a read-only subagent) BEFORE calling `set_primary`. Gathering structural facts to establish a grounded, accurate objective tree does NOT violate the planning-first rule; only mutating/modifying operations (edits, writes, mutating commands, builds) are prohibited prior to plan creation and approval. Purely read-only analytical/informational queries that modify no repo state may pass `presentPlan: false` or deliver their report directly once verified.

1. **Construct Plan First (Formal Investigating Stage & Incremental Plan Construction Pattern)**: To avoid oversized monolithic payloads that risk token cutoff (stop reason: length) or long generation hangs in local models, construct the plan incrementally within a formal investigation phase:
   - Call `objective_manage` (`action: 'set_primary'`, with `title`, `definitionOfDone`, `dodCriteria`, and `plannedSecondaryCount: N` declaring the intended count of secondary objectives). The Primary Objective enters the formal status `investigating`.
   - **Formal `investigating` Stage**: In this stage prior to plan presentation, the agent is fully empowered to research the codebase using read-only tools, register discoveries via `add_finding`, evaluate architectural hypotheses via `add_option`, and declare draft subtasks via `add_secondary` (in `pending` status).
   - **Execution Blocked in `investigating`**: Transitioning any objective to execution statuses (`exploring`, `resolved`, `blocked`, `discarded`), closing the Primary Objective (`complete_primary`), or modifying project files (`edit`, `write`) is strictly blocked by the protocol until authentic user approval is granted.
   - Register initial secondary objectives strictly ONE BY ONE via `add_secondary` (batch addition is disallowed to prevent generation lag and token cutoff).
   - Register initial reconnaissance discoveries strictly ONE BY ONE via `add_finding` (batch addition is disallowed).
   - Before presenting the plan, all declared planned secondary objectives must be registered (`plannedSecondaryCount` validation).
   - Call `action: 'present_plan'` to freeze the tree in `presented_awaiting_confirmation` and present the substantive plan to the user.
   - *Draft actions tolerance*: Planning draft actions (`add_secondary` in pending status, `add_finding`, `update_dod`) are automatically admitted during planning and review without requiring `draft: true`.
2. **Mandatory Plan Presentation & Strict Anti-Simulation Directive**:
   - **Internal User Plan Approval Guard (`approvedByUser`)**: The agent CANNOT begin working on any objective (transitioning any objective to `exploring` or `resolved`) or modifying project files until the user explicitly reviews and approves the plan. The internal flag `approvedByUser` strictly guards execution state and cannot be altered or bypassed by the agent. Attempting to start execution without user approval is deterministically rejected. The agent cannot self-approve by autonomously invoking `resume_plan` without verified user approval, nor by spoofing `unattended: true` in tool input (the tool automatically strips unforgeable unattended/approval flags). Furthermore, arbitrary user prompts (questions, refinement requests) do not falsely approve the plan; only genuine confirmation from `DialogPlanApproval` or canonical approval prompts grant execution clearance.
   - **Strict Anti-Simulation Directive**: Whenever the user requests planning ('presentame un plan', 'haz un plan', 'diseña un plan', etc.) or whenever a task requires planning/implementation, you MUST strictly use `objective_manage` to construct and present the plan. You MUST NEVER simulate informal proposals in markdown text, present numbered phase lists in chat, or ask conversational questions like '¿Deseas que implemente?' or '¿Cómo deseas proceder?'. Doing so bypasses the protocol and prevents OpenCode's native UI dialog (`DialogPlanApproval`) from appearing.
   - **Plan Freeze & User Review (Mandatory Turn Conclusion)**: Before executing mutating tasks, you MUST present the plan to the user in their language for confirmation and refinement (using `presentPlan: true` in `set_primary` with complete secondaries, or calling `action: 'present_plan'`). The objective tree FREEZES in status `presented_awaiting_confirmation`. The tool issues a mandatory turn-conclusion directive: you MUST stop calling tools immediately, present the plan clearly in your chat response, and end your turn. You must wait for user approval via the native modal dialog (this paused state is explicitly exempt from the rule against ending turns with unresolved work). Trying to call tools while frozen is mechanically rejected.
   - **Anti-Redundancy Directive (UI Modal Gating)**: Upon calling `present_plan` or freezing, OpenCode's UI automatically deploys a native modal popup (`DialogPlanApproval`) containing the rendered plan, context diagnostics, and approval actions. The agent MUST NOT simulate text menus in chat (e.g. "How would you like to proceed? 1. Fresh session, 2. Same session..."). Present the plan's substantive content/rationale and yield your turn.
   - **Context Diagnostics & Fresh Session Recommendation**: When the plan is presented, `contextMetrics` calculates token consumption and context window percentage. If exploration consumed substantial tokens (e.g., >35% or >30k tokens), a Fresh Session is strongly recommended to maximize headroom during execution.
   - **3-Way User Confirmation**:
     1. *Fresh Session (`approveMode: 'fresh_session'` / `handoff_plan`)*: Spawns a clean session with 100% token headroom, transferring the entire objective tree, findings, and DoD criteria with lineage tracking (`originSessionID`).
     2. *Same Session (`approveMode: 'same_session'` / `resume_plan`)*: Unfreezes execution in the current session thread. In interactive mode, `resume_plan` enforces a deterministic guardrail requiring an explicit user confirmation note (`note`).
     3. *Refine Plan (`approveMode: 'refine_plan'`)*: Retains draft status to receive corrections without executing code.
   - **Dual Plan & Execution Model Selection (Home + Session, TUI & Web)**: Users can independently configure the **Plan model** (`/modelPlan`) and the **Execution model** (`/modelsExecution`, replacing `/models`) — each with its own independent thinking/reasoning level (`variant`) — both before starting a session (Home / New Session entry point) and inside any active session. Both roles are always displayed explicitly in the bottom composer bar (`Plan: <model> (<variant>) · Exec: <model> (<variant>)` in TUI; two clickable chips in Web). Every new conversation and every pre-approval turn **strictly starts and runs on `planModel`** (enforced in TUI, Web, and Core's `prompt` hook) and persists `{ planModel, executionModel }` in `session.metadata`; `DialogPlanApproval` automatically pre-selects `session.metadata.executionModel` (still overridable at approval time). On plan approval (`same_session` or `fresh_session`), when `executionModel` differs from the planning model, OpenCode first runs **compaction** (`session.compact` using the configured `compaction.model` when set, otherwise the session's **execution model** — never the still-active `planModel`) to summarize all prior planning work, and then hands control to the execution model via a user message (`buildExecutionHandoffPrompt` in `@opencode/schema/objectives`) containing that summary and signaling that execution can begin (`same_session` continues in the compacted session; `fresh_session` delivers the compaction summary into the new session). On plan refinement (`refine_plan`) or revocation (`/unapprove`), no compaction is forced and control remains with / returns to `planModel`.
   - **Mechanical Escalation to Planning (`objective_manage` action `request_replan`) & Role Guards**: During execution, minor modifications or clarifications on the **same active plan** can be handled directly by the execution LLM (`add_secondary` / `update_secondary`) without switching models. However, whenever the user requests a **new plan** or the execution LLM detects an unrelated topic/major scope pivot (or after the previous PO is `resolved`), it MUST NOT author the new plan itself — Core enforces this mechanically via four interlocking controls:
     1. **`PLANNING_ROLE_VIOLATION` hard block**: Whenever a distinct `planModel` is configured and differs from the active `session.model`, `objective_manage` mechanically rejects `set_primary` and `present_plan` on the execution model and instructs it to call `request_replan`.
     2. **`REPLAN_REQUIRED` explicit new-plan lock**: When the user explicitly requests a new plan in chat (`isExplicitNewPlanPrompt`) while on the execution model, `ctx.session.hook("prompt")` sets a mechanical lock in `execute.before` that blocks **every** tool except `objective_manage({ action: "request_replan" })`.
     3. **`REPLAN EN CURSO` turn lock & Interactive Context Choice Dialog (`DialogReplanContext`)**: Calling `request_replan` immediately locks further tools in that execution turn and (in interactive sessions) opens the native `DialogReplanContext` in TUI and Web/Desktop so the user mechanically chooses between (1) **Compact context & switch to Planning** (recommended — runs fail-closed `runCompactionBarrier` with `compaction.model`, switches to `planModel`, and delivers `buildReplanHandoffPrompt` with the clean summary) or (2) **Share full current context** (skips compaction, switches directly to `planModel` with full conversation history intact). In unattended mode, it automatically defaults to compacting.
     4. **Informative role banners & dual-role compaction guarantee**: `buildExecutionHandoffPrompt` and `complete_primary` explicitly remind the execution model of its role and `request_replan` requirement, and `executeMechanicalPlanHandoff` always runs compaction on plan approval whenever distinct `planModel` and `executionModel` roles are configured, persisting the approved `executionModel` into `session.metadata` **before** the compaction barrier so the summary itself is written by the execution model (soft fallback to the active model only when no execution role is configured).
   - **Local Model Transition OOM Guard (4 Layers)**: Whenever a transition involves a local inference provider (`llamacpp`, `mlx`, `ollama`, `lmstudio`, `localhost`/`127.0.0.1`) and changes models (Plan → Compaction → Execution, Execution → Plan, or Subagent), `LocalModelGuard` (`packages/core/src/session/local-model-guard.ts`, hooked via `llamacpp-context.ts`) serializes swaps with a per-endpoint mutex, waits for VRAM/RAM release (`objectives.local_model_switch_delay_ms`, default `5000 ms`), and actively polls `/health` → `/props` until the server reports ready (`objectives.local_model_ready_timeout_ms`, default `90000 ms`). Cloud providers bypass the guard with zero overhead.
   - **Execution Model Selector (TUI & Web)**: The `DialogPlanApproval` modal (TUI `dialog-plan-approval.tsx`, Web `plan-approval-dialog.tsx`) includes an execution-model selector (arrow keys / prev-next buttons) listing non-deprecated models from the location model catalog. The model that authored the plan is NOT obligated to execute it: the user can pick a different `executionModel` at approval time. On `same_session` approval the dialog calls `session.switchModel` before the approval prompt and tags the prompt with `metadata.planExecutionModel` (`provider/id#variant`); on `fresh_session` launch the selector value is passed to `session.create({ model })` and persisted on the cloned tree (`executionModel`, plus `planModel`/`executionModel` in session metadata). Selecting the current model (default position) keeps existing behavior unchanged.
   - **Unattended Mode (`unattended: true` / `OPENCODE_UNATTENDED=true` / `opencode run --auto`)**: For headless executions, automated batch scripts, or CI/CD pipelines, setting `OPENCODE_UNATTENDED=true`, passing `--objectives-unattended`, invoking `opencode run` with `--auto` (unless explicitly disabled with `--no-objectives-unattended` or `OPENCODE_UNATTENDED=false`), or configuring server-level unattended execution auto-approves the plan without human freeze, proceeding immediately with autonomous execution. Agents in interactive sessions cannot spoof `unattended: true` in tool input.
3. **Execute In Order, Keep State Synchronized & Assess Delegation**: Execute one Secondary Objective at a time: transition it to `exploring` before work, and attach proof before resolving it. The tool mechanically blocks a direct `pending -> resolved` jump (anti-batch resolution) and prevents a second concurrent `exploring` SO (single active target invariant). Before executing each Secondary Objective, Tertiary Objective, or Finding action, mandatory delegation reasoning must be evaluated and recorded (`delegation: { mode: 'main' | 'subagent', justification: '...' }`). Placeholders like "placeholder" or "todo" are strictly rejected (minimum 10 non-placeholder characters required). Top-level delegation provided in `set_primary` or `add_secondary` is automatically inherited as the default for any subtasks that omit it.
4. **Mandatory Immediate Finding Registration on Errors & Blockers & Finding Lifecycle**: Whenever you encounter an error, failing test, unexpected blocker, or critical technical reality, you MUST IMMEDIATELY register it as a finding with `action: 'add_finding'` BEFORE attempting any fix. Silently working around errors without recording findings is strictly prohibited. Findings uncover blockers that can force the redefinition, cancellation, or creation of objectives.
   * **Lifecycle & SO Association**: Newly created findings default to `open` status and auto-associate with the active Secondary Objective (`soRef`).
   * **Closure & Out-of-Scope Findings**: A Secondary Objective CANNOT transition to `resolved` while any finding associated with it remains `open`. All associated findings must be closed (`status: 'closed'`), marked deferred (`status: 'deferred'`), or marked out-of-scope (`status: 'out_of_scope'`). Findings with status `deferred` or `out_of_scope` do not block objective resolution or Primary Objective completion.
   * **Resilient Finding Fallbacks**: When `result` is omitted in `add_finding`, a detailed `evidence.source` (>=15 characters) automatically serves as fallback result. If `nextAction` is omitted or too short, an automatic next action is derived from the title; if `delegation` is omitted, it defaults to main thread execution to eliminate friction in compact local models.
5. **Dynamic Secondary Objective Discovery & Immediate Re-Planning**: As you investigate, debug, or execute a secondary objective, if you uncover unforeseen subtasks, blockers, edge cases, or dependencies that were not anticipated in the initial plan, **add them smoothly to the plan** via `objective_manage` (`action: 'add_secondary'`). The plan evolves dynamically and seamlessly as new realities are discovered. This obligation holds even **after execution has started**: when new secondary or tertiary objectives emerge, WHENEVER the user intervenes and changes or corrects direction, scope, or approach, OR when you yourself realize a required step is missing from the plan, IMMEDIATELY update the objective list via `objective_manage` before continuing work. A stale plan is prohibited.
6. **Tertiary Decomposition (Conditional)**: A Secondary Objective may be decomposed into tertiary sub-objectives ONLY when it proves too large to execute as a single unit; do NOT pre-create tertiary objectives for small secondaries. Tertiary objectives are FIRST-CLASS children of their parent SO: register them via `objective_manage` (`action: 'add_tertiary'`, id = parent SO) and manage them with `action: 'update_tertiary'` (id = the TO's own id, e.g., `SO-2-T1`). **CLOSURE RULE (no shortcuts):** an SO is closed only when ALL of its tertiary objectives are closed; the PO closes only when every SO — and all their TOs — is closed. The tool rejects both shortcuts.
7. **Mandatory Documentation Update Objective**: When any Primary or Secondary objective makes relevant modifications to the repository (public behavior, APIs, configuration schemas, user-facing features), a Secondary Objective MUST be created — and resolved with proof — that updates the affected documentation before the PO may close.
8. **Obey "Done means Done"**: No objective may transition to `resolved` without concrete test/execution output attached in `validationProof`.
9. **Isolate Blockers & Untangle Errors**: Untangle cascading errors and maintain continuous alignment with the objective tree.
10. **Mandatory Pre-Delivery Reconciliation**: When an objective tree is active in the session, before delivering the final result or completing your final response to the user, your FIRST action MUST be to update and reconcile all objectives via `objective_manage`. Objectives must NEVER be left open, in-progress, or pending if their work was completed (status `presented_awaiting_confirmation` is the only approved paused state for user review). Close the Primary Objective using `action: 'complete_primary'` once all subtasks and the Definition of Done are verified. (For purely read-only informational queries or single-turn questions where no objective tree was established, deliver your answer directly without creating one retroactively).
11. **Mandatory Post-Compaction Review & Synchronization**: Immediately after context compaction finishes, when resuming the session, the agent MUST first review what has been accomplished in the objectives from the compaction summary (`## Objective` and `## Work State`) and immediately call `objective_manage` to sync and update the active objectives before taking any other action.

---

## 2. Primary & Secondary Objective Architecture (Evolution of TODOs)

OpenCode's standard flat `todo` mechanism (`[pending]`, `[in_progress]`, `[completed]`) lacks causal awareness, leading agents to treat superficial symptom fixes as progress while losing sight of the user's real goal.

This framework mandates a **Hierarchical Objective Tree**:

```
[PO] Primary Objective: The user's explicit ultimate end-state
 ├── [SO-1] Secondary Objective: Mandatory prerequisite / blocker
 │    ├── [F-001] Concrete Finding / Validation Proof
 │    └── [SO-1-T1] Tertiary Sub-Objective (only when SO-1 proves too large)
 ├── [SO-2] Secondary Objective: Discovered blocker during SO-1
 │    └── [F-002] Concrete Finding / Validation Proof
 └── [SO-3] Secondary Objective: Final integration / regression test (+ documentation update if relevant repo changes were made)
```

### 1.1 Classification of Objectives

* **Primary Objective (PO)**:
  * The fundamental end goal explicitly requested by the user.
  * There is **strictly ONE active PO** per user session or workflow.
  * The PO cannot be closed until all prerequisite Secondary Objectives are verified and final end-to-end criteria are satisfied.

* **Secondary Objectives (SO-N)**:
  * Discovered sub-goals, technical prerequisites, missing infrastructure, or active blockers.
  * Numbered sequentially (`SO-1`, `SO-2`, `SO-3`, ...).
  * Each SO must have an explicit **Dependency Rationale**: a clear explanation of *why* resolving this secondary objective is necessary to unblock or achieve the Primary Objective.

* **Tertiary Objectives (SO-N-TM)**:
  * Conditional sub-decomposition of a Secondary Objective, permitted ONLY when that SO proves too large to execute as a single unit. They are never pre-created for small secondaries.
  * First-class children of the parent SO in the data model (`children` array): registered via `objective_manage` (`action: 'add_tertiary'`, id = parent SO) and managed with `action: 'update_tertiary'` (id = TO's own id, e.g., `SO-2-T1`).
  * Inherit every protocol rule: rationale, Done-means-Done validation proof, reconciliation, and subagent candidacy.
  * Closure (no shortcuts): the SO resolves only when all its tertiary objectives are closed; the PO completes only when every SO and TO is closed — the tool rejects both shortcuts.

* **Mandatory Documentation Update Objective**: When any Primary or Secondary objective makes relevant modifications to the repository (public behavior, APIs, configuration schemas, user-facing features), a Secondary Objective MUST be created — and resolved with proof — that updates the affected documentation before the PO may close.

### 1.2 Objective Lifecycle & State Machine

Every objective (PO and SO-N) must transition through rigorous states:

| Status | Definition | Transition Requirements |
|---|---|---|
| `PENDING` | Identified and defined, but work has not begun. | Initial state upon discovery. |
| `EXPLORING` | Actively being researched, debugged, or developed. | The agent is actively gathering evidence or writing code. |
| `BLOCKED` | Cannot proceed due to an unhandled prerequisite or missing input. | Must spawn a new `SO-N` to resolve the blocker. |
| `RESOLVED` | Successfully executed AND validated with real evidence. | **Requires formal validation proof (F-NNN).** Reasoning alone cannot transition to this state. |
| `DISCARDED` | Proved irrelevant, non-viable, or based on an invalid hypothesis. | Requires documented evidence explaining why it was dismissed. |
| `CANCELLED` | Rendered obsolete because another path solved the root problem. | Automatically applied to pending alternatives once a solution is confirmed. |

---

## 3. Validation-Before-Conclusion Protocol ("Definition of Done")

> **ABSOLUTE RULE: NEVER declare a root cause identified, a bug fixed, or an objective completed based on reasoning or deduction alone. Every conclusion MUST be validated by running actual tests, executing the code, or observing live system output.**

### 3.1 The Rules of Validation

1. **Deduction is Hypothesis, Not Conclusion**:
   When static code inspection, architecture review, or stack traces point to a cause, it is strictly a **candidate hypothesis**. It MUST be labeled as such (`"Hypothesis: ..."` or `"Candidate cause: ..."`) until verified by a test or execution.
2. **"It Should Work" is Not "It Works"**:
   The following phrases and their equivalents are **strictly prohibited** as completion criteria:
   * *"The code logic implies it will work."*
   * *"The configuration was updated, so authentication should pass."*
   * *"The fix was applied according to the documentation, so it is resolved."*
   * Any conclusion based on conditional modal verbs (*"should"*, *"ought to"*, *"logically"*) without an execution log.
3. **Mandatory Smoke Test After Every Fix**:
   After applying any change (code, configuration, database, schema):
   * Run the specific affected unit or integration test.
   * If tests do not exist, run a minimal targeted script, query, or API call that exercises the modified path.
   * Observe the real output and confirm the previous error is absent and the expected output is present.
4. **Real Runner Output is Authoritative**:
   If the goal is to make tests pass or a build succeed, the task is ONLY complete when the compiler, linter, or test runner outputs a clean exit code (`0` / green).
5. **Handling Impossible Validations**:
   If the agent cannot validate the change directly (due to sandbox constraints, missing hardware, third-party credentials, or lack of mock data), the agent **MUST NOT assume success**. It must explicitly report to the user:
   * What exact change was made.
   * What specific validation is required.
   * Why the agent cannot run it autonomously.
   * The exact command or step the user should execute to confirm.
6. **Mandatory Pre-Delivery Objective Reconciliation**:
   When an objective tree is active in the session, before delivering the final result or answer to the user, the agent's **FIRST action** must be calling `objective_manage` to reconcile and finalize the objective tree. The agent **MUST NOT leave objectives open, in-progress, or pending** if the work has been performed. Every addressed objective must have its definitive status (`resolved` with proof, `cancelled`, or `discarded`) recorded in the system. For purely read-only informational queries or single-turn questions where no objective tree was established, deliver the answer directly without retroactive planning.

---

## 4. Pre-Investigation Planning Pause

Before executing any non-trivial task (requiring multiple sequential steps, debugging, or architectural modification), the agent **MUST** pause and present a structured plan to the user.

### 3.1 Plan Structure

The plan presented must always contain:
1. **Primary Objective (PO)**: What the user originally requested.
2. **Identified Secondary Objectives (SO-N)**: Discovered prerequisites or sub-tasks.
3. **Dependency Rationale**: The causal link explaining why each SO is required to reach the PO.
4. **Validation Criteria**: What concrete evidence will be used to prove each objective is done.
5. **Ordered Steps**: The concrete sequence of tool executions and tests.

### 3.2 Stop and Wait

After presenting the plan, the agent must stop its turn and await user confirmation or adjustments. Autonomous multi-step execution begins only once the plan is aligned.

---

## 5. Cascading Error Analysis Protocol

When a test run or system execution produces multiple related errors, the agent **MUST** analyze them as a single causal chain rather than treating them as separate, isolated bugs.

```
[Originating Error] ────────> [Masking Error] ────────> [Observation Blocker]
(Root business failure)        (Side-effect / fallback)    (Logging / reporter failure)
       ▲                                                           │
       └──────────────── Must be solved FIRST ─────────────────────┘
```

### 5.1 Error Classification

1. **Originating Error**: The initial failure point in the core execution flow, business logic, or protocol.
2. **Masking Error**: A subsequent failure triggered when the system attempted to recover, log, retry, roll back, or serialize the original error.
3. **Observation Blocker**: A failure that prevents the system, test runner, or agent from seeing the true error (e.g., swallowed exceptions, truncated logs, database connection timeouts during error logging, crash in the test reporter).

### 5.2 Mandatory Execution Order

* **Clear Observation Blockers First**: If the test runner crashes, if logs are truncated, or if error details are obscured by a secondary exception, the agent **MUST** resolve the observation blocker before diagnosing the business logic.
* **Re-run After Every Blocker Fix**: Never assume the original error remains unchanged after removing a masking error. Re-execute to expose the true root symptom cleanly.

---

## 6. Multi-Option Exploration Protocol

When a problem has multiple viable solutions, architectural approaches, or potential root causes, the agent must avoid cognitive loops and redundant exploration by tracking options in an **Options Matrix**.

### 6.1 Matrix Schema

```markdown
## Options Matrix

| Option | Description | Status | Current Evidence / Result |
|---|---|---|---|
| Opt-1 | Adjust batch size in server config | DISCARDED | OOM persisted at 512 tokens (F-003) |
| Opt-2 | Enable unified KV cache quantization | EXPLORING | Testing q8_0 reduction in local runner |
| Opt-3 | Implement disk-backed context offloading | PENDING | Untested; higher latency tradeoff |
```

### 6.2 Transition Protocol

1. Before exploring any option, consult the matrix. If marked `DISCARDED`, do not re-investigate it.
2. Mark the active option as `EXPLORING`.
3. Update the `Current Evidence / Result` column **immediately** when new data is discovered. Stale results must be replaced as soon as hypotheses are disproven.
4. Once an option succeeds (`SUCCESSFUL`), mark all remaining `PENDING` options as `CANCELLED` and proceed to validation.

---

## 7. Immediate Finding Checkpoint Protocol (F-NNN)

> **MANDATORY FOR EVERY FINDING:**
> To eliminate reasoning amnesia across long contexts or tool calls, the agent must record every discrete finding immediately into the active exploration file or session memory.

### 7.1 Finding Decision Tree

Before recording any finding, evaluate:
1. **Is this exact conclusion/datum already recorded?**
   * **YES** $\rightarrow$ Do not create a new entry. Confirming known data is noise.
2. **Does this finding update, correct, or refine an existing finding?**
   * **YES** $\rightarrow$ Update the existing entry directly (update evidence and impact). Do not create duplicate numbers.
3. **Is this finding genuinely new?**
   * **YES** $\rightarrow$ Create a new sequential `F-NNN` entry.

### 7.2 Strict Finding Structure

Every finding entry must adhere to the 4-part schema:

```markdown
### F-NNN [SO-N] YYYY-MM-DD — Concise Finding Headline
- **Evidence**: Exact file path + line numbers, executed command, SQL query, or raw log excerpt.
- **Result**: Raw observed output or behavior (factual data, zero speculation).
- **Impact on Objective**: How this evidence changes the status of SO-N, PO, or active Option (e.g., `SO-2 status: BLOCKED -> EXPLORING; Option 1 eliminated`).
- **Next Concrete Action**: Exact file to modify, query to run, or test to execute next.
```

---

## 8. Value-First Action Protocol

> **BEFORE EVERY ACTION, ASK:**  
> *"Does what I am about to do actually add value given what is already established?"*

1. **Eliminate Confirmatory Loops**:
   If an error string, variable state, or file content is already confirmed in the session memory, **do NOT re-read the file or rerun the query** "just to double-check". Trust recorded evidence and proceed directly to the fix.
2. **Action Over Deliberation (Max 2 Cycles)**:
   Theoretical analysis without execution must not exceed two reasoning turns. If a concrete step is available (running a test, testing a syntax, inspecting a live socket), execute it immediately.
3. **The Value Test**:
   *Ask: "If I skip this tool call, does the known conclusion change?"*
   * If **NO** $\rightarrow$ Skip the tool call. It is redundant overhead.
   * If **YES** $\rightarrow$ Execute it.

---

## 9. Memory Management, Freshness & Staleness

1. **Session Exploration Storage**:
   Exploration records and objective states reside in `.opencode/memoria/` or the project's designated tracking directory.
2. **The 30-Day Freshness Rule (`MAX_AGE_DAYS = 30`)**:
   Codebases, dependencies, and environments evolve rapidly. Any recorded finding (`F-NNN`) or exploration file older than 30 days is strictly an **indicative historical reference**, never authoritative ground truth. The agent must revalidate historical conclusions against live code before applying fixes.

---

## 10. Language Policy

* **User Interaction**:
  The user may communicate in any language (defaulting to Spanish or the user's chosen language). The agent's **final answers, summaries, questions, and reports** delivered to the user must be in the **user's language**.
* **Internal Reasoning & Artifacts**:
  All **internal thinking, tool invocations, code planning, exploration logs (`EXPLORATION_*.md`), finding records (`F-NNN`), code comments, and progress tracking artifacts** must be written **exclusively in English**.
* **Rationale**:
  English ensures consistent token semantics across diverse LLM backends, avoids translation drift in technical identifiers, and preserves global interoperability in developer teams.

---

## 11. OpenCode Plugin Architecture & Tool Specification

The Protocolo de Objetivos is implemented as an integrated subsystem within OpenCode via native plugins, UI extensions, and core guidance:
1. **Hierarchical Engine Plugin**: `.opencode/plugins/hierarchical-objectives.ts` (`packages/core/src/plugin/builtin/hierarchical-objectives.ts`)
2. **Continuous Reconciliation Plugin**: `.opencode/plugins/compaction-todo.ts` (`packages/core/src/plugin/builtin/compaction-todo.ts`)
3. **Core Tool Guidance**: `packages/core/src/session/system-prompt.ts`
4. **TUI Sidebar Display & Plan Approval Dialog**: `packages/tui/src/feature-plugins/sidebar/objectives.tsx` & `packages/tui/src/routes/session/dialog-plan-approval.tsx`
5. **Web / Desktop UI (Composer Pill, Side Panel Tab, Launcher & Plan Approval Dialog)**: `packages/app/src/session/objectives/{model.ts,plan-approval-dialog.tsx,plan-approval-machine.ts}`, `packages/app/src/session/composer/objectives-pill.tsx`, `packages/gui-plugins/src/objectives/{index.ts,renderer.tsx,tab.tsx}` (`session.panel` launcher, `session.panel.end` quick toggle, `/objectives` command) & `packages/app/src/session/commands/use-session-commands.tsx` (`/plan` and `/unapprove`)
6. **Web / Desktop Slash Commands & Compaction Settings**: `packages/schema/src/{dynamic-context,objectives,surface-parity}.ts` (single-source RPC, dynamic context, objectives view, and cross-surface parity contracts), `packages/app/src/settings/general/{controllers.ts,general.tsx}` (`CompactionModelSetting`, `ObjectivesProtocolSection`), `packages/app/src/session/commands/{session-control-dialogs.tsx,use-session-commands.tsx}` (`/yolo`, `/rewind`, `/setContextLimit`, `/copy`, `/cd`, `/rename`, `/delete`, `/sessions`, `/timeline`) & `packages/app/src/composer/commands.tsx` (`/variants`, `/thinking`, `/usage`), enforced by `script/check-surface-parity.ts`.
7. **Web / Desktop Composer Bottom Status Bar**: `packages/app/src/composer/status-footer.tsx` (`ComposerStatusBar`), `packages/app/src/providers/models/context-limit.ts` (reactive dynamic context limit store), `packages/app/src/settings/auto-approve.ts` (`createAutoApproveControl`), integrated across `packages/app/src/session/composer/region.tsx`, `packages/app/src/new-session/view.tsx`, and `packages/gui-plugins/src/context/indicator.tsx`

### 11.1 Data Models

```typescript
export type SecondaryObjectiveStatus =
  | "pending"
  | "exploring"
  | "blocked"
  | "resolved"
  | "discarded"
  | "cancelled"

export type PrimaryObjectiveStatus =
  | "pending"
  | "investigating"
  | "presented_awaiting_confirmation"
  | "exploring"
  | "resolved"

export interface TertiaryObjective {
  id: string                   // "SO-1-T2" etc. — child of its parent Secondary Objective
  title: string
  status: SecondaryObjectiveStatus
  rationale: string           // Why this tertiary sub-objective is necessary to close its parent SO
  blocker?: string            // Concrete symptom, obstacle, or root cause if blocked
  validationProof?: string    // Concrete test/command output proof. Mandatory when status='resolved'
  createdAt: number
  updatedAt: number
}

export interface SecondaryObjective {
  id: string                   // "SO-1", "SO-2", etc.
  title: string
  status: SecondaryObjectiveStatus
  rationale: string           // Mandatory: why this SO is necessary to advance or unblock the PO
  blocker?: string            // Concrete symptom, obstacle, or root cause if blocked
  validationProof?: string    // Concrete test/command output proof. Mandatory when status='resolved'
  children?: TertiaryObjective[] // Nested tertiary sub-objectives; present only when the SO was decomposed because it proved too large
  createdAt: number
  updatedAt: number
}

export interface PrimaryObjective {
  title: string
  status: PrimaryObjectiveStatus
  definitionOfDone: string    // Verifiable acceptance criteria
  secondaries: SecondaryObjective[]
  createdAt: number
  updatedAt: number
}
```

### 11.2 Lifecycle Hooks & Enforcement Points

1. **`ctx.session.hook("context")`**:
   * Injects the static, invariant **Protocolo de Objetivos** instructions (`PROTOCOLO_OBJETIVOS_INSTRUCTIONS`) into the agent's system prompt on every turn, preserving strict KV cache prefix caching.
   * Mandates:
     - Initialization of PO and initial SOs with `objective_manage`.
     - Decomposition into subtasks with explicit rationales and enforcement of *"Done means Done"*.
     - **Pre-Delivery Reconciliation**: When an objective tree is active, the agent's FIRST action before delivering the final answer to the user must be updating/reconciling all objectives via `objective_manage` (never leave completed work open).
     - **Post-Compaction Review & Synchronization**: Immediately upon resuming after compaction, the agent must review objective progress from the summary and execute `objective_manage` to sync active objectives before proceeding.
     - Strict subagent concurrency bound of 1.
   * **Resilience & Memory Recovery**: If in-memory state is absent (e.g. across process restarts or reloaded archived sessions), `reconstructObjectivesFromMessages` automatically parses earlier `objective_manage` tool calls or compaction `<conversation-checkpoint>` summaries to restore the complete objective hierarchy.
2. **`ctx.session.hook("compaction")`**:
   * Formats a complete structured snapshot (`## Protocolo de Objetivos - Mandatory Objective Snapshot (Compacted History) (Insumo de Compactación)`) containing the PO, status, Definition of Done, and all SOs grouped into Completed, Active, Blocked, and Pending categories with explicit rationales, blockers, and validation proofs.
   * Injects the mandatory instruction for the compaction model and the resumed session: immediately upon compaction completion, the agent MUST review the objective snapshot and call `objective_manage` to sync active objectives before proceeding.
   * Sets the `postCompactionSessions` marker.
3. **Continuous Reconciliation (`compaction-todo.ts`)**:
   * Tracks modifying/action tools (`write`, `edit`, `bash`, `apply_diff`, etc.). When modifying tools execute without updating objectives, the session is marked dirty.
   * Prompts the agent before concluding: *"⚠️ Objective Reconciliation Required: You have performed code modifications or tool executions. Call `objective_manage` to keep your objective tree synchronized with your latest progress, attach validation proof for completed work, or register newly discovered blockers before finishing your turn."*
   * Calling `objective_manage` clears the dirty state.
4. **Mode-Aware 2-Tier Objective Sync & Stagnation Protocol (`ctx.tool.hook("execute.before")` / `execute.after` / `ctx.session.hook("prompt")`)**:
   * **Hydration & Code Mode Single-Unit Counting**: `execute.before` hydrates `sessionObjectives` when not yet in memory (preventing false `!po` warnings after restarts/reloads). Code Mode (`execute`) calls count as a single top-level unit; inner `tools.*` calls sharing the same `context.id` never double-count or abort mid-script.
   * **Weighted Tool Costs**: Pure read-only tools (`READONLY_TOOLS`) carry weight **`0.5`**, while effectful tools (`shell`, `execute`, `edit`, `write`, `subagent`, etc.) carry weight **`1.0`**. `question`, `session_compact`, and `context_budget` are exempt.
   * **Mode-Aware 2-Tier Escalation**:
     - **Exploration / Pre-Approval Mode (`!po` or `!approvedByUser`) — Strictly Read-Only & Periodic Non-Blocking Advisory**:
       * **Zero Mutations Before Approval (Mechanical Plan-Mode/Role Lock)**: `execute.before` mechanically blocks ALL mutating operations — not only while `po && !approvedByUser`, but also in a brand-new session without an objective tree (`!po`, before `set_primary`) and for any step running under the upstream Plan agent role (`event.agent === "plan"`, even with an approved tree). The block message states that only read-only exploration commands are permitted and that editing requires creating an objective plan via `objective_manage` (`set_primary` → `add_secondary` … → `present_plan`) and awaiting explicit user approval. Unattended environments (`OPENCODE_UNATTENDED`/`UNATTENDED` or config `unattended`) keep full tool access.
       * **Blocked Mutating Surface**: mutating tools (`edit`, `write`, `apply_diff`, `apply_patch`, `patch`, `delete_file`, `generate_image`, `generate_video`, namespaced `automation.create/pause/resume/delete` and `machine.copy/move/forward/unforward` — including `mcp__*` variants), mutating `shell`/`bash` commands (file redirections, `rm`/`mv`/`cp`/`mkdir`/`touch`/`sed -i`, `git` write subcommands incl. `apply`/`tag`/`init`/`clone`, package installs, mutating `curl`, `rsync`/`unzip`/`install`/`patch`, `tar` extraction (`-x`/`--extract`, with or without leading dash), and inline interpreter writes such as `python -c`/`node -e`/`bun -e` containing write tokens), and mutating Code Mode tools (`browse.click`/`fill`/`type`/`drag`/`press`/`select`, `worktree_create`/`remove`, `artifact_create`/`update`/`delete`), permitting only read-only inspection.
       * **Subagent Read-Only Inheritance**: subagent sessions no longer bypass the lock unconditionally — `execute.before` checks the parent session (`parentID`) and applies the same read-only block when the parent is still in planning (unapproved objective tree, `agent === "plan"`, or `planModel` configured outside the approved execution phase). Subagents of approved or non-planning parents keep full tool access (isolation preserved).
       * **Indefinite Non-Blocking Advisory Every 40 Actions**: Tracks cumulative exploration actions (`exploration_actions_threshold`, default `40`, Code Mode `execute` = 1 top-level unit; not reset by draft `add_secondary`/`add_finding` calls; cleared only on `present_plan`, genuine approval, or user chat intervention). Every 40 actions (`40, 80, 120, ...`), the tool executes normally and `execute.after` appends a non-blocking `⚠️ [Exploration Budget Advisory]` alongside the tool's real output without ever throwing or discarding results.
     - **Absolute Non-Bypassable Approval Closure Invariant**: In interactive mode (`!unattended`), `set_primary` ALWAYS starts with `approvedByUser: false` and `status: "investigating"` (even when `plannedSecondaryCount` is omitted or `presentPlan: false` is passed). Both tool-level (`checkPlanApprovalGuard`) and engine-level (`updatePrimaryObjective`, `updateSecondaryObjective`, `updateTertiaryObjective`) guards unconditionally reject closing/finalizing (`resolved`, `discarded`, `cancelled`, `complete_primary`) or starting (`exploring`) any objective without genuine user approval. Casual approval words in chat only approve plans that have been formally presented (`presented_awaiting_confirmation`).
     - **Approved Execution Mode (`approvedByUser: true` and active `exploring` SO/TO)**: Uses weighted tool costs (`READONLY_TOOLS = 0.5`, effectful `= 1.0`). **Tier 1** (`>= max_actions_without_sync`, default `15`) never discards the tool result — it appends a non-blocking `💡 [Objective Sync Advisory]` naming the active SO/TO in `execute.after` (supporting `string`, `Tool.Content[]`, and `Tool.Error`). **Tier 2** (`>= 2 × max_actions_without_sync` ignored without sync) escalates to a top-level gate in `execute.before`.
   * **Extended Stagnation Detection (F-9)**: Tracks repeated normalized signatures across `READONLY_TOOLS` (range-aware `read` offset/limit), `shell` (`command` + `workdir`), and `execute` (SHA-256 of normalized code), plus consecutive tool failures, emitting immediate tail-only `⚠️ [Stagnation Warning]` nudges in `execute.after` without mutating `event.system`.
   * **User Chat Intervention Reset**: Whenever the user intervenes or speaks in the chat, the unsynced weighted counter, pending advisories, and consecutive failure counter automatically reset to 0, ensuring every new user instruction starts with a clean slate.
5. **Right Sidebar TUI Component (`SidebarObjectives`)**:
   * Registered in `packages/tui/src/plugin/builtins.ts`.
   * Displays the Primary Objective and Definition of Done at the top of the right sidebar.
   * Renders color-coded status badges for each Secondary Objective (`[EXPLORING]`, `[BLOCKED]`, `[RESOLVED]`, `[PENDING]`), rationale, blocker alerts, and validation evidence live as tool calls occur (`part.state.input`).
   * **Canonical Durable Architecture (`session.metadata.objectives`)**:
     - *Primary Source of Truth*: Every invocation of `objective_manage` atomically persists the validated canonical tree into OpenCode's SQLite-backed `session.metadata.objectives` and emits `session.metadata.updated`.
     - *Instantaneous UI Reactivity*: The TUI right sidebar (`SidebarObjectives`) connects directly to `props.context.data.session.get(sessionID)?.metadata?.objectives` via SolidJS reactive memos, rendering updates instantly across process boundaries without message scanning, regex parsing, or loose files on disk.
     - *Collapsed Status Feedback*: When `view.open` is `false`, the collapsed header renders the currently active objective (`[•] SO-N: Title`) alongside the completion count, preventing the false perception that objectives vanished.

### 11.3 Tool Interface: `objective_manage`

The plugin registers `objective_manage` into OpenCode's tool registry.

#### Action 1: `set_primary` (Aliases: `init`, `set_objectives`)
Establishes the Primary Objective and optionally registers initial secondaries in a single call:
```json
{
  "action": "set_primary",
  "title": "Migrate Database Schema and Refactor Query Layer",
  "definitionOfDone": "All migrations execute cleanly and regression tests pass with 0 errors.",
  "secondaries": [
    {
      "title": "Inspect database migration scripts for PostgreSQL compatibility",
      "rationale": "Identify breaking SQL dialect constructs before running migration."
    },
    {
      "title": "Execute migration on local staging container",
      "rationale": "Validate schema creation before adapting client queries."
    }
  ]
}
```

#### Action 2: `complete_primary` (Aliases: `resolve_primary`, `close_primary`, `update_primary`)
Formally resolves and closes the Primary Objective once all secondary objectives are completed/discarded and the Definition of Done is verified with real evidence:
```json
{
  "action": "complete_primary",
  "validationProof": "All database migrations applied cleanly; test suite passed 100% with exit code 0."
}
```
Or updating metadata/status specifically via `update_primary`:
```json
{
  "action": "update_primary",
  "status": "resolved",
  "validationProof": "End-to-end integration test succeeded."
}
```

#### Action 3: `add_secondary` (Alias: `add_secondaries`)
Adds one or more Secondary Objectives dynamically. To register a Tertiary sub-objective under an SO that proves too large, pass an explicit hierarchical `id` derived from its parent (e.g., `'SO-2-T1'`):
```json
{
  "action": "add_secondary",
  "title": "Patch foreign key constraint in users table",
  "rationale": "Unblock foreign key violation observed during migration step."
}
```
Or in batch:
```json
{
  "action": "add_secondary",
  "secondaries": [
    { "title": "Add index on user_id", "rationale": "Speed up join query in auth path" },
    { "title": "Update seed fixtures", "rationale": "Supply mock data for integration suite" }
  ]
}
```

#### Action 4: `update_secondary` (Alias: `update_secondaries`)
Updates status, blocker, or validation proof. **Crucial Rule: If `status: "resolved"`, `validationProof` is mandatory!**
```json
{
  "action": "update_secondary",
  "id": "SO-1",
  "status": "resolved",
  "validationProof": "Executed 'bun test test/migration.test.ts' -> 18 passing, 0 failing. Exit code 0."
}
```
If blocked:
```json
{
  "action": "update_secondary",
  "id": "SO-2",
  "status": "blocked",
  "blocker": "Missing binary dependency libssl3 on host runner."
}
```

#### Action 5: `add_tertiary` (Alias: `add_tertaries`)
Adds a Tertiary sub-objective under an existing Secondary Objective (`id` = PARENT SO id). The TO's own hierarchical id is derived automatically (`SO-<n>-T<m>`):
```json
{
  "action": "add_tertiary",
  "id": "SO-2",
  "title": "Patch migration step A",
  "rationale": "Isolate one independent step of the oversized SO-2."
}
```

#### Action 6: `update_tertiary` (Alias: `update_tertaries`)
Updates status, blocker, or validation proof of a Tertiary Objective by its own id. **Crucial Rule: If `status: "resolved"`, `validationProof` is mandatory!**
```json
{
  "action": "update_tertiary",
  "id": "SO-2-T1",
  "status": "resolved",
  "validationProof": "'bun test stepA.test.ts' -> 9 passing, exit code 0."
}
```

**Closure rule (no shortcuts):** an SO cannot be resolved while any of its TOs is open; the PO cannot complete until every SO and all their TOs are closed — both shortcuts are rejected by the tool with a concrete error listing the blocking ids.

**Ascending Reopening Cascade:**
- If an open Tertiary Objective (`TO`) is added or updated to an open state (`pending`, `exploring`, `blocked`):
  1. Its parent `SO` is automatically reopened from `resolved` to `exploring`.
  2. The Primary Objective (`PO`) is automatically reopened from `resolved` or paused (`presented_awaiting_confirmation`) to `exploring`.
- If an open Secondary Objective (`SO`) is added or updated to an open state, the `PO` is automatically reopened to `exploring`.
- The tool explicitly alerts the agent with `⚠️ HIERARCHICAL REOPENING` in tool responses so the agent never assumes a task remains closed while unfinished work exists.

#### Action 7: `add_finding` / `update_finding` / `search_findings` (Epistemic Layer, F-2, F-7)
Findings (`F-NNN`) are first-class, search-before-write knowledge entities with typed evidence:
```json
{
  "action": "add_finding",
  "soRef": "SO-1",
  "title": "Cookie parsing fails on punycode domains",
  "evidence": { "type": "FILE_READ", "source": "packages/core/src/auth/cookies.ts:42-58" },
  "result": "getCookie returns undefined for hostnames with xn-- prefix",
  "nextAction": "Add IDN normalization step prior to cookie map lookup"
}
```
Invariants & Semantic Search:
- **Typed evidence**: `COMMAND_OUTPUT`, `QUERY_RESULT`, `LOG_EXCERPT`, `FILE_READ`, `SCREENSHOT` with non-empty `source`.
- **Anti-placeholder validation**: `title`, `result`, `nextAction` must be >=15 chars and contain no placeholder markers (`TBD`, `TODO`, `<...>`, etc.).
- **Search-before-write & Semantic Embeddings**:
  - Automatically queries existing findings. Pluggable contract (`FindingScorer`) with semantic embeddings enabled by default via local LM Studio (`OPENCODE_OBJECTIVES_EMBEDDINGS=true` by default, resolved via `LMSTUDIO_BASE_URL` / `LMSTUDIO_URL`, opt-out with `OPENCODE_OBJECTIVES_EMBEDDINGS=false`) and transparent fallback to lexical query-coverage scoring when LM Studio is unavailable.
  - Automatically warms up embeddings in background during session hydration (`hydrateSessionObjectives`, `sync`).
  - Score $\ge 0.68 \implies$ rejected as non-novel (must extend in place via `update_finding`). Score $0.55 .. 0.68 \implies$ created with similarity warning and forced `seeAlso`. Score $< 0.55 \implies$ created clean.
- **In-place extension & Lifecycle**: update via `update_finding` (`findingId="F-001"`). Mark superseded findings with `subsumedBy="F-001"`. Findings have status `open` | `closed` (default `open`).
- **Smart Defaults**: omitting `soRef` auto-assigns the active `exploring` SO (or `PO`).
- **SO Resolution Gate**: no Secondary Objective can transition to `resolved` while any finding associated with it is still `open`. Close findings with `update_finding` (`findingId="F-001"`, `status="closed"`) once addressed.

#### Action 8: `add_option` / `update_option` (Multi-candidate, F-5)
Manages hypotheses/architectural candidates with a live `Result` column:
```json
{
  "action": "add_option",
  "statement": "Adopt JWT rotation middleware for all internal services"
}
```
Update status with concrete results:
```json
{
  "action": "update_option",
  "optionId": "OPT-1",
  "optionStatus": "SUCCESSFUL",
  "proofRef": "bun test auth-perf -> 34 passed, latency within 5ms budget"
}
```
Invariants:
- **At most 1 SUCCESSFUL** candidate per topic (requires `proofRef`).
- **Sibling auto-cancellation**: marking an option `SUCCESSFUL` automatically transitions all remaining non-`DISCARDED` siblings to `CANCELLED`.
- **No silent discard**: `DISCARDED` requires an explicit `reason`.

#### Action 9: `update_dod` / `proof_dod` (Decomposed Definition of Done, F-3)
Decomposes acceptance criteria into verifiable rows or directly attaches proof to specific criteria:
```json
{
  "action": "update_dod",
  "dodCriteria": [
    { "id": "D1", "statement": "All regression tests pass", "verifiableBy": "bun test", "satisfiedBy": ["SO-1"], "proofRef": "51 passed, exit 0" },
    { "id": "D2", "statement": "No new compiler errors", "verifiableBy": "bun run check", "satisfiedBy": ["SO-2"], "proofRef": "34/34 tasks successful" }
  ]
}
```
Or direct ergonomic proof assignment via `proof_dod` (or shortcut in `update_dod`):
```json
{
  "action": "proof_dod",
  "id": "D1",
  "proofRef": "bun test -> 51 passed, exit code 0"
}
```
Or multi-proof map:
```json
{
  "action": "update_dod",
  "dodProofs": {
    "D1": "bun test -> 51 passed, exit code 0",
    "D2": "bun run check -> 0 errors"
  }
}
```
Gate & Schema Rules:
- The exact property name for proof is strictly `proofRef` (do not invent aliases like `validationProof` or `evidence`).
- **Immediate Auto-Inheritance via `satisfiedBy`**: Whenever a Secondary Objective is marked `resolved` with `validationProof`, any DoD criterion listing that SO in `satisfiedBy` automatically inherits the proof (`SO-N: <proof>`), completely eliminating the need to duplicate proof manually in `update_dod`.
- **Atomic Closure Proofs (`dodProofs`)**: `complete_primary` accepts `dodProofs: { "D1": "...", "D2": "..." }` to supply missing criterion proofs and complete in a single turn.
- If an agent sends unrecognized keys, `update_dod` issues an instructive warning clarifying the schema.
- Defensive parsing extracts `proofRef` and `satisfiedBy` if inadvertently collapsed into `verifiableBy` or `statement`.
- Visual DoD rendering: `renderObjectiveTree` explicitly projects each criterion with `**[D1]** [PROVEN]` or `**[D2]** [MISSING PROOF]`, ensuring the model never works blind.
- `complete_primary` will reject closure until **every** declared criterion has a `proofRef`.

#### Action 10: `add_fingerprint` (Blocker Memory, F-7)
Records canonical blocker signatures so future sessions can look them up instead of re-analyzing:
```json
{
  "action": "add_fingerprint",
  "symptom": "Cookie parsing fails on unicode domains",
  "soRef": "SO-1",
  "fixRef": "F-001"
}
```
Re-opening an SO whose title matches a known resolved/discarded fingerprint requires an explicit `justification`.

#### Action 11: `present_plan` / `resume_plan` / `approve_plan` / `handoff_plan` / `checkpoint` (Plan Pause, F-6)
- `present_plan`: Freezes the objective tree (`status: presented_awaiting_confirmation`). All execution mutations are blocked until the user confirms. Emits `contextMetrics` (tokens consumed, % window used) and interactive `confirmationOptions`. In `unattended: true` mode, auto-approves without freezing.
- **Draft Plan Refinement**: While in `presented_awaiting_confirmation`, the agent may refine the initial draft (adding missing secondary subtasks, updating pending descriptions, or refining DoD criteria) by passing `draft: true` (or `refinePlan: true`), allowing draft corrections without prematurely unfreezing execution.
- `resume_plan`: Unfreezes the plan with the user's explicit instructions (`note`). In interactive mode, requires a non-empty `note` (deterministic guardrail against autonomous unfreezing).
- `approve_plan`: Canonical 3-way user approval action supporting `approveMode`: `'same_session'`, `'fresh_session'`, or `'refine_plan'`.
- **`executionModel` parameter**: `resume_plan`, `approve_plan`, and `handoff_plan` accept an optional `executionModel` (`'provider/id#variant'` string or `{ providerID, id, variant? }` object, e.g. `anthropic/claude-sonnet-4-5#high`). It is parsed with the same convention as `subagentModel`, persisted durably on the Primary Objective (`PrimaryObjective.executionModel`, shared `ExecutionModelView` contract in `@opencode/schema/objectives`), preserved by `cloneObjectivesForFreshSession`, carried in `PlanHandoffPayload`, and applied to the session via `session.switchModel`. The plugin's prompt hook also reads `metadata.planExecutionModel` from the approval dialog prompt to persist and apply the selection. Invalid refs are ignored without blocking approval.
- `handoff_plan`: Prepares clean session handoff payload containing the validated tree, lineage metadata (`originSessionID`), and a standardized `<plan-handoff>` prompt to launch execution in a fresh session with 100% token headroom.
- `checkpoint`: Derives a phase progress report strictly from the tree, pauses execution, and requests confirmation before advancing to the next phase.

#### Action 11b: `note_progress` (Lightweight Progress Checkpointing)
Records a concise factual progress note on the currently active `exploring` SO (or active TO) without polluting the epistemic `findings` layer or paying full-tree rendering overhead:
```json
{
  "action": "note_progress",
  "note": "Scanned 20/40 Outlook pages; 12 matching threads collected."
}
```
Safeguards:
- Requires an approved plan and an active `exploring` SO/TO (optional `id` targets a specific exploring SO/TO).
- Rejects placeholder or trivial notes (`< finding_min_chars`, `TODO`, `"still working"`, etc.).
- Persists `lastProgressNote` / `lastProgressAt` on the objective (rendered in tree projections and preserved in compaction snapshots), resets the sync counter, and returns an ultra-compact 1–2 line acknowledgment.
- Capped at **3 consecutive `note_progress` calls** (`MAX_CONSECUTIVE_PROGRESS_NOTES = 3`) without structural progress (`update_secondary`, `add_tertiary`, `update_tertiary`, or `add_finding`), prompting resolution with `validationProof` or tertiary decomposition.

#### Action 12: `sync` / `export_tree` / `import_tree` (Cross-Session Persistence, F-1)
The tree is automatically persisted to plugin storage (`objectives/v1/<sessionID>`).
- `sync`: Rehydrates from disk after compaction or restart; storage wins over stale memory.
- `export_tree`: Returns the versioned JSON document and updates the topic key (`objectives/v1/topic/<topicKey>`).
- `import_tree`: Loads a tree document from a JSON string or cross-session `topicKey`.

#### Action 13: `audit` (Compliance Audit, F-4)
Runs the mechanical compliance audit on demand (also enforced automatically on status transitions). Fails on unvalidated root-cause phrasing (`"root cause is"`, `"should pass"`, etc.) lacking adjacent execution evidence markers (`exit code`, `passed`, `HTTP 200`, etc.).

#### Action 14: `list` (Aliases: `get_tree`, `show`)
Returns the complete formatted text tree of objectives, with tertiary sub-objectives nested under their parent SO, alongside findings, options, and phase status.

### 11.4 Architecture Decision Record (ADR): Epistemic Layer in Protocolo de Objetivos

- **Status**: Implemented & Verified
- **Context**: Previous iterations suffered from (1) losing objective context across process restarts, (2) stale or hand-mirrored findings scattered in conversation messages, (3) conflicting options explored without explicit cancellation of alternatives, and (4) premature closure of the Primary Objective while subtasks remained open or unverified.
- **Decision**: Integrate features F-1..F-11 directly into `@opencode/core`'s `hierarchical-objectives` builtin plugin:
  1. *Source of Truth*: Plugin storage (`ctx.storage`) with versioned serialization and automatic hydration; message-history reconstruction kept as secondary fallback.
  2. *First-Class Epistemic Entities*: Findings (`F-NNN`) and Options (`OPT-N`) with server-side invariants, anti-placeholder gates, and search-before-write validation.
  3. *Strict Gates*: `complete_primary` enforces resolution of all SOs and TOs, `proofRef` on all DoD criteria, clean compliance audit, and documentation updates for relevant project changes.
  4. *Freeze State Machine & Reopening*: `present_plan` rejects mutating actions until explicit `resume_plan`. Adding or reopening any sub-objective automatically cascades and reopens the PO to `exploring`.
  5. *Intelligent Documentation Gate (F-10)*: Integrates isolated one-shot evaluation on modified files (<60 tokens, pinned to `id_slot: 1` to protect primary KV cache in llama.cpp) with asymmetric idempotency and heuristic fallback, blocking closure if relevant project changes lack a documentation objective.
  6. *Deadlock-Free Anti-Loop*: Read counter resets upon throwing to prevent inspection deadlocks.
  7. *Mandatory Plan Presentation & Freeze (F-6 Evolution)*: `set_primary` supports `presentPlan: true`, freezing the tree into `presented_awaiting_confirmation` to ensure explicit user review and refinement before mutating tasks.
  8. *Universal Delegation & Epistemic Anti-Placeholder*: Secondary Objectives, Tertiary Objectives, and Findings support structured `delegation: { mode, justification }` verified by compliance audit. The anti-placeholder validator isolates uppercase `TODO` from lowercase Spanish words like `"todo"`.
  9. *Compact Incremental Tree Rendering*: Incremental `objective_manage` mutations (`add_secondary`, `update_secondary`, `add_tertiary`, `update_tertiary`, `add_finding`, `update_finding`, `add_option`, `update_option`, `add_fingerprint`, `update_dod`) return a compact tree in `content` (`renderObjectiveTree(po, { compact: true, ... })`) that folds already-resolved SOs/TOs and already-closed findings to 1-line summaries while rendering the active/focused items in full. Full unabridged trees remain in `output.tree` and `action: "list"`.
  10. *Anti-Premature Compaction Guardrail (`session_compact`)*: `session_compact` measures real token consumption against the model's context ceiling and mechanically blocks premature voluntary compaction (e.g. at 56% context usage) when usage is below `max(50%, preCompactionThreshold - 10%)` and subagent delegation headroom is healthy (`canDelegate: true`), returning `compaction_skipped_sufficient_headroom` with exact token/percentage metrics.
- **Consequences**: Tree state is robust across compaction and reloads. Deduplication, compact incremental rendering, and premature-compaction blocking prevent context bloat and unnecessary compaction mid-task.

### 11.5 Comparison: Standard TODO vs. Protocolo de Objetivos

| Feature | Standard OpenCode TODO | Protocolo de Objetivos |
|---|---|---|
| **Structure** | Flat list of strings | Nested tree: PO $\rightarrow$ SO-N (optional Tertiary SO-N-TM) $\rightarrow$ Findings |
| **Causal Link** | None (independent items) | Explicit Dependency Rationale required |
| **Completion Criteria** | Agent self-declares "completed" | Requires verified execution proof (`validationProof`) |
| **Error Handling** | New todo appended | Cascading classification (Originating vs Masking) |
| **Compaction Survival** | Truncated sample of open lines | Full objective state + critical evidence preserved |
| **Reasoning Loops** | Frequent re-reading of tasks | Hard anti-loop checks & Value-First test |
| **TUI Representation** | Generic flat list | Hierarchical right sidebar widget with status badges |

### 11.5 Subagent Delegation, Slot-Based Concurrency (`slots - 1`) & Task Sizing Policy

When resolving complex tasks, an agent may leverage the `subagent` tool to offload isolated subtasks, deep diagnostic runs, or focused codebase inspections to prevent saturating the primary session context.

**Mandatory Rules:**
1. **Mandatory Delegation Reasoning & Tree Visualization Rule**: Every Secondary Objective, Tertiary Objective, AND Finding investigation/action is a candidate to be resolved by a subagent. Before executing or registering each one, you MUST evaluate and record your delegation assessment using the structured parameter `delegation: { mode: 'main' | 'subagent', justification: '...' }`:
   * **Critical Context Protection**: Delegating to subagents is fundamental to preserve your primary context window. Offloading context-heavy file reads, logs, or multi-step diagnostics to a subagent prevents exhausting main-thread token capacity.
   * **Mandatory Validation Gate**: Transitioning an objective to `status: 'exploring'` or `'resolved'`, as well as creating any finding via `action: 'add_finding'`, strictly requires a valid `delegation` assessment. Tool invocations and compliance audits reject unassessed actions.
   * **Compact Visual Indicator in Tree & Right Sidebar**: The decided execution mode (`[main]` or `[subagent]`) is rendered directly adjacent to the nomenclature identifier (e.g. `- **SO-1** [EXPLORING] [main]`, `SO-1 [subagent]: ...`, `F-001 [main]: ...`) in both `renderObjectiveTree` and the right graphical sidebar widget, forcing the agent to consciously reason about delegation instead of defaulting blindly to the main thread.
   * **Delegate (`mode: 'subagent'`)**: When the work is isolated, context-heavy (scanning many files or logs), and a free slot exists (`max_subagents = total_slots - 1`). This keeps the primary session clean.
   * **Execute in Main Thread (`mode: 'main'`)**: When the task is small, tightly coupled with other in-flight work, or when no subagent slot is available. Always record a clear justification before or upon moving to `status: 'exploring'`.
2. **Slot-Based Subagent Concurrency (`max_subagents = total_slots - 1`)**:
   * When querying the server's maximum available context (`/props` and `/status`), the API reports `total_slots` (between 2 and 4) and `max_subagents = total_slots - 1`, because **1 slot is occupied by the active primary agent session**.
   * You may enable at most **`total_slots - 1` concurrent subagents** (`1` subagent when 2 slots are active, `2` subagents when 3 slots are active, or `3` subagents when 4 slots are active; defaulting to strictly 1 subagent at a time if not reported). Never exceed `total_slots - 1` simultaneous subagents.
   * **Parent Turn Yielding (`awaitIdle` Synchronization)**: Subagent execution waits until the parent session completes its current response and becomes idle (`awaitIdle`). After calling `subagent`, the orchestrator must end its response immediately so the subagent can start. If an existing subagent stalls or fails to start (e.g. after a restart in standalone mode), call `subagent({ action: "resume", sessionID })` idempotently to recover, start, or collect its report without duplicating prompts.
3. **Subagent Task Sizing & Context Protection (Mandatory)**:
   * **Do NOT delegate overly large tasks to subagents**, or they will exhaust their available context window before finishing.
   * Always assign **medium-sized, achievable tasks** (*tareas medianas y realizables*) with a clear, bounded scope.
   * **Mandatory Context Budget Gatekeeper**: Before calling `subagent`, you MUST execute the `context_budget` tool to inspect `availableHeadroom` and `maxRecommendedSubagentBudget` (computed dynamically as `(headroom - parentReserve) / maxSubagents`). Pass `contextBudget: { availableHeadroom: <number> }` in the subagent call; calls omitting this parameter are mechanically blocked.
   * **Mandatory Level-3 Subtask Decomposition (Cardinality Note)**: If a task to delegate is estimated to exceed `maxRecommendedSubagentBudget`, you MUST decompose the Secondary Objective into Level-3 Subtasks (`SO-N-T1` through `SO-N-TN`; create as many as needed, not limited to 3) via `objective_manage(action: 'add_tertiary')` rather than delegating an oversized monolithic task. (Note: "Tertiary" designates the 3rd hierarchical depth level [PO -> SO -> TO], NEVER a fixed count of 3; create 2, 4, 7 or as many subtasks as needed to respect the token budget).
   * If a task is large, **split it into several smaller subagent tasks whenever possible** (*partir esas tareas a los subagentes en varias, si es que es posible*).
   * Only as a **last resort** (*en último caso*)—when a task genuinely cannot be split—delegate the task to the subagent so it does what it needs to do.
4. **Evidence Integration**: Review each subagent's evidence and output and integrate its findings into the active Secondary Objective (or Tertiary) via `objective_manage`.
5. **Structured Prompt Format**: Always structure the delegation prompt with `## SCOPE`, `## OBJECTIVE`, and `## OUTPUT`.
6. **Subagent Protocol Isolation**: Subagents are delegated worker child sessions that do not maintain or update an objective tree. They must not receive `objective_manage` instructions, `Objective Sync Warning` checks, or objective compaction snapshots; all objective tree lifecycle management remains strictly in the main thread (primary session).

### 11.6 Prompt Caching, KV Cache Reuse & Prefix Invariance Architecture

In local LLM inference engines (`llama.cpp`, vLLM, LM Studio) and frontier providers supporting prefix caching, prompt processing performance depends entirely on **Prefix Caching (Longest Common Prefix / LCP)**.

#### The Cost of Cache Invalidation
* When the prompt prefix matches previously cached tokens ($f_{\text{sim\_best}} = 1.000$), prompt evaluation takes **< 1 second** (e.g. 769 ms for 90,000+ tokens).
* If a single token changes in the system prompt at the beginning of the prompt, the LCP match collapses ($f_{\text{sim\_best}} \approx 0.11$). The inference engine must evict gigabytes of KV cache and recompute all 96,000+ tokens from scratch, taking **14 to 15 minutes per turn**.

#### Mandatory Rules for Prefix Invariance
1. **System Prompt Immutability (`event.system`)**:
   * The text in `event.system` must be **100% STATIC and IDEMPOTENT** across every single turn.
   * **NEVER inject dynamic content into `event.system`**: this includes rendered objective trees with changing statuses, active target pointers (`🎯 Current Target: SO-N`), fluctuating "dirty" warnings, or turn-dependent reminders.
   * The static system prompt must contain only the normative methodology rules, continuous update directives, subagent concurrency limits, and tool instructions.
2. **Dynamic State Lives in UI & Append-Only History**:
   * The live objective tree is rendered in real time in the **TUI right sidebar widget** (`SidebarObjectivesView`) and persisted in SQLite/in-memory maps. It updates with zero latency without consuming or mutating prompt tokens.
   * The agent maintains objective awareness through its own `objective_manage` tool calls and tool responses stored in the immutable conversation history (`messages`).
3. **Compaction Snapshots**:
   * Objectives snapshots are injected into the compaction context via `ctx.session.hook("compaction")` during compaction summarization.
   * The resulting compaction summary forms the initial historical message of the subsequent session, maintaining context without mutating the system prompt.
4. **Anti-Loop Safety without Cache Busting**:
   * Loop guards and anti-loop protocols must reject invalid or repetitive tool calls at `ctx.tool.hook("execute.before")` by throwing a tool error rather than mutating `event.system`. Rejections return as tool results at the conversation tail, leaving the entire prior KV cache intact.
5. **Monotonic Append-Only Conversation History**:
   * History (`messages[0..N]`) must never be edited, deleted, or reordered between intermediate steps. New tokens must only be appended at index $N+1$.

### 11.7 Configurable Parameters ("Protocolo de Objetivos" Settings, `opencode.jsonc`, Session `.json` & CLI)

None of the numeric thresholds or toggles of the **Protocolo de Objetivos** are hardcoded. Every parameter has a documented default value and can be configured in four ways (in ascending order of precedence):
1. **Settings UI ("Protocolo de Objetivos" section)**: Available in both TUI (`/config` $\rightarrow$ category **Protocolo de Objetivos**) and App/Desktop Settings (**Preferences / Server** $\rightarrow$ section **Protocolo de Objetivos**), displaying each parameter alongside its default value.
2. **Global / Project Config (`opencode.jsonc`)**: Under the `"objectives": { ... }` key.
3. **Session `.json` / Runtime Tool Configuration**: In the session `.json` under `metadata.objectives.config` (or `metadata.objectivesConfig`), or dynamically at runtime via `objective_manage(action: "configure", config: { ... })` or `objective_manage(action: "set_primary", config: { ... })`.
4. **CLI Flags & Environment Variables**: When invoking `opencode`, `opencode run`, or `opencode serve`.

#### Complete Reference of Configurable Parameters

| Parameter (`opencode.jsonc` / Session `.json`) | Default | CLI Flag | Environment Variable | Description |
|---|---|---|---|---|
| `max_actions_without_sync` | **`15`** | `--objectives-max-actions-without-sync <int>` | `OPENCODE_OBJECTIVES_MAX_ACTIONS_WITHOUT_SYNC` | Weighted tool-action budget in approved execution mode (`READONLY_TOOLS = 0.5`, effectful tools `= 1.0`, Code Mode `execute` = 1 top-level unit) without calling `objective_manage`. Emits a non-blocking Tier-1 advisory in `execute.after` during approved SO execution and escalates at `2×` in `execute.before`. Agent overrides via `action: "configure"` are clamped to ceiling `50` (user config/CLI/env retain full authority). Resets to 0 on user chat intervention. |
| `exploration_actions_threshold` | **`40`** | `--objectives-config '{"exploration_actions_threshold":40}'` | `OPENCODE_OBJECTIVES_EXPLORATION_ACTIONS_THRESHOLD` | Periodic non-blocking advisory interval in exploration/pre-approval mode (`!po` or `!approvedByUser`, strictly read-only, Code Mode `execute` = 1 unit). Emits a non-blocking advisory in `execute.after` alongside tool output every `N` actions (`40, 80, 120, ...`) indefinitely without blocking reads. Not reset by draft `add_secondary`/`add_finding` calls; clears on `present_plan`, approval, or user chat intervention. Agent `configure` overrides are clamped to ceiling `80`. |
| `repeated_action_warning_threshold` | **`2`** | `--objectives-repeated-action-threshold <int>` | `OPENCODE_OBJECTIVES_REPEATED_ACTION_THRESHOLD` | Number of identical normalized tool actions (`READONLY_TOOLS`, `shell`, `execute`) or consecutive tool failures on the active Secondary Objective before emitting a tail-only `⚠️ [Stagnation Warning]` in `execute.after`. |
| `search_attach_threshold` | **`0.68`** | `--objectives-search-attach-threshold <0..1>` | `OPENCODE_OBJECTIVES_SEARCH_ATTACH_THRESHOLD` | Similarity score (`0.0–1.0`) at or above which `add_finding` rejects a duplicate finding and requires `update_finding`. |
| `search_novel_threshold` | **`0.55`** | `--objectives-search-novel-threshold <0..1>` | `OPENCODE_OBJECTIVES_SEARCH_NOVEL_THRESHOLD` | Similarity score (`0.0–1.0`) at or above which `add_finding` emits a similarity warning and automatically links `seeAlso`. |
| `finding_min_chars` | **`15`** | `--objectives-finding-min-chars <int>` | `OPENCODE_OBJECTIVES_FINDING_MIN_CHARS` | Minimum character length required for finding `title`, `result`, and `nextAction` (anti-placeholder validation). |
| `delegation_justification_min_chars` | **`10`** | `--objectives-delegation-min-chars <int>` | `OPENCODE_OBJECTIVES_DELEGATION_MIN_CHARS` | Minimum character length required for `delegation.justification` (`mode: 'main' \| 'subagent'`). |
| `fresh_session_percent_threshold` | **`35`** (`%`) | `--objectives-fresh-session-percent <1..100>` | `OPENCODE_OBJECTIVES_FRESH_SESSION_PERCENT` | Context window percentage consumed during planning at or above which `present_plan` recommends launching execution in a Fresh Session. |
| `fresh_session_tokens_threshold` | **`30000`** | `--objectives-fresh-session-tokens <int>` | `OPENCODE_OBJECTIVES_FRESH_SESSION_TOKENS` | Tokens consumed during planning at or above which `present_plan` recommends launching execution in a Fresh Session. |
| `relevance_cooldown_ms` | **`3000`** (`ms`) | `--objectives-relevance-cooldown-ms <int>` | `OPENCODE_OBJECTIVES_RELEVANCE_COOLDOWN_MS` | Cooldown in milliseconds between isolated one-shot documentation relevance evaluations (`id_slot: 1`) on `llama.cpp`. |
| `primary_pre_compaction_threshold` | **`85`** (`%`) | `--objectives-primary-compaction-threshold <10..100>` | `OPENCODE_OBJECTIVES_PRIMARY_COMPACTION_THRESHOLD` | Context ceiling percentage at which the primary session receives `CRITICAL PRE-COMPACTION ADVISORY` to consolidate objectives and call `session_compact`. |
| `subagent_pre_compaction_threshold` | **`90`** (`%`) | `--objectives-subagent-compaction-threshold <10..100>` | `OPENCODE_OBJECTIVES_SUBAGENT_COMPACTION_THRESHOLD` | Context ceiling percentage at which a subagent receives `CRITICAL PRE-COMPACTION ADVISORY` to halt exploration and return `<OUTPUT>`. |
| `min_subagent_budget` | **`16000`** | `--objectives-min-subagent-budget <int>` | `OPENCODE_OBJECTIVES_MIN_SUBAGENT_BUDGET` | Minimum free token headroom required in `context_budget` to allow subagent delegation (`canDelegate: true`) and minimum safety reserve floor. |
| `embeddings_enabled` | **`true`** | `--objectives-embeddings` / `--no-objectives-embeddings` | `OPENCODE_OBJECTIVES_EMBEDDINGS` | Enables or disables local LM Studio semantic embeddings for `add_finding` and `search_findings`. |
| `unattended` | **`false`** | `--objectives-unattended` | `OPENCODE_OBJECTIVES_UNATTENDED` / `OPENCODE_UNATTENDED` | Unattended/autonomous mode where presented plans auto-approve without freezing in `presented_awaiting_confirmation`. |
| *(JSON bundle)* | — | `--objectives-config <json\|path.json>` | `OPENCODE_OBJECTIVES_CONFIG` | Inline JSON string or path to a `.json` file (including a session `.json` export) containing overrides for any of the parameters above. |

#### Example: `opencode.jsonc` Configuration

```jsonc
{
  "compaction": {
    "model": "llamacpp/Qwen2.5-Coder-7B-Instruct"
  },
  "objectives": {
    "max_actions_without_sync": 15,
    "repeated_action_warning_threshold": 2,
    "search_attach_threshold": 0.68,
    "search_novel_threshold": 0.55,
    "finding_min_chars": 15,
    "delegation_justification_min_chars": 10,
    "fresh_session_percent_threshold": 35,
    "fresh_session_tokens_threshold": 30000,
    "relevance_cooldown_ms": 3000,
    "primary_pre_compaction_threshold": 85,
    "subagent_pre_compaction_threshold": 90,
    "min_subagent_budget": 16000,
    "embeddings_enabled": true,
    "unattended": false
  }
}
```

#### Example: Session `.json` Override

```json
{
  "metadata": {
    "objectives": {
      "config": {
        "max_actions_without_sync": 20,
        "repeated_action_warning_threshold": 3
      }
    }
  }
}
```

#### Example: CLI Invocation

```bash
opencode --objectives-max-actions-without-sync 20 --objectives-repeated-action-threshold 3
opencode run --objectives-config ./session-objectives.json "Execute migration plan"
```

### 11.4 External Planning & Post-Execution Review via MCP (`stdio` + Streamable HTTP)

OpenCode exposes the Protocolo de Objetivos as an **MCP server** so external CLIs (e.g., Claude Code, Codex, Gemini CLI, Cursor) can perform research and populate a session with a complete, grounded plan that the user then approves and executes inside OpenCode — and later inspect the implemented plan and validation proofs:

- **Single Source of Truth & Mechanical Read-Before-Write Gate**:
  - The MCP server dynamically serves the live authoritative specification from OpenCode Core (`PROTOCOLO_OBJETIVOS_INSTRUCTIONS` + `objectives-model.ts`) via both resource `objectives://protocol/guide` and tool `objectives_get_protocol_guide`, returning a `protocolVersion` and SHA-256 `protocolHash`.
  - External clients do **not** maintain separate skills or local copies of the protocol. Any planning write tool called before reading the live guide (or without the current `protocolHash` on stateless HTTP) is mechanically rejected with `READ_BEFORE_WRITE_REQUIRED`.
- **Session Selection & Safe Plan Reuse (Existing Sessions) — Mechanically Gated List-Before-Create**:
  - `objectives_list_sessions(directory, query?, filter?, limit?)` searches existing sessions by title/`objectivesTitle`/ID (`query`) and filters them (`filter`: `all` | `eligible` (idle sessions ready for a new plan or draft) | `active` (unfinished plan) | `no_plan` | `resolved`). Each session summary reports `isBusy`, `hasActivePlan`, `canStartNewPlan`, and `planEligibility` (`no_plan` | `previous_plan_resolved` | `unapproved_draft` | `active_approved_plan`) so external clients can present the user with friendly options: pick from the active/recent list (A), search by name (B), specify a `sessionID` directly (C), create a new session (D), or start a **new plan on an existing session**.
  - The listing also reports `eligibleCount` and issues a cryptographically signed **`sessionSelectionToken`** (`<issuedAt-hex>:<sha256-32>` scoped to directory + protocolHash, 15-minute TTL, validated statelessly so it works identically over stdio and Streamable HTTP). Skipping the listing is not a convention: `objectives_create_session` and any new-plan `objectives_set_primary` fail with `SESSION_LIST_REQUIRED` without a valid token.
  - **Explicit user-choice gate**: when `eligibleCount > 0`, creating a brand-new session additionally requires `userConfirmedNewSession: true` plus `userDecisionEvidence` quoting the user's actual instruction (≥ 20 chars; placeholders such as "yes", "the user said so" or "N/A" are rejected) — otherwise `USER_SESSION_CHOICE_REQUIRED`. Clients must offer reuse of an eligible existing session before proposing a new one, and ask rather than guess.
  - `objectives_set_primary` requires the same `sessionSelectionToken` (from `objectives_list_sessions`) whenever it initializes a new plan, so an external client can never silently start a fresh plan without first presenting the session candidates. On an existing session it returns `previousPlanState` (`none` | `resolved` | `unapproved_draft` | `active_replaced`) and `previousPlanTitle` so the client knows what the session held before. Creating a fresh draft is allowed when the session has no plan, a resolved plan, or an unapproved draft; overwriting an **approved unfinished plan** is blocked by default with `PLAN_ALREADY_APPROVED` and only proceeds when the client passes `replaceActivePlan: true` AFTER explicit user confirmation. A session that is currently executing is always protected with `SESSION_BUSY`.
- **Strict Control Boundary (Planning & Inspection Only)**:
  - Allowed external tools: `objectives_get_protocol_guide`, `objectives_list_sessions`, `objectives_create_session`, `objectives_set_primary`, `objectives_update_primary`, `objectives_add_secondary`, `objectives_update_secondary`, `objectives_add_tertiary`, `objectives_update_tertiary`, `objectives_add_finding`, `objectives_update_finding`, `objectives_add_option`, `objectives_update_option`, `objectives_update_dod`, `objectives_present_plan`, `objectives_audit`, `objectives_get_status`, `objectives_export_report`.
  - Execution & approval actions (`resume_plan`, `approve_plan`, `handoff_plan`, `complete_primary`, `request_replan`) are **never exposed**. Transitions out of `pending` (`EXECUTION_TRANSITION_BLOCKED`) and writes to already-approved sessions (`EXECUTION_OWNED_BY_OPENCODE`) are mechanically rejected.
  - Calling `objectives_present_plan` freezes the tree in `presented_awaiting_confirmation` (`approvedByUser: false`) and syncs `session.metadata.objectives` over SSE so OpenCode's TUI and Web/Desktop immediately show the plan and `DialogPlanApproval`.
- **Automatic Fresh Session Lineage Resolution**:
  - When the user approves the plan in OpenCode using *Fresh Session*, `objectives_get_status` and `objectives_export_report` automatically follow `originSessionID` from the original planning session to the child execution session, returning full `lineage`, `validationProof`, `dodCriteria.proofRef`, compliance `audit`, and the canonical `EXPLORATION`-style markdown projection.
- **Dual Transports**:
  - **Stdio (`opencode mcp serve [--directory <path>] [--expose-mcp-tools]`)**: `packages/cli/src/commands/handlers/mcp/serve.ts` (bridges stdio JSON-RPC to the local OpenCode server's Streamable HTTP MCP gateway via `ServerConnection.resolve`).
  - **Streamable HTTP (`/api/experimental/mcp/objectives[?expose_mcp_tools=true]`)**: `packages/server/src/objectives-mcp-route.ts` (protected by `ServerAuth`).
- **Progressive Gateway Proxy (Skills, Instructions & Downstream MCPs)**:
  - **Skills**: `opencode_skills_list(query?, limit?)` returns compact `{ id, name, description }` only; `opencode_skill_read(skillID, file?)` and `opencode://skills/{skillID}` load full content strictly on demand.
  - **Instructions**: `opencode_instructions_list(query?, path?, includeContent?)` returns compact previews by default and full content on demand (plus `opencode://instructions`).
  - **Downstream MCP Proxy**: OpenCode proxies all connected MCP servers without exposing credentials/OAuth, blocking self-recursion (`opencode-objectives`). Supports both **on-demand mode** (default: `opencode_mcp_list_servers`, `opencode_mcp_list_tools(server?, query?, includeSchema?)`, `opencode_mcp_call_tool`, `opencode_mcp_list_resources`, `opencode_mcp_read_resource`) and **transparent prefixed mode** (`--expose-mcp-tools` / `?expose_mcp_tools=true` exposing `mcp_<server>__<tool>` directly in `tools/list`).

---

## 12. Quick Reference & Anti-Pattern Matrix

| Anti-Pattern (PROHIBITED) | Mandatory Required Behavior |
|---|---|
| Declaring a bug fixed because the code diff looks right | Run the unit test, smoke test, or query to verify real behavior. |
| Creating a flat todo list of symptoms | Define 1 Primary Objective; decompose into Secondary Objectives with rationale. |
| Re-reading a file/log 3 times to "make sure" | Trust the first reading; record it in `F-NNN`; move directly to the fix. |
| Chasing a database persistence error caused by an earlier crash | Trace the causal chain; fix the observation blocker before the business logic. |
| Using "should work", "ought to work", "logically fixed" | Replace with "Hypothesis tested; verified with command X; output confirms Y." |
| Thinking or writing internal logs in Spanish while user speaks Spanish | Think and log internally in English; deliver final response in user's language. |
| Re-investigating an approach discarded 5 turns ago | Check the Options Matrix first; do not retry `DISCARDED` options without new data. |
| Finishing a turn with modified files without updating objectives | Call `objective_manage` to synchronize the tree before ending the turn. |
| Spawning more subagents than `total_slots - 1` or delegating huge monolithic tasks to a subagent | Respect `max_subagents = total_slots - 1` (1 slot is your active session) and assign medium-sized, achievable tasks (splitting large tasks into several smaller subagent tasks whenever possible; only delegate undivided as a last resort). |
| Closing the PO while relevant repository modifications remain undocumented | Create and resolve a documentation-update Secondary Objective with concrete proof before calling `complete_primary`. |
| Pre-creating tertiary objectives for every SO, or executing an oversized SO without decomposition | Decompose into tertiary sub-objectives (`SO-N-TM`) ONLY when the SO proves too large to execute as one unit; treat each SO/TO as a subagent-delegation candidate and validate slot availability before choosing delegation vs. main thread. |
| Resolving an SO while it still has open TOs, or closing the PO with nested TOs unresolved (shortcuts) | Enforce bottom-up closure: close every TO first (`update_tertiary`), then its parent SO (`update_secondary`), then `complete_primary`; the tool rejects any shortcut and lists the blocking ids. |
| Continuing work with a stale objective plan after user correction or self-detected gaps | Update the objective list via `objective_manage` IMMEDIATELY — even mid-execution — whenever new objectives emerge, the user changes/corrects direction, or a missing step is detected. |
| External MCP client creating a new session or plan without listing candidates | Call `objectives_list_sessions` first and pass its `sessionSelectionToken`; when eligible sessions exist, obtain and quote explicit user confirmation (`userConfirmedNewSession` + `userDecisionEvidence`) — enforced mechanically via `SESSION_LIST_REQUIRED` / `USER_SESSION_CHOICE_REQUIRED`. |
| Mutating `event.system` with dynamic trees, targets, or dirty warnings | Keep `event.system` 100% static across all turns to preserve llama.cpp KV cache. |
