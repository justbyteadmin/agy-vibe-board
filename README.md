<p align="center">
  <img src="apps/agy-plugin/assets/logo.svg" alt="VibeBoard Studio" width="88" />
</p>

<h1 align="center">VibeBoard Studio</h1>

<p align="center">
  A <strong>100% local</strong> Obsidian-vault Kanban board, dependency blocker graph, and autonomous multi-agent delivery studio for <strong>Google Antigravity</strong>.<br />
  No cloud worker, no database, no API keys — just plain Markdown notes in your Obsidian vault and a local MCP side pane.
</p>

![VibeBoard Studio Board Overview](docs/images/board-overview.png)

---

## What It Is & Why It Exists

Long AI coding chats degrade. After a dozen turns, context fills up, early constraints get forgotten, and the agent starts duplicating work or drifting off spec.

**VibeBoard Studio** solves that by moving your project's memory out of chat history and into a structured **Obsidian vault** on your disk:

- Every ticket is a readable Markdown note with YAML frontmatter, tasks, notes, and a blocker graph.
- Every task finishes with a compact **4-line Handoff Delta** (`Changed`, `Contracts`, `Verified`, `Next/Caveats`).
- Every new chat pulls **only** the Sprint Invariants, the target ticket, and the Handoff Deltas from its upstream blockers — keeping context small, sharp, and repeatable.

---

## What It Does

### Local Obsidian Kanban & Blocker Graph
- Stores projects, sprints, tickets, tasks, and optional holdout scenarios as plain `.md` files with generated **Obsidian Bases** (`.base`) views.
- Enforces blocker dependencies and detects cycles automatically before saving.
- Writes directly to notes with retry backoff for Google Drive sync locks (`EBUSY` / `EPERM` / `EACCES`) and detects Google Drive conflict copies (e.g. `TP-2 (1).md`) without ever overwriting them.

### Ticket Hydration & Task Controls
Click any ticket to inspect its task checklist, blocker badges, `Run Ticket`, `Pull into Current Chat`, `Attach to Chat`, and `Holdouts` controls — plus 4-line Handoff Deltas stored directly on the ticket note.

![VibeBoard Studio Ticket Detail](docs/images/ticket-detail.png)

### Autonomous Ticket & Sprint Runner
Run a single ticket or an entire sprint sequentially across fresh Antigravity chats with safety guardrails built in:
- **Workspace Repo Preflight:** refuses to run if your open workspace does not match the project's linked repo path.
- **Dirty-Tree Check:** pauses instead of overwriting overlapping uncommitted edits.
- **2-Retry Verify Gate:** retries the same test failure at most twice before parking the ticket.
- **Bounded Rollovers:** rolls over cleanly to fresh chats up to the configured cap (`maxRollovers`, default `10`) with a live Stop / Pause kill switch.
- **Park-and-Continue (Sprint Mode):** parks a blocked/failing ticket (and skips its dependents) while continuing to the next runnable ticket.

![VibeBoard Studio Autonomous Runner](docs/images/autonomous-runner.png)

### Software Factory Gates
- **Strict Verify Receipts:** optionally require recorded `run_verify` receipts before tasks can be marked done.
- **Independent Holdout Scenarios:** store hidden acceptance checks under `Scenarios/<KEY>.md` so the orchestrator verifies outcomes independently of coding steps.
- **Git Branch / Worktree Isolation:** opt into per-ticket branch or worktree isolation with `prepare_ticket_branch` and `merge_ticket_branch`.
- **Sprint Scorecards:** track completion, verify receipts, and holdout pass rates per sprint.

### Zero-Cloud Local Settings
Everything runs locally against a folder on your disk — no server to deploy, no remote URL, and no API key.

![VibeBoard Studio Vault Settings](docs/images/vault-settings.png)

---

## How It Works

```mermaid
flowchart LR
    Idea["Feature Idea"] --> Grill["/grill-me<br/>Resolve edge cases"]
    Grill --> Handoff["/handoff<br/>Split into lean tickets"]
    Handoff --> Vault["Obsidian Vault<br/>(Markdown + .base)"]
    Vault --> Run["Pull to Chat or<br/>Run Ticket / Sprint"]
    Run --> Verify["Verify + Holdout<br/>& Git Isolation"]
    Verify --> Delta["4-Line Handoff Delta<br/>Unblocks next ticket"]
    Delta --> Vault
```

