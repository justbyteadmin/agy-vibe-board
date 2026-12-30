# VibeBoard Studio Workflow Rules

These rules govern how Antigravity interacts with VibeBoard Studio via the `@vibeboard/agy-plugin` MCP server (`open_vibeboard`, `list_projects`, `get_board`, `list_tasks`, `get_ticket_spec`, `update_task`, `add_task`, `delete_ticket`, `delete_task`, `flag_blocker`, `unflag_blocker`, `complete_sprint`, `import_handoff`, `get_run_state`, `update_run_state`, `rollover_run_chat`).

## 1. Line-1 `VibeBoard Ref:` Conversation Title Sync

- When a user prompt's **line 1** starts with `VibeBoard Ref:` (for example, `VibeBoard Ref: VB-7 / VB-7.T4`), treat that line as the active ticket/task reference.
- Immediately synchronize the current Antigravity conversation title to that exact line-1 `VibeBoard Ref:` string via `ConversationService.UpdateConversation` (`annotations.title`) by running a shell command (`POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/UpdateConversation` with headers `Content-Type: application/json`, `Connect-Protocol-Version: 1`, `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`, and JSON body `{"conversationId": "<ANTIGRAVITY_CONVERSATION_ID>", "annotations": {"title": "<line-1 VibeBoard Ref:>"}}`):
  - **Windows PowerShell**:
    ```powershell
    $h = @{ 'Content-Type' = 'application/json'; 'Connect-Protocol-Version' = '1'; 'x-antigravity-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN }
    $b = @{ conversationId = $env:ANTIGRAVITY_CONVERSATION_ID; annotations = @{ title = 'VibeBoard Ref: <TICKET_KEY>' } } | ConvertTo-Json -Depth 3
    Invoke-RestMethod -Method Post -Uri "http://$($env:ANTIGRAVITY_LS_ADDRESS)/product.v1.ConversationService/UpdateConversation" -Headers $h -Body $b
    ```
  - **macOS / Linux (`bash`/`zsh`)**:
    ```bash
    curl -sS -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/UpdateConversation" \
      -H "Content-Type: application/json" -H "Connect-Protocol-Version: 1" \
      -H "x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
      -d '{"conversationId":"'"${ANTIGRAVITY_CONVERSATION_ID}"'","annotations":{"title":"VibeBoard Ref: <TICKET_KEY>"}}'
    ```
