import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActiveRun } from '@vibeboard/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { parseProjectNote, serializeProjectNote } from '../src/markdown.js';
import {
  ACTIVE_RUN_FILENAME,
  MCP_TOOL_NAMES,
  ObsidianVaultStore,
  VaultStoreError,
} from '../src/store.js';

/**
 * Three-ticket sprint used by every runner test:
 * - VB-1: ready, tasks VB-1.T1 + VB-1.T2
 * - VB-2: ready, blocked by Ticket 1 (VB-1), task VB-2.T1
 * - VB-3: ready, task VB-3.T1
 */
const HANDOFF = [
  '# Runner sprint',
  '',
  '## Ticket 1: First ticket',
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
  '---',
  '',
  '## Ticket 3: Third ticket',
  '',
  'Tasks:',
  '- [ ] Task D',
  '',
].join('\n');

interface Harness {
  root: string;
  vaultPath: string;
  stateDir: string;
  store: ObsidianVaultStore;
  projectId: string;
  slug: string;
  sprintId: string;
}

const cleanup: string[] = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeStore(vaultPath: string, stateDir: string): ObsidianVaultStore {
  let tick = 0;
  return new ObsidianVaultStore({
    vaultPath,
    stateDir,
    now: () => new Date(Date.UTC(2025, 0, 1, 0, 0, tick++)).toISOString(),
  });
}

async function newStore(): Promise<{
  root: string;
  vaultPath: string;
  stateDir: string;
  store: ObsidianVaultStore;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-runner-test-'));
  cleanup.push(root);
  const vaultPath = path.join(root, 'vault');
  const stateDir = path.join(root, 'state');
  const store = makeStore(vaultPath, stateDir);
  await store.ensureInitialized();
  return { root, vaultPath, stateDir, store };
}

async function seed(options: { antigravityProjectId?: string } = {}): Promise<Harness> {
  const base = await newStore();
  const project = await base.store.createProject({
    name: 'Runner Project',
    keyPrefix: 'VB',
    description: 'Runner test board',
    ...(options.antigravityProjectId !== undefined
      ? { antigravityProjectId: options.antigravityProjectId }
      : {}),
  });
  const imported = await base.store.importHandoff({
    projectId: project.id,
    markdown: HANDOFF,
    targetStatus: 'ready',
  });
  expect(imported.results).toHaveLength(3);
  expect(imported.sprintId).toBeTruthy();
  return {
    ...base,
    projectId: project.id,
    slug: project.slug,
    sprintId: imported.sprintId!,
  };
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

/** Asserts no `.tmp` / `.bak` artefact ever lands inside the synced vault. */
async function expectNoTempFiles(vaultPath: string): Promise<void> {
  const leaked = (await listFilesRecursive(vaultPath)).filter((f) => /\.(tmp|bak)$/i.test(f));
  expect(leaked).toEqual([]);
}

function projectFile(h: Harness): string {
  return path.join(h.vaultPath, h.slug, '_project.md');
}

function activeRunFile(h: Harness): string {
  return path.join(h.vaultPath, h.slug, ACTIVE_RUN_FILENAME);
}

async function readRunFile(h: Harness): Promise<ActiveRun> {
  return JSON.parse(await fs.readFile(activeRunFile(h), 'utf8')) as ActiveRun;
}

async function boardVersion(h: Harness): Promise<number> {
  const board = await h.store.getBoard({ projectId: h.projectId });
  if (!('tickets' in board)) throw new Error('expected snapshot');
  return board.version;
}

async function expectRunError(promise: Promise<unknown>, code: string): Promise<VaultStoreError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VaultStoreError);
  const error = caught as VaultStoreError;
  expect(error.code).toBe(code);
  return error;
}

