import { describe, expect, it } from 'vitest';
import {
  computeSprintRunQueue,
  type BlockerMetaTaskInput,
  type RunnerQueueTicketInput,
  type TicketPriority,
  type TicketStatus,
} from '../src/index';

const SPRINT = 'sprint-1';
const OTHER_SPRINT = 'sprint-2';

function makeTicket(
  ticketKey: string,
  overrides: {
    status?: TicketStatus;
    sprintId?: string | null;
    blockedBy?: readonly string[];
    tasks?: readonly BlockerMetaTaskInput[];
    priority?: TicketPriority;
    position?: number;
    createdAt?: string;
  } = {},
): RunnerQueueTicketInput {
  return {
    ticketKey,
    status: overrides.status ?? 'ready',
    sprintId: overrides.sprintId === undefined ? SPRINT : overrides.sprintId,
    ...(overrides.blockedBy ? { blockedBy: overrides.blockedBy } : {}),
    ...(overrides.tasks ? { tasks: overrides.tasks } : {}),
    ...(overrides.priority ? { priority: overrides.priority } : {}),
    ...(overrides.position === undefined ? {} : { position: overrides.position }),
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
  };
}

function keys(tickets: readonly { ticketKey: string }[]): string[] {
  return tickets.map((ticket) => ticket.ticketKey);
}

function indexOfKey(tickets: readonly { ticketKey: string }[], key: string): number {
  return keys(tickets).indexOf(key);
}

describe('computeSprintRunQueue — empty and unknown sprint', () => {
  it('returns empty collections for empty input', () => {
    const result = computeSprintRunQueue([], SPRINT);
    expect(result.runnableTickets).toEqual([]);
    expect(result.parkedTickets).toEqual([]);
    expect(result.blockedTickets).toEqual([]);
    expect(result.completedCount).toBe(0);
  });

  it('returns empty collections for an unknown sprintId', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'ready' }),
      makeTicket('VB-2', { status: 'done' }),
    ];
    const result = computeSprintRunQueue(tickets, 'sprint-unknown');
    expect(keys(result.runnableTickets)).toEqual([]);
    expect(keys(result.parkedTickets)).toEqual([]);
    expect(keys(result.blockedTickets)).toEqual([]);
    expect(result.completedCount).toBe(0);
  });
});

describe('computeSprintRunQueue — status filtering', () => {
  it('keeps only ready and in_progress tickets of the target sprint and counts done tickets', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'ready', position: 0 }),
      makeTicket('VB-2', { status: 'in_progress', position: 1 }),
      makeTicket('VB-3', { status: 'backlog', position: 2 }),
      makeTicket('VB-4', { status: 'in_review', position: 3 }),
      makeTicket('VB-5', { status: 'done', position: 4 }),
      makeTicket('VB-6', { status: 'done', position: 5 }),
      makeTicket('VB-7', { status: 'ready', sprintId: OTHER_SPRINT, position: 6 }),
      makeTicket('VB-8', { status: 'done', sprintId: OTHER_SPRINT, position: 7 }),
      makeTicket('VB-9', { status: 'ready', sprintId: null, position: 8 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    // `in_progress` ranks before `ready`, so VB-2 leads even though VB-1 has a lower position.
    expect(keys(result.runnableTickets)).toEqual(['VB-2', 'VB-1']);
    expect(result.parkedTickets).toEqual([]);
    expect(result.blockedTickets).toEqual([]);
    expect(result.completedCount).toBe(2);
  });
});