- If `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, or `ANTIGRAVITY_CONVERSATION_ID` is unavailable, do not fail the ticket workflow—proceed with the VibeBoard task and note that title sync was skipped.

## 2. Ticket Execution Lifecycle (Auto-Claim → Sequential `isDone` + 4-Line `handoffDelta` → Auto-Done)

1. **Hydrate & Auto-Claim (`in_progress`)**:
   - Before editing code for a referenced ticket/task, call `get_ticket_spec` (`taskKey` or `ticketKey`) if Sprint Invariants or upstream `handoffDeltas` are not already in context.
   - **Heed `WARNING: BLOCKED BY ...`**: If `get_ticket_spec` includes a `WARNING: BLOCKED BY ...` line or `structuredContent.canPullToChat === false` (or non-empty `structuredContent.unresolvedTaskBlockers[taskKey]` for the target task), **stop immediately**—do not claim, edit code, or start the blocked item; report the exact unresolved upstream blocker keys to the user and never pass `forceOverride: true` without explicit user confirmation. (`externalBlockers` are warning-only and do not block starting work; unblocked subtasks such as `T1` in a mixed `T2 -> T1` ticket remain workable.)
   - Call `update_task` with `claim: true` and `status: "in_progress"` on the target ticket/task before starting implementation (skip if already claimed and `in_progress`).
2. **Sequential Task Completion & Verification Gate**:
   - Execute subtasks sequentially using `run_verify` when a repo is linked. Do **not** mark a task `isDone: true` until its changes are complete and the ticket's `Verify:` command(s) pass.
   - **Independent Holdout Gate (No Self-Grading):** Never pass `includeHoldouts: true` or share vault `Scenarios/<KEY>.md` contents with `[CODE]` or `[UXUI]` coding executors. After all tasks pass, the Orchestrator runs `run_verify({ scope: "holdout" })` + `get_holdout_spec` (plus a visual/satisfaction judge review when `requireSatisfactionJudge` is true) and calls `record_holdout_result` before transitioning the ticket to `done`.
   - **Branch / Worktree Isolation:** When `gitIsolationMode !== "none"`, call `prepare_ticket_branch` before claiming/editing and `merge_ticket_branch` only after ticket & holdout verification pass (never force-push or merge unverified work).
   - **Local Digital Twins:** When a ticket lists `Twins:`, verify those local fakes/emulators are available before running unattended integration tests.
   - On any `Verify:` failure, fix the issue or call `flag_blocker` if blocked by an upstream dependency—never mark `isDone: true` on failing checks.
3. **4-Line `handoffDelta` Format**:
   - Every `update_task` call that sets `isDone: true` **must** include a concise 4-line `handoffDelta`:
     ```text
     Changed: <modified files or symbols>
     Contracts: <APIs, schemas, types, or invariants added/updated>
     Verified: <exact Verify: commands run and pass results>
     Next/Caveats: <follow-ups, caveats, or "None">
     ```
4. **Auto-Done on Last Task & Downstream Unblock Reporting**:
   - After `Verify:` passes on the **final** remaining task of a ticket, call `update_task` with `isDone: true`, the 4-line `handoffDelta`, and `status: "done"` (so the ticket transitions to `done` cleanly).
   - After any `update_task` call (`isDone` or `status` change), inspect `unblockedTickets`, `unblockedTasks`, `reblockedTickets`, and `reblockedTasks` in the response and concisely report any newly unblocked (or re-blocked) downstream tickets/tasks to the user (for example, `Unblocked downstream: VB-20, VB-19.T2`).
5. **Auto-Commit & Push on Task Completion**:
   - After `Verify:` passes and `update_task` (`isDone: true` + 4-line `handoffDelta`) completes for a task/conversation, stage the task's modified files, create a commit with a 72-char max subject line referencing the task/ticket key (for example, `feat(<scope>): <summary> (VB-8.T2)`) **and** a concise bulleted description body (`- ...`) summarizing the changes, contracts, and verification using multiple `-m` flags or `-F` (never literal `\n` escapes), and push to the remote (`git push`) before finishing the conversation.
   - Skip commit/push only if there are no file changes to commit; if `git push` fails (e.g., rejected/offline), report the exact error clearly.

## 3. Explicit Confirmation Gates

- **`complete_sprint` & `forceOverride`**:
  - **NEVER** call `complete_sprint` or pass `forceOverride: true` to `update_task` without **explicit user confirmation**.
  - Before calling either, state the exact target (`projectId`, `sprintId`, `rolloverTarget`, or the blocker/claim being overridden) and ask the user to confirm.
- **`delete_ticket` & `delete_task`**:
  - **NEVER** call `delete_ticket` or `delete_task` without **explicit user confirmation**.
  - Before calling either, state the exact target key (`ticketKey` / `taskKey`), its current **status** and **task count**, and any affected **downstream blockers** (`blockedBy` references that will be cleaned), then ask the user to confirm.
  - When the target ticket has tasks, is `in_progress`/`done`, or has downstream blockers, pass `confirmTicketKey` equal to the exact ticket key **only after** the user confirms.
- **`import_handoff` Board/Sprint Approval Gate**:
  - **NEVER** call `import_handoff` without first inspecting available boards/sprints (`list_projects` / `get_board`), **explicitly asking the user if they want to provide a custom sprint name (`sprintName`)** during the `/handoff` push approval gate, and obtaining explicit user approval for the target **Board (`projectId`)** and **Sprint (`sprintId` or `sprintName`)** (plus `upsert` / `targetStatus` if applicable).
  - **New handoffs default to creating a new sprint:** omit `sprintId` in `import_handoff` (passing `sprintName` only if the user supplies a custom name, otherwise letting VibeBoard auto-name `SPRINT N+1`). Never treat `"default sprint"` as an existing active sprint, and only pass an existing `sprintId` when the user explicitly asks to append tickets to that specific existing sprint. If an existing active sprint already has all its tickets `done`, mention it and ask for confirmation before running `complete_sprint`.

## 4. Local Obsidian Vault & Entrypoint Hygiene

- **100% local, no remote backend:** VibeBoard runs entirely against a local **Obsidian vault folder**. The vault is configured via `vaultPath` in the VibeBoard side pane (`open_vibeboard` with `{}`) or the `VIBEBOARD_VAULT_PATH` environment variable. There is **no** remote worker URL, **no** API key, and **no** external network call — never ask the user for credentials.
- **Agents own all structured transactions through VibeBoard MCP tools:** create/update/delete tickets, tasks, sprints, blockers, claims, `isDone` flags, and `handoffDelta` values **only** via the VibeBoard MCP tools (`update_task`, `add_task`, `delete_task`, `delete_ticket`, `flag_blocker`, `unflag_blocker`, `complete_sprint`, `rename_sprint`, `rename_project`, `import_handoff`, `app_create_project`, `app_delete_sprint`, `get_run_state`, `update_run_state`, `rollover_run_chat`). Do **not** bypass MCP by hand-editing ticket YAML frontmatter, task checkboxes, or sprint notes on disk. Active run state is mutated **only** via the VibeBoard runner MCP tools (`get_run_state`, `update_run_state`, `rollover_run_chat`) — **never** by hand-editing vault run state files on disk.
- **Preserve user-authored content:** manual edits in a ticket's `## Notes` section and any custom sections are preserved verbatim across VibeBoard transactions, so users may freely write prose there without fear of it being overwritten.
- **Google Drive conflict safety:** If `open_vibeboard` or `get_board` surfaces Google Drive conflict warnings for `* (1).md`-style copies (for example, `VB-12 (1).md`), report the affected conflict-copy file paths to the user. **Never** overwrite, delete, or merge conflict copies — VibeBoard's indexer ignores them, and the user decides which revision to keep.

