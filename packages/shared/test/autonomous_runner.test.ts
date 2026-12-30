import { describe, expect, it } from 'vitest';
import {
  ActiveRunSchema,
  BoardSnapshotSchema,
  ProjectSchema,
  SprintSchema,
  TicketSchema,
  WsBoardEventSchema,
  computeSprintRunQueue,
  formatAutonomousRunPrompt,
  formatHydratedTaskPrompt,
  type BoardSnapshot,
  type Ticket,
  type TicketTask,
} from '../src/index';

const NOW = '2026-01-01T00:00:00.000Z';

function makeTask(overrides: Partial<TicketTask> = {}): TicketTask {
  return {
    id: 'task-1',
    ticketId: 'ticket-1',
    taskKey: 'VB-1.T1',
    orderIndex: 0,
    title: 'Do the thing',
    isDone: false,
    blockedBy: [],
    ...overrides,
  };
}

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 'ticket-1',
    projectId: 'project-1',
    ticketKey: 'VB-1',
    title: 'Ship the feature',
    type: 'feature',
    priority: 'medium',
    status: 'ready',
    position: 0,
    claimedBy: null,
    source: 'manual',
    blockedBy: [],
    externalBlockers: [],
    blocks: [],
    isBlocker: false,
    isBlocked: false,
    files: [],
    contracts: [],
    tasks: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const ticketRun = (extra: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  scope: 'ticket' as const,
  rolloverCount: 0,
  maxRollovers: 10,
  ...extra,
});