describe('_project.md round-trip and project linking', () => {
  it('writes antigravity_project_id on createProject and preserves it for a fresh store', async () => {
    const base = await newStore();
    const project = await base.store.createProject({
      name: 'Linked Project',
      keyPrefix: 'VB',
      repoPath: 'd:/GitHub/vibe-board-studio',
      antigravityProjectId: '  ag-project-42  ',
    });
    expect(project.antigravityProjectId).toBe('ag-project-42');

    const file = path.join(base.vaultPath, project.slug, '_project.md');
    expect(await fs.readFile(file, 'utf8')).toContain('antigravity_project_id: ag-project-42');

    // A brand-new store instance pointed at the same vault/state re-reads it.
    const reopened = makeStore(base.vaultPath, base.stateDir);
    await reopened.ensureInitialized();
    const listed = await reopened.listProjects();
    const found = listed.find((p) => p.id === project.id)!;
    expect(found.antigravityProjectId).toBe('ag-project-42');
    expect(found.repoPath).toBe('d:/GitHub/vibe-board-studio');
    await expectNoTempFiles(base.vaultPath);
  });

  it('round-trips parseProjectNote(serializeProjectNote(...)) with zero drift', async () => {
    const withId = {
      id: 'proj_round_trip',
      slug: 'round-trip',
      name: 'Round Trip',
      keyPrefix: 'VB',
      description: 'Board with a linked workspace',
      repoPath: 'd:/GitHub/vibe-board-studio',
      antigravityProjectId: 'ag:project:weird/id:v1',
      nextTicketNumber: 7,
      boardVersion: 12,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:05:00.000Z',
    };

    const first = serializeProjectNote(withId);
    expect(first).toContain('antigravity_project_id: "ag:project:weird/id:v1"');
    const parsedWithId = parseProjectNote(first);
    expect(parsedWithId).toEqual(withId);
    expect(serializeProjectNote(parsedWithId!)).toBe(first);

    const withoutId = { ...withId, slug: 'round-trip-unset' };
    delete (withoutId as Partial<typeof withId>).antigravityProjectId;

    const second = serializeProjectNote(withoutId);
    expect(second).toContain('antigravity_project_id: null');
    const parsedWithoutId = parseProjectNote(second);
    expect(parsedWithoutId).toEqual(withoutId);
    expect('antigravityProjectId' in parsedWithoutId!).toBe(false);
    expect(serializeProjectNote(parsedWithoutId!)).toBe(second);
  });

  it('linkProjectWorkspace updates antigravity_project_id, preserves repoPath and bumps boardVersion', async () => {
    const h = await seed();
    const before = await boardVersion(h);

    await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      antigravityProjectId: 'ag-project-1',
      repoPath: 'd:/GitHub/vibe-board-studio',
    });
    const relinked = await h.store.linkProjectWorkspace({
      projectId: h.projectId,
      antigravityProjectId: 'ag-project-2',
    });
    expect(relinked.project.antigravityProjectId).toBe('ag-project-2');
    expect(relinked.project.repoPath).toBe('d:/GitHub/vibe-board-studio');
    expect(await boardVersion(h)).toBe(before + 2);

    const raw = await fs.readFile(projectFile(h), 'utf8');
    expect(raw).toContain('antigravity_project_id: ag-project-2');
    expect(raw).toContain('repo_path: "d:/GitHub/vibe-board-studio"');
    await expectNoTempFiles(h.vaultPath);
  });
});

