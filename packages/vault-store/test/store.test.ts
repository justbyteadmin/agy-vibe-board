import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActiveRun } from '@vibeboard/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ACTIVE_RUN_FILENAME, ObsidianVaultStore, VaultStoreError } from '../src/store.js';

const HANDOFF = [
  '# Local vault sprint',
  '',
  '## Ticket 1: First ticket',
  'Priority: high',
  'Files: packages/vault-store/src/store.ts',
  'Precheck: npm install',
  'Verify: npm test',
  'Guard: no tmp files in vault',
  '',
  'Tasks:',
  '- [ ] Task A',
  '- [ ] Task B',
  '',
  '---',
  '',
  '## Ticket 2: Second ticket',
  'Blocked by: Ticket 1',
  '',
  'Tasks:',
  '- [ ] Task C',
  '',
].join('\n');

export interface Harness {
  root: string;
  vaultPath: string;
  stateDir: string;
  store: ObsidianVaultStore;
  projectId: string;
  slug: string;
}

const cleanup: string[] = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

export async function newStore(): Promise<{ root: string; vaultPath: string; stateDir: string; store: ObsidianVaultStore }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-store-test-'));
  cleanup.push(root);
  const vaultPath = path.join(root, 'vault');
  const stateDir = path.join(root, 'state');
  let tick = 0;
  const store = new ObsidianVaultStore({
    vaultPath,
    stateDir,
    now: () => new Date(Date.UTC(2025, 0, 1, 0, 0, tick++)).toISOString(),
  });
  await store.ensureInitialized();
  return { root, vaultPath, stateDir, store };
}

export async function seed(): Promise<Harness> {
  const base = await newStore();
  const project = await base.store.createProject({
    name: 'Demo Project',
    keyPrefix: 'VB',
    description: 'Vault-backed demo board',
  });
  const imported = await base.store.importHandoff({
    projectId: project.id,
    markdown: HANDOFF,
  });
  expect(imported.results).toHaveLength(2);
  return { ...base, projectId: project.id, slug: project.slug };
}

export function parseJsonResult(result: { content: Array<{ text: string }> }): unknown {
  return JSON.parse(result.content[0]!.text);
}

export function ticketFile(h: Harness, ticketKey: string): string {
  return path.join(h.vaultPath, h.slug, 'Tickets', ticketKey + '.md');
}

export function projectFile(h: Harness): string {
  return path.join(h.vaultPath, h.slug, '_project.md');
}

export function activeRunFile(h: Harness): string {
  return path.join(h.vaultPath, h.slug, ACTIVE_RUN_FILENAME);
}

/** Every file below `dir`, recursively. Used to prove no temp/backup files leak. */
async function listFilesRecursive(dir: string): Promise<string[]> {
  const files: string[] = [];
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFilesRecursive(full)));
    else files.push(full);
  }
  return files;
}

function tempOrBackupFiles(files: string[]): string[] {
  return files.filter((f) => /\.(tmp|bak)$/i.test(f));
}

