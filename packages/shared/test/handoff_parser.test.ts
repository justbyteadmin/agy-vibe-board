import { describe, expect, it } from 'vitest';
import {
  CANONICAL_STATUSES,
  ProjectSchema,
  SprintSchema,
  TicketTaskSchema,
  TaskSummarySchema,
  toTaskSummary,
  TicketSchema,
  TicketLogSchema,
  BoardSnapshotSchema,
  RunScopeSchema,
  RunStatusSchema,
  RunPausedItemKindSchema,
  RunPausedItemSchema,
  ActiveRunSchema,
  WsBoardEventSchema,
  extractHandoffHeading,
  parseHandoffMarkdown,
  formatHydratedTaskPrompt,
  formatAutonomousRunPrompt,
  wouldCreateDependencyCycle,
  type Ticket,
  type TicketTask,
  type DependencyNode,
} from '../src/index';

const NOW = '2024-01-01T00:00:00.000Z';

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

describe('Zod schemas & canonical statuses', () => {
  it('exposes the five canonical statuses', () => {
    expect(CANONICAL_STATUSES).toEqual(['backlog', 'ready', 'in_progress', 'in_review', 'done']);
  });

  it('parses the core entity schemas', () => {
    expect(ProjectSchema.parse({ id: 'p', slug: 'p', name: 'P', createdAt: NOW, updatedAt: NOW }).keyPrefix).toBe('VB');
    expect(SprintSchema.parse({ id: 's', projectId: 'p', name: 'S', createdAt: NOW, updatedAt: NOW }).status).toBe('active');
    expect(TicketTaskSchema.parse(makeTask()).isDone).toBe(false);
    expect(TicketSchema.parse(makeTicket()).status).toBe('ready');
    expect(TicketLogSchema.parse({ id: 'l', ticketId: 't', actor: 'me', kind: 'comment', message: 'hi', createdAt: NOW }).kind).toBe('comment');
  });

  it('parses project.updated and enriched sprint.deleted WS events', () => {
    const projectUpdated = WsBoardEventSchema.parse({
      type: 'project.updated',
      payload: { id: 'p', slug: 'p', name: 'Renamed', createdAt: NOW, updatedAt: NOW },
      timestamp: NOW,
    });
    expect(projectUpdated.type).toBe('project.updated');

    const minimalDeleted = WsBoardEventSchema.parse({
      type: 'sprint.deleted',
      payload: { sprintId: 's1' },
      timestamp: NOW,
    });
    expect(minimalDeleted.type).toBe('sprint.deleted');

    const enrichedDeleted = WsBoardEventSchema.parse({
      type: 'sprint.deleted',
      payload: {
        sprintId: 's1',
        ticketAction: 'move_to_backlog',
        deletedTicketIds: [],
        unassignedTicketIds: ['t1', 't2'],
      },
      timestamp: NOW,
    });
    expect(enrichedDeleted.type).toBe('sprint.deleted');
  });

  it('builds task summaries via toTaskSummary', () => {
    const summary = toTaskSummary(makeTicket(), makeTask({ blockedBy: ['VB-1.T0'] }));
    expect(TaskSummarySchema.parse(summary)).toEqual({
      ticketKey: 'VB-1',
      taskKey: 'VB-1.T1',
      title: 'Do the thing',
      status: 'ready',
      priority: 'medium',
      isDone: false,
      blockedBy: ['VB-1.T0'],
      isBlocker: false,
      isBlocked: false,
      blocks: [],
    });
  });

  it('defaults blocker and harness fields on legacy TicketSchema and TaskSummarySchema inputs', () => {
    const legacyTicket = TicketSchema.parse({
      id: 'ticket-legacy',
      projectId: 'project-1',
      ticketKey: 'VB-99',
      title: 'Legacy ticket',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(legacyTicket.sourceHarness).toBeUndefined();
    expect(legacyTicket.externalBlockers).toEqual([]);
    expect(legacyTicket.blocks).toEqual([]);
    expect(legacyTicket.isBlocker).toBe(false);
    expect(legacyTicket.isBlocked).toBe(false);

    const enrichedTicket = TicketSchema.parse({
      id: 'ticket-enriched',
      projectId: 'project-1',
      ticketKey: 'VB-100',
      title: 'Enriched ticket',
      sourceHarness: 'codex',
      externalBlockers: ['Pending API key'],
      blocks: ['VB-101'],
      isBlocker: true,
      isBlocked: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(enrichedTicket.sourceHarness).toBe('codex');
    expect(enrichedTicket.externalBlockers).toEqual(['Pending API key']);
    expect(enrichedTicket.blocks).toEqual(['VB-101']);
    expect(enrichedTicket.isBlocker).toBe(true);
    expect(enrichedTicket.isBlocked).toBe(true);
    expect(TicketSchema.parse({ ...enrichedTicket, sourceHarness: null }).sourceHarness).toBeNull();

    const legacySummary = TaskSummarySchema.parse({
      ticketKey: 'VB-99',
      taskKey: 'VB-99.T1',
      title: 'Legacy task',
      status: 'ready',
      priority: 'medium',
      isDone: false,
    });
    expect(legacySummary.isBlocker).toBe(false);
    expect(legacySummary.isBlocked).toBe(false);
    expect(legacySummary.blocks).toEqual([]);
  });

  it('parses board snapshots and websocket events', () => {
    const snapshot = BoardSnapshotSchema.parse({
      project: { id: 'p', slug: 'p', name: 'P', createdAt: NOW, updatedAt: NOW },
      sprints: [],
      tickets: [makeTicket()],
      generatedAt: NOW,
    });
    expect(snapshot.version).toBe(0);
    expect(WsBoardEventSchema.parse({ type: 'ticket.moved', payload: { ticketId: 't', status: 'done', position: 2 }, timestamp: NOW }).type).toBe('ticket.moved');
    expect(WsBoardEventSchema.parse({ type: 'task.updated', payload: { ticketId: 't', task: makeTask() }, timestamp: NOW }).type).toBe('task.updated');
  });

  it('rejects invalid task keys', () => {
    for (const taskKey of ['T1', 'T1.T0', 'invalid']) {
      expect(TicketTaskSchema.safeParse(makeTask({ taskKey })).success).toBe(false);
    }
  });

  it('parses antigravityProjectId on ProjectSchema and keeps legacy projects working', () => {
    const legacy = ProjectSchema.parse({ id: 'p-legacy', slug: 'p', name: 'P', createdAt: NOW, updatedAt: NOW });
    expect(legacy.antigravityProjectId).toBeUndefined();

    const linked = ProjectSchema.parse({
      id: 'p-linked',
      slug: 'p',
      name: 'P',
      antigravityProjectId: 'proj-ag-1',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(linked.antigravityProjectId).toBe('proj-ag-1');
  });

  it('parses RunScopeSchema, RunStatusSchema and RunPausedItemKindSchema', () => {
    expect(RunScopeSchema.parse('ticket')).toBe('ticket');
    expect(RunScopeSchema.parse('sprint')).toBe('sprint');
    expect(RunScopeSchema.safeParse('epic').success).toBe(false);

    expect(RunStatusSchema.parse('running')).toBe('running');
    expect(RunStatusSchema.parse('completed')).toBe('completed');
    expect(RunStatusSchema.safeParse('cancelled').success).toBe(false);

    expect(RunPausedItemKindSchema.parse('chat_ended')).toBe('chat_ended');
    expect(RunPausedItemKindSchema.parse('rollover_limit')).toBe('rollover_limit');
    expect(RunPausedItemKindSchema.safeParse('unknown_kind').success).toBe(false);
  });

  it('defaults and validates RunPausedItemSchema', () => {
    const defaulted = RunPausedItemSchema.parse({ reason: 'needs a human', pausedAt: NOW });
    expect(defaulted.kind).toBe('other');
    expect(defaulted.ticketKey).toBeUndefined();
    expect(defaulted.taskKey).toBeUndefined();

    const explicit = RunPausedItemSchema.parse({
      ticketKey: 'VB-1',
      taskKey: 'VB-1.T2',
      kind: 'decision_needed',
      reason: 'pick an approach',
      pausedAt: NOW,
    });
    expect(explicit.kind).toBe('decision_needed');
    expect(explicit.ticketKey).toBe('VB-1');
    expect(explicit.taskKey).toBe('VB-1.T2');
    expect(RunPausedItemSchema.parse({ kind: 'chat_ended', reason: 'chat closed', pausedAt: NOW }).kind).toBe('chat_ended');

    expect(RunPausedItemSchema.safeParse({ reason: '', pausedAt: NOW }).success).toBe(false);
    expect(RunPausedItemSchema.safeParse({ reason: 'bad task', taskKey: 'VB-1.T0', pausedAt: NOW }).success).toBe(false);
  });

  it('applies defaults and validates ActiveRunSchema', () => {
    const minimal = ActiveRunSchema.parse({
      runId: 'run-1',
      projectId: 'project-1',
      scope: 'ticket',
      status: 'running',
      startedAt: NOW,
      updatedAt: NOW,
    });
    expect(minimal.rolloverCount).toBe(0);
    expect(minimal.maxRollovers).toBe(10);
    expect(minimal.pausedItems).toEqual([]);

    const full = ActiveRunSchema.parse({
      runId: 'run-2',
      projectId: 'project-1',
      scope: 'sprint',
      ticketKey: 'VB-1',
      sprintId: 'sprint-1',
      status: 'paused',
      conversationId: 'conv-1',
      rolloverCount: 2,
      maxRollovers: 5,
      currentTicketKey: 'VB-2',
      pausedItems: [{ ticketKey: 'VB-2', kind: 'verify_failed', reason: 'tests failed', pausedAt: NOW }],
      startedAt: NOW,
      updatedAt: NOW,
      stopRequestedAt: NOW,
    });
    expect(full.ticketKey).toBe('VB-1');
    expect(full.sprintId).toBe('sprint-1');
    expect(full.conversationId).toBe('conv-1');
    expect(full.currentTicketKey).toBe('VB-2');
    expect(full.pausedItems).toHaveLength(1);
    expect(full.stopRequestedAt).toBe(NOW);

    const base = {
      runId: 'run-3',
      projectId: 'project-1',
      scope: 'ticket',
      status: 'running',
      startedAt: NOW,
      updatedAt: NOW,
    };
    expect(ActiveRunSchema.safeParse({ ...base, scope: 'epic' }).success).toBe(false);
    expect(ActiveRunSchema.safeParse({ ...base, status: 'cancelled' }).success).toBe(false);
    expect(ActiveRunSchema.safeParse({ ...base, runId: '' }).success).toBe(false);
    expect(ActiveRunSchema.safeParse({ ...base, rolloverCount: -1 }).success).toBe(false);
  });

  it('attaches optional nullable activeRun to BoardSnapshotSchema', () => {
    const base = {
      project: { id: 'p', slug: 'p', name: 'P', createdAt: NOW, updatedAt: NOW },
      sprints: [],
      tickets: [],
      generatedAt: NOW,
    };
    expect(BoardSnapshotSchema.parse(base).activeRun).toBeUndefined();
    expect(BoardSnapshotSchema.parse({ ...base, activeRun: null }).activeRun).toBeNull();

    const withRun = BoardSnapshotSchema.parse({
      ...base,
      activeRun: {
        runId: 'run-1',
        projectId: 'p',
        scope: 'sprint',
        sprintId: 's1',
        status: 'paused',
        startedAt: NOW,
        updatedAt: NOW,
      },
    });
    expect(withRun.activeRun?.runId).toBe('run-1');
    expect(withRun.activeRun?.pausedItems).toEqual([]);
  });
});

describe('parseHandoffMarkdown', () => {
  it('parses the lean Ticket 1 format', () => {
    const md = [
      'Ticket 1: Add login',
      'Type: feature',
      'Priority: high',
      'Blocked By: None',
      'Files: src/a.ts, src/b.ts',
      'Precheck: run npm install',
      'Contracts: POST /login',
      'Tasks:',
      '- [ ] Build form',
      '- [x] Wire handler',
      'Verify: npm test',
      'Guard: do not touch auth',
    ].join('\n');
    const [ticket] = parseHandoffMarkdown(md);
    expect(ticket?.ticketKey).toBe('T1');
    expect(ticket?.title).toBe('Add login');
    expect(ticket?.priority).toBe('high');
    expect(ticket?.blockedBy).toEqual([]);
    expect(ticket?.files).toEqual(['src/a.ts', 'src/b.ts']);
    expect(ticket?.precheck).toBe('run npm install');
    expect(ticket?.contracts).toEqual(['POST /login']);
    expect(ticket?.tasks.map((t) => [t.taskKey, t.isDone])).toEqual([['T1.T1', false], ['T1.T2', true]]);
    expect(ticket?.verify).toBe('npm test');
    expect(ticket?.guard).toBe('do not touch auth');
  });

  it('parses multi-ticket markdown with --- and keyPrefix', () => {
    const md = ['Ticket 1: First', 'Tasks:', '- [ ] A', '---', 'Ticket 2: Second', 'Tasks:', '- [ ] B'].join('\n');
    const tickets = parseHandoffMarkdown(md, { keyPrefix: 'VB' });
    expect(tickets.map((t) => t.ticketKey)).toEqual(['VB-1', 'VB-2']);
    expect(tickets[1]?.tasks[0]?.taskKey).toBe('VB-2.T1');
  });

  it('reads checkboxes and inline blocked-by refs', () => {
    const md = ['Ticket 1: X', 'Tasks:', '- [ ] First', '- [x] Second (blocked by: T1.T1)'].join('\n');
    const [ticket] = parseHandoffMarkdown(md);
    expect(ticket?.tasks[1]?.isDone).toBe(true);
    expect(ticket?.tasks[1]?.blockedBy).toEqual(['T1.T1']);
  });

  it('supports legacy aliases', () => {
    const md = [
      'Ticket 1: Legacy',
      'Kind: bug',
      'Severity: p0',
      'Dependencies: T2',
      'Target Files: src/x.ts',
      'Preconditions: node 20',
      'Acceptance Criteria: works',
      'Checklist:',
      '- [ ] step',
      'Verification Command: npm run check',
      'Edge Cases: empty input',
    ].join('\n');
    const [ticket] = parseHandoffMarkdown(md);
    expect(ticket?.type).toBe('bug');
    expect(ticket?.priority).toBe('critical');
    expect(ticket?.blockedBy).toEqual(['T2']);
    expect(ticket?.files).toEqual(['src/x.ts']);
    expect(ticket?.precheck).toBe('node 20');
    expect(ticket?.contracts).toEqual(['works']);
    expect(ticket?.tasks).toHaveLength(1);
    expect(ticket?.verify).toBe('npm run check');
    expect(ticket?.guard).toBe('empty input');
  });

  it('handles guard edge cases', () => {
    const none = parseHandoffMarkdown(['Ticket 1: A', 'Blocked By: None', 'Files:', 'Tasks:', '- [ ] x'].join('\n'));
    expect(none[0]?.blockedBy).toEqual([]);
    expect(none[0]?.files).toEqual([]);
    expect(none[0]?.contracts).toEqual([]);

    expect(parseHandoffMarkdown('   ')).toEqual([]);
    expect(parseHandoffMarkdown('').length).toBe(0);

    const crlf = parseHandoffMarkdown('Ticket 1: CRLF\r\nFiles: a.ts\r\nTasks:\r\n- [ ] x\r\nPush as needed');
    expect(crlf[0]?.files).toEqual(['a.ts']);
    expect(crlf[0]?.tasks).toHaveLength(1);
  });

  it('preserves multi-word unresolved blocker entries on comma/semicolon-separated Blocked By lines', () => {
    const md = [
      'Ticket 1: Unresolved blockers',
      'Blocked By: Pending API key; Waiting on design, VB-2',
      'Tasks:',
      '- [ ] Wire endpoint',
    ].join('\n');
    const [ticket] = parseHandoffMarkdown(md);
    expect(ticket?.blockedBy).toEqual(['Pending API key', 'Waiting on design', 'VB-2']);

    const singleMultiWord = parseHandoffMarkdown([
      'Ticket 2: Single multi-word blocker',
      'Blocked By: Waiting for security review',
      'Tasks:',
      '- [ ] Deploy',
    ].join('\n'));
    expect(singleMultiWord[0]?.blockedBy).toEqual(['Waiting for security review']);

    const spaceSeparatedKeys = parseHandoffMarkdown([
      'Ticket 3: Space-separated keys',
      'Blocked By: VB-1 VB-2.T1',
      'Tasks:',
      '- [ ] Ship',
    ].join('\n'));
    expect(spaceSeparatedKeys[0]?.blockedBy).toEqual(['VB-1', 'VB-2.T1']);
  });
});

describe('extractHandoffHeading', () => {
  it('returns the first H1 heading for the sprint goal', () => {
    const md = [
      '# Sprint 4: Blocker Metadata & Handoff',
      '',
      '## Ticket 1: Add schema',
      '# Ignored second H1',
    ].join('\n');
    expect(extractHandoffHeading(md)).toBe('Sprint 4: Blocker Metadata & Handoff');
  });

  it('ignores fenced code blocks, H2+ headings, and empty H1 lines', () => {
    const md = [
      '```markdown',
      '# Fake Heading Inside Code',
      '```',
      '## Subheading',
      '#   ',
      '# Real `Sprint` Goal ##',
    ].join('\r\n');
    expect(extractHandoffHeading(md)).toBe('Real Sprint Goal');
    expect(extractHandoffHeading('## Only H2\nTicket 1: Work')).toBeUndefined();
    expect(extractHandoffHeading('   ')).toBeUndefined();
  });
});

describe('formatHydratedTaskPrompt', () => {
  it('injects ref and parent invariants', () => {
    const ticket = makeTicket({
      files: ['src/a.ts'],
      precheck: 'install',
      contracts: ['POST /x'],
      verify: 'npm test',
      guard: 'no auth edits',
    });
    const out = formatHydratedTaskPrompt(ticket, makeTask());
    expect(out).toContain('VibeBoard Ref: VB-1 / VB-1.T1');
    expect(out).toContain('Parent Invariants:');
    expect(out).toContain('- Files: src/a.ts');
    expect(out).toContain('- Precheck: install');
    expect(out).toContain('- Contracts: POST /x');
    expect(out).toContain('- Verify: npm test');
    expect(out).toContain('- Guard: no auth edits');
  });

  it('resolves internal and external blockers', () => {
    const ticket = makeTicket({
      tasks: [makeTask({ taskKey: 'VB-1.T1', title: 'First', isDone: true }), makeTask({ id: 'task-2', taskKey: 'VB-1.T2', title: 'Second' })],
    });
    const task = makeTask({ taskKey: 'VB-1.T3', blockedBy: ['VB-1.T1', 'VB-1.T2', 'VB-9.T1'] });
    const out = formatHydratedTaskPrompt(ticket, task);
    expect(out).toContain('- VB-1.T1 [done] First');
    expect(out).toContain('- VB-1.T2 [pending] Second');
    expect(out).toContain('- VB-9.T1 [external]');
  });

  it('injects upstream deltas from array, record, and auto-resolved tasks', () => {
    const ticket = makeTicket({
      tasks: [makeTask({ taskKey: 'VB-1.T1', title: 'First', handoffDelta: 'auto delta' })],
    });
    const task = makeTask({ taskKey: 'VB-1.T2', blockedBy: ['VB-1.T1'] });

    const fromArray = formatHydratedTaskPrompt(ticket, task, [{ taskKey: 'VB-1.T1', title: 'First', handoffDelta: 'explicit delta' }]);
    expect(fromArray).toContain('Upstream Handoff Deltas:');
    expect(fromArray).toContain('- VB-1.T1 — First: explicit delta');
    expect(fromArray).not.toContain('auto delta');

    const fromRecord = formatHydratedTaskPrompt(ticket, task, { 'VB-1.T1': 'record delta' });
    expect(fromRecord).toContain('- VB-1.T1: record delta');

    const auto = formatHydratedTaskPrompt(ticket, task);
    expect(auto).toContain('- VB-1.T1 — First: auto delta');
    expect(auto.match(/auto delta/g)).toHaveLength(1);
  });

  it('places VibeBoard Ref on line 1 above Sprint Invariants and renders checklist in whole-ticket mode', () => {
    const ticket = makeTicket({
      tasks: [
        makeTask({ taskKey: 'VB-1.T1', title: 'Done task', isDone: true }),
        makeTask({ id: 'task-2', taskKey: 'VB-1.T2', title: 'Pending task', isDone: false }),
      ],
    });

    const taskPull = formatHydratedTaskPrompt(ticket, ticket.tasks[1]!, undefined, 'SPRINT 1 — Focus');
    const taskLines = taskPull.split('\n');
    expect(taskLines[0]).toBe('VibeBoard Ref: VB-1 / VB-1.T2');
    expect(taskLines[1]).toBe('Sprint Invariants: SPRINT 1 — Focus');
    expect(taskPull).toContain('Task: VB-1.T2 — Pending task');

    const wholeTicket = formatHydratedTaskPrompt(ticket, null, undefined, 'Sprint Invariants: SPRINT 1 — Focus');
    const wholeLines = wholeTicket.split('\n');
    expect(wholeLines[0]).toBe('VibeBoard Ref: VB-1');
    expect(wholeLines[1]).toBe('Sprint Invariants: SPRINT 1 — Focus');
    expect(wholeTicket).toContain('Tasks:\n- [x] VB-1.T1 — Done task\n- [ ] VB-1.T2 — Pending task');
  });

  it('places WARNING: BLOCKED BY immediately below line 1 and preserves VibeBoard Ref on line 1', () => {
    const ticket = makeTicket({
      tasks: [
        makeTask({ taskKey: 'VB-1.T1', title: 'First', isDone: false }),
        makeTask({ id: 'task-2', taskKey: 'VB-1.T2', title: 'Second', isDone: false }),
      ],
    });

    const withSprint = formatHydratedTaskPrompt(
      ticket,
      ticket.tasks[1]!,
      undefined,
      'SPRINT 1 — Focus',
      ['VB-1.T1', 'VB-9'],
    );
    const withSprintLines = withSprint.split('\n');
    expect(withSprintLines[0]).toBe('VibeBoard Ref: VB-1 / VB-1.T2');
    expect(withSprintLines[1]).toBe(
      'WARNING: BLOCKED BY VB-1.T1, VB-9 — do not start until upstream blockers complete.',
    );
    expect(withSprintLines[2]).toBe('Sprint Invariants: SPRINT 1 — Focus');

    const withoutSprint = formatHydratedTaskPrompt(
      ticket,
      ticket.tasks[1]!,
      undefined,
      undefined,
      ['VB-1.T1'],
    );
    const withoutSprintLines = withoutSprint.split('\n');
    expect(withoutSprintLines[0]).toBe('VibeBoard Ref: VB-1 / VB-1.T2');
    expect(withoutSprintLines[1]).toBe(
      'WARNING: BLOCKED BY VB-1.T1 — do not start until upstream blockers complete.',
    );
    expect(withoutSprintLines[2]).toBe('Ticket: VB-1 — Ship the feature');

    const wholeTicketBlocked = formatHydratedTaskPrompt(
      ticket,
      null,
      undefined,
      'Sprint Invariants: SPRINT 1 — Focus',
      ['VB-0'],
    );
    const wholeTicketLines = wholeTicketBlocked.split('\n');
    expect(wholeTicketLines[0]).toBe('VibeBoard Ref: VB-1');
    expect(wholeTicketLines[1]).toBe(
      'WARNING: BLOCKED BY VB-0 — do not start until upstream blockers complete.',
    );
    expect(wholeTicketLines[2]).toBe('Sprint Invariants: SPRINT 1 — Focus');
  });

  it('deduplicates, trims, and ignores empty unresolvedBlockers entries without breaking backward compatibility', () => {
    const ticket = makeTicket();
    const task = makeTask();

    const deduped = formatHydratedTaskPrompt(ticket, task, undefined, undefined, [
      ' VB-1 ',
      'VB-2.T1',
      'VB-1',
      '',
      '   ',
    ]);
    expect(deduped.split('\n')[1]).toBe(
      'WARNING: BLOCKED BY VB-1, VB-2.T1 — do not start until upstream blockers complete.',
    );

    for (const emptyArg of [undefined, [], ['', '   ']] as const) {
      const prompt = formatHydratedTaskPrompt(ticket, task, undefined, 'SPRINT 1', emptyArg);
      const lines = prompt.split('\n');
      expect(prompt).not.toContain('WARNING: BLOCKED BY');
      expect(lines[0]).toBe('VibeBoard Ref: VB-1 / VB-1.T1');
      expect(lines[1]).toBe('Sprint Invariants: SPRINT 1');
    }
  });
});

describe('wouldCreateDependencyCycle', () => {
  const chain: DependencyNode[] = [
    { id: 'T1.T1', blockedBy: [] },
    { id: 'T1.T2', blockedBy: ['T1.T1'] },
    { id: 'T1.T3', blockedBy: ['T1.T2'] },
  ];

  it('detects self-loops and 2-node cycles', () => {
    expect(wouldCreateDependencyCycle(chain, 'T1.T1', 'T1.T1')).toBe(true);
    expect(wouldCreateDependencyCycle([{ id: 'A', blockedBy: ['B'] }, { id: 'B', blockedBy: [] }], 'B', 'A')).toBe(true);
  });

  it('detects transitive 3-node cycles', () => {
    expect(wouldCreateDependencyCycle(chain, 'T1.T1', 'T1.T3')).toBe(true);
  });

  it('returns false for acyclic chains and diamond DAGs', () => {
    expect(wouldCreateDependencyCycle(chain, 'T1.T3', 'T1.T1')).toBe(false);
    const diamond: DependencyNode[] = [
      { id: 'A', blockedBy: [] },
      { id: 'B', blockedBy: ['A'] },
      { id: 'C', blockedBy: ['A'] },
      { id: 'D', blockedBy: ['B', 'C'] },
    ];
    expect(wouldCreateDependencyCycle(diamond, 'D', 'A')).toBe(false);
    expect(wouldCreateDependencyCycle(diamond, 'A', 'D')).toBe(true);
  });

  it('accepts Map and Record inputs and survives unrelated cycles', () => {
    const map = new Map<string, readonly string[]>([['A', ['B']], ['B', []]]);
    expect(wouldCreateDependencyCycle(map, 'B', 'A')).toBe(true);
    expect(wouldCreateDependencyCycle(map, 'A', 'B')).toBe(false);

    const record: Record<string, readonly string[]> = { A: ['B'], B: [] };
    expect(wouldCreateDependencyCycle(record, 'B', 'A')).toBe(true);

    const cyclic: DependencyNode[] = [
      { id: 'X', blockedBy: ['Y'] },
      { id: 'Y', blockedBy: ['X'] },
      { id: 'Z', blockedBy: [] },
    ];
    expect(wouldCreateDependencyCycle(cyclic, 'Z', 'X')).toBe(false);
  });
});

describe('formatAutonomousRunPrompt', () => {
  it('renders ticket scoped prompts with metadata, invariants, deltas, and ticket-mode rules', () => {
    const ticket = makeTicket({
      ticketKey: 'VB-29',
      title: 'Autonomous runner',
      files: ['packages/shared/src/handoff_parser.ts'],
      precheck: 'npm install',
      contracts: ['formatAutonomousRunPrompt(input)'],
      verify: 'npm test --workspace=@vibeboard/shared',
      guard: 'never change formatHydratedTaskPrompt output',
      tasks: [
        makeTask({
          taskKey: 'VB-29.T2',
          title: 'Queue helper',
          isDone: true,
          handoffDelta: 'auto delta',
        }),
        makeTask({ id: 'task-2', taskKey: 'VB-29.T3', title: 'Add prompt formatter' }),
      ],
    });
    const task = makeTask({
      id: 'task-2',
      ticketId: 'ticket-1',
      taskKey: 'VB-29.T3',
      title: 'Add prompt formatter',
      blockedBy: ['VB-29.T2'],
    });
    const run = { runId: 'run-1', scope: 'ticket' as const, rolloverCount: 0, maxRollovers: 10 };

    const withTask = formatAutonomousRunPrompt({ run, ticket, task });
    const withTaskLines = withTask.split('\n');
    expect(withTaskLines[0]).toBe('VibeBoard Ref: VB-29 / VB-29.T3');
    expect(withTaskLines[1]).toBe('Autonomous Run Metadata:');
    expect(withTask).toContain('- Run ID: run-1');
    expect(withTask).toContain('- Mode: ticket (Autonomous Ticket Run)');
    expect(withTask).toContain('- Rollover: 0/10');
    expect(withTask).toContain('- Current Ticket: VB-29');
    expect(withTask).toContain('Ticket: VB-29 — Autonomous runner');
    expect(withTask).toContain('Task: VB-29.T3 — Add prompt formatter');
    expect(withTask).toContain('Parent Invariants:');
    expect(withTask).toContain('- Files: packages/shared/src/handoff_parser.ts');
    expect(withTask).toContain('- Precheck: npm install');
    expect(withTask).toContain('- Contracts: formatAutonomousRunPrompt(input)');
    expect(withTask).toContain('- Verify: npm test --workspace=@vibeboard/shared');
    expect(withTask).toContain('- Guard: never change formatHydratedTaskPrompt output');
    expect(withTask).toContain('Resolved Blockers:');
    expect(withTask).toContain('- VB-29.T2 [done] Queue helper');
    expect(withTask).toContain('Upstream Handoff Deltas:');
    expect(withTask).toContain('- VB-29.T2 — Queue helper: auto delta');
    expect(withTask).not.toContain('Sprint Queue:');

    expect(withTask).toContain('Autonomous Runner Rules:');
    expect(withTask).toContain('get_run_state');
    expect(withTask).toContain('stopRequestedAt');
    expect(withTask).toContain('Executor Routing:');
    expect(withTask).toContain('respecting hard stops');
    expect(withTask).toContain('at clean task/ticket boundaries');
    expect(withTask).toContain('at most 2 times before pausing');
    expect(withTask).toContain('update_run_state');
    expect(withTask).toContain('rollover_run_chat');
    expect(withTask).toContain('currently 0/10');
    expect(withTask).toContain('rollover_limit');
    expect(withTask).toContain('git status --short');
    expect(withTask).toContain('dirty_tree');
    expect(withTask).toContain('handoffDelta');
    expect(withTask).toContain('git push');
    expect(withTask).toContain('In ticket mode, pause the run immediately');
    expect(withTask).not.toContain('park the blocked/failing ticket');

    const withoutTask = formatAutonomousRunPrompt({
      run,
      ticket,
      upstreamDeltas: { 'VB-29.T1': 'explicit delta' },
      repoPath: '  d:\\GitHub\\vibe-board-studio  ',
    });
    const withoutTaskLines = withoutTask.split('\n');
    expect(withoutTaskLines[0]).toBe('VibeBoard Ref: VB-29');
    expect(withoutTask).toContain('- Workspace Repo: d:\\GitHub\\vibe-board-studio');
    expect(withoutTask).toContain('Tasks:');
    expect(withoutTask).toContain('- [x] VB-29.T2 — Queue helper');
    expect(withoutTask).toContain('- [ ] VB-29.T3 — Add prompt formatter');
    expect(withoutTask).toContain('- VB-29.T1: explicit delta');
    expect(withoutTask).not.toContain('Task: VB-29.T3');
  });

  it('renders sprint scoped prompts with queue summary, parked reasons, paused items, and sprint-mode rules', () => {
    const runnableFirst = makeTicket({
      id: 'ticket-a',
      ticketKey: 'VB-30',
      title: 'First runnable',
      status: 'ready',
      sprintId: 'sprint-1',
      tasks: [makeTask({ taskKey: 'VB-30.T1', title: 'First task', isDone: true })],
    });
    const runnableSecond = makeTicket({
      id: 'ticket-b',
      ticketKey: 'VB-31',
      title: 'Second runnable',
      status: 'in_progress',
      sprintId: 'sprint-1',
      tasks: [],
    });
    const parked = makeTicket({
      id: 'ticket-c',
      ticketKey: 'VB-32',
      title: 'Parked work',
      sprintId: 'sprint-1',
    });
    const blocked = makeTicket({
      id: 'ticket-d',
      ticketKey: 'VB-33',
      title: 'Blocked work',
      sprintId: 'sprint-1',
    });

    const out = formatAutonomousRunPrompt({
      run: {
        runId: 'run-2',
        scope: 'sprint',
        rolloverCount: 3,
        maxRollovers: 10,
        sprintId: 'sprint-1',
        pausedItems: [
          {
            ticketKey: 'VB-32',
            kind: 'decision_needed',
            reason: 'Need design sign-off',
            pausedAt: NOW,
          },
        ],
      },
      sprint: { id: 'sprint-1', name: 'Sprint 7', goal: 'Ship the autonomous runner' },
      sprintQueue: {
        runnableTickets: [runnableFirst, runnableSecond],
        parkedTickets: [parked],
        blockedTickets: [blocked],
        completedCount: 2,
      },
      resumeContext: '  Continue from VB-30 after the Rollover.  ',
    });

    const lines = out.split('\n');
    expect((lines[0] ?? '').startsWith('VibeBoard Ref:')).toBe(true);
    expect(lines[0]).toBe('VibeBoard Ref: VB-30 (Sprint: Sprint 7)');
    expect(lines[1]).toBe('Sprint Invariants: Sprint 7 — Ship the autonomous runner');
    expect(lines[2]).toBe('Autonomous Run Metadata:');
    expect(out).toContain('- Run ID: run-2');
    expect(out).toContain('- Mode: sprint (Autonomous Sprint Run)');
    expect(out).toContain('- Rollover: 3/10');
    expect(out).toContain('- Sprint: Sprint 7 (sprint-1)');
    expect(out).toContain('- Current Ticket: VB-30');

    expect(out).toContain('Sprint Queue:');
    expect(out).toContain('- Summary: 2 completed, 2 runnable, 1 parked, 1 blocked');
    expect(out).toContain(
      'Runnable Tickets (topological order):\n' +
        '1. VB-30 [ready] [current] — First runnable (1/1 tasks done)\n' +
        '2. VB-31 [in_progress] — Second runnable (0/0 tasks done)',
    );
    expect(out).toContain('Parked Tickets (skip and exclude transitive dependents):');
    expect(out).toContain('- VB-32 — Parked work (paused: Need design sign-off)');
    expect(out).toContain('Blocked Tickets:');
    expect(out).toContain('- VB-33 — Blocked work');

    expect(out).toContain('Paused Items:');
    expect(out).toContain('- VB-32 [decision_needed]: Need design sign-off');
    expect(out).toContain('Ticket: VB-30 — First runnable');
    expect(out).toContain('- [x] VB-30.T1 — First task');
    expect(out).toContain('Resolved Blockers: None');

    expect(out).toContain('Resume Context:');
    expect(out).toContain('Continue from VB-30 after the Rollover.');
    expect(out).toContain('In sprint mode, park the blocked/failing ticket');
    expect(out).toContain('currently 3/10');
    expect(out).not.toContain('In ticket mode, pause the run immediately');
  });

  it('places the unresolved-blockers warning immediately below line 1', () => {
    const ticket = makeTicket({ ticketKey: 'VB-29', title: 'Autonomous runner' });
    const out = formatAutonomousRunPrompt({
      run: { runId: 'run-3', scope: 'ticket', rolloverCount: 0, maxRollovers: 10 },
      ticket,
      unresolvedBlockers: [' VB-27 ', 'VB-28.T1', 'VB-27', '   '],
    });

    const lines = out.split('\n');
    expect(lines[0]).toBe('VibeBoard Ref: VB-29');
    expect(lines[1]).toBe(
      'WARNING: BLOCKED BY VB-27, VB-28.T1 — do not start until upstream blockers complete.',
    );
    expect(lines[2]).toBe('Autonomous Run Metadata:');

    const noWarning = formatAutonomousRunPrompt({
      run: { runId: 'run-3', scope: 'ticket', rolloverCount: 0, maxRollovers: 10 },
      ticket,
      unresolvedBlockers: ['', '   '],
    });
    expect(noWarning).not.toContain('WARNING: BLOCKED BY');
    expect(noWarning.split('\n')[1]).toBe('Autonomous Run Metadata:');
  });

  it('emits the Turn-1 Workspace Repo Preflight rule only when repoPath is provided', () => {
    const ticket = makeTicket({ ticketKey: 'VB-31', title: 'Repo preflight' });

    const withRepo = formatAutonomousRunPrompt({
      run: { runId: 'run-5', scope: 'ticket', rolloverCount: 0, maxRollovers: 10 },
      ticket,
      repoPath: 'D:\\GitHub\\example-app',
    });

    expect(withRepo).toContain('- Workspace Repo: D:\\GitHub\\example-app');
    expect(withRepo).toContain('Workspace Repo Preflight (Turn 1)');
    expect(withRepo).toContain('git rev-parse --show-toplevel');
    expect(withRepo).toContain('`Workspace Repo: D:\\GitHub\\example-app`');
    expect(withRepo).toContain('kind: "decision_needed"');
    expect(withRepo).toContain('never edit files or run commands in the wrong repo');

    // The preflight rule must be the first bullet under Autonomous Runner Rules.
    const lines = withRepo.split('\n');
    const rulesIndex = lines.indexOf('Autonomous Runner Rules:');
    expect(rulesIndex).toBeGreaterThan(-1);
    expect(lines[rulesIndex + 1]).toContain('Workspace Repo Preflight (Turn 1)');

    const withoutRepo = formatAutonomousRunPrompt({
      run: { runId: 'run-5', scope: 'ticket', rolloverCount: 0, maxRollovers: 10 },
      ticket,
    });
    expect(withoutRepo).not.toContain('Workspace Repo Preflight');
    expect(withoutRepo).not.toContain('- Workspace Repo:');
  });

  it('falls back to explicit upstream deltas when no ticket resolves in sprint scope', () => {
    const out = formatAutonomousRunPrompt({
      run: { runId: 'run-4', scope: 'sprint', rolloverCount: 1, maxRollovers: 5 },
      sprint: { id: 'sprint-9', name: '' },
      sprintQueue: { runnableTickets: [], completedCount: 3 },
      upstreamDeltas: [{ taskKey: 'VB-40.T1', title: 'Upstream work', handoffDelta: 'blocked delta' }],
    });

    const lines = out.split('\n');
    expect(lines[0]).toBe('VibeBoard Ref: Sprint Run');
    expect(lines[1]).toBe('Autonomous Run Metadata:');
    expect(out).toContain('- Sprint: sprint-9');
    expect(out).toContain('- Rollover: 1/5');
    expect(out).toContain('- Runnable Tickets: None');
    expect(out).toContain('- Summary: 3 completed, 0 runnable, 0 parked, 0 blocked');
    expect(out).toContain('Upstream Handoff Deltas:');
    expect(out).toContain('- VB-40.T1 — Upstream work: blocked delta');
    expect(out).not.toContain('\nTicket: ');
    expect(out).not.toContain('Resolved Blockers:');
    expect(out).not.toContain('- Current Ticket:');
    expect(out).not.toContain('Sprint Invariants:');
    expect(out).toContain('Autonomous Runner Rules:');
  });
});