describe('single-run lock and startRun / getRunState guards', () => {
  it('getRunState reports null initially and the saved run after startRun', async () => {
    const h = await seed();

    expect(await h.store.getRunState({ projectId: h.projectId })).toEqual({
      projectId: h.projectId,
      activeRun: null,
    });

    const started = await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      conversationId: 'conv_1',
    });

    expect(await h.store.getRunState({ projectId: h.projectId })).toEqual({
      projectId: h.projectId,
      activeRun: started.activeRun,
    });
  });

  it('startRun creates a running ticket run, writes _active_run.json and bumps boardVersion', async () => {
    const h = await seed();
    const before = await boardVersion(h);

    const started = await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      conversationId: 'conv_1',
    });

    expect(started.runnableTicketKeys).toEqual(['VB-1']);
    expect(started.activeRun).toMatchObject({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      status: 'running',
      rolloverCount: 0,
      maxRollovers: 10,
      pausedItems: [],
      currentTicketKey: 'VB-1',
      conversationId: 'conv_1',
    });
    expect(started.activeRun.runId).toBeTruthy();
    expect(started.activeRun.startedAt).toBe(started.activeRun.updatedAt);

    expect(await readRunFile(h)).toEqual(started.activeRun);
    expect(await boardVersion(h)).toBe(before + 1);

    const board = await h.store.getBoard({ projectId: h.projectId });
    if (!('tickets' in board)) throw new Error('expected snapshot');
    expect(board.activeRun).toEqual(started.activeRun);
    await expectNoTempFiles(h.vaultPath);
  });

  it('rejects a second startRun while a run is running (single-run lock)', async () => {
    const h = await seed();
    const first = await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
    });
    const versionAfterFirst = await boardVersion(h);
    const rawAfterFirst = await fs.readFile(activeRunFile(h), 'utf8');

    const ticketConflict = await expectRunError(
      h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-3' }),
      'CONFLICT',
    );
    expect(ticketConflict.extra['activeRunId']).toBe(first.activeRun.runId);

    const sprintConflict = await expectRunError(
      h.store.startRun({ projectId: h.projectId, scope: 'sprint', sprintId: h.sprintId }),
      'CONFLICT',
    );
    expect(sprintConflict.extra['activeRunId']).toBe(first.activeRun.runId);

    expect(await fs.readFile(activeRunFile(h), 'utf8')).toBe(rawAfterFirst);
    expect(await boardVersion(h)).toBe(versionAfterFirst);
  });

  it('lets exactly one winner through under concurrent startRun calls', async () => {
    const h = await seed();

    const results = await Promise.allSettled([
      h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' }),
      h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-3' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winner = (fulfilled[0] as PromiseFulfilledResult<{ activeRun: ActiveRun }>).value;
    const reason = (rejected[0] as PromiseRejectedResult).reason as VaultStoreError;
    expect(reason).toBeInstanceOf(VaultStoreError);
    expect(reason.code).toBe('CONFLICT');
    expect(reason.extra['activeRunId']).toBe(winner.activeRun.runId);

    expect(await readRunFile(h)).toEqual(winner.activeRun);
    expect(await fs.readFile(projectFile(h), 'utf8')).toContain('id: ' + h.projectId);
    await expectNoTempFiles(h.vaultPath);
  });

  it('allows a new run after the previous one leaves the running state', async () => {
    for (const terminal of ['paused', 'stopped', 'completed'] as const) {
      const h = await seed();
      const first = await h.store.startRun({
        projectId: h.projectId,
        scope: 'ticket',
        ticketKey: 'VB-1',
      });
      await h.store.updateRunState({ projectId: h.projectId, status: terminal });

      const second = await h.store.startRun({
        projectId: h.projectId,
        scope: 'ticket',
        ticketKey: 'VB-3',
      });
      expect(second.activeRun.runId).not.toBe(first.activeRun.runId);
      expect(second.activeRun.status).toBe('running');
      expect(second.activeRun.ticketKey).toBe('VB-3');
      expect(await readRunFile(h)).toEqual(second.activeRun);
      await expectNoTempFiles(h.vaultPath);
    }
  });

  it('guards ticket scope: upstream blocked, non-runnable status and missing tickets', async () => {
    const h = await seed();

    const blocked = await expectRunError(
      h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-2' }),
      'UPSTREAM_BLOCKED',
    );
    expect(blocked.extra['ticketLevelBlockers']).toContain('VB-1');

    const missing = await expectRunError(
      h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-404' }),
      'NOT_FOUND',
    );
    expect(missing).toBeInstanceOf(VaultStoreError);

    for (const status of ['done', 'backlog'] as const) {
      await h.store.updateTask({ ticketKey: 'VB-1', status, forceOverride: true }, 'agent');
      await expectRunError(
        h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' }),
        'VALIDATION_ERROR',
      );
    }
    await expect(fs.access(activeRunFile(h))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('builds the sprint queue in dependency order and rejects zero-runnable sprints', async () => {
    const h = await seed();

    const started = await h.store.startRun({
      projectId: h.projectId,
      scope: 'sprint',
      sprintId: h.sprintId,
    });
    // VB-2 is blocked by VB-1, so it is queued *after* its dependency, not dropped.
    expect(started.runnableTicketKeys).toEqual(['VB-1', 'VB-2', 'VB-3']);
    expect(started.activeRun.currentTicketKey).toBe('VB-1');
    expect(started.activeRun.sprintId).toBe(h.sprintId);
    expect(started.activeRun.ticketKey).toBeUndefined();

    await h.store.updateRunState({ projectId: h.projectId, status: 'completed' });
    for (const key of ['VB-1', 'VB-2', 'VB-3']) {
      await h.store.updateTask({ ticketKey: key, status: 'done', forceOverride: true }, 'agent');
    }

    const empty = await expectRunError(
      h.store.startRun({ projectId: h.projectId, scope: 'sprint', sprintId: h.sprintId }),
      'VALIDATION_ERROR',
    );
    expect(empty.extra['sprintId']).toBe(h.sprintId);
    expect(empty.extra['blockedCount']).toBe(0);
    expect(empty.extra['completedCount']).toBe(3);
  });
});

describe('rollover cap enforcement and updateRunState transitions', () => {
  it('increments rollovers up to the cap and bumps boardVersion each time', async () => {
    const h = await seed();
    await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      maxRollovers: 2,
    });

    const version0 = await boardVersion(h);
    const one = await h.store.updateRunState({ projectId: h.projectId, incrementRollover: true });
    expect(one.activeRun.rolloverCount).toBe(1);
    expect(one.activeRun.maxRollovers).toBe(2);
    expect(await boardVersion(h)).toBe(version0 + 1);

    const two = await h.store.updateRunState({ projectId: h.projectId, incrementRollover: true });
    expect(two.activeRun.rolloverCount).toBe(2);
    expect(await boardVersion(h)).toBe(version0 + 2);
    await expectNoTempFiles(h.vaultPath);
  });

  it('rejects exceeding the rollover cap without mutating state or version', async () => {
    const h = await seed();
    await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      maxRollovers: 2,
    });
    await h.store.updateRunState({ projectId: h.projectId, incrementRollover: true });
    await h.store.updateRunState({ projectId: h.projectId, incrementRollover: true });

    const versionAtCap = await boardVersion(h);
    const rawAtCap = await fs.readFile(activeRunFile(h), 'utf8');

    const overIncrement = await expectRunError(
      h.store.updateRunState({ projectId: h.projectId, incrementRollover: true }),
      'VALIDATION_ERROR',
    );
    expect(overIncrement.extra['rolloverCount']).toBe(3);
    expect(overIncrement.extra['maxRollovers']).toBe(2);

    const overExplicit = await expectRunError(
      h.store.updateRunState({ projectId: h.projectId, rolloverCount: 3 }),
      'VALIDATION_ERROR',
    );
    expect(overExplicit.extra['rolloverCount']).toBe(3);

    const overLoweredCap = await expectRunError(
      h.store.updateRunState({ projectId: h.projectId, maxRollovers: 1 }),
      'VALIDATION_ERROR',
    );
    expect(overLoweredCap.extra).toMatchObject({ rolloverCount: 2, maxRollovers: 1 });

    expect(await fs.readFile(activeRunFile(h), 'utf8')).toBe(rawAtCap);
    expect(await boardVersion(h)).toBe(versionAtCap);
  });

  it('rejects mutually exclusive rollover arguments', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' });
    await expectRunError(
      h.store.updateRunState({
        projectId: h.projectId,
        rolloverCount: 1,
        incrementRollover: true,
      }),
      'VALIDATION_ERROR',
    );
  });

  it('guards runId mismatch and missing active runs', async () => {
    const h = await seed();

    await expectRunError(
      h.store.updateRunState({ projectId: h.projectId, status: 'paused' }),
      'NOT_FOUND',
    );

    const started = await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
    });

    const conflict = await expectRunError(
      h.store.updateRunState({ projectId: h.projectId, runId: 'run_wrong', status: 'paused' }),
      'CONFLICT',
    );
    expect(conflict.extra['activeRunId']).toBe(started.activeRun.runId);
  });

  it('tracks stopRequested timestamps and clears them on false', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' });

    const requested = await h.store.updateRunState({
      projectId: h.projectId,
      stopRequested: true,
    });
    const stopRequestedAt = requested.activeRun.stopRequestedAt;
    expect(stopRequestedAt).toBeTruthy();

    const repeated = await h.store.updateRunState({
      projectId: h.projectId,
      stopRequested: true,
    });
    expect(repeated.activeRun.stopRequestedAt).toBe(stopRequestedAt);
    expect(repeated.activeRun.updatedAt).not.toBe(requested.activeRun.updatedAt);

    const cleared = await h.store.updateRunState({
      projectId: h.projectId,
      stopRequested: false,
    });
    expect(cleared.activeRun.stopRequestedAt).toBeUndefined();
    expect(await readRunFile(h)).toEqual(cleared.activeRun);
  });

  it('persists conversationId, currentTicketKey updates and null clearing', async () => {
    const h = await seed();
    await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      conversationId: 'conv_1',
    });

    const updated = await h.store.updateRunState({
      projectId: h.projectId,
      conversationId: 'conv_2',
      currentTicketKey: 'VB-3',
      status: 'paused',
    });
    expect(updated.activeRun.conversationId).toBe('conv_2');
    expect(updated.activeRun.currentTicketKey).toBe('VB-3');
    expect(updated.activeRun.status).toBe('paused');
    expect((await readRunFile(h)).currentTicketKey).toBe('VB-3');

    const cleared = await h.store.updateRunState({
      projectId: h.projectId,
      currentTicketKey: null,
    });
    expect(cleared.activeRun.currentTicketKey).toBeUndefined();
    expect('currentTicketKey' in (await readRunFile(h))).toBe(false);
    expect(cleared.activeRun.conversationId).toBe('conv_2');
  });
});