export function makeActiveRun(h: Harness, overrides: Partial<ActiveRun> = {}): ActiveRun {
  return {
    runId: 'run_vb30_test',
    projectId: h.projectId,
    scope: 'ticket',
    ticketKey: 'VB-1',
    status: 'running',
    rolloverCount: 0,
    maxRollovers: 10,
    pausedItems: [],
    startedAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('vault store bootstrap', () => {
  it('creates the vault overview base on ensureInitialized', async () => {
    const { store, vaultPath } = await newStore();
    await expect(fs.access(path.join(vaultPath, 'Board Overview.base'))).resolves.toBeUndefined();
    const health = await store.health();
    expect(health.ok).toBe(true);
    expect(health.exists).toBe(true);
    expect(health.conflictCount).toBe(0);
  });

  it('creates project folders, _project.md and Board.base', async () => {
    const h = await seed();
    const dir = path.join(h.vaultPath, h.slug);
    await expect(fs.access(path.join(dir, '_project.md'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(dir, 'Board.base'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(dir, 'Tickets'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(dir, 'Sprints'))).resolves.toBeUndefined();

    const base = await fs.readFile(path.join(dir, 'Board.base'), 'utf8');
    expect(base).toContain('vibeboard/ticket');
    expect(base).toContain('ticket_key');
  });

  it('does not overwrite existing projects on repeated ensureInitialized', async () => {
    const h = await seed();
    const before = await fs.readFile(projectFile(h), 'utf8');
    const second = await h.store.ensureInitialized();
    expect(second.projectCount).toBe(1);
    expect(second.overviewBaseWritten).toBe(false);
    expect(await fs.readFile(projectFile(h), 'utf8')).toBe(before);
  });
});

describe('import_handoff', () => {
  it('creates key-only ticket filenames and wikilink blockers', async () => {
    const h = await seed();

    await expect(fs.access(ticketFile(h, 'VB-1'))).resolves.toBeUndefined();
    await expect(fs.access(ticketFile(h, 'VB-2'))).resolves.toBeUndefined();

    const vb2 = await fs.readFile(ticketFile(h, 'VB-2'), 'utf8');
    expect(vb2).toContain('  - "[[VB-1]]"');

    const vb1 = await fs.readFile(ticketFile(h, 'VB-1'), 'utf8');
    expect(vb1).toContain('ticket_key: VB-1');
    expect(vb1).toContain('vibeboard/ticket');
    expect(vb1).toContain('vibeboard/VB');
    expect(vb1).toContain('## Precheck');
    expect(vb1).toContain('npm install');
    expect(vb1).toContain('- [ ] **VB-1.T1**: Task A');

    const parsed = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in parsed)) throw new Error('expected snapshot');
    expect(parsed.tickets.map((t) => t.ticketKey)).toEqual(['VB-1', 'VB-2']);
    const second = parsed.tickets.find((t) => t.ticketKey === 'VB-2')!;
    expect(second.blockedBy).toEqual(['VB-1']);
    expect(second.isBlocked).toBe(true);
    expect(parsed.sprints).toHaveLength(1);
    expect(parsed.sprints[0]!.name).toBe('SPRINT 1');
    expect(parsed.sprints[0]!.goal).toBe('Local vault sprint');
  });

  it('upserts existing tickets by title within the sprint without duplicating tasks', async () => {
    const h = await seed();
    const before = parseJsonResult(
      await h.store.executeMcpTool('list_tasks', { projectId: h.projectId }),
    ) as { tasks: unknown[] };
    expect(before.tasks).toHaveLength(3);

    const result = await h.store.executeMcpTool('import_handoff', {
      projectId: h.projectId,
      markdown: HANDOFF,
    });
    expect(result.isError).toBeFalsy();
    const payload = parseJsonResult(result) as {
      count: number;
      source: string;
      tickets: Array<{ action: string; ticketKey: string; taskCount: number }>;
    };
    expect(payload.source).toBe('mcp_push');
    expect(payload.count).toBe(2);
    expect(payload.tickets.every((t) => t.action === 'upserted')).toBe(true);
    expect(payload.tickets.map((t) => t.ticketKey)).toEqual(['VB-1', 'VB-2']);

    const after = parseJsonResult(
      await h.store.executeMcpTool('list_tasks', { projectId: h.projectId }),
    ) as { tasks: unknown[] };
    expect(after.tasks).toHaveLength(3);
  });

  it('self-heals ticket numbering when the project counter rolls back', async () => {
    const h = await seed();

    const raw = await fs.readFile(projectFile(h), 'utf8');
    expect(raw).toContain('next_ticket_number: 3');
    await fs.writeFile(projectFile(h), raw.replace('next_ticket_number: 3', 'next_ticket_number: 1'), 'utf8');

    const imported = await h.store.importHandoff({
      projectId: h.projectId,
      markdown: '## Ticket 3: Third ticket\n\nTasks:\n- [ ] Task D\n',
    });
    expect(imported.results).toHaveLength(1);
    expect(imported.results[0]!.action).toBe('created');
    expect(imported.results[0]!.ticket.ticketKey).toBe('VB-3');

    const board = await h.store.getBoard({ projectId: h.projectId });
    if ('tickets' in board) {
      expect(board.tickets.map((t) => t.ticketKey).sort()).toEqual(['VB-1', 'VB-2', 'VB-3']);
    }

    const counter = await fs.readFile(projectFile(h), 'utf8');
    expect(counter).toContain('next_ticket_number: 4');
  });
});

describe('get_board', () => {
  it('returns the snapshot, logs and conflicts', async () => {
    const h = await seed();
    const board = await h.store.getBoard({ projectId: h.slug, includeLogs: true });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.project.name).toBe('Demo Project');
    expect(board.tickets).toHaveLength(2);
    expect(board.logs.length).toBeGreaterThanOrEqual(2);
    expect(board.conflicts).toEqual([]);
  });

  it('short-circuits to { unchanged: true } when ifVersion matches', async () => {
    const h = await seed();
    const first = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in first)) throw new Error('expected snapshot');

    const second = await h.store.executeMcpTool('get_board', {
      projectId: h.projectId,
      ifVersion: first.version,
    });
    expect(second.isError).toBeFalsy();
    expect(parseJsonResult(second)).toEqual({ unchanged: true, version: first.version });

    await h.store.addTask({ ticketKey: 'VB-1', title: 'Task Z' });
    const third = await h.store.getBoard({ projectId: h.projectId, ifVersion: first.version });
    expect('tickets' in third).toBe(true);
  });

  it('reports Google Drive conflict copies but ignores them when indexing', async () => {
    const h = await seed();
    const duplicate = path.join(h.vaultPath, h.slug, 'Tickets', 'VB-1 (1).md');
    await fs.writeFile(duplicate, await fs.readFile(ticketFile(h, 'VB-1'), 'utf8'), 'utf8');

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.tickets).toHaveLength(2);
    expect(board.conflicts).toEqual([h.slug + '/Tickets/VB-1 (1).md']);
  });
});