## 5. Autonomous Ticket & Sprint Runner Protocol

- **Scope & Run State Hygiene:** This section applies whenever a chat is launched by VibeBoard's Autonomous Runner (a prompt containing `Autonomous Run Metadata:` with `Run ID`, `Mode: ticket|sprint`, and `Rollover: N/M`) or whenever an active run exists according to `get_run_state`. Section 1 (line-1 `VibeBoard Ref:` title sync) and Section 2 (auto-claim, sequential `isDone` + 4-line `handoffDelta`, auto-done) remain fully in force. Mutate run state **only** through the VibeBoard runner MCP tools (`get_run_state`, `update_run_state`, `rollover_run_chat`; UI app-only tools `app_link_project_workspace`, `app_start_run`, `app_stop_run`, `app_resume_run`, `app_dismiss_run`) — **never** by hand-editing vault run state files on disk.

### 5.1 Kill-Switch & State Checks (Before Every Task & Rollover)

- Call `get_run_state({ projectId })` before starting **every** task, before advancing to the next ticket in sprint mode, and before calling `rollover_run_chat`.
- If `activeRun.stopRequestedAt` is set or `activeRun.status !== "running"`, **halt immediately** — do not start new work, claim the next task/ticket, or spawn a rollover chat. If `stopRequestedAt` is set while `status === "running"`, push any already-committed verified work, transition `status` to `"stopped"` via `update_run_state({ projectId, runId, status: "stopped" })`, and stop.
- `get_run_state` reconciles crashed runs via `ConversationService.GetConversation`: a `running` run becomes `paused` with `kind: "chat_ended"` when the chat is no longer `RUN_STATE_RUNNING`, or `stopped` if `stopRequestedAt` was already set.

### 5.2 Model & Executor Routing

- **Orchestrator (`Gemini Neon (High)`, automatic LS fallback to `"pro"`):** owns planning, discovery, review, VibeBoard MCP updates (`update_task`, `get_run_state`, `update_run_state`, `rollover_run_chat`), and git commits/pushes.
- **Implementation & Task Routing:** execute implementation natively or delegate to whichever coding/UI subagents or executor tools your workspace rules configure. Respect hard stops from any configured executor (such as quota, auth, offline, or runtime errors): **never** silently bypass guardrails; record `parkItem` with `kind: "executor_error"` and apply the pause/park rules in 5.5.