describe('computeSprintRunQueue — topological ordering', () => {
  it('orders a dependency chain strictly in dependency order regardless of position', () => {
    const tickets = [
      makeTicket('VB-3', { blockedBy: ['VB-2'], position: 0 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-1', { position: 2 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-2', 'VB-3']);
    expect(result.blockedTickets).toEqual([]);
  });

  it('orders a diamond DAG with upstream tickets before downstream tickets', () => {
    const tickets = [
      makeTicket('VB-4', { blockedBy: ['VB-2', 'VB-3'], position: 0 }),
      makeTicket('VB-3', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 2 }),
      makeTicket('VB-1', { position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    // VB-3 has the lower position among the two branches ready after VB-1.
    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-3', 'VB-2', 'VB-4']);
    expect(indexOfKey(result.runnableTickets, 'VB-1')).toBeLessThan(
      indexOfKey(result.runnableTickets, 'VB-2'),
    );
    expect(indexOfKey(result.runnableTickets, 'VB-1')).toBeLessThan(
      indexOfKey(result.runnableTickets, 'VB-3'),
    );
    expect(indexOfKey(result.runnableTickets, 'VB-2')).toBeLessThan(
      indexOfKey(result.runnableTickets, 'VB-4'),
    );
    expect(indexOfKey(result.runnableTickets, 'VB-3')).toBeLessThan(
      indexOfKey(result.runnableTickets, 'VB-4'),
    );
    expect(result.blockedTickets).toEqual([]);
  });
});

describe('computeSprintRunQueue — deterministic tie-breaking', () => {
  it('prefers in_progress before ready', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'ready', position: 0 }),
      makeTicket('VB-2', { status: 'in_progress', position: 9 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-2', 'VB-1']);
  });

  it('orders by position ascending when status matches', () => {
    const tickets = [
      makeTicket('VB-1', { position: 2 }),
      makeTicket('VB-2', { position: 1 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-2', 'VB-1']);
  });

  it('orders by priority critical > high > medium > low, defaulting to medium', () => {
    const tickets = [
      makeTicket('VB-1', { priority: 'low' }),
      makeTicket('VB-2', { priority: 'critical' }),
      makeTicket('VB-3'), // defaults to medium
      makeTicket('VB-4', { priority: 'high' }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-2', 'VB-4', 'VB-3', 'VB-1']);
  });

  it('orders by createdAt ascending and then numeric ticketKey', () => {
    const tickets = [
      makeTicket('VB-10', { createdAt: '2026-01-01T00:00:00.000Z' }),
      makeTicket('VB-2', { createdAt: '2026-01-01T00:00:00.000Z' }),
      makeTicket('VB-9', { createdAt: '2026-01-02T00:00:00.000Z' }),
      makeTicket('VB-8', { createdAt: '2025-12-31T00:00:00.000Z' }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-8', 'VB-2', 'VB-10', 'VB-9']);
  });
});

describe('computeSprintRunQueue — parked tickets and transitive dependents', () => {
  it('parks a paused ticket and blocks its direct and transitive dependents', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-3', { blockedBy: ['VB-2'], position: 2 }),
      makeTicket('VB-4', { position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, [' VB-1 ']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual(['VB-4']);
    expect(keys(result.blockedTickets)).toEqual(['VB-2', 'VB-3']);
  });

  it('blocks the merge node of a diamond when one branch is parked', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-3', { blockedBy: ['VB-1'], position: 2 }),
      makeTicket('VB-4', { blockedBy: ['VB-2', 'VB-3'], position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-2']);

    expect(keys(result.parkedTickets)).toEqual(['VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-3']);
    expect(keys(result.blockedTickets)).toEqual(['VB-4']);
  });

  it('ignores empty paused keys without parking anything', () => {
    const tickets = [makeTicket('VB-1', { position: 0 })];

    const result = computeSprintRunQueue(tickets, SPRINT, ['', '   ']);

    expect(keys(result.runnableTickets)).toEqual(['VB-1']);
    expect(result.parkedTickets).toEqual([]);
  });
});

describe('computeSprintRunQueue — external and non-runnable blockers', () => {
  it('blocks tickets whose upstream is backlog, in_review, in another sprint, or missing', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'backlog', position: 0 }),
      makeTicket('VB-2', { status: 'in_review', position: 1 }),
      makeTicket('VB-3', { status: 'in_progress', sprintId: OTHER_SPRINT, position: 2 }),
      makeTicket('VB-4', { blockedBy: ['VB-1'], position: 3 }),
      makeTicket('VB-5', { blockedBy: ['VB-2'], position: 4 }),
      makeTicket('VB-6', { blockedBy: ['VB-3'], position: 5 }),
      makeTicket('VB-7', { blockedBy: ['VB-999'], position: 6 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual([]);
    expect(result.parkedTickets).toEqual([]);
    expect(keys(result.blockedTickets)).toEqual(['VB-4', 'VB-5', 'VB-6', 'VB-7']);
    expect(result.completedCount).toBe(0);
  });

  it('blocks transitive dependents of an externally blocked ticket', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'backlog', position: 0 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-3', { blockedBy: ['VB-2'], position: 2 }),
      makeTicket('VB-4', { position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-4']);
    expect(keys(result.blockedTickets)).toEqual(['VB-2', 'VB-3']);
  });

  it('treats blockers resolved by done tickets in this or another sprint as runnable', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'done', position: 0 }),
      makeTicket('VB-2', { status: 'done', sprintId: OTHER_SPRINT, position: 1 }),
      makeTicket('VB-3', { blockedBy: ['VB-1'], position: 2 }),
      makeTicket('VB-4', { blockedBy: ['VB-2'], position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-3', 'VB-4']);
    expect(result.blockedTickets).toEqual([]);
    expect(result.completedCount).toBe(1);
  });
});

describe('computeSprintRunQueue — task-level blockers', () => {
  it('orders tickets by a cross-ticket incomplete task blocker', () => {
    const tickets = [
      makeTicket('VB-2', {
        position: 0,
        tasks: [
          { taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-1.T2'] },
        ],
      }),
      makeTicket('VB-1', {
        position: 5,
        tasks: [
          { taskKey: 'VB-1.T1', isDone: true },
          { taskKey: 'VB-1.T2', isDone: false },
        ],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-2']);
    expect(result.blockedTickets).toEqual([]);
  });

  it('blocks a ticket whose cross-ticket task blocker is parked', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [{ taskKey: 'VB-1.T2', isDone: false }],
      }),
      makeTicket('VB-2', {
        position: 1,
        tasks: [{ taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-1.T2'] }],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual([]);
    expect(keys(result.blockedTickets)).toEqual(['VB-2']);
  });

  it('runs a ticket when its cross-ticket task blocker is already done even if the owner is parked', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [{ taskKey: 'VB-1.T2', isDone: true }],
      }),
      makeTicket('VB-2', {
        position: 1,
        tasks: [{ taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-1.T2'] }],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual(['VB-2']);
    expect(result.blockedTickets).toEqual([]);
  });

  it('keeps a ticket runnable when its tasks are sequentially blocked inside the ticket', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [
          { taskKey: 'VB-1.T1', isDone: false },
          { taskKey: 'VB-1.T2', isDone: false, blockedBy: ['VB-1.T1'] },
        ],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-1']);
    expect(result.blockedTickets).toEqual([]);
  });

  it('blocks a ticket whose incomplete tasks form an intra-ticket cycle', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [
          { taskKey: 'VB-1.T1', isDone: false, blockedBy: ['VB-1.T2'] },
          { taskKey: 'VB-1.T2', isDone: false, blockedBy: ['VB-1.T1'] },
        ],
      }),
      makeTicket('VB-2', { position: 1 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual(['VB-2']);
  });

  it('blocks tickets that form a cross-ticket dependency cycle without hanging', () => {
    const tickets = [
      makeTicket('VB-1', { blockedBy: ['VB-2'], position: 0 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-3', { blockedBy: ['VB-4'], position: 2 }),
      makeTicket('VB-4', { position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-4', 'VB-3']);
  });
});

describe('computeSprintRunQueue — non-mutation', () => {
  it('does not mutate the input array or any ticket object', () => {
    const tickets: RunnerQueueTicketInput[] = [
      makeTicket('VB-3', { blockedBy: ['VB-2'], position: 0, priority: 'high' }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1, priority: 'low' }),
      makeTicket('VB-1', { position: 2, priority: 'critical' }),
      makeTicket('VB-4', { status: 'done', position: 3 }),
      makeTicket('VB-5', { status: 'backlog', position: 4 }),
    ];
    const snapshot = JSON.parse(JSON.stringify(tickets)) as RunnerQueueTicketInput[];
    const orderBefore = keys(tickets);

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-5']);

    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-2', 'VB-3']);
    expect(tickets).toEqual(snapshot);
    expect(keys(tickets)).toEqual(orderBefore);
    expect(result.runnableTickets[0]).toBe(tickets[2]);
  });
});

describe('computeSprintRunQueue — topological precedence over status rank', () => {
  it('runs a ready upstream ticket before a lower-positioned in_progress dependent', () => {
    const tickets = [
      makeTicket('VB-2', { status: 'in_progress', position: 0, blockedBy: ['VB-1'] }),
      makeTicket('VB-1', { status: 'ready', position: 5 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    // VB-2 outranks VB-1 by status/position, but its upstream must execute first.
    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-2']);
    expect(result.parkedTickets).toEqual([]);
    expect(result.blockedTickets).toEqual([]);
  });
});

describe('computeSprintRunQueue — adversarial exclusion of non-eligible tickets', () => {
  it('excludes backlog and in_review tickets even with critical priority, position 0, and paused keys', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'backlog', priority: 'critical', position: 0 }),
      makeTicket('VB-2', { status: 'in_review', priority: 'critical', position: 0 }),
      makeTicket('VB-3', { status: 'done', priority: 'critical', position: 0 }),
      makeTicket('VB-4', { status: 'ready', position: 4 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1', 'VB-2', 'VB-3']);

    expect(keys(result.runnableTickets)).toEqual(['VB-4']);
    expect(result.parkedTickets).toEqual([]);
    expect(result.blockedTickets).toEqual([]);
    // A `done` ticket paused via pausedTicketKeys still counts as completed.
    expect(result.completedCount).toBe(1);
  });
});

describe('computeSprintRunQueue — deep mixed ticket/task parked skipping', () => {
  it('skips a parked ticket and its mixed ticket/task transitive dependents while running an independent chain', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', {
        position: 1,
        blockedBy: ['VB-1'],
        tasks: [{ taskKey: 'VB-2.T1', isDone: false }],
      }),
      makeTicket('VB-3', {
        position: 2,
        tasks: [{ taskKey: 'VB-3.T1', isDone: false, blockedBy: ['VB-2.T1'] }],
      }),
      makeTicket('VB-4', { position: 3, blockedBy: ['VB-3'] }),
      makeTicket('VB-5', { position: 4 }),
      makeTicket('VB-6', { position: 5, blockedBy: ['VB-5'] }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual(['VB-5', 'VB-6']);
    expect(keys(result.blockedTickets)).toEqual(['VB-2', 'VB-3', 'VB-4']);
    expect(result.completedCount).toBe(0);
  });
});

describe('computeSprintRunQueue — self-referential and task-to-ticket blockers', () => {
  it('blocks a ticket that lists itself as a blocker and its downstream dependents', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0, blockedBy: ['VB-1'] }),
      makeTicket('VB-2', { position: 1, blockedBy: ['VB-1'] }),
      makeTicket('VB-3', { position: 2 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-3']);
  });

  it('blocks a ticket that lists its own incomplete task as a blocker and its downstream dependents', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        blockedBy: ['VB-1.T1'],
        tasks: [{ taskKey: 'VB-1.T1', isDone: false }],
      }),
      makeTicket('VB-2', { position: 1, blockedBy: ['VB-1'] }),
      makeTicket('VB-3', { position: 2 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-3']);
  });

  it('blocks a ticket whose incomplete task has a self-loop and its downstream dependents', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [{ taskKey: 'VB-1.T1', isDone: false, blockedBy: ['VB-1.T1'] }],
      }),
      makeTicket('VB-2', { position: 1, blockedBy: ['VB-1'] }),
      makeTicket('VB-3', { position: 2 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-3']);
  });

  it('blocks a ticket whose incomplete task is blocked by its own parent ticket key', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [{ taskKey: 'VB-1.T1', isDone: false, blockedBy: ['VB-1'] }],
      }),
      makeTicket('VB-2', { position: 1, blockedBy: ['VB-1'] }),
      makeTicket('VB-3', { position: 2 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-3']);
  });

  it('orders tickets when a task is blocked by an upstream ready ticket key', () => {
    const tickets = [
      makeTicket('VB-2', {
        position: 0,
        tasks: [{ taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-1'] }],
      }),
      makeTicket('VB-1', { position: 5 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-1', 'VB-2']);
    expect(result.blockedTickets).toEqual([]);
  });

  it('blocks a ticket whose task is blocked by a parked upstream ticket key', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', {
        position: 1,
        tasks: [{ taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-1'] }],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.blockedTickets)).toEqual(['VB-2']);
    expect(result.runnableTickets).toEqual([]);
  });

  it('blocks a ticket whose task is blocked by a backlog upstream ticket key', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'backlog', position: 0 }),
      makeTicket('VB-2', {
        position: 1,
        tasks: [{ taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-1'] }],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-2']);
    expect(result.runnableTickets).toEqual([]);
  });

  it('blocks a ticket whose task points at a missing key or another sprint task', () => {
    const tickets = [
      makeTicket('VB-1', {
        status: 'in_progress',
        sprintId: OTHER_SPRINT,
        position: 0,
        tasks: [{ taskKey: 'VB-1.T1', isDone: false }],
      }),
      makeTicket('VB-2', {
        position: 1,
        tasks: [{ taskKey: 'VB-2.T1', isDone: false, blockedBy: ['VB-999'] }],
      }),
      makeTicket('VB-3', {
        position: 2,
        tasks: [{ taskKey: 'VB-3.T1', isDone: false, blockedBy: ['VB-1.T1'] }],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-2', 'VB-3']);
    expect(result.runnableTickets).toEqual([]);
    expect(result.parkedTickets).toEqual([]);
  });

  it('keeps a ticket runnable when only its completed task references a parked or backlog blocker', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', { status: 'backlog', position: 1 }),
      makeTicket('VB-3', {
        position: 2,
        tasks: [
          { taskKey: 'VB-3.T1', isDone: true, blockedBy: ['VB-1', 'VB-2'] },
          { taskKey: 'VB-3.T2', isDone: false },
        ],
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual(['VB-3']);
    expect(result.blockedTickets).toEqual([]);
  });
});

describe('computeSprintRunQueue — cycles with downstream propagation', () => {
  it('blocks a 3-node ticket cycle together with its downstream dependents', () => {
    const tickets = [
      makeTicket('VB-1', { blockedBy: ['VB-3'], position: 0 }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-3', { blockedBy: ['VB-2'], position: 2 }),
      makeTicket('VB-4', { blockedBy: ['VB-2'], position: 3 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2', 'VB-3', 'VB-4']);
    expect(result.runnableTickets).toEqual([]);
    expect(result.parkedTickets).toEqual([]);
  });

  it('blocks a ticket whose incomplete tasks form a 3-node intra-ticket cycle', () => {
    const tickets = [
      makeTicket('VB-1', {
        position: 0,
        tasks: [
          { taskKey: 'VB-1.T1', isDone: false, blockedBy: ['VB-1.T2'] },
          { taskKey: 'VB-1.T2', isDone: false, blockedBy: ['VB-1.T3'] },
          { taskKey: 'VB-1.T3', isDone: false, blockedBy: ['VB-1.T1'] },
        ],
      }),
      makeTicket('VB-2', { blockedBy: ['VB-1'], position: 1 }),
      makeTicket('VB-3', { position: 2 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.blockedTickets)).toEqual(['VB-1', 'VB-2']);
    expect(keys(result.runnableTickets)).toEqual(['VB-3']);
  });
});

describe('computeSprintRunQueue — input hygiene and tie-break determinism', () => {
  it('accepts pausedTicketKeys as a Set of strings', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', { position: 1 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, new Set<string>(['VB-1']));

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(keys(result.runnableTickets)).toEqual(['VB-2']);
  });

  it('treats duplicate padded paused keys as a single parked ticket', () => {
    const tickets = [
      makeTicket('VB-1', { position: 0 }),
      makeTicket('VB-2', { position: 1 }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1', ' VB-1 ', 'VB-1  ']);

    expect(keys(result.parkedTickets)).toEqual(['VB-1']);
    expect(result.parkedTickets).toHaveLength(1);
    expect(keys(result.runnableTickets)).toEqual(['VB-2']);
  });

  it('sorts omitted or non-finite positions after finite positions', () => {
    const tickets = [
      makeTicket('VB-1', { position: Number.NaN }),
      makeTicket('VB-2', { position: Number.POSITIVE_INFINITY }),
      makeTicket('VB-3', { position: 1 }),
      makeTicket('VB-4'),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT);

    expect(keys(result.runnableTickets)).toEqual(['VB-3', 'VB-1', 'VB-2', 'VB-4']);
  });

  it('sorts parked and blocked tickets deterministically by status, position, priority, createdAt, then ticketKey', () => {
    const tickets = [
      makeTicket('VB-1', { status: 'ready', position: 0 }),
      makeTicket('VB-2', { status: 'in_progress', position: 9 }),
      makeTicket('VB-3', { status: 'ready', position: 0, blockedBy: ['VB-999'] }),
      makeTicket('VB-4', { status: 'in_progress', position: 7, blockedBy: ['VB-999'] }),
      makeTicket('VB-5', { status: 'ready', position: 1, priority: 'medium', blockedBy: ['VB-999'] }),
      makeTicket('VB-6', {
        status: 'ready',
        position: 1,
        priority: 'critical',
        blockedBy: ['VB-999'],
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
      makeTicket('VB-7', {
        status: 'ready',
        position: 1,
        priority: 'critical',
        blockedBy: ['VB-999'],
        createdAt: '2026-02-01T00:00:00.000Z',
      }),
      makeTicket('VB-10', {
        status: 'ready',
        position: 1,
        priority: 'critical',
        blockedBy: ['VB-999'],
        createdAt: '2026-02-01T00:00:00.000Z',
      }),
    ];

    const result = computeSprintRunQueue(tickets, SPRINT, ['VB-1', 'VB-2']);

    expect(keys(result.parkedTickets)).toEqual(['VB-2', 'VB-1']);
    // Blocked: in_progress first, then ready by position, priority, createdAt, numeric key.
    expect(keys(result.blockedTickets)).toEqual(['VB-4', 'VB-3', 'VB-6', 'VB-7', 'VB-10', 'VB-5']);
    expect(result.runnableTickets).toEqual([]);
  });
});