### Obsidian Vault Layout

```text
<your-vault>/
├── Board Overview.base            # Vault-wide Obsidian Bases overview
└── <project-slug>/
    ├── _project.md                # Project metadata (id, slug, keyPrefix, repoPath, factoryPolicy)
    ├── Board.base                 # Project board views (Obsidian Bases)
    ├── Sprints/<sprintId>.md      # Sprint metadata & goals
    ├── Tickets/TP-1.md            # Ticket frontmatter, Tasks, Notes, and custom sections
    ├── Scenarios/TP-1.md          # Optional hidden holdout acceptance scenarios
    └── Attachments/               # Media attachments (< 10 MiB each)
```

---

## Requirements & Companion Skills

### Prerequisites
- **Windows 10 / 11** *(primary tested platform; macOS and Linux are experimental)*
- **Node.js 20+** and **npm**
- **Git**
- **Google Antigravity** (Desktop or IDE)
- **Obsidian** *(optional, recommended for browsing `.md` notes and `.base` board views)*

### Bundled Companion Skills (`skills/`)

VibeBoard Studio works best with two companion Antigravity skills that are bundled right in this repository:

| Skill | Slash Command | What It Does |
| :--- | :--- | :--- |
| [`skills/grill-me`](skills/grill-me/SKILL.md) | `/grill-me` | Read-only design reviewer that interviews you in short 3–5 question rounds with bold recommended defaults, then outputs a compact **Decision Summary**. |
| [`skills/handoff`](skills/handoff/SKILL.md) | `/handoff` | Splits settled decisions into right-sized, token-lean sprint tickets and pushes them to VibeBoard via `import_handoff` after your approval (or outputs Markdown if no MCP server is connected). |

Install both skills into `~/.gemini/config/skills/` in one command:

```bash
npm run skills:install
```

*(Override the destination with `ANTIGRAVITY_SKILLS_DIR` if your skills folder lives elsewhere.)*

---

## Quick Start

1. **Clone the repository**
   ```bash
   git clone https://github.com/justbyteadmin/agy-vibe-board.git
   cd agy-vibe-board
   ```

2. **Install dependencies and build**
   ```bash
   npm install
   npm run build
   ```

3. **Install the VibeBoard plugin and companion skills**
   ```bash
   npm run plugin:install
   npm run skills:install
   ```
   - Plugin installs to `~/.gemini/config/plugins/vibeboard` *(override with `VIBEBOARD_PLUGIN_INSTALL_DIR`)*
   - Skills install to `~/.gemini/config/skills/` *(override with `ANTIGRAVITY_SKILLS_DIR`)*

4. **Point VibeBoard at your Obsidian vault folder**
   - Open the VibeBoard side pane in Antigravity (`open_vibeboard` with `{}`) and enter the absolute path to an empty or existing Obsidian folder (for example, `C:\Users\you\Obsidian\VibeBoard`).
   - **Or** set the environment variable shown in [`.env.example`](.env.example):
     ```powershell
     $env:VIBEBOARD_VAULT_PATH = "C:\Users\you\Obsidian\VibeBoard"
     ```
   - See [`config.example.json`](config.example.json) for the shape of `~/.vibeboard-agy-plugin/config.json`.

5. **Reload Antigravity** (if newly installed) and open the VibeBoard pane.

---

## How to Use It (End-to-End Walkthrough)

1. **Plan with `/grill-me`**
   ```text
   /grill-me I want to add billing plan upgrades with Stripe webhooks to TaskPulse.
   ```
   Answer the focused rounds until `/grill-me` emits a compact **Decision Summary** (`Locked Decisions`, `Edge Cases`, `Open Risks`).

2. **Split & Push with `/handoff`**
   ```text
   /handoff
   ```
   `/handoff` groups tickets by shared read set, checks your VibeBoard projects, shows a compact preview table, asks for confirmation (and an optional custom sprint name), and pushes the sprint via `import_handoff`.

