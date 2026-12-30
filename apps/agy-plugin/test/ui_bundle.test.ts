import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadAppHtml } from '../src/server.js';
import {
  BACKGROUND_POLL_INTERVAL_MS,
  buildLineOneTitle,
  classifyConnectionError,
  computeActiveRunProgress,
  computeSprintRunQueueSummary,
  computeWorkspaceBindingStatus,
  evaluateLiveSpecBlockerCheck,
  extractBlockerCascadeSummary,
  extractConnectionError,
  extractHostSpawnConversationId,
  extractLineOne,
  extractLsUnavailableError,
  extractSpecBlockerState,
  extractStructuredPayload,
  extractTextContent,
  extractToolErrorMessage,
  extractWorkspaceMismatchError,
  filterTicketsForSprintSelection,
  formatBlockerCascadeBanner,
  formatCompactPathLabel,
  formatConnectionErrorTitle,
  formatLsUnavailableMessage,
  formatPausedItemKindLabel,
  formatRunRolloverLabel,
  formatRunScopeLabel,
  formatRunStatusLabel,
  formatSprintDisplayLabel,
  formatSprintOptionLabel,
  formatVaultConflictWarning,
  formatWorkspaceMismatchSummary,
  getActiveRunControlAvailability,
  getSprintRunControlState,
  getTicketRunControlState,
  groupTicketsBySprint,
  isCompletedSprintStatus,
  isRunActive,
  isUpstreamBlockedError,
  isVaultConfigured,
  parseTicketKeyNumber,
  partitionAndRankSprints,
  pickDefaultSprintId,
  resolveActiveTicketBlockers,
  resolveOpenSprintForRun,
  resolveProjectIdFromList,
  resolveVisibleSprintSelection,
  shouldIgnoreIncomingOpenPayload,
  sortTicketsForBoardView,
  type ActiveRunSummary,
  type BoardSnapshot,
  type OpenVibeBoardPayload,
  type ProjectSummary,
  type PublicConfig,
  type SprintSummary,
  type TicketItem,
  type VaultHealthInfo,
} from '../ui/src/types.js';
import { auditDeleteTask, auditDeleteTicket } from '../ui/src/App.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTestTicket(overrides: Partial<TicketItem> & { ticketKey: string }): TicketItem {
  return {
    id: `id-${overrides.ticketKey}`,
    projectId: 'proj-1',
    ticketKey: overrides.ticketKey,
    title: `Ticket ${overrides.ticketKey}`,
    type: 'task',
    priority: 'medium',
    status: 'backlog',
    position: 0,
    claimedBy: null,
    blockedBy: [],
    externalBlockers: [],
    blocks: [],
    isBlocker: false,
    isBlocked: false,
    tasks: [],
    ...overrides,
  };
}

function makeTestTask(
  ticketId: string,
  taskKey: string,
  overrides: Partial<TicketItem['tasks'][number]> = {},
): TicketItem['tasks'][number] {
  return {
    id: `id-${taskKey}`,
    ticketId,
    taskKey,
    orderIndex: 0,
    title: `Task ${taskKey}`,
    isDone: false,
    blockedBy: [],
    ...overrides,
  };
}