describe('formatAutonomousRunPrompt — Line 1 and header permutations', () => {
  it('falls back from currentTicketKey to ticketKey to RUN in ticket scope', () => {
    const fromCurrent = formatAutonomousRunPrompt({
      run: ticketRun({ currentTicketKey: 'VB-29', ticketKey: 'VB-28' }),
    });
    expect(fromCurrent.split('\n')[0]).toBe('VibeBoard Ref: VB-29');
    expect(fromCurrent).toContain('- Current Ticket: VB-29');

    const fromTicketKey = formatAutonomousRunPrompt({
      run: ticketRun({ currentTicketKey: '   ', ticketKey: 'VB-28' }),
    });
    expect(fromTicketKey.split('\n')[0]).toBe('VibeBoard Ref: VB-28');

    const fallback = formatAutonomousRunPrompt({ run: ticketRun() });
    expect(fallback.split('\n')[0]).toBe('VibeBoard Ref: RUN');
    expect(fallback).not.toContain('- Current Ticket:');
  });

  it('renders sprint scope headers with task, sprint label, and bare sprint fallback', () => {
    const task = makeTask({
      taskKey: 'VB-30.T1',
      title: 'Parse snapshot',
      blockedBy: [],
    });
    const ticket = makeTicket({
      ticketKey: 'VB-30',
      title: 'Wire queue',
      sprintId: 'sprint-7',
      tasks: [task],
    });

    const withTask = formatAutonomousRunPrompt({
      run: {
        runId: 'run-2',
        scope: 'sprint',
        rolloverCount: 0,
        maxRollovers: 10,
        ticketKey: 'VB-30',
        sprintId: 'sprint-7',
      },
      ticket,
      task,
      sprint: { id: 'sprint-7', name: 'Sprint 7', goal: 'Ship it' },
    });
    expect(withTask.split('\n')[0]).toBe('VibeBoard Ref: VB-30 / VB-30.T1 (Sprint: Sprint 7)');

    const bareSprint = formatAutonomousRunPrompt({
      run: { runId: 'run-3', scope: 'sprint', rolloverCount: 0, maxRollovers: 10 },
      ticket: makeTicket({ ticketKey: 'VB-30', title: 'Wire queue' }),
    });
    expect(bareSprint.split('\n')[0]).toBe('VibeBoard Ref: VB-30 (Sprint Run)');

    const sprintIdOnly = formatAutonomousRunPrompt({
      run: {
        runId: 'run-4',
        scope: 'sprint',
        rolloverCount: 0,
        maxRollovers: 10,
        sprintId: 'sprint-7',
      },
      ticket: makeTicket({ ticketKey: 'VB-30', title: 'Wire queue' }),
    });
    expect(sprintIdOnly.split('\n')[0]).toBe('VibeBoard Ref: VB-30 (Sprint: sprint-7)');
  });

  it('prefers an explicit input.ticket over the first runnable ticket and marks it [current]', () => {
    const first = makeTicket({
      id: 'ticket-a',
      ticketKey: 'VB-30',
      title: 'First runnable',
      status: 'ready',
      sprintId: 'sprint-7',
      tasks: [],
    });
    const explicit = makeTicket({
      id: 'ticket-b',
      ticketKey: 'VB-31',
      title: 'Explicit ticket',
      status: 'ready',
      sprintId: 'sprint-7',
      tasks: [],
    });

    const out = formatAutonomousRunPrompt({
      run: {
        runId: 'run-5',
        scope: 'sprint',
        rolloverCount: 0,
        maxRollovers: 10,
        sprintId: 'sprint-7',
      },
      ticket: explicit,
      sprint: { id: 'sprint-7', name: 'Sprint 7', goal: 'Ship it' },
      sprintQueue: { runnableTickets: [first, explicit], completedCount: 0 },
    });

    const lines = out.split('\n');
    expect(lines[0]).toBe('VibeBoard Ref: VB-31 (Sprint: Sprint 7)');
    expect(out).toContain('- Current Ticket: VB-31');
    expect(out).toContain(
      'Runnable Tickets (topological order):\n' +
        '1. VB-30 [ready] — First runnable (0/0 tasks done)\n' +
        '2. VB-31 [ready] [current] — Explicit ticket (0/0 tasks done)',
    );
    expect(out).toContain('Ticket: VB-31 — Explicit ticket');
    expect(out).not.toContain('Ticket: VB-30');
  });

  it('gives sprintInvariantLine precedence over sprint name and goal, and falls back to either', () => {
    const ticket = makeTicket({ ticketKey: 'VB-20', title: 'Invariant ticket' });
    const sprint = { id: 'sprint-1', name: 'Sprint 7', goal: 'Ship the autonomous runner' };

    const prefixed = formatAutonomousRunPrompt({
      run: ticketRun(),
      ticket,
      sprint,
      sprintInvariantLine: 'Sprint Invariants: keep tests green',
    });
    expect(prefixed).toContain('Sprint Invariants: keep tests green');
    expect(prefixed).not.toContain('Sprint 7 — Ship the autonomous runner');

    const unprefixed = formatAutonomousRunPrompt({
      run: ticketRun(),
      ticket,
      sprint,
      sprintInvariantLine: '  keep tests green  ',
    });
    expect(unprefixed).toContain('Sprint Invariants: keep tests green');
    expect(unprefixed).not.toContain('Sprint 7 — Ship the autonomous runner');

    const nameOnly = formatAutonomousRunPrompt({
      run: ticketRun(),
      ticket,
      sprint: { id: 'sprint-1', name: 'Sprint 7', goal: '' },
    });
    expect(nameOnly).toContain('Sprint Invariants: Sprint 7');

    const goalOnly = formatAutonomousRunPrompt({
      run: ticketRun(),
      ticket,
      sprint: { id: 'sprint-1', name: '', goal: 'Ship the autonomous runner' },
    });
    expect(goalOnly).toContain('Sprint Invariants: Ship the autonomous runner');
  });
});