describe('sprint-ranked + natural ticket ordering', () => {
  it('lists active sprint tickets first, then completed sprint tickets, naturally ordered by ticket key', async () => {
    const h = await seed();

    const bulkMarkdown = Array.from({ length: 8 }, (_, index) => {
      const n = index + 3;
      return ['## Ticket ' + n + ': Bulk ticket ' + n, '', 'Tasks:', '- [ ] Bulk task ' + n, '', '---', ''].join('\n');
    }).join('\n');
    const bulk = await h.store.importHandoff({ projectId: h.projectId, markdown: bulkMarkdown });
    expect(bulk.results.map((r) => r.ticket.ticketKey)).toEqual([
      'VB-3',
      'VB-4',
      'VB-5',
      'VB-6',
      'VB-7',
      'VB-8',
      'VB-9',
      'VB-10',
    ]);

    const beforeComplete = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in beforeComplete)) throw new Error('expected snapshot');
    const sprintOne = beforeComplete.sprints[0]!;
    expect(sprintOne.name).toBe('SPRINT 1');
    await h.store.completeSprint({ projectId: h.projectId, sprintId: sprintOne.id });

    const activeMarkdown = [
      '## Ticket 11: Active ticket 11',
      '',
      'Tasks:',
      '- [ ] Active task 11',
      '',
      '---',
      '',
      '## Ticket 12: Active ticket 12',
      '',
      'Tasks:',
      '- [ ] Active task 12',
      '',
    ].join('\n');
    const active = await h.store.importHandoff({ projectId: h.projectId, markdown: activeMarkdown });
    expect(active.results.map((r) => r.ticket.ticketKey)).toEqual(['VB-11', 'VB-12']);

    // Deliberately overlap `position` values across both sprints (and invert them
    // inside each sprint) so a global position sort would scramble the board.
    const positions: Record<string, number> = {
      'VB-11': 1,
      'VB-12': 0,
      'VB-1': 1,
      'VB-2': 0,
      'VB-3': 1,
      'VB-4': 0,
      'VB-5': 1,
      'VB-6': 0,
      'VB-7': 1,
      'VB-8': 0,
      'VB-9': 1,
      'VB-10': 0,
    };
    for (const [ticketKey, position] of Object.entries(positions)) {
      const file = ticketFile(h, ticketKey);
      const raw = await fs.readFile(file, 'utf8');
      const updated = raw.replace(/^position: \d+$/m, 'position: ' + position);
      expect(updated).not.toBe(raw);
      await fs.writeFile(file, updated, 'utf8');
    }

    const expectedKeys = [
      'VB-11',
      'VB-12',
      'VB-1',
      'VB-2',
      'VB-3',
      'VB-4',
      'VB-5',
      'VB-6',
      'VB-7',
      'VB-8',
      'VB-9',
      'VB-10',
    ];

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.tickets.map((t) => t.ticketKey)).toEqual(expectedKeys);

    const activeSprint = board.sprints.find((s) => s.status === 'active')!;
    const completedSprint = board.sprints.find((s) => s.status === 'completed')!;
    expect(activeSprint.name).toBe('SPRINT 2');
    expect(board.tickets.slice(0, 2).every((t) => t.sprintId === activeSprint.id)).toBe(true);
    expect(board.tickets.slice(2).every((t) => t.sprintId === completedSprint.id)).toBe(true);

    const listing = await h.store.listTasks({ projectId: h.projectId });
    const listedKeys: string[] = [];
    for (const task of listing.tasks) {
      if (listedKeys[listedKeys.length - 1] !== task.ticketKey) listedKeys.push(task.ticketKey);
    }
    expect(listedKeys).toEqual(expectedKeys);
  });
});