describe('VibeBoard MCP App UI bundle & helpers', () => {
  it('bundles a single-file HTML asset under 10 MiB without external script/stylesheet links', async () => {
    const appHtmlPath = path.join(PLUGIN_ROOT, 'assets', 'app.html');
    const fileStats = await stat(appHtmlPath);
    expect(fileStats.size).toBeGreaterThan(0);
    expect(fileStats.size).toBeLessThan(10 * 1024 * 1024);

    const html = await readFile(appHtmlPath, 'utf8');
    expect(html).toContain('<div id="root"></div>');
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["'][^>]+href=/i);

    const loaded = await loadAppHtml({ env: {} });
    expect(loaded.source).toBe(appHtmlPath);
    expect(loaded.html).toBe(html);
  });

  it('extracts structured payloads and detects UPSTREAM_BLOCKED errors', () => {
    const fromStructured = extractStructuredPayload<{ ok: boolean }>({
      structuredContent: { ok: true },
      content: [{ type: 'text', text: '{"ok":false}' }],
    });
    expect(fromStructured).toEqual({ ok: true });

    const fromText = extractStructuredPayload<{ count: number }>({
      content: [{ type: 'text', text: '{"count":3}' }],
    });
    expect(fromText).toEqual({ count: 3 });

    expect(
      isUpstreamBlockedError({
        isError: true,
        structuredContent: { code: 'UPSTREAM_BLOCKED', message: 'Blocked' },
      }),
    ).toBe(true);

    expect(
      isUpstreamBlockedError({
        isError: true,
        content: [{ type: 'text', text: 'UPSTREAM_BLOCKED: Ticket is blocked by unresolved upstream dependencies' }],
      }),
    ).toBe(true);

    expect(
      isUpstreamBlockedError({
        isError: true,
        structuredContent: { code: 'NOT_FOUND', message: 'Ticket not found' },
      }),
    ).toBe(false);

    expect(
      extractToolErrorMessage({
        isError: true,
        structuredContent: { code: 'FORBIDDEN', message: 'Invalid key' },
      }),
    ).toBe('Invalid key');
  });

  it('extracts hydrated spec text and line-1 titles for chat actions', () => {
    const specText = extractTextContent({
      content: [
        { type: 'text', text: 'VibeBoard Ref: VB-8 / VB-8.T2\nTicket: VB-8 — Navigator' },
      ],
    });
    expect(extractLineOne(specText)).toBe('VibeBoard Ref: VB-8 / VB-8.T2');
    expect(buildLineOneTitle('VB-8', specText)).toBe('VibeBoard Ref: VB-8 / VB-8.T2');
    expect(buildLineOneTitle('VB-8')).toBe('VibeBoard Ref: VB-8');
    expect(buildLineOneTitle('VB-8', undefined, 'VB-8.T2')).toBe('VibeBoard Ref: VB-8 / VB-8.T2');
  });

  it('classifies 401, offline, and unconfigured errors and exposes 15s poll interval', () => {
    expect(BACKGROUND_POLL_INTERVAL_MS).toBe(15_000);

    const unauth = extractConnectionError({
      isError: true,
      structuredContent: { code: 'UNAUTHORIZED', status: 401, message: 'Invalid API key' },
    });
    expect(classifyConnectionError(unauth)).toBe('unauthorized');
    expect(formatConnectionErrorTitle(unauth)).toBe('401 Unauthorized');

    const offline = extractConnectionError({
      isError: true,
      content: [{ type: 'text', text: 'Unable to reach VibeBoard Worker at https://example.invalid.' }],
    });
    expect(offline.code).toBe('OFFLINE');
    expect(classifyConnectionError(offline)).toBe('offline');
    expect(formatConnectionErrorTitle(offline)).toBe('Offline');

    const unconfigured = extractConnectionError({
      isError: true,
      content: [{ type: 'text', text: 'CONFIG_MISSING: VibeBoard configuration is incomplete.' }],
    });
    expect(unconfigured.code).toBe('CONFIG_MISSING');
    expect(classifyConnectionError(unconfigured)).toBe('unconfigured');
    expect(formatConnectionErrorTitle(unconfigured)).toBe('Unconfigured');

    const vaultUnavailable = extractConnectionError({
      isError: true,
      structuredContent: { code: 'VAULT_UNAVAILABLE', message: 'Vault path does not exist' },
    });
    expect(vaultUnavailable.code).toBe('VAULT_UNAVAILABLE');
    expect(classifyConnectionError(vaultUnavailable)).toBe('vault');
    expect(formatConnectionErrorTitle(vaultUnavailable)).toBe('Vault Unavailable');
  });

  it('treats vaultPath as the single config field and formats Google Drive conflict warnings', () => {
    const configured: PublicConfig = {
      vaultPath: 'C:\\Users\\you\\Obsidian\\VibeBoard',
      source: 'file',
      configPath: 'C:\\Users\\me\\.vibeboard-agy-plugin\\config.json',
    };
    expect(isVaultConfigured(configured)).toBe(true);
    expect(isVaultConfigured({ vaultPath: '   ', source: 'none', configPath: 'x' })).toBe(false);
    expect(isVaultConfigured(null)).toBe(false);

    const healthy: VaultHealthInfo = {
      ok: true,
      vaultPath: configured.vaultPath,
      exists: true,
      readable: true,
      writable: true,
      isStreamDrive: false,
      conflictCount: 0,
      conflicts: [],
      warnings: [],
      errors: [],
    };
    expect(formatVaultConflictWarning(healthy)).toBeNull();
    expect(formatVaultConflictWarning(null)).toBeNull();

    const withConflicts: VaultHealthInfo = {
      ...healthy,
      conflictCount: 2,
      conflicts: ['demo/Tickets/VB-12 (1).md', 'demo/Tickets/VB-13 (1).md'],
    };
    const conflictWarning = formatVaultConflictWarning(withConflicts);
    expect(conflictWarning).toContain('2 Google Drive conflict copy file(s)');
    expect(conflictWarning).toContain('VB-12 (1).md');

    const streamDrive: VaultHealthInfo = {
      ...healthy,
      isStreamDrive: true,
    };
    const streamWarning = formatVaultConflictWarning(streamDrive);
    expect(streamWarning).toContain('Available offline');

    const both = formatVaultConflictWarning({ ...withConflicts, isStreamDrive: true });
    expect(both).toContain('VB-12 (1).md');
    expect(both).toContain('Available offline');
  });

  it('ignores vaultHealth-less and conflict-free open payloads safely', () => {
    const payload: OpenVibeBoardPayload = {
      openId: 'open-1',
      explicitProjectRequested: false,
      configured: true,
      config: { vaultPath: '/tmp/vault', source: 'file', configPath: '/tmp/config.json' },
      vaultHealth: null,
      projects: [],
      selectedProjectId: null,
      board: null,
      focusedTicketKey: null,
      connectionError: null,
    };
    expect(formatVaultConflictWarning(payload.vaultHealth)).toBeNull();
    expect(isVaultConfigured(payload.config)).toBe(true);
  });

  it('filters resolved upstream blockers, hides active blocker metadata on done tickets, and re-surfaces on reopen', () => {
    const doneUpstream: TicketItem = {
      id: 't1',
      projectId: 'p1',
      ticketKey: 'VB-1',
      title: 'Done upstream',
      type: 'task',
      priority: 'high',
      status: 'done',
      position: 0,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: [],
      blocks: ['VB-3'],
      isBlocker: false,
      isBlocked: false,
      tasks: [{ id: 't1-1', ticketId: 't1', taskKey: 'VB-1.T1', orderIndex: 0, title: 'Sub', isDone: true, blockedBy: [] }],
    };

    const activeUpstream: TicketItem = {
      id: 't2',
      projectId: 'p1',
      ticketKey: 'VB-2',
      title: 'Active upstream',
      type: 'task',
      priority: 'high',
      status: 'in_progress',
      position: 1,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: [],
      blocks: ['VB-3', 'VB-4'],
      isBlocker: true,
      isBlocked: false,
      tasks: [
        { id: 't2-1', ticketId: 't2', taskKey: 'VB-2.T1', orderIndex: 0, title: 'Done sub', isDone: true, blockedBy: [] },
        { id: 't2-2', ticketId: 't2', taskKey: 'VB-2.T2', orderIndex: 1, title: 'Open sub', isDone: false, blockedBy: [] },
      ],
    };

    const activeDownstream: TicketItem = {
      id: 't3',
      projectId: 'p1',
      ticketKey: 'VB-3',
      title: 'Active downstream',
      type: 'task',
      priority: 'medium',
      status: 'ready',
      position: 2,
      claimedBy: null,
      blockedBy: ['VB-1', 'VB-2', 'VB-2.T1'],
      externalBlockers: ['Waiting on QA'],
      blocks: ['VB-4'],
      isBlocker: true,
      isBlocked: true,
      tasks: [
        {
          id: 't3-1',
          ticketId: 't3',
          taskKey: 'VB-3.T1',
          orderIndex: 0,
          title: 'Subtask',
          isDone: false,
          blockedBy: ['VB-1', 'VB-2.T2'],
        },
      ],
    };

    const doneDownstream: TicketItem = {
      ...activeDownstream,
      id: 't4',
      ticketKey: 'VB-4',
      status: 'done',
    };

    const allTickets = [doneUpstream, activeUpstream, activeDownstream, doneDownstream];

    // Active ticket excludes resolved VB-1 and VB-2.T1, keeps unresolved VB-2 and VB-2.T2,
    // keeps externalBlockers separate from tracked blockerRefs, and excludes done downstream VB-4 from blocks.
    const activeMeta = resolveActiveTicketBlockers(activeDownstream, allTickets);
    expect(activeMeta.isBlocked).toBe(true);
    expect(activeMeta.blockerRefs).toEqual(['VB-2', 'VB-2.T2']);
    expect(activeMeta.ticketLevelBlockers).toEqual(['VB-2']);
    expect(activeMeta.externalBlockers).toEqual(['Waiting on QA']);
    expect(activeMeta.unresolvedTaskBlockers).toEqual({ 'VB-3.T1': ['VB-2', 'VB-2.T2'] });
    expect(activeMeta.canPullToChat).toBe(false);
    expect(activeMeta.blocks).toEqual([]);
    expect(activeMeta.isBlocker).toBe(false);

    const upstreamMeta = resolveActiveTicketBlockers(activeUpstream, allTickets);
    expect(upstreamMeta.blocks).toEqual(['VB-3']);
    expect(upstreamMeta.isBlocker).toBe(true);

    // Done ticket hides all active blocker pills/warnings while DB links remain intact on the object
    const doneMeta = resolveActiveTicketBlockers(doneDownstream, allTickets);
    expect(doneMeta).toEqual({
      isBlocked: false,
      isBlocker: false,
      blockerRefs: [],
      ticketLevelBlockers: [],
      externalBlockers: [],
      blocks: [],
      unresolvedTaskBlockers: {},
      canPullToChat: true,
    });

    // Reopening the done ticket immediately re-surfaces still-unresolved blockers
    const reopenedMeta = resolveActiveTicketBlockers(
      { ...doneDownstream, status: 'in_progress' },
      allTickets,
    );
    expect(reopenedMeta.isBlocked).toBe(true);
    expect(reopenedMeta.blockerRefs).toEqual(['VB-2', 'VB-2.T2']);
    expect(reopenedMeta.externalBlockers).toEqual(['Waiting on QA']);
    expect(reopenedMeta.canPullToChat).toBe(false);
  });

  it('excludes externalBlockers from hard-locks, handles mixed intra-ticket tasks, and parses spec blocker state', () => {
    const externalOnlyTicket: TicketItem = {
      id: 't-ext',
      projectId: 'p1',
      ticketKey: 'VB-9',
      title: 'External warning only',
      type: 'task',
      priority: 'medium',
      status: 'ready',
      position: 0,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: ['Waiting on QA', '  Waiting on QA  '],
      blocks: [],
      isBlocker: false,
      isBlocked: false,
      tasks: [
        { id: 't-ext-1', ticketId: 't-ext', taskKey: 'VB-9.T1', orderIndex: 0, title: 'Do work', isDone: false, blockedBy: [] },
      ],
    };

    const externalOnlyMeta = resolveActiveTicketBlockers(externalOnlyTicket, [externalOnlyTicket]);
    expect(externalOnlyMeta.isBlocked).toBe(false);
    expect(externalOnlyMeta.blockerRefs).toEqual([]);
    expect(externalOnlyMeta.ticketLevelBlockers).toEqual([]);
    expect(externalOnlyMeta.externalBlockers).toEqual(['Waiting on QA']);
    expect(externalOnlyMeta.unresolvedTaskBlockers).toEqual({});
    expect(externalOnlyMeta.canPullToChat).toBe(true);

    const openUpstream: TicketItem = {
      id: 't-up',
      projectId: 'p1',
      ticketKey: 'VB-8',
      title: 'Open upstream',
      type: 'task',
      priority: 'high',
      status: 'in_progress',
      position: 1,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: [],
      blocks: ['VB-10'],
      isBlocker: true,
      isBlocked: false,
      tasks: [],
    };

    const mixedTicket: TicketItem = {
      id: 't-mix',
      projectId: 'p1',
      ticketKey: 'VB-10',
      title: 'Mixed T2 -> T1',
      type: 'task',
      priority: 'high',
      status: 'ready',
      position: 2,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: [],
      blocks: [],
      isBlocker: false,
      isBlocked: true,
      tasks: [
        { id: 't-mix-1', ticketId: 't-mix', taskKey: 'VB-10.T1', orderIndex: 0, title: 'First', isDone: false, blockedBy: [] },
        { id: 't-mix-2', ticketId: 't-mix', taskKey: 'VB-10.T2', orderIndex: 1, title: 'Second', isDone: false, blockedBy: ['VB-10.T1'] },
      ],
    };

    const mixedMeta = resolveActiveTicketBlockers(mixedTicket, [openUpstream, mixedTicket]);
    expect(mixedMeta.ticketLevelBlockers).toEqual([]);
    expect(mixedMeta.unresolvedTaskBlockers).toEqual({ 'VB-10.T2': ['VB-10.T1'] });
    expect(mixedMeta.isBlocked).toBe(true);
    expect(mixedMeta.canPullToChat).toBe(true);

    // When T1 is done and T2 is blocked by an open external ticket, no unblocked incomplete tasks remain
    const noUnblockedTasksMeta = resolveActiveTicketBlockers(
      {
        ...mixedTicket,
        tasks: [
          { id: 't-mix-1', ticketId: 't-mix', taskKey: 'VB-10.T1', orderIndex: 0, title: 'First', isDone: true, blockedBy: [] },
          { id: 't-mix-2', ticketId: 't-mix', taskKey: 'VB-10.T2', orderIndex: 1, title: 'Second', isDone: false, blockedBy: ['VB-10.T1', 'VB-8'] },
        ],
      },
      [openUpstream, mixedTicket],
    );
    expect(noUnblockedTasksMeta.unresolvedTaskBlockers).toEqual({ 'VB-10.T2': ['VB-8'] });
    expect(noUnblockedTasksMeta.canPullToChat).toBe(false);

    // Ticket-level blocker propagates to every incomplete subtask and locks Pull
    const ticketBlockedMeta = resolveActiveTicketBlockers(
      { ...mixedTicket, blockedBy: ['VB-8'] },
      [openUpstream, mixedTicket],
    );
    expect(ticketBlockedMeta.ticketLevelBlockers).toEqual(['VB-8']);
    expect(ticketBlockedMeta.unresolvedTaskBlockers).toEqual({
      'VB-10.T1': ['VB-8'],
      'VB-10.T2': ['VB-8', 'VB-10.T1'],
    });
    expect(ticketBlockedMeta.canPullToChat).toBe(false);

    // extractSpecBlockerState handles structuredContent (blocked ticket, blocked task, mixed unblocked)
    expect(
      extractSpecBlockerState({
        structuredContent: {
          ticketKey: 'VB-10',
          isBlocked: true,
          canPullToChat: false,
          unresolvedBlockers: ['VB-8'],
          ticketLevelBlockers: ['VB-8'],
          unresolvedTaskBlockers: { 'VB-10.T1': ['VB-8'] },
        },
        content: [{ type: 'text', text: 'VibeBoard Ref: VB-10' }],
      }),
    ).toEqual({
      ticketKey: 'VB-10',
      isBlocked: true,
      canPullToChat: false,
      unresolvedBlockers: ['VB-8'],
      ticketLevelBlockers: ['VB-8'],
      unresolvedTaskBlockers: { 'VB-10.T1': ['VB-8'] },
    });

    expect(
      extractSpecBlockerState({
        structuredContent: {
          ticketKey: 'VB-10',
          taskKey: 'VB-10.T2',
          isBlocked: true,
          canPullToChat: false,
          unresolvedBlockers: ['VB-10.T1'],
          ticketLevelBlockers: [],
          unresolvedTaskBlockers: { 'VB-10.T2': ['VB-10.T1'] },
        },
        content: [{ type: 'text', text: 'VibeBoard Ref: VB-10 / VB-10.T2' }],
      }),
    ).toEqual({
      ticketKey: 'VB-10',
      taskKey: 'VB-10.T2',
      isBlocked: true,
      canPullToChat: false,
      unresolvedBlockers: ['VB-10.T1'],
      ticketLevelBlockers: [],
      unresolvedTaskBlockers: { 'VB-10.T2': ['VB-10.T1'] },
    });

    expect(
      extractSpecBlockerState({
        structuredContent: {
          ticketKey: 'VB-10',
          isBlocked: true,
          canPullToChat: true,
          unresolvedBlockers: ['VB-10.T1'],
          ticketLevelBlockers: [],
          unresolvedTaskBlockers: { 'VB-10.T2': ['VB-10.T1'] },
        },
        content: [{ type: 'text', text: 'VibeBoard Ref: VB-10' }],
      }),
    ).toEqual({
      ticketKey: 'VB-10',
      isBlocked: true,
      canPullToChat: true,
      unresolvedBlockers: ['VB-10.T1'],
      ticketLevelBlockers: [],
      unresolvedTaskBlockers: { 'VB-10.T2': ['VB-10.T1'] },
    });

    // Fallback parsing from WARNING: BLOCKED BY line when structuredContent is absent
    expect(
      extractSpecBlockerState({
        content: [
          {
            type: 'text',
            text: 'VibeBoard Ref: VB-10\nWARNING: BLOCKED BY VB-1, VB-2.T1 — do not start until upstream blockers complete.',
          },
        ],
      }),
    ).toEqual({
      isBlocked: true,
      canPullToChat: false,
      unresolvedBlockers: ['VB-1', 'VB-2.T1'],
      ticketLevelBlockers: [],
      unresolvedTaskBlockers: {},
    });

    // Error results and plain-text specs without blocker metadata return null
    expect(
      extractSpecBlockerState({
        isError: true,
        structuredContent: { isBlocked: true, canPullToChat: false },
        content: [{ type: 'text', text: 'NOT_FOUND' }],
      }),
    ).toBeNull();

    expect(
      extractSpecBlockerState({
        content: [{ type: 'text', text: 'VibeBoard Ref: VB-10\nTicket: VB-10 — Clean' }],
      }),
    ).toBeNull();
  });

  it('evaluates live spec blocker checks for Attach/Pull and formats cascade unblock/re-block banners', () => {
    expect(evaluateLiveSpecBlockerCheck(null)).toEqual({ blocked: false, blockers: [] });
    expect(evaluateLiveSpecBlockerCheck(undefined, 'VB-10.T1')).toEqual({ blocked: false, blockers: [] });

    // Mixed T2 -> T1 ticket: Pull allowed, Attach T1 allowed, Attach T2 blocked
    const mixedSpec = extractSpecBlockerState({
      structuredContent: {
        ticketKey: 'VB-10',
        isBlocked: true,
        canPullToChat: true,
        unresolvedBlockers: ['VB-10.T1'],
        ticketLevelBlockers: [],
        unresolvedTaskBlockers: { 'VB-10.T2': ['VB-10.T1'] },
      },
    });
    expect(evaluateLiveSpecBlockerCheck(mixedSpec)).toEqual({ blocked: false, blockers: [] });
    expect(evaluateLiveSpecBlockerCheck(mixedSpec, 'VB-10.T1')).toEqual({ blocked: false, blockers: [] });
    expect(evaluateLiveSpecBlockerCheck(mixedSpec, 'VB-10.T2')).toEqual({
      blocked: true,
      blockers: ['VB-10.T1'],
    });

    // Ticket-level blocker blocks both Pull and Attach
    const ticketBlockedSpec = extractSpecBlockerState({
      structuredContent: {
        ticketKey: 'VB-10',
        isBlocked: true,
        canPullToChat: false,
        unresolvedBlockers: ['VB-8'],
        ticketLevelBlockers: ['VB-8'],
        unresolvedTaskBlockers: { 'VB-10.T1': ['VB-8'] },
      },
    });
    expect(evaluateLiveSpecBlockerCheck(ticketBlockedSpec)).toEqual({
      blocked: true,
      blockers: ['VB-8'],
    });
    expect(evaluateLiveSpecBlockerCheck(ticketBlockedSpec, 'VB-10.T1')).toEqual({
      blocked: true,
      blockers: ['VB-8'],
    });

    // All incomplete tasks blocked (no ticket-level blocker) blocks Pull
    const allTasksBlockedSpec = extractSpecBlockerState({
      structuredContent: {
        ticketKey: 'VB-10',
        isBlocked: true,
        canPullToChat: false,
        unresolvedBlockers: ['VB-8'],
        ticketLevelBlockers: [],
        unresolvedTaskBlockers: { 'VB-10.T2': ['VB-8'] },
      },
    });
    expect(evaluateLiveSpecBlockerCheck(allTasksBlockedSpec)).toEqual({
      blocked: true,
      blockers: ['VB-8'],
    });

    // Text-only WARNING: BLOCKED BY fallback blocks both Pull and Attach
    const warningOnlySpec = extractSpecBlockerState({
      content: [
        {
          type: 'text',
          text: 'VibeBoard Ref: VB-10\nWARNING: BLOCKED BY VB-1, VB-2.T1 — do not start until upstream blockers complete.',
        },
      ],
    });
    expect(evaluateLiveSpecBlockerCheck(warningOnlySpec)).toEqual({
      blocked: true,
      blockers: ['VB-1', 'VB-2.T1'],
    });
    expect(evaluateLiveSpecBlockerCheck(warningOnlySpec, 'VB-10.T1')).toEqual({
      blocked: true,
      blockers: ['VB-1', 'VB-2.T1'],
    });

    // Cascade summary extraction & banner formatting
    expect(
      extractBlockerCascadeSummary({
        isError: true,
        structuredContent: { unblockedTickets: ['VB-19'] },
      }),
    ).toEqual({
      unblockedTickets: [],
      unblockedTasks: [],
      reblockedTickets: [],
      reblockedTasks: [],
    });

    const fromTextCascade = extractBlockerCascadeSummary({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            updated: true,
            unblockedTickets: ['VB-19', 'VB-19'],
            unblockedTasks: ['VB-19.T1'],
            reblockedTickets: [],
            reblockedTasks: [],
          }),
        },
      ],
    });
    expect(fromTextCascade).toEqual({
      unblockedTickets: ['VB-19'],
      unblockedTasks: ['VB-19.T1'],
      reblockedTickets: [],
      reblockedTasks: [],
    });
    expect(formatBlockerCascadeBanner(fromTextCascade)).toEqual({
      kind: 'success',
      text: 'Unblocked VB-19, VB-19.T1.',
    });

    expect(
      formatBlockerCascadeBanner({
        unblockedTickets: [],
        unblockedTasks: [],
        reblockedTickets: ['VB-19'],
        reblockedTasks: ['VB-19.T1'],
      }),
    ).toEqual({
      kind: 'info',
      text: 'Re-blocked VB-19, VB-19.T1.',
    });

    expect(
      formatBlockerCascadeBanner({
        unblockedTickets: ['VB-19'],
        unblockedTasks: [],
        reblockedTickets: ['VB-20'],
        reblockedTasks: [],
      }),
    ).toEqual({
      kind: 'success',
      text: 'Unblocked VB-19 · Re-blocked VB-20.',
    });

    expect(
      formatBlockerCascadeBanner({
        unblockedTickets: [],
        unblockedTasks: [],
        reblockedTickets: [],
        reblockedTasks: [],
      }),
    ).toBeNull();
  });

  it('documents WARNING: BLOCKED BY and update_task cascade reporting rules in rules/AGENTS.md', async () => {
    const agentsMd = await readFile(path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('WARNING: BLOCKED BY');
    expect(agentsMd).toContain('canPullToChat');
    expect(agentsMd).toContain('get_ticket_spec');
    expect(agentsMd).toContain('unblockedTickets');
    expect(agentsMd).toContain('unblockedTasks');
    expect(agentsMd).toContain('reblockedTickets');
    expect(agentsMd).toContain('reblockedTasks');
    expect(agentsMd).toContain('forceOverride: true');
  });

  it('enforces stale-cache pre-send lock, mixed T2 -> T1 + externalBlockers transitions, and App.tsx hard-disable invariants', async () => {
    // 1. Stale 15s cache says unblocked, but live get_ticket_spec reports newly blocked
    const staleCachedTicket: TicketItem = {
      id: 't-stale',
      projectId: 'p1',
      ticketKey: 'VB-19',
      title: 'Stale cached ticket',
      type: 'task',
      priority: 'high',
      status: 'ready',
      position: 0,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: [],
      blocks: [],
      isBlocker: false,
      isBlocked: false,
      tasks: [
        { id: 't-stale-1', ticketId: 't-stale', taskKey: 'VB-19.T1', orderIndex: 0, title: 'T1', isDone: false, blockedBy: [] },
        { id: 't-stale-2', ticketId: 't-stale', taskKey: 'VB-19.T2', orderIndex: 1, title: 'T2', isDone: false, blockedBy: [] },
      ],
    };
    const staleLocal = resolveActiveTicketBlockers(staleCachedTicket, [staleCachedTicket]);
    expect(staleLocal.canPullToChat).toBe(true);
    expect(staleLocal.unresolvedTaskBlockers).toEqual({});

    const liveBlockedSpec = extractSpecBlockerState({
      structuredContent: {
        ticketKey: 'VB-19',
        isBlocked: true,
        canPullToChat: false,
        unresolvedBlockers: ['VB-18'],
        ticketLevelBlockers: ['VB-18'],
        unresolvedTaskBlockers: { 'VB-19.T2': ['VB-18'] },
      },
      content: [
        {
          type: 'text',
          text: 'VibeBoard Ref: VB-19\nWARNING: BLOCKED BY VB-18 — do not start until upstream blockers complete.',
        },
      ],
    });
    expect(evaluateLiveSpecBlockerCheck(liveBlockedSpec)).toEqual({
      blocked: true,
      blockers: ['VB-18'],
    });
    expect(evaluateLiveSpecBlockerCheck(liveBlockedSpec, 'VB-19.T2')).toEqual({
      blocked: true,
      blockers: ['VB-18'],
    });

    // 2. Mixed T2 -> T1 with externalBlockers: T1 stays workable, T1 completion clears T2, reopen re-blocks T2
    const mixedWithExternal: TicketItem = {
      id: 't-mix-ext',
      projectId: 'p1',
      ticketKey: 'VB-10',
      title: 'Mixed with external warning',
      type: 'task',
      priority: 'high',
      status: 'in_progress',
      position: 1,
      claimedBy: null,
      blockedBy: [],
      externalBlockers: ['Waiting on security review'],
      blocks: [],
      isBlocker: false,
      isBlocked: true,
      tasks: [
        { id: 't-me-1', ticketId: 't-mix-ext', taskKey: 'VB-10.T1', orderIndex: 0, title: 'T1', isDone: false, blockedBy: [] },
        { id: 't-me-2', ticketId: 't-mix-ext', taskKey: 'VB-10.T2', orderIndex: 1, title: 'T2', isDone: false, blockedBy: ['VB-10.T1'] },
      ],
    };
    const initialMeta = resolveActiveTicketBlockers(mixedWithExternal, [mixedWithExternal]);
    expect(initialMeta.externalBlockers).toEqual(['Waiting on security review']);
    expect(initialMeta.unresolvedTaskBlockers['VB-10.T1']).toBeUndefined();
    expect(initialMeta.unresolvedTaskBlockers).toEqual({ 'VB-10.T2': ['VB-10.T1'] });
    expect(initialMeta.canPullToChat).toBe(true);

    const t1DoneTicket: TicketItem = {
      ...mixedWithExternal,
      tasks: [
        { ...mixedWithExternal.tasks[0]!, isDone: true },
        mixedWithExternal.tasks[1]!,
      ],
    };
    const afterT1Done = resolveActiveTicketBlockers(t1DoneTicket, [t1DoneTicket]);
    expect(afterT1Done.unresolvedTaskBlockers).toEqual({});
    expect(afterT1Done.isBlocked).toBe(false);
    expect(afterT1Done.canPullToChat).toBe(true);

    const afterT1Reopen = resolveActiveTicketBlockers(mixedWithExternal, [mixedWithExternal]);
    expect(afterT1Reopen.unresolvedTaskBlockers).toEqual({ 'VB-10.T2': ['VB-10.T1'] });
    expect(afterT1Reopen.isBlocked).toBe(true);
    expect(afterT1Reopen.canPullToChat).toBe(true);

    // 3. structuredContent cascade extraction & task-only / ticket-only banner formatting
    const fromStructuredCascade = extractBlockerCascadeSummary({
      structuredContent: {
        updated: true,
        unblockedTickets: ['VB-20', 'VB-20'],
        unblockedTasks: ['VB-10.T2', 'VB-10.T2'],
        reblockedTickets: [],
        reblockedTasks: [],
      },
    });
    expect(fromStructuredCascade).toEqual({
      unblockedTickets: ['VB-20'],
      unblockedTasks: ['VB-10.T2'],
      reblockedTickets: [],
      reblockedTasks: [],
    });
    expect(
      formatBlockerCascadeBanner({
        unblockedTickets: [],
        unblockedTasks: ['VB-10.T2'],
        reblockedTickets: [],
        reblockedTasks: [],
      }),
    ).toEqual({ kind: 'success', text: 'Unblocked VB-10.T2.' });
    expect(
      formatBlockerCascadeBanner({
        unblockedTickets: [],
        unblockedTasks: [],
        reblockedTickets: ['VB-20'],
        reblockedTasks: [],
      }),
    ).toEqual({ kind: 'info', text: 'Re-blocked VB-20.' });

    // 4. App.tsx live pre-send check & hard-disable invariants (zero override bypass)
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    const attachStart = appSource.indexOf('const handleAttachContext =');
    const pullStart = appSource.indexOf('const handlePullIntoCurrentChat =');
    const pullEnd = appSource.indexOf('const sprintFilteredTickets =', pullStart);
    expect(attachStart).toBeGreaterThan(-1);
    expect(pullStart).toBeGreaterThan(attachStart);
    expect(pullEnd).toBeGreaterThan(pullStart);

    const attachBody = appSource.slice(attachStart, pullStart);
    const pullBody = appSource.slice(pullStart, pullEnd);

    expect(attachBody).toContain('evaluateLiveSpecBlockerCheck');
    expect(attachBody.indexOf('evaluateLiveSpecBlockerCheck')).toBeLessThan(
      attachBody.indexOf('app.updateModelContext'),
    );
    expect(attachBody).not.toContain('setOverrideModal');

    expect(pullBody).toContain('evaluateLiveSpecBlockerCheck');
    expect(pullBody.indexOf('evaluateLiveSpecBlockerCheck')).toBeLessThan(
      pullBody.indexOf('app.sendMessage'),
    );
    expect(pullBody).not.toContain('setOverrideModal');

    expect(appSource).toContain('disabled={isTaskBlocked}');
    expect(appSource).toContain('disabled={isPullBlocked ||');
    expect(appSource).toContain('disabled={isAttachDisabled}');
  });

  it('resolves preferred project IDs and ignores stale or re-delivered open_vibeboard payloads', () => {
    const projects: ProjectSummary[] = [
      { id: 'proj-vb', slug: 'vibeboard', name: 'VibeBoard', keyPrefix: 'VB' },
      { id: 'proj-al', slug: 'alpha', name: 'Alpha', keyPrefix: 'AL' },
    ];

    expect(resolveProjectIdFromList(projects, ['proj-al', 'proj-vb'])).toBe('proj-al');
    expect(resolveProjectIdFromList(projects, ['', 'al'])).toBe('proj-al');
    expect(resolveProjectIdFromList(projects, ['deleted-proj', 'alpha'])).toBe('proj-al');
    expect(resolveProjectIdFromList(projects, ['deleted-proj'])).toBe('proj-vb');

    const basePayload: OpenVibeBoardPayload = {
      openId: 'open-1',
      explicitProjectRequested: false,
      configured: true,
      config: {
        workerUrl: 'https://worker.example.com',
        hasApiKey: true,
        maskedApiKey: 'vb_...1234',
        source: 'env',
        configPath: '/tmp/config.json',
      },
      projects,
      selectedProjectId: 'proj-vb',
      board: null,
      focusedTicketKey: null,
      connectionError: null,
    };

    // Initial load with no active project is accepted
    expect(
      shouldIgnoreIncomingOpenPayload({
        payload: basePayload,
        seenOpenIds: new Set(),
        activeProjectId: '',
        isConfigured: false,
      }),
    ).toBe(false);

    // Re-delivered cached toolResult with same openId (e.g. after attach/pull) is ignored
    expect(
      shouldIgnoreIncomingOpenPayload({
        payload: basePayload,
        seenOpenIds: new Set(['open-1']),
        activeProjectId: 'proj-al',
        isConfigured: true,
      }),
    ).toBe(true);

    // Non-explicit payload targeting a different project while active project still exists is ignored
    expect(
      shouldIgnoreIncomingOpenPayload({
        payload: { ...basePayload, openId: 'open-2', selectedProjectId: 'proj-vb' },
        seenOpenIds: new Set(['open-1']),
        activeProjectId: 'proj-al',
        isConfigured: true,
      }),
    ).toBe(true);

    // Allowed if active project no longer exists in projects list
    expect(
      shouldIgnoreIncomingOpenPayload({
        payload: {
          ...basePayload,
          openId: 'open-3',
          projects: [projects[0]!],
          selectedProjectId: 'proj-vb',
        },
        seenOpenIds: new Set(['open-1']),
        activeProjectId: 'proj-al',
        isConfigured: true,
      }),
    ).toBe(false);

    // Allowed on fresh explicit open_vibeboard({ projectId })
    expect(
      shouldIgnoreIncomingOpenPayload({
        payload: {
          ...basePayload,
          openId: 'open-4',
          explicitProjectRequested: true,
          selectedProjectId: 'proj-vb',
        },
        seenOpenIds: new Set(['open-1']),
        activeProjectId: 'proj-al',
        isConfigured: true,
      }),
    ).toBe(false);
  });
});