describe('formatAutonomousRunPrompt — rollover, paused items, and upstream deltas', () => {
  it('renders rollover counters clamped to non-negative integers', () => {
    const maxed = formatAutonomousRunPrompt({
      run: { runId: 'run-6', scope: 'ticket', rolloverCount: 10, maxRollovers: 10 },
    });
    expect(maxed).toContain('- Rollover: 10/10');
    expect(maxed).toContain('currently 10/10');

    const sanitized = formatAutonomousRunPrompt({
      run: { runId: 'run-7', scope: 'ticket', rolloverCount: -3, maxRollovers: 2.9 },
    });
    expect(sanitized).toContain('- Rollover: 0/2');
    expect(sanitized).toContain('currently 0/2');

    const fractional = formatAutonomousRunPrompt({
      run: { runId: 'run-8', scope: 'ticket', rolloverCount: 1.9, maxRollovers: 3.7 },
    });
    expect(fractional).toContain('- Rollover: 1/3');
  });

  it('renders paused items with task keys, bare run scopes, and paired parked tickets', () => {
    const runnable = makeTicket({
      id: 'ticket-a',
      ticketKey: 'VB-31',
      title: 'Runnable work',
      status: 'ready',
      sprintId: 'sprint-1',
      tasks: [],
    });
    const parkedWithItems = makeTicket({
      id: 'ticket-b',
      ticketKey: 'VB-32',
      title: 'Flaky verify',
      status: 'ready',
      sprintId: 'sprint-1',
      tasks: [],
    });
    const parkedWithoutItems = makeTicket({
      id: 'ticket-c',
      ticketKey: 'VB-33',
      title: 'No reason work',
      status: 'ready',
      sprintId: 'sprint-1',
      tasks: [],
    });

    const out = formatAutonomousRunPrompt({
      run: {
        runId: 'run-9',
        scope: 'sprint',
        rolloverCount: 1,
        maxRollovers: 5,
        sprintId: 'sprint-1',
        pausedItems: [
          { ticketKey: 'VB-32', kind: 'blocker', reason: '   ', pausedAt: NOW },
          {
            ticketKey: 'VB-32',
            taskKey: 'VB-32.T2',
            kind: 'verify_failed',
            reason: '  Verify failed twice.  ',
            pausedAt: NOW,
          },
          { ticketKey: 'VB-32', kind: 'decision_needed', reason: 'Need sign-off', pausedAt: NOW },
          { kind: 'rollover_limit', reason: 'Hit rollover limit', pausedAt: NOW },
        ],
      },
      sprint: { id: 'sprint-1', name: 'Sprint 7', goal: 'Ship it' },
      sprintQueue: {
        runnableTickets: [runnable],
        parkedTickets: [parkedWithItems, parkedWithoutItems],
        completedCount: 0,
      },
    });

    // First non-empty trimmed reason wins for the inline parked suffix.
    expect(out).toContain('Parked Tickets (skip and exclude transitive dependents):');
    expect(out).toContain('- VB-32 — Flaky verify (paused: Verify failed twice.)');
    // A parked ticket without any paused item gets no `(paused: ...)` suffix.
    expect(out).toContain('- VB-33 — No reason work');
    expect(out).not.toContain('No reason work (paused');

    expect(out).toContain('Paused Items:');
    expect(out).toContain('- VB-32 [blocker]:');
    expect(out).toContain('- VB-32.T2 [verify_failed]:   Verify failed twice.  ');
    expect(out).toContain('- VB-32 [decision_needed]: Need sign-off');
    expect(out).toContain('- Run [rollover_limit]: Hit rollover limit');
  });

  it('lets explicit upstreamDeltas override an auto-collected handoffDelta without duplication', () => {
    const autoTask = makeTask({
      id: 'task-2',
      taskKey: 'VB-29.T2',
      title: 'Queue helper',
      isDone: true,
      handoffDelta: 'auto delta',
    });
    const activeTask = makeTask({
      id: 'task-3',
      taskKey: 'VB-29.T3',
      title: 'Add prompt formatter',
      blockedBy: ['VB-29.T2'],
    });
    const ticket = makeTicket({
      ticketKey: 'VB-29',
      title: 'Autonomous runner',
      tasks: [autoTask, activeTask],
    });

    const out = formatAutonomousRunPrompt({
      run: ticketRun(),
      ticket,
      task: activeTask,
      upstreamDeltas: [
        { taskKey: 'VB-29.T2', title: 'Queue helper', handoffDelta: 'explicit delta' },
        { taskKey: 'VB-29.T9', title: 'Ghost', handoffDelta: '   ' },
      ],
    });

    expect(out).toContain('Upstream Handoff Deltas:');
    expect(out).toContain('- VB-29.T2 — Queue helper: explicit delta');
    expect(out).not.toContain('auto delta');
    expect(out).not.toContain('VB-29.T9');
    expect(out.split('- VB-29.T2 — Queue helper:').length - 1).toBe(1);
  });
});

