---
name: handoff
description: Split the current session into right-sized, token-lean sprint tickets and handoff briefs for Markdown paste or Kanban MCP push.
---
# Handoff & Token-Lean Sprint Splitter

Convert the current session's decisions and scope into right-sized, token-lean sprint tickets for fresh coding sessions and Kanban/MCP execution.

## Splitting Rules (Shared Read-Set & Context Budget)

Evaluate task shape before splitting—never over-split tightly coupled edits into tiny chats (each fresh chat pays a fixed cold-start + file-read tax):
- **Group by shared read set:** Keep edits that inspect the same 2–4 files in one ticket.
- **Split boundary:** Split when work crosses into a disjoint file set/layer, triggers a heavy build/test loop, or would exceed ~10–12 turns / ~100k context.
- **Sizing guide:** `1 ticket` (1–4 coupled files, one layer) | `2 tickets` (2 distinct surfaces or impl + verify) | `3–4+ tickets` (multi-layer: schema, worker/API, UI, deploy). State `N tickets` + 1-line rationale.

## Output Mode

- **MCP-Push Mode (when a Kanban MCP tool such as `import_handoff` is connected):** Never auto-push handoffs without explicit user approval. Follow this interactive approval gate:
  1. **Fetch Projects & Sprints:** Call `list_projects` and `get_board` to inspect available projects/boards and sprints.
  2. **Compact Preview & Approval Gate:** Present a compact preview table (`Key | Title | Blocked By | Files`) in chat—do not echo the full Markdown body. **New handoffs automatically target a new sprint by default**—treat `"default sprint"` (or no sprint specified) as creating a **new auto-named sprint** (`SPRINT N+1`), never reusing an existing active sprint unless the user explicitly asks to append to a specific existing sprint. Ask the user to confirm the target **Project**, **explicitly ask if they want to provide a custom sprint name (`sprintName`)** for the new sprint, and ask them to explicitly **Approve Push**. If an existing active sprint already has all its tickets `done`, note it in the preview and offer to run `complete_sprint` (with confirmation).
  3. **Push on Approval:** Once approved, call `import_handoff` with `projectId`, **omit `sprintId`** (passing `sprintName` only if the user provided a custom name; pass an existing `sprintId` only when the user explicitly asked to append to that specific existing sprint), `markdown`, `upsert: true`, and `harness: "antigravity"`. Reply with a compact summary table of the created/updated keys and sprint name.
- **Markdown Fallback Mode (when no Kanban MCP is connected):** Output Part 1 followed by Part 2 in a single fenced Markdown code block. Never append a workflow tutorial or continuity footer unless asked.

## Part 1: Sprint Overview & Invariant Header

Store once at the sprint/parent level—never duplicate inside tickets:
- **Split Rationale:** `N tickets` — 1-line justification based on shared read sets / layer boundaries.
- **Invariant Header (3–6 lines max):**
  - **Project & Stack:** Repo/app, platforms, packages/runtime.
  - **Constraints:** Non-negotiable guardrails (secrets, scratch isolation, compatibility).
  - **Locked Decisions:** Settled cross-ticket architecture only.

## Part 2: Lean Ticket Template (`Ticket 1` .. `Ticket N`)

Output all tickets in one fenced `markdown` block using exact field labels:

```markdown
Ticket [X]: [Action Title]
Type: [Feature | Bug | Refactor | UI/UX | Ops]
Priority: [Critical | High | Medium | Low]
Blocked By: [None | Ticket Y | KEY-ID]
Files: [path/file.ts:start-end (Symbol), path/file2.ts (Symbol)]
Precheck: [path#Symbol exists on disk; else stop and report]
Contracts: [Optional; 1–3 lines of cross-ticket signatures/payloads; omit if None]
Scenarios: [Optional; 1–3 observable end-to-end behaviors; omit if N/A]
Twins: [Optional; local fake/emulator prerequisite for external APIs; omit if N/A]
Holdout: [Optional; hidden acceptance scenarios stored in vault Scenarios/<KEY>.md, withheld from coding executors; omit if N/A]
Holdout Verify: [Optional; independent E2E/integration verify command; omit if N/A]
Tasks:
- [ ] [Concrete implementation unit 1]
- [ ] [Concrete implementation unit 2]
- [ ] [Edge case / state sync unit]
Verify: [<narrow single-target test/typecheck cmd>; defer full suite/build to final ticket]
Guard: [1-line regression invariant]
```

### Strict Formatting Rules
1. **Exact Labels:** Use `Ticket X:`, `Type:`, `Priority:`, `Blocked By:`, `Files:`, `Precheck:`, `Contracts:` (optional), `Tasks:`, `Verify:`, and `Guard:` verbatim.
2. **Symbol/Line Anchors:** Annotate `Files:` with line ranges (`file.ts:40-95`) or symbol names (`file.ts (Class.method)`) whenever known so fresh sessions jump straight to ranged `read_file` on turn 1.
3. **Scoped `Tasks:` & `Verify:`:** 2–5 actionable `- [ ]` items per ticket. Never duplicate verification inside `Tasks:`; keep `Verify:` narrow (single test file / `--no-pub`), reserving full test suites or deploy builds for the final ticket.
4. **No Boilerplate or Code Dumps:** Never paste boilerplate code blocks or repeat per-ticket stop-boundary prose.
5. **Optional Workspace Routing Tags (`import_handoff`):** If your workspace or VibeBoard project defines custom routing tags (for example, `[UI]` vs. `[CODE]`), prefix ticket titles and `- [ ]` tasks consistently with those tags and document the routing rule once in `Contracts:` before pushing via `import_handoff`.

## Execution & Handoff Delta Protocol

- **1 Ticket = 1 Fresh Session:** Stop once `Verify:` passes; do not start `Ticket X+1` in the same chat.
- **4-Line `Handoff Delta` Write-Back:** On completion, write via a single batched MCP call (e.g., `update_task`) or emit as the closing summary:
  ```text
  Changed: <comma-separated file paths>
  Contracts: <new/changed symbols or payloads | None>
  Deviations: <1-line diff from plan | None>
  Verified: <cmd> PASS
  ```
- **Next-Session Pull:** Load only `Sprint Invariants` + target ticket + `Handoff Delta` from `Blocked By` tickets—never unrelated cards or full comment histories.

## Safety
- Redact secrets, API keys, tokens, and private URLs before output.
- Never include filler prose or open-ended "improve the rest of the codebase" instructions.