function makeSprint(
  overrides: Partial<SprintSummary> & Pick<SprintSummary, 'id' | 'name'>,
): SprintSummary {
  return {
    projectId: 'proj-vb',
    status: 'active',
    orderIndex: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTicket(
  overrides: Partial<TicketItem> & Pick<TicketItem, 'id' | 'ticketKey'>,
): TicketItem {
  return {
    projectId: 'proj-vb',
    sprintId: null,
    title: overrides.ticketKey,
    type: 'task',
    priority: 'medium',
    status: 'ready',
    position: 0,
    claimedBy: null,
    blockedBy: [],
    externalBlockers: [],
    blocks: [],
    isBlocker: false,
    isBlocked: false,
    tasks: [],
    ...overrides,
  };
}

describe('Side Pane sprint queue, autohide, filtering & auto-advance helpers', () => {
  it('ranks open sprints oldest-first, completed newest-first, formats labels, and preserves raw sprint.name', () => {
    expect(isCompletedSprintStatus('active')).toBe(false);
    expect(isCompletedSprintStatus('planned')).toBe(false);
    expect(isCompletedSprintStatus('completed')).toBe(true);
    expect(isCompletedSprintStatus('archived')).toBe(true);

    const s1 = makeSprint({
      id: 's1',
      name: 'SPRINT 1',
      status: 'active',
      orderIndex: 1,
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    const s2 = makeSprint({
      id: 's2',
      name: 'Sprint Two',
      status: 'planned',
      orderIndex: 1,
      createdAt: '2026-02-02T00:00:00.000Z',
    });
    const s3 = makeSprint({
      id: 's3',
      name: 'Sprint Three',
      status: 'active',
      orderIndex: 2,
    });
    const sDoneOld = makeSprint({
      id: 's-done-old',
      name: 'Old Done',
      status: 'completed',
      orderIndex: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const sArchNew = makeSprint({
      id: 's-arch-new',
      name: 'New Archive',
      status: 'archived',
      orderIndex: 0,
      createdAt: '2026-01-05T00:00:00.000Z',
    });

    const input = [s3, sDoneOld, s2, sArchNew, s1];
    const ranked = partitionAndRankSprints(input);

    expect(input.map((s) => s.id)).toEqual(['s3', 's-done-old', 's2', 's-arch-new', 's1']);
    expect(ranked.open.map((r) => [r.sprint.id, r.queueRank, r.displayLabel])).toEqual([
      ['s1', 1, '1. SPRINT 1'],
      ['s2', 2, '2. Sprint Two'],
      ['s3', 3, '3. Sprint Three'],
    ]);
    expect(ranked.completed.map((r) => [r.sprint.id, r.queueRank, r.displayLabel])).toEqual([
      ['s-arch-new', null, '✓ New Archive'],
      ['s-done-old', null, '✓ Old Done'],
    ]);

    expect(formatSprintOptionLabel(ranked.open[0]!)).toBe('1. SPRINT 1 (active)');
    expect(formatSprintOptionLabel(s2, 2)).toBe('2. Sprint Two (planned)');
    expect(formatSprintOptionLabel(ranked.completed[0]!)).toBe('✓ New Archive (archived)');
    expect(formatSprintOptionLabel({ ...s1, status: 'completed' }, 1)).toBe('✓ SPRINT 1 (completed)');

    expect(formatSprintDisplayLabel(s1, null)).toBe('SPRINT 1');
    expect(formatSprintDisplayLabel(s1, 0)).toBe('SPRINT 1');
    expect(formatSprintDisplayLabel(s1, 2.9)).toBe('2. SPRINT 1');

    // Raw sprint.name remains untouched for rename/delete dialogs
    expect(s1.name).toBe('SPRINT 1');
    expect(sDoneOld.name).toBe('Old Done');

    // Dynamic re-ranking when #1 transitions to completed
    const reranked = partitionAndRankSprints([
      s3,
      sDoneOld,
      s2,
      sArchNew,
      { ...s1, status: 'completed' },
    ]);
    expect(reranked.open.map((r) => [r.sprint.id, r.queueRank, formatSprintOptionLabel(r)])).toEqual([
      ['s2', 1, '1. Sprint Two (planned)'],
      ['s3', 2, '2. Sprint Three (active)'],
    ]);
    expect(reranked.completed[0]?.sprint.id).toBe('s1');
    expect(reranked.completed[0]?.displayLabel).toBe('✓ SPRINT 1');
  });

  it('autohides completed/archived sprints by default and reveals or hides them with the toggle', () => {
    const s1 = makeSprint({ id: 's1', name: 'Open 1', status: 'active', orderIndex: 1 });
    const s2 = makeSprint({ id: 's2', name: 'Open 2', status: 'planned', orderIndex: 2 });
    const sDone = makeSprint({ id: 's-done', name: 'Done', status: 'completed', orderIndex: 0 });
    const sArch = makeSprint({ id: 's-arch', name: 'Archived', status: 'archived', orderIndex: -1 });
    const sprints = [s1, s2, sDone, sArch];

    const partitioned = partitionAndRankSprints(sprints);
    expect(partitioned.open.map((r) => r.sprint.id)).toEqual(['s1', 's2']);
    expect(partitioned.all.map((r) => r.sprint.id)).toEqual(['s1', 's2', 's-done', 's-arch']);

    // showCompleted = false preserves 'all', 'backlog', and open sprints, but never keeps hidden completed sprints
    expect(resolveVisibleSprintSelection('all', sprints, false)).toBe('all');
    expect(resolveVisibleSprintSelection('backlog', sprints, false)).toBe('backlog');
    expect(resolveVisibleSprintSelection('s2', sprints, false)).toBe('s2');
    expect(resolveVisibleSprintSelection('s-done', sprints, false)).toBe('s1');
    expect(resolveVisibleSprintSelection('s-arch', sprints, false)).toBe('s1');

    // showCompleted = true preserves revealed completed/archived sprint selections
    expect(resolveVisibleSprintSelection('s-done', sprints, true)).toBe('s-done');
    expect(resolveVisibleSprintSelection('s-arch', sprints, true)).toBe('s-arch');

    // Toggling showCompleted OFF while viewing a completed sprint auto-advances to #1 open sprint
    expect(resolveVisibleSprintSelection('s-done', sprints, false)).toBe('s1');
  });

  it('scopes All Open Sprints vs. All Sprints, backlog, and specific sprint ticket filtering', () => {
    const sOpenActive = makeSprint({ id: 's-active', name: 'Active', status: 'active', orderIndex: 1 });
    const sOpenPlanned = makeSprint({ id: 's-planned', name: 'Planned', status: 'planned', orderIndex: 2 });
    const sDone = makeSprint({ id: 's-done', name: 'Done', status: 'completed', orderIndex: 0 });
    const sArch = makeSprint({ id: 's-arch', name: 'Archived', status: 'archived', orderIndex: -1 });
    const sprints = [sOpenActive, sOpenPlanned, sDone, sArch];

    const tActive = makeTicket({ id: 't1', ticketKey: 'VB-1', sprintId: 's-active' });
    const tPlanned = makeTicket({ id: 't2', ticketKey: 'VB-2', sprintId: 's-planned' });
    const tDone = makeTicket({ id: 't3', ticketKey: 'VB-3', sprintId: 's-done' });
    const tArch = makeTicket({ id: 't4', ticketKey: 'VB-4', sprintId: 's-arch' });
    const tBacklogNull = makeTicket({ id: 't5', ticketKey: 'VB-5', sprintId: null });
    const tBacklogUndef = makeTicket({ id: 't6', ticketKey: 'VB-6', sprintId: undefined });
    const tickets = [tActive, tPlanned, tDone, tArch, tBacklogNull, tBacklogUndef];

    // All Open Sprints (showCompleted = false): open sprints + unassigned backlog, excluding completed/archived
    expect(
      filterTicketsForSprintSelection(tickets, sprints, 'all', false).map((t) => t.ticketKey),
    ).toEqual(['VB-1', 'VB-2', 'VB-5', 'VB-6']);

    // All Sprints (showCompleted = true): all tickets
    expect(
      filterTicketsForSprintSelection(tickets, sprints, 'all', true).map((t) => t.ticketKey),
    ).toEqual(['VB-1', 'VB-2', 'VB-3', 'VB-4', 'VB-5', 'VB-6']);

    // Unassigned / Backlog
    expect(
      filterTicketsForSprintSelection(tickets, sprints, 'backlog', false).map((t) => t.ticketKey),
    ).toEqual(['VB-5', 'VB-6']);
    expect(
      filterTicketsForSprintSelection(tickets, sprints, 'backlog', true).map((t) => t.ticketKey),
    ).toEqual(['VB-5', 'VB-6']);

    // Specific sprint ID
    expect(
      filterTicketsForSprintSelection(tickets, sprints, 's-done', true).map((t) => t.ticketKey),
    ).toEqual(['VB-3']);
    expect(
      filterTicketsForSprintSelection(tickets, sprints, 's-planned', false).map((t) => t.ticketKey),
    ).toEqual(['VB-2']);
  });

  it('falls back to "all" when 0 open sprints exist', () => {
    const sDone = makeSprint({ id: 's-done', name: 'Done', status: 'completed', orderIndex: 1 });
    const sArch = makeSprint({ id: 's-arch', name: 'Archived', status: 'archived', orderIndex: 0 });
    const sPlanned = makeSprint({ id: 's-planned', name: 'Planned', status: 'planned', orderIndex: 2 });

    expect(pickDefaultSprintId([])).toBe('all');
    expect(pickDefaultSprintId([sDone, sArch])).toBe('all');
    expect(pickDefaultSprintId([sDone, sPlanned])).toBe('s-planned');

    expect(resolveVisibleSprintSelection(null, [sDone, sArch], false)).toBe('all');
    expect(resolveVisibleSprintSelection(undefined, [], false)).toBe('all');
    expect(resolveVisibleSprintSelection('s-done', [sDone, sArch], false)).toBe('all');
  });

  it('auto-advances on local completion, remote completion, final-sprint completion, and deleted sprint', () => {
    const s1 = makeSprint({ id: 's1', name: 'Sprint 1', status: 'active', orderIndex: 1 });
    const s2 = makeSprint({ id: 's2', name: 'Sprint 2', status: 'planned', orderIndex: 2 });
    const s3 = makeSprint({ id: 's3', name: 'Sprint 3', status: 'active', orderIndex: 3 });

    // Local completion (handleCompleteSprint -> refreshBoard): s1 becomes completed while showCompleted = false
    const afterLocalComplete: SprintSummary[] = [
      { ...s1, status: 'completed' },
      s2,
      s3,
    ];
    expect(resolveVisibleSprintSelection('s1', afterLocalComplete, false)).toBe('s2');

    // Remote completion (15s poll refreshBoard): selected s2 becomes archived remotely
    const afterRemoteComplete: SprintSummary[] = [
      { ...s1, status: 'completed' },
      { ...s2, status: 'archived' },
      s3,
    ];
    expect(resolveVisibleSprintSelection('s2', afterRemoteComplete, false)).toBe('s3');
    // If user had Show completed ON, stay on the completed/archived sprint
    expect(resolveVisibleSprintSelection('s2', afterRemoteComplete, true)).toBe('s2');

    // Completing the final open sprint falls back to 'all' when showCompleted = false
    const allCompleted: SprintSummary[] = [
      { ...s1, status: 'completed' },
      { ...s2, status: 'archived' },
      { ...s3, status: 'completed' },
    ];
    expect(resolveVisibleSprintSelection('s3', allCompleted, false)).toBe('all');

    // Missing / deleted sprint advances to #1 open sprint (or 'all' if none remain)
    expect(resolveVisibleSprintSelection('s-deleted', [s2, s3], false)).toBe('s2');
    expect(resolveVisibleSprintSelection('s-deleted', allCompleted, false)).toBe('all');

    // Switching from a board with active sprints to a board with no sprints or only completed sprints
    expect(resolveVisibleSprintSelection(null, [], false)).toBe('all');
    expect(resolveVisibleSprintSelection(null, [s1].map((s) => ({ ...s, status: 'completed' as const })), false)).toBe('all');
  });

  it('depends on local @vibeboard workspace packages, has zero external connectDomains, and no fetch in the local vault client', async () => {
    const pkgRaw = await readFile(path.join(PLUGIN_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    // The plugin now runs 100% locally against @vibeboard/vault-store.
    expect(pkg.dependencies?.['@vibeboard/shared']).toBe('*');
    expect(pkg.dependencies?.['@vibeboard/vault-store']).toBe('*');
    expect(pkg.scripts?.['start:ui']).toBeUndefined();

    const serverSource = await readFile(path.join(PLUGIN_ROOT, 'src', 'server.ts'), 'utf8');
    expect(serverSource).not.toContain('connectDomains');

    // Zero network usage in the local vault backend.
    const clientSource = await readFile(path.join(PLUGIN_ROOT, 'src', 'vibeboard_client.ts'), 'utf8');
    expect(clientSource).not.toMatch(/\bfetch\(/);
    expect(clientSource).not.toContain('workerUrl');
    expect(clientSource).not.toContain('apiKey');
    expect(clientSource).not.toContain('Authorization');

    const configSource = await readFile(path.join(PLUGIN_ROOT, 'src', 'config.ts'), 'utf8');
    expect(configSource).not.toContain('workerUrl');
    expect(configSource).not.toContain('apiKey');
    expect(configSource).toContain('VIBEBOARD_VAULT_PATH');
  });

  it('supports conditional get_board polling with ifVersion and includeLogs: false', async () => {
    const unchangedPayload = extractStructuredPayload<{ unchanged: true; version?: number }>({
      structuredContent: { unchanged: true, version: 7 },
    });
    expect(unchangedPayload).toEqual({ unchanged: true, version: 7 });

    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    expect(appSource).toContain('includeLogs: false');
    expect(appSource).toContain('if (isBackground && boardVersionRef.current !== null)');
    expect(appSource).toContain('args.ifVersion = boardVersionRef.current');
    expect(appSource).toContain("if (payload && 'unchanged' in payload && payload.unchanged)");
  });

  it('guards against false unconfigured state on startup/config errors and falls back on legacy VALIDATION_ERROR', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    expect(appSource).toContain('if (cfgRes.isError)');
    expect(appSource).toContain('setConfigLoadFailed(true)');
    expect(appSource).toContain('{((!loading && !configured && !configLoadFailed) || showSettings) && (');
    expect(appSource).toContain("extractConnectionError(res).code === 'VALIDATION_ERROR'");
    expect(appSource).toContain("await callTool('get_board', { projectId: targetProject })");
  });

  it('audits delete_ticket scope: 1-click for empty tickets, typed key for tasks/active/downstream', () => {
    const emptyTicket = makeTestTicket({ ticketKey: 'VB-1' });

    const emptyAudit = auditDeleteTicket(emptyTicket, [emptyTicket]);
    expect(emptyAudit).toEqual({
      taskCount: 0,
      isInProgressOrDone: false,
      claimedBy: null,
      downstreamTickets: [],
      requiresTypedKey: false,
    });

    // Any subtask => typed key confirmation required
    const withTasks = makeTestTicket({
      ticketKey: 'VB-2',
      tasks: [makeTestTask('id-VB-2', 'VB-2.T1', { title: 'Subtask' })],
    });
    const withTasksAudit = auditDeleteTicket(withTasks, [withTasks]);
    expect(withTasksAudit.taskCount).toBe(1);
    expect(withTasksAudit.requiresTypedKey).toBe(true);

    // in_progress / done => typed key confirmation required; other statuses do not
    const inProgressAudit = auditDeleteTicket(
      makeTestTicket({ ticketKey: 'VB-3', status: 'in_progress' }),
      [],
    );
    expect(inProgressAudit.isInProgressOrDone).toBe(true);
    expect(inProgressAudit.requiresTypedKey).toBe(true);

    const doneAudit = auditDeleteTicket(makeTestTicket({ ticketKey: 'VB-4', status: 'done' }), []);
    expect(doneAudit.isInProgressOrDone).toBe(true);
    expect(doneAudit.requiresTypedKey).toBe(true);

    const inReviewAudit = auditDeleteTicket(
      makeTestTicket({ ticketKey: 'VB-5', status: 'in_review' }),
      [],
    );
    expect(inReviewAudit.isInProgressOrDone).toBe(false);
    expect(inReviewAudit.requiresTypedKey).toBe(false);

    // claimedBy is surfaced for the warning badge but does not force a typed key by itself
    const claimedAudit = auditDeleteTicket(
      makeTestTicket({ ticketKey: 'VB-6', claimedBy: 'agent-7' }),
      [],
    );
    expect(claimedAudit.claimedBy).toBe('agent-7');
    expect(claimedAudit.requiresTypedKey).toBe(false);

    // Downstream blockers (ticket-level + case-insensitive task-level) force a typed key
    const target = makeTestTicket({
      ticketKey: 'VB-7',
      tasks: [makeTestTask('id-VB-7', 'VB-7.T2', { orderIndex: 1 })],
    });
    const blockedByTicketKey = makeTestTicket({ ticketKey: 'VB-8', blockedBy: ['vb-7'] });
    const blockedByTaskKey = makeTestTicket({
      ticketKey: 'VB-9',
      tasks: [makeTestTask('id-VB-9', 'VB-9.T1', { blockedBy: ['vb-7.t2'] })],
    });
    const unrelated = makeTestTicket({ ticketKey: 'VB-10', blockedBy: ['VB-99'] });
    const selfReferencing = makeTestTicket({
      ticketKey: 'VB-7',
      blockedBy: ['VB-7'],
    });

    const downstreamAudit = auditDeleteTicket(target, [
      target,
      selfReferencing,
      blockedByTicketKey,
      blockedByTaskKey,
      unrelated,
    ]);
    expect(downstreamAudit.downstreamTickets).toEqual(['VB-8', 'VB-9']);
    expect(downstreamAudit.requiresTypedKey).toBe(true);
  });

  it('audits delete_task scope: last task, parent status/claim, and sibling/cross-ticket downstream refs', () => {
    const ticket = makeTestTicket({
      ticketKey: 'VB-20',
      status: 'in_progress',
      claimedBy: 'agent-7',
      tasks: [
        makeTestTask('id-VB-20', 'VB-20.T1', { orderIndex: 0 }),
        makeTestTask('id-VB-20', 'VB-20.T2', { orderIndex: 1 }),
      ],
    });
    const siblingBlocked = makeTestTask('id-VB-20', 'VB-20.T1', {
      orderIndex: 0,
      blockedBy: ['vb-20.t2'],
    });
    const ticketWithSibling = { ...ticket, tasks: [siblingBlocked, ticket.tasks[1]!] };
    const crossTicket = makeTestTicket({
      ticketKey: 'VB-21',
      tasks: [makeTestTask('id-VB-21', 'VB-21.T1', { blockedBy: ['VB-20.T2'] })],
    });
    const crossTicketLevel = makeTestTicket({ ticketKey: 'VB-22', blockedBy: ['vb-20.t2'] });
    const unrelated = makeTestTicket({ ticketKey: 'VB-23', blockedBy: ['VB-20.T1'] });

    const target = ticketWithSibling.tasks[1]!;
    const audit = auditDeleteTask(ticketWithSibling, target, [
      ticketWithSibling,
      crossTicket,
      crossTicketLevel,
      unrelated,
    ]);

    expect(audit.isLastTask).toBe(false);
    expect(audit.isDone).toBe(false);
    expect(audit.parentStatus).toBe('in_progress');
    expect(audit.claimedBy).toBe('agent-7');
    // Sibling task key + cross-ticket task key + cross-ticket ticket key; never the deleted key itself.
    expect(audit.downstreamRefs).toEqual(['VB-20.T1', 'VB-21.T1', 'VB-22']);
    expect(audit.downstreamRefs).not.toContain('VB-20.T2');

    // Deleting the only task of a ticket flags isLastTask and mirrors the done/parent state.
    const soloTicket = makeTestTicket({
      ticketKey: 'VB-30',
      status: 'done',
      tasks: [makeTestTask('id-VB-30', 'VB-30.T1', { isDone: true })],
    });
    const soloAudit = auditDeleteTask(soloTicket, soloTicket.tasks[0]!, [soloTicket]);
    expect(soloAudit.isLastTask).toBe(true);
    expect(soloAudit.isDone).toBe(true);
    expect(soloAudit.parentStatus).toBe('done');
    expect(soloAudit.claimedBy).toBeNull();
    expect(soloAudit.downstreamRefs).toEqual([]);

    // Self-referencing tasks are excluded from downstream refs.
    const selfRefTicket = makeTestTicket({
      ticketKey: 'VB-31',
      tasks: [
        makeTestTask('id-VB-31', 'VB-31.T1', { blockedBy: ['VB-31.T1'] }),
        makeTestTask('id-VB-31', 'VB-31.T2', { orderIndex: 1 }),
      ],
    });
    const selfRefAudit = auditDeleteTask(selfRefTicket, selfRefTicket.tasks[0]!, [selfRefTicket]);
    expect(selfRefAudit.downstreamRefs).toEqual([]);
    expect(selfRefAudit.isLastTask).toBe(false);
  });

  it('wires delete_ticket and delete_task confirmation modals into App.tsx and the built UI bundle', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');

    expect(appSource).toContain("callTool('delete_ticket'");
    expect(appSource).toContain("callTool('delete_task'");
    expect(appSource).toContain('aria-labelledby="vb-delete-ticket-title"');
    expect(appSource).toContain('aria-labelledby="vb-delete-task-title"');
    expect(appSource).toContain('id="vb-delete-ticket-key-input"');
    expect(appSource).toContain('className="vb-task-delete-btn"');
    expect(appSource).toContain('aria-label={`Delete ticket ${ticket.ticketKey}`}');
    expect(appSource).toContain('aria-label={`Delete task ${task.taskKey}`}');

    // Polling must pause while either delete modal is open.
    const modalRefStart = appSource.indexOf('modalOpenRef.current = Boolean(');
    const modalRefEnd = appSource.indexOf('}, [', modalRefStart);
    expect(modalRefStart).toBeGreaterThan(-1);
    const modalRefBody = appSource.slice(modalRefStart, modalRefEnd);
    expect(modalRefBody).toContain('deleteTicketTarget');
    expect(modalRefBody).toContain('deleteTaskTarget');

    const html = await readFile(path.join(PLUGIN_ROOT, 'assets', 'app.html'), 'utf8');
    expect(html).toContain('delete_ticket');
    expect(html).toContain('delete_task');
    expect(html).toContain('vb-delete-ticket-key-input');
    expect(html).toContain('vb-task-delete-btn');
    expect(html).not.toMatch(/<script[^>]+src=/i);
  });
});

function makeTestRun(overrides: Partial<ActiveRunSummary> = {}): ActiveRunSummary {
  return {
    runId: 'run-1',
    projectId: 'proj-1',
    scope: 'sprint',
    sprintId: 'sp-1',
    status: 'running',
    rolloverCount: 0,
    maxRollovers: 10,
    pausedItems: [],
    startedAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:05:00.000Z',
    ...overrides,
  };
}

describe('VB-32.T1 Active Run Banner types, helpers & App wiring', () => {
  it('supports ProjectSummary.antigravityProjectId and BoardSnapshot.activeRun shapes', () => {
    const project: ProjectSummary = {
      id: 'proj-1',
      slug: 'vibeboard',
      name: 'VibeBoard',
      keyPrefix: 'VB',
      repoPath: 'd:/GitHub/vibe-board-studio',
      antigravityProjectId: 'agy-proj-123',
    };
    const run = makeTestRun({
      scope: 'ticket',
      ticketKey: 'VB-32',
      sprintId: undefined,
      pausedItems: [
        {
          ticketKey: 'VB-32',
          taskKey: 'VB-32.T1',
          kind: 'blocker',
          reason: 'Waiting for upstream dependency',
          pausedAt: '2026-12-28T00:06:00.000Z',
        },
      ],
    });
    const snapshot: BoardSnapshot = {
      project,
      sprints: [],
      tickets: [],
      activeRun: run,
      version: 1,
      generatedAt: '2026-12-28T00:06:00.000Z',
    };

    expect(snapshot.project.antigravityProjectId).toBe('agy-proj-123');
    expect(snapshot.project.repoPath).toBe('d:/GitHub/vibe-board-studio');
    expect(snapshot.activeRun?.runId).toBe('run-1');
    expect(snapshot.activeRun?.pausedItems[0]?.kind).toBe('blocker');
  });

  it('computes active run progress for ticket and sprint scopes', () => {
    const ticketWithTasks = makeTestTicket({
      ticketKey: 'VB-32',
      sprintId: 'sp-1',
      status: 'in_progress',
      tasks: [
        makeTestTask('id-VB-32', 'VB-32.T1', { isDone: true }),
        makeTestTask('id-VB-32', 'VB-32.T2', { isDone: false }),
        makeTestTask('id-VB-32', 'VB-32.T3', { isDone: false }),
      ],
    });
    const ticketNoTasksDone = makeTestTicket({
      ticketKey: 'VB-33',
      sprintId: 'sp-1',
      status: 'done',
      tasks: [],
    });
    const ticketNoTasksOpen = makeTestTicket({
      ticketKey: 'VB-34',
      sprintId: 'sp-1',
      status: 'ready',
      tasks: [],
    });
    const tickets = [ticketWithTasks, ticketNoTasksDone, ticketNoTasksOpen];

    expect(
      computeActiveRunProgress(makeTestRun({ scope: 'ticket', ticketKey: 'vb-32' }), tickets),
    ).toEqual({
      completed: 1,
      total: 3,
      unit: 'tasks',
      percent: 33,
      label: '1/3 tasks',
    });

    expect(
      computeActiveRunProgress(makeTestRun({ scope: 'ticket', ticketKey: 'VB-33' }), tickets),
    ).toEqual({
      completed: 1,
      total: 1,
      unit: 'tickets',
      percent: 100,
      label: '1/1 ticket',
    });

    expect(
      computeActiveRunProgress(makeTestRun({ scope: 'ticket', ticketKey: 'VB-34' }), tickets),
    ).toEqual({
      completed: 0,
      total: 1,
      unit: 'tickets',
      percent: 0,
      label: '0/1 ticket',
    });

    expect(
      computeActiveRunProgress(
        makeTestRun({ scope: 'ticket', ticketKey: 'VB-999', status: 'running' }),
        tickets,
      ),
    ).toEqual({
      completed: 0,
      total: 0,
      unit: 'tasks',
      percent: 0,
      label: '0/0 tasks',
    });

    expect(
      computeActiveRunProgress(
        makeTestRun({ scope: 'ticket', ticketKey: 'VB-999', status: 'completed' }),
        tickets,
      ),
    ).toEqual({
      completed: 0,
      total: 0,
      unit: 'tasks',
      percent: 100,
      label: 'Completed',
    });

    expect(
      computeActiveRunProgress(makeTestRun({ scope: 'sprint', sprintId: 'sp-1' }), tickets),
    ).toEqual({
      completed: 1,
      total: 3,
      unit: 'tickets',
      percent: 33,
      label: '1/3 tickets',
    });

    expect(
      computeActiveRunProgress(
        makeTestRun({ scope: 'sprint', sprintId: 'sp-empty', status: 'running' }),
        tickets,
      ),
    ).toEqual({
      completed: 0,
      total: 0,
      unit: 'tickets',
      percent: 0,
      label: '0/0 tickets',
    });
  });

  it('formats scope, status, rollover, and paused item labels', () => {
    const sprints: SprintSummary[] = [
      { id: 'sp-1', projectId: 'proj-1', name: 'Sprint 9', status: 'active', orderIndex: 0 },
    ];

    expect(formatRunScopeLabel(makeTestRun({ scope: 'ticket', ticketKey: 'VB-32' }), sprints)).toBe(
      'Ticket VB-32',
    );
    expect(formatRunScopeLabel(makeTestRun({ scope: 'sprint', sprintId: 'sp-1' }), sprints)).toBe(
      'Sprint: Sprint 9',
    );
    expect(formatRunScopeLabel(makeTestRun({ scope: 'sprint', sprintId: 'sp-x' }), sprints)).toBe(
      'Sprint: sp-x',
    );

    expect(formatRunStatusLabel(makeTestRun({ status: 'running' }))).toBe('Running');
    expect(
      formatRunStatusLabel(
        makeTestRun({ status: 'running', stopRequestedAt: '2026-12-28T00:10:00.000Z' }),
      ),
    ).toBe('Stopping…');
    expect(formatRunStatusLabel(makeTestRun({ status: 'paused' }))).toBe('Paused');
    expect(formatRunStatusLabel(makeTestRun({ status: 'stopped' }))).toBe('Stopped');
    expect(formatRunStatusLabel(makeTestRun({ status: 'completed' }))).toBe('Completed');

    expect(formatRunRolloverLabel(makeTestRun({ rolloverCount: 0, maxRollovers: 10 }))).toBe(
      '0/10',
    );
    expect(formatRunRolloverLabel(makeTestRun({ rolloverCount: 3, maxRollovers: 10 }))).toBe(
      '3/10',
    );
    expect(formatRunRolloverLabel(makeTestRun({ rolloverCount: 2, maxRollovers: 5 }))).toBe('2/5');
    expect(formatRunRolloverLabel(makeTestRun({ rolloverCount: -1, maxRollovers: -2 }))).toBe(
      '0/10',
    );

    expect(formatPausedItemKindLabel('blocker')).toBe('Blocker');
    expect(formatPausedItemKindLabel('decision_needed')).toBe('Decision needed');
    expect(formatPausedItemKindLabel('verify_failed')).toBe('Verify failed');
    expect(formatPausedItemKindLabel('dirty_tree')).toBe('Dirty tree');
    expect(formatPausedItemKindLabel('rollover_limit')).toBe('Rollover limit');
    expect(formatPausedItemKindLabel('chat_ended')).toBe('Chat ended');
    expect(formatPausedItemKindLabel('executor_error')).toBe('Executor error');
    expect(formatPausedItemKindLabel('other')).toBe('Paused');
  });

  it('resolves run control availability across all statuses', () => {
    expect(getActiveRunControlAvailability(makeTestRun({ status: 'running' }))).toEqual({
      canStop: true,
      canResume: false,
      canDismiss: false,
      stopLabel: 'Stop Run',
      forceStopOnClick: false,
    });

    expect(
      getActiveRunControlAvailability(
        makeTestRun({ status: 'running', stopRequestedAt: '2026-12-28T00:10:00.000Z' }),
      ),
    ).toEqual({
      canStop: true,
      canResume: false,
      canDismiss: false,
      stopLabel: 'Stop Run (Force)',
      forceStopOnClick: true,
    });

    expect(getActiveRunControlAvailability(makeTestRun({ status: 'paused' }))).toEqual({
      canStop: true,
      canResume: true,
      canDismiss: true,
      stopLabel: 'Stop Run',
      forceStopOnClick: false,
    });

    expect(getActiveRunControlAvailability(makeTestRun({ status: 'stopped' }))).toEqual({
      canStop: false,
      canResume: true,
      canDismiss: true,
      stopLabel: 'Stop Run',
      forceStopOnClick: false,
    });

    expect(getActiveRunControlAvailability(makeTestRun({ status: 'completed' }))).toEqual({
      canStop: false,
      canResume: false,
      canDismiss: true,
      stopLabel: 'Stop Run',
      forceStopOnClick: false,
    });
  });

  it('renders vb-run-banner above vb-toolbar and preserves chat/polling invariants in App.tsx', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');

    const bannerIdx = appSource.indexOf('vb-run-banner');
    const toolbarIdx = appSource.indexOf('<div className="vb-toolbar">');
    expect(bannerIdx).toBeGreaterThan(-1);
    expect(toolbarIdx).toBeGreaterThan(bannerIdx);

    expect(appSource).toContain("callTool('app_stop_run'");
    expect(appSource).toContain("callTool('app_resume_run'");
    expect(appSource).toContain("callTool('app_dismiss_run'");
    expect(appSource).toContain('Pull into Current Chat');
    expect(appSource).toContain('Attach ');
    expect(appSource).toContain('ifVersion');
    expect(appSource).toContain('includeLogs: false');
  });

  it('computes workspace binding status across all four states and repoPath tooltips', () => {
    const baseProject: ProjectSummary = {
      id: 'proj-1',
      slug: 'vibe-board',
      name: 'VibeBoard',
      keyPrefix: 'VB',
    };

    const unlinkedNoCurrent = computeWorkspaceBindingStatus(baseProject, {
      available: true,
    });
    expect(unlinkedNoCurrent).toMatchObject({
      kind: 'unlinked',
      linkedProjectId: null,
      currentProjectId: null,
      repoPath: null,
      canLinkCurrent: false,
      showLinkButton: true,
      linkButtonLabel: 'Link to Current Workspace',
      badgeLabel: 'Unlinked',
    });
    expect(unlinkedNoCurrent.detailTitle).toContain('Not linked');
    expect(unlinkedNoCurrent.detailTitle).toContain('unavailable');

    const unlinkedWithCurrent = computeWorkspaceBindingStatus(
      { ...baseProject, repoPath: 'd:\\GitHub\\vibe-board-studio' },
      { available: true, projectId: 'agy-proj-1' },
    );
    expect(unlinkedWithCurrent).toMatchObject({
      kind: 'unlinked',
      linkedProjectId: null,
      currentProjectId: 'agy-proj-1',
      repoPath: 'd:\\GitHub\\vibe-board-studio',
      canLinkCurrent: true,
      showLinkButton: true,
      badgeLabel: 'Unlinked',
    });
    expect(unlinkedWithCurrent.detailTitle).toContain('agy-proj-1');
    expect(unlinkedWithCurrent.detailTitle).toContain('d:\\GitHub\\vibe-board-studio');

    const linkedMatch = computeWorkspaceBindingStatus(
      {
        ...baseProject,
        antigravityProjectId: 'agy-proj-1',
        repoPath: 'd:\\GitHub\\vibe-board-studio',
      },
      { available: true, projectId: 'agy-proj-1' },
    );
    expect(linkedMatch).toMatchObject({
      kind: 'linked_match',
      linkedProjectId: 'agy-proj-1',
      currentProjectId: 'agy-proj-1',
      canLinkCurrent: true,
      showLinkButton: false,
      badgeLabel: 'Workspace Linked',
    });
    expect(linkedMatch.detailTitle).toContain('current Antigravity workspace');
    expect(linkedMatch.detailTitle).toContain('d:\\GitHub\\vibe-board-studio');

    const linkedOther = computeWorkspaceBindingStatus(
      { ...baseProject, antigravityProjectId: 'agy-proj-old' },
      { available: true, projectId: 'agy-proj-new' },
    );
    expect(linkedOther).toMatchObject({
      kind: 'linked_other',
      linkedProjectId: 'agy-proj-old',
      currentProjectId: 'agy-proj-new',
      canLinkCurrent: true,
      showLinkButton: true,
      badgeLabel: 'Other Workspace',
    });
    expect(linkedOther.detailTitle).toContain('agy-proj-old');
    expect(linkedOther.detailTitle).toContain('agy-proj-new');

    const linkedUnknown = computeWorkspaceBindingStatus(
      { ...baseProject, antigravityProjectId: 'agy-proj-saved' },
      { available: false },
    );
    expect(linkedUnknown).toMatchObject({
      kind: 'linked_unknown',
      linkedProjectId: 'agy-proj-saved',
      currentProjectId: null,
      canLinkCurrent: false,
      showLinkButton: false,
      badgeLabel: 'Workspace Linked',
    });
    expect(linkedUnknown.detailTitle).toContain('agy-proj-saved');
    expect(linkedUnknown.detailTitle).toContain('unavailable');
  });

  it('formats compact repository path labels for Windows, POSIX, and empty inputs', () => {
    expect(formatCompactPathLabel('d:\\GitHub\\vibe-board-studio')).toBe('vibe-board-studio');
    expect(formatCompactPathLabel('d:\\GitHub\\vibe-board-studio\\')).toBe('vibe-board-studio');
    expect(formatCompactPathLabel('/home/user/repo/')).toBe('repo');
    expect(formatCompactPathLabel('/home/user/repo')).toBe('repo');
    expect(formatCompactPathLabel('')).toBeNull();
    expect(formatCompactPathLabel('   ')).toBeNull();
    expect(formatCompactPathLabel(null)).toBeNull();
    expect(formatCompactPathLabel(undefined)).toBeNull();
  });

  it('extracts and formats WORKSPACE_MISMATCH errors cleanly', () => {
    expect(
      extractWorkspaceMismatchError({
        isError: false,
        structuredContent: { code: 'WORKSPACE_MISMATCH', reason: 'unlinked' },
      }),
    ).toBeNull();

    expect(
      extractWorkspaceMismatchError({
        isError: true,
        structuredContent: { code: 'OTHER_ERROR', message: 'nope' },
      }),
    ).toBeNull();

    const unlinked = extractWorkspaceMismatchError({
      isError: true,
      structuredContent: {
        code: 'WORKSPACE_MISMATCH',
        reason: 'unlinked',
        projectId: 'proj-1',
        linkedAntigravityProjectId: null,
        currentAntigravityProjectId: 'agy-1',
        message: 'Board is unlinked.',
      },
    });
    expect(unlinked).toEqual({
      code: 'WORKSPACE_MISMATCH',
      reason: 'unlinked',
      requiresConfirmation: true,
      projectId: 'proj-1',
      linkedAntigravityProjectId: null,
      currentAntigravityProjectId: 'agy-1',
      message: 'Board is unlinked.',
    });
    expect(formatWorkspaceMismatchSummary(unlinked!)).toMatchObject({
      title: 'Workspace Not Linked',
      primaryProceedLabel: 'Proceed Anyway',
      canLinkAndContinue: true,
    });
    expect(
      formatWorkspaceMismatchSummary({ ...unlinked!, currentAntigravityProjectId: null }),
    ).toMatchObject({
      title: 'Workspace Not Linked',
      canLinkAndContinue: false,
    });

    const projectMismatch = extractWorkspaceMismatchError({
      isError: true,
      structuredContent: {
        code: 'WORKSPACE_MISMATCH',
        reason: 'project_id_mismatch',
        projectId: 'proj-1',
        linkedAntigravityProjectId: 'agy-old',
        currentAntigravityProjectId: 'agy-new',
        message: 'Different workspace.',
      },
    });
    expect(projectMismatch?.reason).toBe('project_id_mismatch');
    expect(formatWorkspaceMismatchSummary(projectMismatch!)).toMatchObject({
      title: 'Workspace Mismatch',
      primaryProceedLabel: 'Proceed Anyway',
      canLinkAndContinue: true,
    });

    const repoMismatch = extractWorkspaceMismatchError({
      isError: true,
      structuredContent: {
        code: 'WORKSPACE_MISMATCH',
        reason: 'repo_path_mismatch',
        projectId: 'proj-1',
        linkedAntigravityProjectId: 'agy-1',
        currentAntigravityProjectId: 'agy-1',
        repoPath: 'd:\\repo-a',
        expectedRepoPath: 'd:\\repo-a',
        currentRepoPath: 'd:\\repo-b',
      },
    });
    expect(repoMismatch).toMatchObject({
      reason: 'repo_path_mismatch',
      repoPath: 'd:\\repo-a',
      expectedRepoPath: 'd:\\repo-a',
      currentRepoPath: 'd:\\repo-b',
    });
    expect(formatWorkspaceMismatchSummary(repoMismatch!)).toMatchObject({
      title: 'Repository Path Mismatch',
      primaryProceedLabel: 'Proceed Anyway',
      canLinkAndContinue: false,
    });

    const unknownReason = extractWorkspaceMismatchError({
      isError: true,
      structuredContent: {
        code: 'WORKSPACE_MISMATCH',
        reason: 'something_else',
        projectId: 'proj-1',
      },
    });
    expect(unknownReason?.reason).toBe('unlinked');
  });

  it('wires workspace binding bar and mismatch modal in App.tsx while preserving invariants', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    const typesSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'types.ts'), 'utf8');

    expect(appSource).toContain("callTool('app_link_project_workspace'");
    expect(appSource).toContain("callTool('app_start_run'");
    expect(typesSource).toContain('Link to Current Workspace');
    expect(appSource).toContain('workspaceBinding.linkButtonLabel');
    expect(appSource).toContain('vb-workspace-bar');
    expect(appSource).toContain('vb-workspace-mismatch-title');
    expect(appSource).toContain('confirmWorkspaceMismatch: true');
    expect(appSource).toContain('Pull into Current Chat');
    expect(appSource).toContain('Attach ');
    expect(appSource).toContain('ifVersion');
    expect(appSource).toContain('includeLogs: false');
  });

  it('checks isRunActive across all statuses and nullish values', () => {
    const baseRun: ActiveRunSummary = {
      runId: 'run-1',
      scope: 'ticket',
      ticketKey: 'VB-1',
      status: 'running',
      rolloverCount: 0,
      maxRollovers: 10,
      pausedItems: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(isRunActive(baseRun)).toBe(true);
    expect(isRunActive({ ...baseRun, status: 'paused' })).toBe(false);
    expect(isRunActive({ ...baseRun, status: 'stopped' })).toBe(false);
    expect(isRunActive({ ...baseRun, status: 'completed' })).toBe(false);
    expect(isRunActive(null)).toBe(false);
    expect(isRunActive(undefined)).toBe(false);
  });

  it('formats LS unavailable messages and extracts LS_UNAVAILABLE errors', () => {
    expect(formatLsUnavailableMessage(null)).toBeNull();
    expect(formatLsUnavailableMessage(undefined)).toBeNull();
    expect(formatLsUnavailableMessage({ available: true })).toBeNull();

    const withMissing = formatLsUnavailableMessage({
      available: false,
      missing: ['ANTIGRAVITY_LS_ADDRESS', '  ', 'ANTIGRAVITY_CSRF_TOKEN'],
    });
    expect(withMissing).toContain('missing ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN');
    expect(withMissing).toContain('Pull into Current Chat and Attach to Chat still work');

    const withReason = formatLsUnavailableMessage({
      available: false,
      reason: 'LS process exited',
    });
    expect(withReason).toContain('(LS process exited)');

    const generic = formatLsUnavailableMessage({ available: false });
    expect(generic).toContain('Antigravity Language Server is unavailable.');

    expect(
      extractLsUnavailableError({
        isError: false,
        structuredContent: { code: 'LS_UNAVAILABLE', missing: ['X'] },
      }),
    ).toBeNull();
    expect(
      extractLsUnavailableError({
        isError: true,
        structuredContent: { code: 'OTHER', message: 'nope' },
      }),
    ).toBeNull();
    expect(
      extractLsUnavailableError({
        isError: true,
        structuredContent: {
          code: 'LS_UNAVAILABLE',
          missing: ['ANTIGRAVITY_LS_ADDRESS', ''],
          message: 'LS down',
        },
      }),
    ).toEqual({
      code: 'LS_UNAVAILABLE',
      message: 'LS down',
      missing: ['ANTIGRAVITY_LS_ADDRESS'],
    });
    expect(
      extractLsUnavailableError({
        isError: true,
        content: [{ type: 'text', text: 'Fallback LS error' }],
        structuredContent: { code: 'LS_UNAVAILABLE' },
      }),
    ).toEqual({
      code: 'LS_UNAVAILABLE',
      message: 'Fallback LS error',
      missing: [],
    });
  });

  it('computes SprintRunQueueSummary matching backend blocker/cycle rules', () => {
    const tickets: TicketItem[] = [
      // Eligible & unblocked in s1 (externalBlockers ignored)
      makeTestTicket({
        ticketKey: 'VB-1',
        sprintId: 's1',
        status: 'in_progress',
        externalBlockers: ['Legal signoff'],
      }),
      // In-sprint chain VB-1 -> VB-2 (both runnable)
      makeTestTicket({
        ticketKey: 'VB-2',
        sprintId: 's1',
        status: 'ready',
        blockedBy: ['VB-1'],
      }),
      // Done blocker resolved
      makeTestTicket({
        ticketKey: 'VB-DONE',
        sprintId: 's2',
        status: 'done',
      }),
      makeTestTicket({
        ticketKey: 'VB-3',
        sprintId: 's1',
        status: 'ready',
        blockedBy: ['VB-DONE'],
      }),
      // Non-eligible statuses excluded from both runnable and blockedEligible
      makeTestTicket({ ticketKey: 'VB-BL', sprintId: 's1', status: 'backlog' }),
      makeTestTicket({ ticketKey: 'VB-REV', sprintId: 's1', status: 'in_review' }),
      makeTestTicket({ ticketKey: 'VB-DONE1', sprintId: 's1', status: 'done' }),
      makeTestTicket({ ticketKey: 'VB-OTHER', sprintId: 's2', status: 'ready' }),
      // Blocked by backlog ticket
      makeTestTicket({
        ticketKey: 'VB-BLK-BL',
        sprintId: 's1',
        status: 'ready',
        blockedBy: ['VB-BL'],
      }),
      // Blocked by cross-sprint ready ticket
      makeTestTicket({
        ticketKey: 'VB-BLK-X',
        sprintId: 's1',
        status: 'ready',
        blockedBy: ['VB-OTHER'],
      }),
      // Cross-ticket cycle
      makeTestTicket({
        ticketKey: 'VB-CYC-A',
        sprintId: 's1',
        status: 'ready',
        blockedBy: ['VB-CYC-B'],
      }),
      makeTestTicket({
        ticketKey: 'VB-CYC-B',
        sprintId: 's1',
        status: 'ready',
        blockedBy: ['VB-CYC-A'],
      }),
      // Intra-ticket task cycle
      makeTestTicket({
        ticketKey: 'VB-TCYC',
        sprintId: 's1',
        status: 'ready',
        tasks: [
          makeTestTask('id-VB-TCYC', 'VB-TCYC.T1', { isDone: false, blockedBy: ['VB-TCYC.T2'] }),
          makeTestTask('id-VB-TCYC', 'VB-TCYC.T2', { isDone: false, blockedBy: ['VB-TCYC.T1'] }),
        ],
      }),
    ];

    const summary = computeSprintRunQueueSummary(tickets, 's1');
    expect(summary.runnableTicketKeys).toEqual(['VB-1', 'VB-3', 'VB-2']);
    expect(summary.runnableCount).toBe(3);
    expect(summary.blockedEligibleCount).toBe(5);
  });

  it('resolves open sprint for Run Sprint across all selection modes', () => {
    const sprints: SprintSummary[] = [
      { id: 's1', projectId: 'proj-1', name: 'Sprint 1', status: 'active', orderIndex: 1 },
      { id: 's2', projectId: 'proj-1', name: 'Sprint 2', status: 'planned', orderIndex: 2 },
      { id: 's3', projectId: 'proj-1', name: 'Sprint 0', status: 'completed', orderIndex: 0 },
      { id: 's4', projectId: 'proj-1', name: 'Old Sprint', status: 'archived', orderIndex: -1 },
    ];

    expect(resolveOpenSprintForRun(sprints, 's1')?.id).toBe('s1');
    expect(resolveOpenSprintForRun(sprints, 's2')?.id).toBe('s2');
    expect(resolveOpenSprintForRun(sprints, 's3')).toBeUndefined();
    expect(resolveOpenSprintForRun(sprints, 's4')).toBeUndefined();
    expect(resolveOpenSprintForRun(sprints, 'backlog')).toBeUndefined();
    // 2 open sprints under 'all' -> ambiguous -> undefined
    expect(resolveOpenSprintForRun(sprints, 'all')).toBeUndefined();
    // 1 open sprint under 'all' -> resolves to it
    expect(resolveOpenSprintForRun([sprints[0]!, sprints[2]!], 'all')?.id).toBe('s1');
    // 0 open sprints under 'all' -> undefined
    expect(resolveOpenSprintForRun([sprints[2]!, sprints[3]!], 'all')).toBeUndefined();
  });

  it('evaluates getTicketRunControlState across guard priority and statuses', () => {
    const blockerTicket = makeTestTicket({
      ticketKey: 'VB-BLK',
      sprintId: 's1',
      status: 'ready',
    });
    const blockedTicket = makeTestTicket({
      ticketKey: 'VB-10',
      sprintId: 's1',
      status: 'ready',
      blockedBy: ['VB-BLK'],
      isBlocked: true,
    });
    const readyTicket = makeTestTicket({
      ticketKey: 'VB-11',
      sprintId: 's1',
      status: 'ready',
    });
    const inProgressTicket = makeTestTicket({
      ticketKey: 'VB-12',
      sprintId: 's1',
      status: 'in_progress',
    });
    const backlogTicket = makeTestTicket({
      ticketKey: 'VB-13',
      sprintId: 's1',
      status: 'backlog',
    });
    const inReviewTicket = makeTestTicket({
      ticketKey: 'VB-14',
      sprintId: 's1',
      status: 'in_review',
    });
    const doneTicket = makeTestTicket({
      ticketKey: 'VB-15',
      sprintId: 's1',
      status: 'done',
    });
    const allTickets = [blockerTicket, blockedTicket, readyTicket, inProgressTicket];

    const runningTicketRun: ActiveRunSummary = {
      runId: 'r1',
      scope: 'ticket',
      ticketKey: 'VB-99',
      status: 'running',
      rolloverCount: 0,
      maxRollovers: 10,
      pausedItems: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    expect(
      getTicketRunControlState({
        ticket: readyTicket,
        allTickets,
        conversationService: { available: true },
      }),
    ).toMatchObject({ disabled: false, locked: false, reason: null });

    expect(
      getTicketRunControlState({
        ticket: inProgressTicket,
        allTickets,
        conversationService: { available: true },
      }),
    ).toMatchObject({ disabled: false, locked: false, reason: null });

    // Non-running runs allow starting a new run
    for (const status of ['paused', 'stopped', 'completed'] as const) {
      expect(
        getTicketRunControlState({
          ticket: readyTicket,
          allTickets,
          activeRun: { ...runningTicketRun, status },
          conversationService: { available: true },
        }).disabled,
      ).toBe(false);
    }

    // LS unavailable locks even if ready
    const lsDown = getTicketRunControlState({
      ticket: readyTicket,
      allTickets,
      conversationService: { available: false, missing: ['ANTIGRAVITY_LS_ADDRESS'] },
    });
    expect(lsDown).toMatchObject({ disabled: true, locked: true });
    expect(lsDown.tooltip).toContain('ANTIGRAVITY_LS_ADDRESS');

    // Concurrent running run disables
    const concurrent = getTicketRunControlState({
      ticket: readyTicket,
      allTickets,
      activeRun: runningTicketRun,
      conversationService: { available: true },
    });
    expect(concurrent).toMatchObject({ disabled: true, locked: false });
    expect(concurrent.tooltip).toContain('VB-99');

    // In-flight busyKey disables
    expect(
      getTicketRunControlState({
        ticket: readyTicket,
        allTickets,
        busyKey: 'run-ticket-VB-11',
      }),
    ).toMatchObject({ disabled: true, locked: false, reason: 'Starting autonomous run…' });

    // Non-runnable statuses disabled
    expect(
      getTicketRunControlState({ ticket: backlogTicket, allTickets }).disabled,
    ).toBe(true);
    expect(
      getTicketRunControlState({ ticket: inReviewTicket, allTickets }).disabled,
    ).toBe(true);
    expect(
      getTicketRunControlState({ ticket: doneTicket, allTickets }).tooltip,
    ).toContain('already Done');

    // Blocked ticket locked
    const blocked = getTicketRunControlState({ ticket: blockedTicket, allTickets });
    expect(blocked).toMatchObject({ disabled: true, locked: true });
    expect(blocked.tooltip).toContain('Blocked by VB-BLK');
  });

  it('evaluates getSprintRunControlState across empty, blocked, concurrent, and LS-down states', () => {
    const sprint: SprintSummary = {
      id: 's1',
      projectId: 'proj-1',
      name: 'Sprint Alpha',
      status: 'active',
      orderIndex: 1,
    };
    const runningSprintRun: ActiveRunSummary = {
      runId: 'r2',
      scope: 'sprint',
      sprintId: 's1',
      currentTicketKey: 'VB-5',
      status: 'running',
      rolloverCount: 0,
      maxRollovers: 10,
      pausedItems: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const enabled = getSprintRunControlState({
      sprint,
      runnableCount: 2,
      conversationService: { available: true },
    });
    expect(enabled).toMatchObject({
      disabled: false,
      locked: false,
      reason: null,
      ariaLabel: 'Run Sprint Sprint Alpha (2 ready)',
    });

    const empty = getSprintRunControlState({
      sprint,
      runnableCount: 0,
      blockedEligibleCount: 0,
    });
    expect(empty).toMatchObject({ disabled: true, locked: false });
    expect(empty.tooltip).toContain('No runnable Ready or In Progress tickets');

    const blockedOnly = getSprintRunControlState({
      sprint,
      runnableCount: 0,
      blockedEligibleCount: 3,
    });
    expect(blockedOnly).toMatchObject({ disabled: true, locked: false });
    expect(blockedOnly.tooltip).toContain('3 ready/in-progress blocked');

    const concurrent = getSprintRunControlState({
      sprint,
      runnableCount: 2,
      activeRun: runningSprintRun,
    });
    expect(concurrent).toMatchObject({ disabled: true, locked: false });
    expect(concurrent.tooltip).toContain('sprint run (VB-5)');

    const lsDown = getSprintRunControlState({
      sprint,
      runnableCount: 2,
      conversationService: { available: false, missing: ['ANTIGRAVITY_CSRF_TOKEN'] },
    });
    expect(lsDown).toMatchObject({ disabled: true, locked: true });
    expect(lsDown.tooltip).toContain('ANTIGRAVITY_CSRF_TOKEN');

    expect(
      getSprintRunControlState({
        sprint,
        runnableCount: 2,
        busyKey: 'run-sprint',
      }),
    ).toMatchObject({ disabled: true, locked: false, reason: 'Starting autonomous run…' });
  });

  it('wires Run Ticket, Run Sprint, and LS-unavailable banner in App.tsx and styles.css', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    const cssSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'styles.css'), 'utf8');

    expect(appSource).toContain('Run Ticket');
    expect(appSource).toContain('Run Sprint (');
    expect(appSource).toContain('vb-ls-unavailable-banner');
    expect(appSource).toContain('vb-toolbar-actions');
    expect(appSource).toContain("scope: 'ticket'");
    expect(appSource).toContain("scope: 'sprint'");
    expect(appSource).toContain('Pull into Current Chat');
    expect(appSource).toContain('Attach ');
    expect(appSource).toContain('ifVersion');
    expect(appSource).toContain('includeLogs: false');

    expect(cssSource).toContain('.vb-toolbar-actions');
    expect(cssSource).toContain('.vb-run-sprint-btn');
    expect(cssSource).toContain('.vb-run-ticket-btn');
    expect(cssSource).toContain('.vb-btn-primary.vb-btn-locked:disabled');
    expect(cssSource).toContain('.vb-ls-unavailable-banner');
  });

  it('pauses background polling while workspaceMismatchModal is open (VB-32.T4)', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    const modalRefStart = appSource.indexOf('modalOpenRef.current = Boolean(');
    const modalRefEnd = appSource.indexOf('}, [', modalRefStart);
    expect(modalRefStart).toBeGreaterThan(-1);
    const modalRefBody = appSource.slice(modalRefStart, modalRefEnd);
    expect(modalRefBody).toContain('workspaceMismatchModal');
  });

  it('defines narrow-pane responsive CSS and accessibility selectors for VB-32 controls (VB-32.T4)', async () => {
    const cssSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'styles.css'), 'utf8');
    const requiredSelectors = [
      '.vb-run-banner',
      '.vb-run-status-badge',
      '.vb-run-live-dot',
      '.vb-run-progress-track',
      '.vb-run-progress-fill',
      '.vb-run-paused-list',
      '.vb-run-banner-actions',
      '.vb-workspace-bar',
      '.vb-workspace-badge',
      '.vb-workspace-detail',
      '.vb-workspace-link-btn',
      '.vb-workspace-mismatch-meta',
      '.vb-toolbar-actions',
      '.vb-run-sprint-btn',
      '.vb-run-ticket-btn',
      '.vb-btn-primary.vb-btn-locked:disabled',
      '.vb-ls-unavailable-banner',
      '.vb-btn:focus-visible',
      'prefers-reduced-motion: reduce',
      '@media (max-width: 400px)',
    ];
    for (const selector of requiredSelectors) {
      expect(cssSource).toContain(selector);
    }
  });

  it('bundles VB-32 UI markers and runner tool calls into single-file assets/app.html (VB-32.T4)', async () => {
    const html = await readFile(path.join(PLUGIN_ROOT, 'assets', 'app.html'), 'utf8');
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["'][^>]+href=/i);
    const requiredMarkers = [
      'vb-run-banner',
      'vb-workspace-bar',
      'vb-workspace-mismatch-title',
      'vb-run-sprint-btn',
      'vb-run-ticket-btn',
      'vb-ls-unavailable-banner',
      'app_link_project_workspace',
      'app_start_run',
      'app_stop_run',
      'app_resume_run',
      'app_dismiss_run',
      'Pull into Current Chat',
      'confirmWorkspaceMismatch',
    ];
    for (const marker of requiredMarkers) {
      expect(html).toContain(marker);
    }
  });

  it('documents autonomous runner protocol and tool contracts in rules/AGENTS.md (VB-32.T4)', async () => {
    const rulesSource = await readFile(path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8');
    const requiredEntries = [
      '## 5. Autonomous Ticket & Sprint Runner Protocol',
      'get_run_state',
      'update_run_state',
      'rollover_run_chat',
      'app_link_project_workspace',
      'app_start_run',
      'app_stop_run',
      'app_resume_run',
      'app_dismiss_run',
      'stopRequestedAt',
      'confirmWorkspaceMismatch',
    ];
    for (const entry of requiredEntries) {
      expect(rulesSource).toContain(entry);
    }
  });

  it('unlocks Run Ticket, Run Sprint, and workspace badge via local host-bridge fallback', () => {
    const lsDown = {
      available: false,
      missing: ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
    };
    const baseProject: ProjectSummary = {
      id: 'proj-1',
      slug: 'vibe-board',
      name: 'VibeBoard',
      keyPrefix: 'VB',
      repoPath: 'd:\\GitHub\\vibe-board-studio',
    };
    const readyTicket = makeTestTicket({
      ticketKey: 'VB-42',
      sprintId: 's1',
      status: 'ready',
    });
    const sprint: SprintSummary = {
      id: 's1',
      projectId: 'proj-1',
      name: 'Sprint Host Bridge',
      status: 'active',
      orderIndex: 1,
    };

    expect(formatLsUnavailableMessage(lsDown, { hostMessageAvailable: true })).toBeNull();
    expect(formatLsUnavailableMessage(lsDown, { hostMessageAvailable: false })).toContain(
      'ANTIGRAVITY_LS_ADDRESS',
    );

    const ticketState = getTicketRunControlState({
      ticket: readyTicket,
      allTickets: [readyTicket],
      conversationService: lsDown,
      hostMessageAvailable: true,
    });
    expect(ticketState).toMatchObject({ disabled: false, locked: false, reason: null });

    const sprintState = getSprintRunControlState({
      sprint,
      runnableCount: 1,
      conversationService: lsDown,
      hostMessageAvailable: true,
    });
    expect(sprintState).toMatchObject({ disabled: false, locked: false, reason: null });

    const binding = computeWorkspaceBindingStatus(baseProject, lsDown, {
      hostMessageAvailable: true,
    });
    expect(binding).toMatchObject({
      kind: 'repo_bound',
      badgeLabel: 'Repo Bound',
      showLinkButton: false,
      canLinkCurrent: false,
    });
    expect(binding.detailTitle).toContain('d:\\GitHub\\vibe-board-studio');
    expect(binding.detailTitle).toContain('Turn 1');

    const noRepoBinding = computeWorkspaceBindingStatus(
      { ...baseProject, repoPath: undefined },
      lsDown,
      { hostMessageAvailable: true },
    );
    expect(noRepoBinding).toMatchObject({
      kind: 'unlinked',
      badgeLabel: 'No Repo Bound',
      showLinkButton: false,
      canLinkCurrent: false,
    });
    expect(noRepoBinding.detailTitle).toContain('Set Repo');

    const matchedRepoBinding = computeWorkspaceBindingStatus(baseProject, {
      ...lsDown,
      currentRepoPath: 'D:/GitHub/vibe-board-studio',
    });
    expect(matchedRepoBinding).toMatchObject({
      kind: 'linked_match',
      badgeLabel: 'Workspace Matched',
      showLinkButton: false,
      currentRepoPath: 'D:/GitHub/vibe-board-studio',
    });
    expect(matchedRepoBinding.detailTitle).toContain('d:\\GitHub\\vibe-board-studio');

    const mismatchedRepoBinding = computeWorkspaceBindingStatus(baseProject, {
      ...lsDown,
      currentRepoPath: 'D:\\GitHub\\other-repo',
    });
    expect(mismatchedRepoBinding).toMatchObject({
      kind: 'linked_other',
      badgeLabel: 'Wrong Workspace',
      showLinkButton: false,
      currentRepoPath: 'D:\\GitHub\\other-repo',
    });
    expect(mismatchedRepoBinding.detailTitle).toContain('d:\\GitHub\\vibe-board-studio');
    expect(mismatchedRepoBinding.detailTitle).toContain('D:\\GitHub\\other-repo');
  });

  it('extracts host spawn conversationId from _meta and meta fallback safely', () => {
    expect(
      extractHostSpawnConversationId({
        _meta: { 'com.google.antigravity/message': { conversationId: '  conv-123  ' } },
      }),
    ).toBe('conv-123');
    expect(
      extractHostSpawnConversationId({
        meta: { 'com.google.antigravity/message': { conversationId: 'conv-456' } },
      }),
    ).toBe('conv-456');
    expect(
      extractHostSpawnConversationId({
        _meta: { 'com.google.antigravity/message': { conversationId: '   ' } },
      }),
    ).toBeNull();
    expect(extractHostSpawnConversationId({ _meta: {} })).toBeNull();
    expect(extractHostSpawnConversationId(null)).toBeNull();
    expect(extractHostSpawnConversationId(undefined)).toBeNull();
  });

  it('wires host-bridge spawning in App.tsx and single-file assets/app.html', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');
    const html = await readFile(path.join(PLUGIN_ROOT, 'assets', 'app.html'), 'utf8');

    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["'][^>]+href=/i);

    expect(appSource).toContain(
      'const hostBridgeAvailable = hostCaps.message || hostCaps.updateModelContext;',
    );

    for (const marker of [
      'com.google.antigravity/message',
      'com.google.antigravity/ui',
      'composer_context',
      'host_message',
      'target',
    ]) {
      expect(appSource).toContain(marker);
      expect(html).toContain(marker);
    }
  });

  it('documents prepareOnly / canPrepareForShellSpawn shell-rollover fallback in rules/AGENTS.md', async () => {
    const rulesSource = await readFile(path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8');
    expect(rulesSource).toContain('prepareOnly: true');
    expect(rulesSource).toContain('canPrepareForShellSpawn: true');
  });
});

describe('Sprint-ranked and natural ticket-key sorting', () => {
  const boardSprints = [
    { id: 'sprint-1', name: 'SPRINT 1', status: 'completed', orderIndex: 1 },
    { id: 'sprint-2', name: 'SPRINT 2', status: 'completed', orderIndex: 2 },
    { id: 'sprint-3', name: 'SPRINT 3', status: 'completed', orderIndex: 3 },
    { id: 'sprint-4', name: 'SPRINT 4', status: 'active', orderIndex: 4 },
  ];

  const scramble = () =>
    [
      makeTestTicket({ ticketKey: 'AS-1', sprintId: 'sprint-1', position: 0 }),
      makeTestTicket({ ticketKey: 'AS-5', sprintId: 'sprint-2', position: 0 }),
      makeTestTicket({ ticketKey: 'AS-8', sprintId: 'sprint-3', position: 0 }),
      makeTestTicket({ ticketKey: 'AS-12', sprintId: 'sprint-4', position: 0 }),
      makeTestTicket({ ticketKey: 'AS-2', sprintId: 'sprint-1', position: 1 }),
      makeTestTicket({ ticketKey: 'AS-6', sprintId: 'sprint-2', position: 1 }),
      makeTestTicket({ ticketKey: 'AS-9', sprintId: 'sprint-3', position: 1 }),
      makeTestTicket({ ticketKey: 'AS-13', sprintId: 'sprint-4', position: 1 }),
      makeTestTicket({ ticketKey: 'AS-3', sprintId: 'sprint-1', position: 2 }),
      makeTestTicket({ ticketKey: 'AS-7', sprintId: 'sprint-2', position: 2 }),
      makeTestTicket({ ticketKey: 'AS-4', sprintId: 'sprint-1', position: 3 }),
      makeTestTicket({ ticketKey: 'AS-99', sprintId: null, position: 4 }),
    ];

  it('parses trailing numeric ticket key suffixes and rejects non-numeric keys', () => {
    expect(parseTicketKeyNumber('AS-1')).toBe(1);
    expect(parseTicketKeyNumber('AS-12')).toBe(12);
    expect(parseTicketKeyNumber('PROJ-007')).toBe(7);
    expect(parseTicketKeyNumber('AS-')).toBeNull();
    expect(parseTicketKeyNumber('AS-ABC')).toBeNull();
    expect(parseTicketKeyNumber('AS-12x')).toBeNull();
    expect(parseTicketKeyNumber('AS12')).toBeNull();
  });

  it('un-scrambles interleaved position 0/1 tickets into sprint-ranked natural key order', () => {
    const tickets = scramble();
    const sorted = sortTicketsForBoardView(tickets, boardSprints);

    expect(sorted.map((t) => t.ticketKey)).toEqual([
      'AS-12',
      'AS-13',
      'AS-8',
      'AS-9',
      'AS-5',
      'AS-6',
      'AS-7',
      'AS-1',
      'AS-2',
      'AS-3',
      'AS-4',
      'AS-99',
    ]);

    // Does not mutate the input array.
    expect(tickets.map((t) => t.ticketKey)).toEqual([
      'AS-1',
      'AS-5',
      'AS-8',
      'AS-12',
      'AS-2',
      'AS-6',
      'AS-9',
      'AS-13',
      'AS-3',
      'AS-7',
      'AS-4',
      'AS-99',
    ]);
  });

  it('sorts ticket keys naturally so AS-9 precedes AS-10', () => {
    const sorted = sortTicketsForBoardView(
      [
        makeTestTicket({ ticketKey: 'AS-10', sprintId: null, position: 0 }),
        makeTestTicket({ ticketKey: 'AS-9', sprintId: null, position: 1 }),
        makeTestTicket({ ticketKey: 'AS-100', sprintId: null, position: 2 }),
      ],
      [],
    );

    expect(sorted.map((t) => t.ticketKey)).toEqual(['AS-9', 'AS-10', 'AS-100']);
  });

  it('groups tickets into ordered sprint sections, omits empty sprints, and puts backlog last', () => {
    const sprints = [
      ...boardSprints,
      { id: 'sprint-5', name: 'SPRINT 5', status: 'planned', orderIndex: 5 },
    ];
    const groups = groupTicketsBySprint(scramble(), sprints);

    expect(groups.map((g) => g.key)).toEqual([
      'sprint-4',
      'sprint-3',
      'sprint-2',
      'sprint-1',
      'backlog',
    ]);
    expect(groups.map((g) => g.label)).toEqual([
      '1. SPRINT 4',
      '✓ SPRINT 3',
      '✓ SPRINT 2',
      '✓ SPRINT 1',
      'Unassigned / Backlog',
    ]);
    expect(groups.map((g) => g.status)).toEqual([
      'active',
      'completed',
      'completed',
      'completed',
      null,
    ]);
    expect(groups.map((g) => g.isCompleted)).toEqual([false, true, true, true, false]);
    expect(groups.map((g) => g.sprintId)).toEqual([
      'sprint-4',
      'sprint-3',
      'sprint-2',
      'sprint-1',
      null,
    ]);
    expect(groups.map((g) => g.tickets.map((t) => t.ticketKey))).toEqual([
      ['AS-12', 'AS-13'],
      ['AS-8', 'AS-9'],
      ['AS-5', 'AS-6', 'AS-7'],
      ['AS-1', 'AS-2', 'AS-3', 'AS-4'],
      ['AS-99'],
    ]);
    // SPRINT 5 has no matching tickets, so no section is emitted for it.
    expect(groups.some((g) => g.key === 'sprint-5')).toBe(false);
    expect(groups.every((g) => g.tickets.length > 0)).toBe(true);
  });

  it('wires sprint-ranked sorting and grouping into App.tsx', async () => {
    const appSource = await readFile(path.join(PLUGIN_ROOT, 'ui', 'src', 'App.tsx'), 'utf8');

    expect(appSource).toContain('sortTicketsForBoardView');
    expect(appSource).toContain('groupTicketsBySprint');
  });
});