describe('link_project_workspace', () => {
  it('persists antigravity_project_id and repo_path, bumps boardVersion and surfaces in board/listing', async () => {
    const h = await seed();
    const before = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in before)) throw new Error('expected snapshot');

    const res = await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      antigravityProjectId: '  ag-project-1  ',
      repoPath: '  d:/GitHub/vibe-board-studio  ',
    });
    expect(res.project.antigravityProjectId).toBe('ag-project-1');
    expect(res.project.repoPath).toBe('d:/GitHub/vibe-board-studio');

    const raw = await fs.readFile(projectFile(h), 'utf8');
    expect(raw).toContain('antigravity_project_id: ag-project-1');
    expect(raw).toContain('repo_path: "d:/GitHub/vibe-board-studio"');
    expect(raw).toContain('board_version: ' + (before.version + 1));

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.version).toBe(before.version + 1);
    expect(board.project.antigravityProjectId).toBe('ag-project-1');
    expect(board.project.repoPath).toBe('d:/GitHub/vibe-board-studio');

    const listed = parseJsonResult(await h.store.executeMcpTool('list_projects', {})) as {
      projects: Array<{ id: string; repoPath?: string; antigravityProjectId?: string }>;
    };
    const summary = listed.projects.find((p) => p.id === h.projectId)!;
    expect(summary.antigravityProjectId).toBe('ag-project-1');
    expect(summary.repoPath).toBe('d:/GitHub/vibe-board-studio');
  });

  it('preserves an existing repoPath when repoPath is omitted', async () => {
    const h = await seed();
    await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      antigravityProjectId: 'ag-project-1',
      repoPath: 'd:/GitHub/vibe-board-studio',
    });

    const res = await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      antigravityProjectId: 'ag-project-2',
    });
    expect(res.project.antigravityProjectId).toBe('ag-project-2');
    expect(res.project.repoPath).toBe('d:/GitHub/vibe-board-studio');

    const raw = await fs.readFile(projectFile(h), 'utf8');
    expect(raw).toContain('antigravity_project_id: ag-project-2');
    expect(raw).toContain('repo_path: "d:/GitHub/vibe-board-studio"');
  });

  it('links with repoPath only, persists repo_path, bumps boardVersion and preserves antigravityProjectId', async () => {
    const h = await seed();
    await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      antigravityProjectId: 'ag-project-1',
    });
    const before = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in before)) throw new Error('expected snapshot');

    const res = await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      repoPath: 'D:\\GitHub\\example-app',
    });
    expect(res.project.repoPath).toBe('D:\\GitHub\\example-app');
    expect(res.project.antigravityProjectId).toBe('ag-project-1');

    const raw = await fs.readFile(projectFile(h), 'utf8');
    expect(raw).toContain('repo_path: "D:\\\\GitHub\\\\example-app"');
    expect(raw).toContain('antigravity_project_id: ag-project-1');
    expect(raw).toContain('board_version: ' + (before.version + 1));

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.version).toBe(before.version + 1);
    expect(board.project.repoPath).toBe('D:\\GitHub\\example-app');
    expect(board.project.antigravityProjectId).toBe('ag-project-1');
  });

  it('validates arguments and unknown projects', async () => {
    const h = await seed();

    await expect(
      h.store.linkProjectWorkspace({ projectId: h.projectId, antigravityProjectId: '   ' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      h.store.linkProjectWorkspace({ projectId: h.projectId }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      h.store.linkProjectWorkspace({
        projectId: h.projectId,
        antigravityProjectId: 'ag-project-1',
        repoPath: '   ',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      h.store.linkProjectWorkspace({ projectId: 'proj_missing', antigravityProjectId: 'ag-project-1' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const before = await fs.readFile(projectFile(h), 'utf8');
    expect(before).not.toContain('antigravity_project_id: ag-project-1');
  });

  it('is reachable through executeMcpTool with schema validation', async () => {
    const h = await seed();

    const ok = await h.store.executeMcpTool('link_project_workspace', {
      projectId: h.projectId,
      antigravityProjectId: 'ag-project-1',
    });
    expect(ok.isError).toBeFalsy();
    const payload = parseJsonResult(ok) as { project: { antigravityProjectId?: string } };
    expect(payload.project.antigravityProjectId).toBe('ag-project-1');

    const invalid = await h.store.executeMcpTool('link_project_workspace', {
      projectId: h.projectId,
      antigravityProjectId: '  ',
    });
    expect(invalid.isError).toBe(true);
    expect((parseJsonResult(invalid) as { code: string }).code).toBe('VALIDATION_ERROR');

    const unknown = await h.store.executeMcpTool('link_project_workspace', {
      projectId: 'proj_missing',
      antigravityProjectId: 'ag-project-1',
    });
    expect(unknown.isError).toBe(true);
    expect((parseJsonResult(unknown) as { code: string }).code).toBe('NOT_FOUND');
  });
});

describe('update_task', () => {
  it('rejects blocked transitions with UPSTREAM_BLOCKED unless forceOverride is set', async () => {
    const h = await seed();

    const blocked = await h.store.executeMcpTool('update_task', {
      ticketKey: 'VB-2',
      status: 'in_progress',
    });
    expect(blocked.isError).toBe(true);
    const payload = parseJsonResult(blocked) as { code: string; unresolvedBlockers: string[] };
    expect(payload.code).toBe('UPSTREAM_BLOCKED');
    expect(payload.unresolvedBlockers).toEqual(['VB-1']);

    await expect(h.store.updateTask({ ticketKey: 'VB-2', status: 'in_progress' })).rejects.toBeInstanceOf(
      VaultStoreError,
    );

    const forced = await h.store.executeMcpTool('update_task', {
      ticketKey: 'VB-2',
      status: 'in_progress',
      forceOverride: true,
    });
    expect(forced.isError).toBeFalsy();
    const ok = parseJsonResult(forced) as { status: string };
    expect(ok.status).toBe('in_progress');
  });

  it('claims, completes tasks and appends logs', async () => {
    const h = await seed();

    const claim = await h.store.updateTask({ ticketKey: 'VB-1', claim: true }, 'agent:antigravity');
    expect(claim.claimedBy).toBe('agent:antigravity');
    expect(claim.logCount).toBeGreaterThanOrEqual(1);

    const done = await h.store.updateTask(
      { ticketKey: 'VB-1', taskKey: 'VB-1.T1', isDone: true, handoffDelta: 'Delta from antigravity' },
      'agent:antigravity',
    );
    expect(done.taskKey).toBe('VB-1.T1');
    expect(done.isDone).toBe(true);

    const note = await fs.readFile(ticketFile(h, 'VB-1'), 'utf8');
    expect(note).toContain('- [x] **VB-1.T1**: Task A');
    expect(note).toContain('  > Handoff Delta:');
    expect(note).toContain('Delta from antigravity');
    expect(note).toContain('<!-- vb:log');
  });

  it('unblocks downstream tickets when the blocker reaches done', async () => {
    const h = await seed();
    const res = await h.store.updateTask({ ticketKey: 'VB-1', status: 'done' }, 'agent:antigravity');
    expect(res.unblockedTickets).toContain('VB-2');
  });

  it('reports reblocked tickets when a done blocker is reopened', async () => {
    const h = await seed();
    await h.store.updateTask({ ticketKey: 'VB-1', status: 'done' }, 'agent:antigravity');
    const reopened = await h.store.updateTask({ ticketKey: 'VB-1', status: 'in_progress' }, 'agent:antigravity');
    expect(reopened.reblockedTickets).toContain('VB-2');
  });

  it('preserves manual ## Notes and custom sections across updates', async () => {
    const h = await seed();
    const notePath = ticketFile(h, 'VB-1');
    let raw = await fs.readFile(notePath, 'utf8');
    raw = raw.replace('_Scratch space — edits here are preserved verbatim by VibeBoard._', 'Hand-written notes\n\n- keep me');
    raw += '\n## Design Ideas\n\nOnly add retry on EBUSY.\n';
    await fs.writeFile(notePath, raw, 'utf8');

    await h.store.updateTask({ ticketKey: 'VB-1', comment: 'progress update' }, 'agent:antigravity');

    const after = await fs.readFile(notePath, 'utf8');
    expect(after).toContain('Hand-written notes');
    expect(after).toContain('- keep me');
    expect(after).toContain('## Design Ideas');
    expect(after).toContain('Only add retry on EBUSY.');
    expect(after).toContain('progress update');
  });
});

describe('active run persistence and getBoard hydration', () => {
  it('returns activeRun: null when _active_run.json does not exist', async () => {
    const h = await seed();
    await expect(fs.access(activeRunFile(h))).rejects.toMatchObject({ code: 'ENOENT' });

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.activeRun).toBeNull();
    expect(await h.store.readActiveRun(h.projectId)).toBeNull();
  });

  it('writes atomically under the lock, backs up externally and hydrates getBoard', async () => {
    const h = await seed();
    const before = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in before)) throw new Error('expected snapshot');

    const run = makeActiveRun(h);
    const saved = await h.store.writeActiveRun(h.projectId, run);
    expect(saved).toEqual(run);

    // File lands in the project folder as pretty JSON with a trailing newline.
    const raw = await fs.readFile(activeRunFile(h), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(JSON.parse(raw)).toEqual(run);

    // Nothing temporary or backed up is ever left inside the synced vault.
    expect(tempOrBackupFiles(await listFilesRecursive(h.vaultPath))).toEqual([]);

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.version).toBe(before.version + 1);
    expect(board.activeRun).toEqual(run);

    // Polling with the current version stays cheap while nothing changed.
    expect(await h.store.getBoard({ projectId: h.projectId, ifVersion: board.version })).toEqual({
      unchanged: true,
      version: board.version,
    });

    // Overwriting the run keeps a backup in the external state dir only.
    const updated = await h.store.writeActiveRun(h.projectId, {
      ...run,
      status: 'paused',
      rolloverCount: 1,
      updatedAt: '2025-01-01T00:05:00.000Z',
    });
    expect(updated.status).toBe('paused');

    expect(tempOrBackupFiles(await listFilesRecursive(h.vaultPath))).toEqual([]);
    const runBackups = (await listFilesRecursive(h.stateDir)).filter(
      (f) => f.endsWith('.bak') && path.basename(f).includes(ACTIVE_RUN_FILENAME),
    );
    expect(runBackups.length).toBeGreaterThanOrEqual(1);
    expect(await fs.readFile(runBackups[0]!, 'utf8')).toContain(run.runId);

    const boardAfter = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in boardAfter)) throw new Error('expected snapshot');
    expect(boardAfter.version).toBe(board.version + 1);
    expect(boardAfter.activeRun).toEqual(updated);
  });

  it('clearActiveRun removes the file, bumps boardVersion and is idempotent', async () => {
    const h = await seed();
    await h.store.writeActiveRun(h.projectId, makeActiveRun(h));
    const written = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in written)) throw new Error('expected snapshot');
    expect(written.activeRun?.runId).toBe('run_vb30_test');

    const cleared = await h.store.clearActiveRun(h.projectId);
    expect(cleared).toEqual({ removed: true });
    await expect(fs.access(activeRunFile(h))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(tempOrBackupFiles(await listFilesRecursive(h.vaultPath))).toEqual([]);

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.version).toBe(written.version + 1);
    expect(board.activeRun).toBeNull();

    // Clearing again is a no-op and must not bump the version.
    expect(await h.store.clearActiveRun(h.projectId)).toEqual({ removed: false });
    const boardAgain = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in boardAgain)) throw new Error('expected snapshot');
    expect(boardAgain.version).toBe(board.version);
    expect(boardAgain.activeRun).toBeNull();
  });

  it('never touches user-authored ## Notes or custom ticket sections', async () => {
    const h = await seed();
    const notePath = ticketFile(h, 'VB-1');
    let raw = await fs.readFile(notePath, 'utf8');
    raw = raw.replace(
      '_Scratch space — edits here are preserved verbatim by VibeBoard._',
      'Hand-written notes\n\n- keep me',
    );
    raw += '\n## Design Ideas\n\nOnly add retry on EBUSY.\n';
    await fs.writeFile(notePath, raw, 'utf8');

    await h.store.writeActiveRun(h.projectId, makeActiveRun(h));
    await h.store.writeActiveRun(h.projectId, makeActiveRun(h, { status: 'paused' }));
    await h.store.clearActiveRun(h.projectId);

    const after = await fs.readFile(notePath, 'utf8');
    expect(after).toContain('Hand-written notes');
    expect(after).toContain('- keep me');
    expect(after).toContain('## Design Ideas');
    expect(after).toContain('Only add retry on EBUSY.');
  });

  it('serializes concurrent active-run, ticket and workspace writes under the lock', async () => {
    const h = await seed();
    const notePath = ticketFile(h, 'VB-1');
    let raw = await fs.readFile(notePath, 'utf8');
    raw = raw.replace(
      '_Scratch space — edits here are preserved verbatim by VibeBoard._',
      'Hand-written notes\n\n- keep me',
    );
    raw += '\n## Design Ideas\n\nOnly add retry on EBUSY.\n';
    await fs.writeFile(notePath, raw, 'utf8');

    const before = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in before)) throw new Error('expected snapshot');
    const run = makeActiveRun(h);

    const [, , , pollA, pollB] = await Promise.all([
      h.store.writeActiveRun(h.projectId, run),
      h.store.updateTask({ ticketKey: 'VB-1', comment: 'concurrent comment' }, 'agent:antigravity'),
      h.store.linkProjectWorkspace({ projectId: h.projectId, antigravityProjectId: 'ag-concurrent' }),
      h.store.getBoard({ projectId: h.projectId }),
      h.store.getBoard({ projectId: h.projectId }),
    ]);

    // Every concurrent poll resolved to a readable board snapshot.
    for (const poll of [pollA, pollB]) {
      if (!('tickets' in poll)) throw new Error('expected snapshot');
      expect(poll.tickets).toHaveLength(2);
    }

    const after = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in after)) throw new Error('expected snapshot');
    // Three mutating calls, each bumping boardVersion exactly once.
    expect(after.version).toBe(before.version + 3);

    const projectRaw = await fs.readFile(projectFile(h), 'utf8');
    expect(projectRaw).toContain('id: ' + h.projectId);
    expect(projectRaw).toContain('board_version: ' + after.version);
    expect(projectRaw).toContain('ag-concurrent');

    const ticketRaw = await fs.readFile(notePath, 'utf8');
    expect(ticketRaw).toContain('Hand-written notes');
    expect(ticketRaw).toContain('- keep me');
    expect(ticketRaw).toContain('## Design Ideas');
    expect(ticketRaw).toContain('Only add retry on EBUSY.');
    expect(ticketRaw).toContain('concurrent comment');

    const runRaw = await fs.readFile(activeRunFile(h), 'utf8');
    expect(JSON.parse(runRaw)).toEqual(run);
    expect(after.activeRun).toEqual(run);
    expect(tempOrBackupFiles(await listFilesRecursive(h.vaultPath))).toEqual([]);
  });

  it('rejects invalid payloads and degrades gracefully on corrupt files', async () => {
    const h = await seed();
    const before = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in before)) throw new Error('expected snapshot');

    // Mismatched projectId is rejected before anything is written or bumped.
    await expect(
      h.store.writeActiveRun(h.projectId, makeActiveRun(h, { projectId: 'proj_other' })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(fs.access(activeRunFile(h))).rejects.toMatchObject({ code: 'ENOENT' });

    // Schema violations are rejected too (empty runId, unknown status).
    await expect(h.store.writeActiveRun(h.projectId, makeActiveRun(h, { runId: '' }))).rejects.toBeInstanceOf(
      VaultStoreError,
    );
    await expect(
      h.store.writeActiveRun(h.projectId, makeActiveRun(h, { status: 'nope' as ActiveRun['status'] })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(fs.access(activeRunFile(h))).rejects.toMatchObject({ code: 'ENOENT' });

    const unchangedVersion = await h.store.getBoard({ projectId: h.projectId });
    expect(unchangedVersion.version).toBe(before.version);
    if (!('tickets' in unchangedVersion)) throw new Error('expected snapshot');
    expect(unchangedVersion.activeRun).toBeNull();

    // Truncated JSON on disk must never crash board polling.
    await fs.writeFile(activeRunFile(h), '{"runId": "run_vb30_test", "sta', 'utf8');
    const corrupt = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in corrupt)) throw new Error('expected snapshot');
    expect(corrupt.activeRun).toBeNull();
    expect(await h.store.readActiveRun(h.projectId)).toBeNull();

    // Valid JSON that violates ActiveRunSchema degrades to null as well.
    await fs.writeFile(activeRunFile(h), JSON.stringify({ runId: 'x', status: 'bogus' }), 'utf8');
    const invalid = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in invalid)) throw new Error('expected snapshot');
    expect(invalid.activeRun).toBeNull();

    // A later valid write still recovers cleanly.
    const recovered = await h.store.writeActiveRun(h.projectId, makeActiveRun(h));
    const boardRecovered = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in boardRecovered)) throw new Error('expected snapshot');
    expect(boardRecovered.activeRun).toEqual(recovered);
  });
});