### 5.3 Workspace Repo Preflight & Dirty-Tree Overlap Check

- **Turn-1 Workspace Repo Preflight:** before claiming a task, editing any file, or running any test/command, verify the active workspace root (`git rev-parse --show-toplevel`, or the active workspace path) matches the prompt's `Workspace Repo:` line (case-insensitive on Windows). If it does **not** match, **immediately halt** — do not edit files or run commands in the wrong repo — and park/pause with `kind: "decision_needed"` citing the expected vs. actual folder, then apply the pause/park rules in 5.5.
- Run `git status --short` before editing files for a task.
- If uncommitted/untracked changes overlap the task's target `Files:` (or any file you must edit), do **not** overwrite, stash, or revert them — record `parkItem` with `kind: "dirty_tree"` and the exact overlapping paths, then apply the pause/park rules in 5.5. Leave unrelated non-overlapping dirty files untouched and stage only the task's modified files.

### 5.4 2-Retry Verify Gate & Strict Pause Gates

- Run the ticket's `Verify:` command(s) after every task; **never** mark `isDone: true` while `Verify:` fails.
- Retry the **same** `Verify:` failure at most **2 times** (reading only the failing file/stack trace). If the same error still fails after 2 retries, stop retrying and record `parkItem` with `kind: "verify_failed"` plus the concise root cause and failing command.
- **Strict Pause Gates (Never Guess):** immediately park/pause instead of guessing when hitting:
  - Unresolved upstream blockers (`WARNING: BLOCKED BY ...`) → `kind: "blocker"`.
  - Ambiguous product/UX/architecture/schema decisions, Section 3 confirmation gates (`complete_sprint`, `delete_ticket`, `delete_task`, `forceOverride`, `import_handoff`), workspace mismatch, or unauthorized dependency/native permission changes → `kind: "decision_needed"`.
  - Missing credentials/env vars or executor hard stops → `kind: "executor_error"`.
  - Overlapping uncommitted changes → `kind: "dirty_tree"`.
  - Repeated `Verify:` failure (after 2 retries on the same error) → `kind: "verify_failed"`.
  - Independent holdout verification or satisfaction check failed → `kind: "holdout_failed"`.
  - Cleanly aborted merge conflict when landing isolated ticket branch → `kind: "merge_conflict"`.
  - Rollover limit reached (`rolloverCount >= maxRollovers`) → `kind: "rollover_limit"`.

### 5.5 Park-and-Continue (Sprint Mode) vs. Immediate Pause (Ticket Mode)

- **Ticket Mode (`scope: "ticket"`):** any pause gate immediately calls `update_run_state({ projectId, runId, status: "paused", parkItem: { ticketKey, taskKey?, kind, reason } })`, performs a pre-pause `git push` of already-committed work, reports the blocker/decision needed, and stops.
- **Sprint Mode (`scope: "sprint"`):** on a ticket-scoped pause gate (`blocker`, `decision_needed`, `verify_failed`, `dirty_tree`), park **only that ticket** via `update_run_state({ projectId, runId, parkItem: { ticketKey, taskKey?, kind, reason } })` while keeping `status: "running"`, skip that parked ticket **and all of its transitive dependents**, re-check `get_run_state` for `stopRequestedAt`, and continue to the next unblocked runnable ticket. Pause the sprint run (`status: "paused"`) only when **no runnable tickets remain** (all remaining tickets are parked or blocked), or on a run-wide halt (`rollover_limit`, unrecoverable `executor_error`, `LS_UNAVAILABLE`).
- When all tickets in scope finish with no runnable, parked, or blocked tickets remaining, push and call `update_run_state({ projectId, runId, status: "completed", currentTicketKey: null })`.

### 5.6 Rollover Boundaries & 10-Rollover Cap