describe('backward compatibility guards', () => {
  it('parses a legacy Project without antigravityProjectId', () => {
    const parsed = ProjectSchema.parse({
      id: 'project-1',
      slug: 'vibe-board-studio',
      name: 'VibeBoard Studio',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(parsed.keyPrefix).toBe('VB');
    expect(parsed.antigravityProjectId).toBeUndefined();
  });

  it('parses legacy BoardSnapshotSchema payloads without activeRun', () => {
    const parsed = BoardSnapshotSchema.parse({
      project: {
        id: 'project-1',
        slug: 'vibe-board-studio',
        name: 'VibeBoard Studio',
        createdAt: NOW,
        updatedAt: NOW,
      },
      sprints: [],
      tickets: [],
      generatedAt: NOW,
    });
    expect(parsed.activeRun).toBeUndefined();
    expect(parsed.logs).toEqual([]);
    expect(parsed.version).toBe(0);
  });

  it('parses board.snapshot WS events without activeRun, with null, and with a populated run', () => {
    const baseSnapshot = {
      project: {
        id: 'project-1',
        slug: 'vibe-board-studio',
        name: 'VibeBoard Studio',
        createdAt: NOW,
        updatedAt: NOW,
      },
      sprints: [],
      tickets: [],
      generatedAt: NOW,
    };

    const legacy = WsBoardEventSchema.parse({
      type: 'board.snapshot',
      payload: baseSnapshot,
      timestamp: NOW,
    });
    expect(legacy.type).toBe('board.snapshot');

    const nullRun = WsBoardEventSchema.parse({
      type: 'board.snapshot',
      payload: { ...baseSnapshot, activeRun: null },
      timestamp: NOW,
    });
    expect(nullRun.type).toBe('board.snapshot');
    if (nullRun.type === 'board.snapshot') {
      expect(nullRun.payload.activeRun).toBeNull();
    }

    const activeRun = ActiveRunSchema.parse({
      runId: 'run-1',
      projectId: 'project-1',
      scope: 'sprint',
      sprintId: 'sprint-7',
      status: 'running',
      rolloverCount: 1,
      maxRollovers: 10,
      pausedItems: [],
      startedAt: NOW,
      updatedAt: NOW,
    });
    const populated = WsBoardEventSchema.parse({
      type: 'board.snapshot',
      payload: { ...baseSnapshot, activeRun },
      timestamp: NOW,
    });
    if (populated.type === 'board.snapshot') {
      expect(populated.payload.activeRun?.runId).toBe('run-1');
    }
  });

  it('keeps formatHydratedTaskPrompt output unchanged and free of autonomous runner sections', () => {
    const ticket = makeTicket({
      ticketKey: 'VB-29',
      title: 'Autonomous runner',
      files: ['a.ts'],
      precheck: 'npm i',
      contracts: ['c1'],
      verify: 'npm test',
      guard: 'g',
      tasks: [
        makeTask({
          id: 'task-2',
          taskKey: 'VB-29.T2',
          title: 'Queue helper',
          isDone: true,
          handoffDelta: 'auto delta',
        }),
        makeTask({
          id: 'task-3',
          taskKey: 'VB-29.T3',
          title: 'Add prompt formatter',
          blockedBy: ['VB-29.T2'],
        }),
      ],
    });
    const task = ticket.tasks[1]!;

    const out = formatHydratedTaskPrompt(
      ticket,
      task,
      undefined,
      'Sprint Invariants: keep tests green',
      ['VB-27'],
    );

    expect(out.split('\n')).toEqual([
      'VibeBoard Ref: VB-29 / VB-29.T3',
      'WARNING: BLOCKED BY VB-27 — do not start until upstream blockers complete.',
      'Sprint Invariants: keep tests green',
      'Ticket: VB-29 — Autonomous runner',
      'Task: VB-29.T3 — Add prompt formatter',
      'Parent Invariants:',
      '- Files: a.ts',
      '- Precheck: npm i',
      '- Contracts: c1',
      '- Verify: npm test',
      '- Guard: g',
      'Resolved Blockers:',
      '- VB-29.T2 [done] Queue helper',
      'Upstream Handoff Deltas:',
      '- VB-29.T2 — Queue helper: auto delta',
    ]);
    expect(out).not.toContain('Autonomous Run Metadata:');
    expect(out).not.toContain('Autonomous Runner Rules:');
  });
});

describe('end-to-end BoardSnapshot -> queue -> autonomous run prompt', () => {
  it('derives the sprint queue from a parsed snapshot and formats the runner prompt', () => {
    const ticketBase = {
      projectId: 'project-1',
      type: 'feature' as const,
      claimedBy: null,
      source: 'manual' as const,
      blockedBy: [],
      externalBlockers: [],
      blocks: [],
      isBlocker: false,
      isBlocked: false,
      files: [],
      contracts: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
    const taskBase = {
      ticketId: 'ticket-1',
      orderIndex: 0,
      isDone: false,
      blockedBy: [],
    };

    const snapshotInput = {
      project: {
        id: 'project-1',
        slug: 'vibe-board-studio',
        name: 'VibeBoard Studio',
        keyPrefix: 'VB',
        repoPath: 'd:\\GitHub\\vibe-board-studio',
        antigravityProjectId: 'ag-project-1',
        createdAt: NOW,
        updatedAt: NOW,
      },
      sprints: [
        {
          id: 'sprint-7',
          projectId: 'project-1',
          name: 'Sprint 7',
          goal: 'Ship the autonomous runner',
          status: 'active',
          orderIndex: 1,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      tickets: [
        {
          ...ticketBase,
          id: 'ticket-30',
          sprintId: 'sprint-7',
          ticketKey: 'VB-30',
          title: 'Finish docs',
          status: 'done',
          position: 0,
        },
        {
          ...ticketBase,
          id: 'ticket-29',
          sprintId: 'sprint-7',
          ticketKey: 'VB-29',
          title: 'Deferred epic',
          status: 'backlog',
          priority: 'critical',
          position: 1,
        },
        {
          ...ticketBase,
          id: 'ticket-28',
          sprintId: 'sprint-7',
          ticketKey: 'VB-28',
          title: 'Review payload',
          status: 'in_review',
          position: 2,
        },
        {
          ...ticketBase,
          id: 'ticket-31',
          sprintId: 'sprint-7',
          ticketKey: 'VB-31',
          title: 'Wire queue',
          status: 'in_progress',
          position: 3,
          tasks: [
            {
              ...taskBase,
              id: 'task-31-1',
              ticketId: 'ticket-31',
              taskKey: 'VB-31.T1',
              orderIndex: 0,
              title: 'Parse snapshot',
              isDone: true,
            },
            {
              ...taskBase,
              id: 'task-31-2',
              ticketId: 'ticket-31',
              taskKey: 'VB-31.T2',
              orderIndex: 1,
              title: 'Compute queue',
            },
          ],
        },
        {
          ...ticketBase,
          id: 'ticket-32',
          sprintId: 'sprint-7',
          ticketKey: 'VB-32',
          title: 'Flaky verify',
          status: 'ready',
          position: 4,
          tasks: [
            {
              ...taskBase,
              id: 'task-32-1',
              ticketId: 'ticket-32',
              taskKey: 'VB-32.T1',
              title: 'Fix verify',
            },
          ],
        },
        {
          ...ticketBase,
          id: 'ticket-33',
          sprintId: 'sprint-7',
          ticketKey: 'VB-33',
          title: 'Depends on parked',
          status: 'ready',
          position: 5,
          blockedBy: ['VB-32'],
        },
        {
          ...ticketBase,
          id: 'ticket-34',
          sprintId: 'sprint-7',
          ticketKey: 'VB-34',
          title: 'Transitive dependent',
          status: 'ready',
          position: 6,
          blockedBy: ['VB-33'],
        },
        {
          ...ticketBase,
          id: 'ticket-35',
          sprintId: 'sprint-7',
          ticketKey: 'VB-35',
          title: 'Follow VB-31',
          status: 'ready',
          position: 7,
          blockedBy: ['VB-31'],
        },
        {
          ...ticketBase,
          id: 'ticket-36',
          sprintId: 'sprint-7',
          ticketKey: 'VB-36',
          title: 'Blocked by backlog',
          status: 'ready',
          position: 8,
          blockedBy: ['VB-29'],
        },
      ],
      activeRun: {
        runId: 'run-7',
        projectId: 'project-1',
        scope: 'sprint',
        sprintId: 'sprint-7',
        status: 'running',
        rolloverCount: 2,
        maxRollovers: 10,
        currentTicketKey: 'VB-31',
        pausedItems: [
          {
            ticketKey: 'VB-32',
            taskKey: 'VB-32.T1',
            kind: 'verify_failed',
            reason: 'Verify command failed twice',
            pausedAt: NOW,
          },
        ],
        startedAt: NOW,
        updatedAt: NOW,
      },
      generatedAt: NOW,
    };

    const snapshot: BoardSnapshot = BoardSnapshotSchema.parse(snapshotInput);
    const sprint = SprintSchema.parse(snapshot.sprints[0]);
    const activeRun = snapshot.activeRun;
    if (!activeRun) {
      throw new Error('expected a parsed activeRun');
    }

    const pausedTicketKeys = activeRun.pausedItems
      .map((item) => item.ticketKey)
      .filter((key): key is string => typeof key === 'string' && key.trim().length > 0);

    const queue = computeSprintRunQueue(snapshot.tickets, sprint.id, pausedTicketKeys);
    const keys = (tickets: readonly Ticket[]) => tickets.map((ticket) => ticket.ticketKey);

    expect(keys(queue.runnableTickets)).toEqual(['VB-31', 'VB-35']);
    expect(keys(queue.parkedTickets)).toEqual(['VB-32']);
    expect(keys(queue.blockedTickets)).toEqual(['VB-33', 'VB-34', 'VB-36']);
    expect(queue.completedCount).toBe(1);

    const out = formatAutonomousRunPrompt({
      run: activeRun,
      ticket: queue.runnableTickets[0] ?? null,
      sprint,
      sprintQueue: queue,
      repoPath: snapshot.project.repoPath,
    });

    const lines = out.split('\n');
    expect(lines[0]).toBe('VibeBoard Ref: VB-31 (Sprint: Sprint 7)');
    expect(lines[1]).toBe('Sprint Invariants: Sprint 7 — Ship the autonomous runner');
    expect(lines[2]).toBe('Autonomous Run Metadata:');
    expect(out).toContain('- Run ID: run-7');
    expect(out).toContain('- Mode: sprint (Autonomous Sprint Run)');
    expect(out).toContain('- Rollover: 2/10');
    expect(out).toContain('- Sprint: Sprint 7 (sprint-7)');
    expect(out).toContain('- Current Ticket: VB-31');
    expect(out).toContain('- Workspace Repo: d:\\GitHub\\vibe-board-studio');

    expect(out).toContain('Sprint Queue:');
    expect(out).toContain('- Summary: 1 completed, 2 runnable, 1 parked, 3 blocked');
    expect(out).toContain(
      'Runnable Tickets (topological order):\n' +
        '1. VB-31 [in_progress] [current] — Wire queue (1/2 tasks done)\n' +
        '2. VB-35 [ready] — Follow VB-31 (0/0 tasks done)',
    );
    expect(out).toContain('Parked Tickets (skip and exclude transitive dependents):');
    expect(out).toContain('- VB-32 — Flaky verify (paused: Verify command failed twice)');
    expect(out).toContain('Blocked Tickets:');
    expect(out).toContain('- VB-33 — Depends on parked');
    expect(out).toContain('- VB-34 — Transitive dependent');
    expect(out).toContain('- VB-36 — Blocked by backlog');
    expect(out).toContain('Paused Items:');
    expect(out).toContain('- VB-32.T1 [verify_failed]: Verify command failed twice');

    // Backlog and in_review tickets never reach the queue or the prompt.
    expect(out).not.toContain('VB-29');
    expect(out).not.toContain('VB-28');
    // Transitive parked dependents are reported as blocked, not runnable.
    expect(out).not.toContain('1. VB-33');
    expect(out).toContain('Ticket: VB-31 — Wire queue');
    expect(out).toContain('- [x] VB-31.T1 — Parse snapshot');
    expect(out).toContain('- [ ] VB-31.T2 — Compute queue');

    expect(out).toContain('Autonomous Runner Rules:');
    expect(out).toContain('In sprint mode, park the blocked/failing ticket');
    expect(out).not.toContain('In ticket mode, pause the run immediately');
    expect(out).toContain('currently 2/10');
  });

  it('round-trips a ticket-shaped snapshot through the schema without an activeRun', () => {
    const snapshot = BoardSnapshotSchema.parse({
      project: {
        id: 'project-1',
        slug: 'vibe-board-studio',
        name: 'VibeBoard Studio',
        createdAt: NOW,
        updatedAt: NOW,
      },
      sprints: [],
      tickets: [
        TicketSchema.parse({
          id: 'ticket-1',
          projectId: 'project-1',
          ticketKey: 'VB-1',
          title: 'Legacy ticket',
          createdAt: NOW,
          updatedAt: NOW,
        }),
      ],
      generatedAt: NOW,
    });

    expect(snapshot.activeRun).toBeUndefined();
    expect(snapshot.tickets[0]?.status).toBe('backlog');

    const queue = computeSprintRunQueue(snapshot.tickets, 'sprint-missing');
    expect(queue.runnableTickets).toEqual([]);
    expect(queue.completedCount).toBe(0);
  });
});