3. **Execute One Ticket at a Time — or Run the Sprint**
   - **Manual flow:** Click **Pull to Chat** or **Start Fresh Chat** on an unblocked ticket. The agent auto-claims the ticket, runs `Verify:`, records a 4-line `handoffDelta`, marks the task done, and commits.
   - **Autonomous flow:** Link your project's repo folder in the workspace bar, then click **Run Ticket** or **Run Sprint**. Monitor progress, rollover count, and Pause/Stop controls right at the top of the board.

4. **Inspect in Obsidian**
   Open your vault folder in Obsidian to browse `Board Overview.base`, `<project>/Board.base`, and individual Markdown tickets. Manual prose inside `## Notes` and any custom sections is always preserved verbatim across VibeBoard updates.

---

## MCP Tool Reference

<details>
<summary><strong>Board, Vault & Planning Tools</strong></summary>

| Tool | Purpose |
| :--- | :--- |
| `open_vibeboard` | Open the VibeBoard side pane UI |
| `list_projects` | List all projects in the configured Obsidian vault |
| `get_board` | Fetch sprints, tickets, tasks, blocker status, active run, and vault health |
| `list_tasks` | Filter tickets/tasks by status, sprint, or unblocked readiness |
| `get_ticket_spec` | Return hydrated ticket/task spec, invariants, and upstream Handoff Deltas |
| `update_task` | Claim, change status, toggle `isDone`, and post a 4-line `handoffDelta` |
| `add_task` | Append a task to an existing ticket |
| `delete_ticket` / `delete_task` | Remove a ticket or task (confirmation-gated) |
| `flag_blocker` / `unflag_blocker` | Add or remove dependency edges with cycle protection |
| `import_handoff` | Parse and upsert `/handoff` Markdown into a sprint |
| `complete_sprint` | Close the active sprint (confirmation-gated) |
| `rename_sprint` / `rename_project` | Rename an existing sprint or project |

</details>

<details>
<summary><strong>Software Factory Gate Tools</strong></summary>

| Tool | Purpose |
| :--- | :--- |
| `get_holdout_spec` / `set_holdout_spec` | Read or store hidden acceptance scenarios in `Scenarios/<KEY>.md` |
| `record_holdout_result` | Record independent holdout verification outcome |
| `run_verify` | Execute and record verification command receipts |
| `get_sprint_scorecard` | Compute sprint delivery and verification scorecard |
| `prepare_ticket_branch` / `merge_ticket_branch` | Manage per-ticket branch/worktree isolation |

</details>

<details>
<summary><strong>Autonomous Runner Tools</strong></summary>

| Tool | Purpose |
| :--- | :--- |
| `get_run_state` | Read active run state and reconcile crashed conversations |
| `update_run_state` | Transition run status, rollover counter, stop request, or parked items |
| `rollover_run_chat` | Validate guards and roll over to a fresh chat (supports `prepareOnly: true`) |

</details>

---

## Development & Verification

```bash
npm run build         # Build @vibeboard/shared, @vibeboard/vault-store, @vibeboard/agy-plugin
npm run typecheck     # Type-check server and React 19 UI
npm test              # Run Vitest suite across all workspaces
npm run audit:public  # Scan tracked files for secrets, tokens, or local paths
```

## Two-Layer Local Privacy

Keep public templates separate from your real machine state:
- **Tracked in Git:** source code, bundled companion skills, `.env.example`, and `config.example.json`.
- **Ignored locally (`.gitignore`):** `.env`, `.env.*`, `config.json`, `*.local.json`, `*.local.md`, `.vibeboard-agy-plugin/`, logs, `dist/`, and `node_modules/`.

## Platform Notes, Disclaimer & License

- Built and tested primarily on **Windows 10/11**. macOS and Linux paths should work with Node.js 20+, though some shell examples target PowerShell.
- Shared **as-is** with no warranty or formal support SLA.
- Licensed under the [**MIT License**](LICENSE) — Copyright (c) 2026 `justbyteadmin`.