describe('parkItem and clearParkedTicketKey transitions', () => {
  it('derives ticketKey from taskKey and stamps pausedAt', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' });

    const parked = await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { taskKey: 'VB-1.T1', kind: 'decision_needed', reason: 'Pick auth flow' },
    });

    expect(parked.activeRun.pausedItems).toHaveLength(1);
    expect(parked.activeRun.pausedItems[0]).toMatchObject({
      ticketKey: 'VB-1',
      taskKey: 'VB-1.T1',
      kind: 'decision_needed',
      reason: 'Pick auth flow',
      pausedAt: parked.activeRun.updatedAt,
    });
    expect((await readRunFile(h)).pausedItems).toEqual(parked.activeRun.pausedItems);
  });

  it('upserts parked items instead of duplicating them', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' });

    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { taskKey: 'VB-1.T1', kind: 'decision_needed', reason: 'Pick auth flow' },
    });
    const replacedTask = await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { taskKey: 'VB-1.T1', kind: 'verify_failed', reason: 'Tests red' },
    });
    expect(replacedTask.activeRun.pausedItems).toHaveLength(1);
    expect(replacedTask.activeRun.pausedItems[0]).toMatchObject({
      taskKey: 'VB-1.T1',
      kind: 'verify_failed',
      reason: 'Tests red',
    });

    const withTicketLevel = await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { ticketKey: 'VB-1', kind: 'verify_failed', reason: 'Lint failed' },
    });
    expect(withTicketLevel.activeRun.pausedItems).toHaveLength(2);
    expect(withTicketLevel.activeRun.pausedItems.map((i) => i.taskKey ?? i.ticketKey)).toEqual([
      'VB-1.T1',
      'VB-1',
    ]);

    const ticketLevelReplaced = await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { ticketKey: 'VB-1', kind: 'blocker', reason: 'Waiting on design' },
    });
    expect(ticketLevelReplaced.activeRun.pausedItems).toHaveLength(2);
    const ticketLevel = ticketLevelReplaced.activeRun.pausedItems.find((i) => i.taskKey === undefined)!;
    expect(ticketLevel).toMatchObject({ ticketKey: 'VB-1', kind: 'blocker', reason: 'Waiting on design' });
    expect(ticketLevelReplaced.activeRun.pausedItems[0]!.taskKey).toBe('VB-1.T1');

    const runLevelFirst = await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { kind: 'rollover_limit', reason: 'Cap hit' },
    });
    expect(runLevelFirst.activeRun.pausedItems).toHaveLength(3);

    const runLevelReplaced = await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { kind: 'rollover_limit', reason: 'Cap hit again' },
    });
    expect(runLevelReplaced.activeRun.pausedItems).toHaveLength(3);
    const runLevel = runLevelReplaced.activeRun.pausedItems.filter(
      (i) => i.ticketKey === undefined && i.taskKey === undefined,
    );
    expect(runLevel).toHaveLength(1);
    expect(runLevel[0]).toMatchObject({ kind: 'rollover_limit', reason: 'Cap hit again' });
    await expectNoTempFiles(h.vaultPath);
  });

  it('clears ticket-level and task-level entries case-insensitively while keeping others', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'sprint', sprintId: h.sprintId });

    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { taskKey: 'VB-1.T1', kind: 'decision_needed', reason: 'Pick auth flow' },
    });
    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { ticketKey: 'VB-1', kind: 'verify_failed', reason: 'Lint failed' },
    });
    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { ticketKey: 'VB-3', kind: 'blocker', reason: 'Needs API key' },
    });
    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { kind: 'rollover_limit', reason: 'Cap hit' },
    });

    const cleared = await h.store.updateRunState({
      projectId: h.projectId,
      clearParkedTicketKey: 'vb-1',
    });

    const remaining = cleared.activeRun.pausedItems;
    expect(remaining.some((i) => i.ticketKey?.toUpperCase() === 'VB-1')).toBe(false);
    expect(remaining.some((i) => i.taskKey?.toUpperCase().startsWith('VB-1.T'))).toBe(false);
    expect(remaining.map((i) => i.ticketKey ?? i.taskKey ?? i.kind)).toEqual([
      'VB-3',
      'rollover_limit',
    ]);
  });

  it('clears and re-parks the same ticket in a single updateRunState call', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' });
    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { taskKey: 'VB-1.T1', kind: 'decision_needed', reason: 'Old task block' },
    });
    await h.store.updateRunState({
      projectId: h.projectId,
      parkItem: { ticketKey: 'VB-1', kind: 'verify_failed', reason: 'Old ticket block' },
    });

    const combined = await h.store.updateRunState({
      projectId: h.projectId,
      clearParkedTicketKey: 'VB-1',
      parkItem: { ticketKey: 'VB-1', kind: 'blocker', reason: 'Fresh blocker' },
    });

    expect(combined.activeRun.pausedItems).toEqual([
      expect.objectContaining({
        ticketKey: 'VB-1',
        kind: 'blocker',
        reason: 'Fresh blocker',
      }),
    ]);
  });

  it('rejects invalid parkItem payloads', async () => {
    const h = await seed();
    await h.store.startRun({ projectId: h.projectId, scope: 'ticket', ticketKey: 'VB-1' });
    const raw = await fs.readFile(activeRunFile(h), 'utf8');
    const version = await boardVersion(h);

    await expectRunError(
      h.store.updateRunState({
        projectId: h.projectId,
        parkItem: { ticketKey: 'VB-1', kind: 'blocker', reason: '   ' },
      }),
      'VALIDATION_ERROR',
    );
    await expectRunError(
      h.store.updateRunState({
        projectId: h.projectId,
        parkItem: { taskKey: 'NOT-A-TASK', kind: 'blocker', reason: 'Bad key' },
      }),
      'VALIDATION_ERROR',
    );

    expect(await fs.readFile(activeRunFile(h), 'utf8')).toBe(raw);
    expect(await boardVersion(h)).toBe(version);
  });
});