- Enforce `rolloverCount < maxRollovers` (default `10`). Never auto-spawn a rollover chat if `stopRequestedAt` is set (`STOP_REQUESTED`), `rolloverCount >= maxRollovers` (`ROLLOVER_LIMIT_REACHED`), or LS env vars are unavailable (`LS_UNAVAILABLE`), and never silently spawn into a mismatched workspace without explicit confirmation (`app_link_project_workspace` / `confirmWorkspaceMismatch`).
- **Clean Boundaries Only:** call `rollover_run_chat({ projectId, runId, currentTicketKey?, taskKey?, resumeContext })` only at clean **task or ticket boundaries** (after `Verify:` passes, `update_task` marks `isDone: true`, the task commit is created, and the pre-rollover `git push` succeeds) when context is getting heavy or between tickets.
- **Hard 10-Rollover Cap:** when `rolloverCount >= maxRollovers`, `rollover_run_chat` pauses the run with `kind: "rollover_limit"` and refuses to spawn — stop and ask the user to resume.
- **Shell-Spawn Rollover Fallback (`prepareOnly: true`):** in Antigravity Desktop the LS env vars (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`) are injected into `run_command` shells rather than the stdio MCP server process, so `rollover_run_chat` normally returns `LS_UNAVAILABLE` with `canPrepareForShellSpawn: true`. In that case:
  1. Call `rollover_run_chat({ projectId, runId, currentTicketKey?, taskKey?, resumeContext, prepareOnly: true })` — this still enforces every guard (`STOP_REQUESTED`, `ROLLOVER_LIMIT_REACHED`, `RUN_NOT_RUNNING`, workspace binding) and returns `{ title, prompt, model, fallbackModel, tags }` **without** incrementing `rolloverCount`.
  2. Spawn the fresh conversation locally from a `run_command` shell: `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation` (passing `projectId: $ANTIGRAVITY_PROJECT_ID` when set, and falling back to `fallbackModel` `"pro"` if the requested model string is rejected).
  3. Only **after** `CreateConversation` succeeds, call `update_run_state({ projectId, runId, incrementRollover: true, conversationId, currentTicketKey })`.
  - Never call `CreateConversation` directly when `rollover_run_chat` returns `STOP_REQUESTED` or `ROLLOVER_LIMIT_REACHED` — those guards must always win.

### 5.7 Git Discipline (Per-Task Commit; Per-Ticket, Pre-Pause & Pre-Rollover Push)

- **Commit per task:** after `Verify:` passes and `update_task` (`isDone: true` + 4-line `handoffDelta`) completes, stage only that task's modified files and commit with a `<=72`-char subject referencing the task key plus a concise bulleted body (`- ...`) via multiple `-m` flags or `-F` (never literal `\n` escapes).
- **Push cadence (never force-push):** run `git push` (a) after completing each **ticket**, (b) **before pausing/stopping** a run, and (c) **before rolling over** via `rollover_run_chat` (push only completed, verified task commits). If `git push` fails, report the exact error and pause rather than force-pushing.

### 5.8 Dual Resume Paths (UI Panel & In-Chat)

- **UI Panel Resume (`app_resume_run`):** the user clicks **Resume** in the VibeBoard side pane (optionally supplying `resumeContext`, clearing parked ticket keys via `clearParkedTicketKeys` / `clearAllParked`, or resetting `rolloverCount`). `app_resume_run` automatically clears transient `chat_ended` / `rollover_limit` parks, resets `rolloverCount` to `0` when at/above `maxRollovers` (or `resetRolloverCount: true`), clears `stopRequested`, rebuilds the hydrated prompt, and spawns a fresh Antigravity chat.
- **In-Chat Resume (Direct User Reply):** the user resolves the blocker/decision or instructs continuation directly in chat. The agent applies the user's answer, calls `update_run_state({ projectId, runId, status: "running", stopRequested: false, clearParkedTicketKey: "<ticketKey>" })` (plus `rolloverCount: 0` if resuming from a `rollover_limit` pause with user approval), re-checks `get_run_state`, and continues execution (or rolls over via `rollover_run_chat` if a fresh chat is needed).