describe('dismissRun guards and executeMcpTool runner wiring', () => {
  it('refuses to dismiss a running run', async () => {
    const h = await seed();
    const started = await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
    });
    const version = await boardVersion(h);
    const raw = await fs.readFile(activeRunFile(h), 'utf8');

    const conflict = await expectRunError(
      h.store.dismissRun({ projectId: h.projectId }),
      'CONFLICT',
    );
    expect(conflict.extra).toMatchObject({
      activeRunId: started.activeRun.runId,
      status: 'running',
    });

    expect(await fs.readFile(activeRunFile(h), 'utf8')).toBe(raw);
    expect(await boardVersion(h)).toBe(version);
  });

  it('rejects a mismatched runId for every non-running status', async () => {
    const h = await seed();
    const started = await h.store.startRun({
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
    });
    await h.store.updateRunState({ projectId: h.projectId, status: 'paused' });

    const conflict = await expectRunError(
      h.store.dismissRun({ projectId: h.projectId, runId: 'run_wrong' }),
      'CONFLICT',
    );
    expect(conflict.extra['activeRunId']).toBe(started.activeRun.runId);
    await expect(fs.access(activeRunFile(h))).resolves.toBeUndefined();
  });

  it('dismisses paused, stopped and completed runs', async () => {
    for (const terminal of ['paused', 'stopped', 'completed'] as const) {
      const h = await seed();
      const started = await h.store.startRun({
        projectId: h.projectId,
        scope: 'ticket',
        ticketKey: 'VB-1',
      });
      await h.store.updateRunState({ projectId: h.projectId, status: terminal });
      const versionBefore = await boardVersion(h);

      const dismissed = await h.store.dismissRun({ projectId: h.projectId });
      expect(dismissed).toEqual({ dismissed: true, runId: started.activeRun.runId });

      await expect(fs.access(activeRunFile(h))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await boardVersion(h)).toBe(versionBefore + 1);
      await expectNoTempFiles(h.vaultPath);

      const board = await h.store.getBoard({ projectId: h.projectId });
      if (!('tickets' in board)) throw new Error('expected snapshot');
      expect(board.activeRun).toBeNull();

      // The removed run is backed up outside the synced vault.
      const backups = (await listFilesRecursive(h.stateDir)).filter((f) =>
        path.basename(f).includes(ACTIVE_RUN_FILENAME),
      );
      expect(backups.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('returns { dismissed: false } when there is nothing to dismiss', async () => {
    const h = await seed();
    const version = await boardVersion(h);

    expect(await h.store.dismissRun({ projectId: h.projectId })).toEqual({ dismissed: false });
    expect(await boardVersion(h)).toBe(version);
  });

  it('exposes the full runner lifecycle through executeMcpTool', async () => {
    const h = await seed();

    const initial = await h.store.executeMcpTool('get_run_state', { projectId: h.projectId });
    expect(initial.isError).toBeFalsy();
    expect(JSON.parse(initial.content[0]!.text)).toEqual({
      projectId: h.projectId,
      activeRun: null,
    });

    const started = await h.store.executeMcpTool('start_run', {
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-1',
      conversationId: 'conv_mcp',
    });
    expect(started.isError).toBeFalsy();
    const startPayload = JSON.parse(started.content[0]!.text) as {
      activeRun: ActiveRun;
      runnableTicketKeys: string[];
    };
    expect(startPayload.runnableTicketKeys).toEqual(['VB-1']);
    const runId = startPayload.activeRun.runId;

    // A second start while running conflicts at the tool boundary.
    const conflict = await h.store.executeMcpTool('start_run', {
      projectId: h.projectId,
      scope: 'ticket',
      ticketKey: 'VB-3',
    });
    expect(conflict.isError).toBe(true);
    const conflictPayload = JSON.parse(conflict.content[0]!.text) as {
      code: string;
      activeRunId: string;
    };
    expect(conflictPayload.code).toBe('CONFLICT');
    expect(conflictPayload.activeRunId).toBe(runId);

    const updated = await h.store.executeMcpTool('update_run_state', {
      projectId: h.projectId,
      runId,
      status: 'paused',
      incrementRollover: true,
      parkItem: { taskKey: 'VB-1.T2', kind: 'chat_ended', reason: 'Chat ended' },
    });
    expect(updated.isError).toBeFalsy();
    const updatePayload = JSON.parse(updated.content[0]!.text) as { activeRun: ActiveRun };
    expect(updatePayload.activeRun.status).toBe('paused');
    expect(updatePayload.activeRun.rolloverCount).toBe(1);
    expect(updatePayload.activeRun.pausedItems[0]).toMatchObject({
      ticketKey: 'VB-1',
      taskKey: 'VB-1.T2',
      kind: 'chat_ended',
    });

    const dismissed = await h.store.executeMcpTool('dismiss_run', {
      projectId: h.projectId,
      runId,
    });
    expect(dismissed.isError).toBeFalsy();
    expect(JSON.parse(dismissed.content[0]!.text)).toEqual({ dismissed: true, runId });

    const afterDismiss = await h.store.executeMcpTool('get_run_state', {
      projectId: h.projectId,
    });
    expect(JSON.parse(afterDismiss.content[0]!.text)).toEqual({
      projectId: h.projectId,
      activeRun: null,
    });
  });

  it('rejects invalid runner tool arguments with VALIDATION_ERROR', async () => {
    const h = await seed();

    const badGet = await h.store.executeMcpTool('get_run_state', {});
    expect(badGet.isError).toBe(true);
    expect((JSON.parse(badGet.content[0]!.text) as { code: string }).code).toBe('VALIDATION_ERROR');

    const badStartScope = await h.store.executeMcpTool('start_run', {
      projectId: h.projectId,
      scope: 'galaxy',
      ticketKey: 'VB-1',
    });
    expect(badStartScope.isError).toBe(true);
    expect((JSON.parse(badStartScope.content[0]!.text) as { code: string }).code).toBe(
      'VALIDATION_ERROR',
    );

    const missingTicketKey = await h.store.executeMcpTool('start_run', {
      projectId: h.projectId,
      scope: 'ticket',
    });
    expect(missingTicketKey.isError).toBe(true);
    expect((JSON.parse(missingTicketKey.content[0]!.text) as { code: string }).code).toBe(
      'VALIDATION_ERROR',
    );

    const badUpdateStatus = await h.store.executeMcpTool('update_run_state', {
      projectId: h.projectId,
      status: 'flying',
    });
    expect(badUpdateStatus.isError).toBe(true);
    expect((JSON.parse(badUpdateStatus.content[0]!.text) as { code: string }).code).toBe(
      'VALIDATION_ERROR',
    );

    const badPark = await h.store.executeMcpTool('update_run_state', {
      projectId: h.projectId,
      parkItem: { time: 'now' },
    });
    expect(badPark.isError).toBe(true);
    expect((JSON.parse(badPark.content[0]!.text) as { code: string }).code).toBe(
      'VALIDATION_ERROR',
    );

    const badDismiss = await h.store.executeMcpTool('dismiss_run', {});
    expect(badDismiss.isError).toBe(true);
    expect((JSON.parse(badDismiss.content[0]!.text) as { code: string }).code).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('keeps MCP_TOOL_NAMES at the 14 core board tools', () => {
    expect(MCP_TOOL_NAMES).toHaveLength(14);
    for (const runnerTool of ['get_run_state', 'start_run', 'update_run_state', 'dismiss_run']) {
      expect(MCP_TOOL_NAMES).not.toContain(runnerTool);
    }
  });
});
