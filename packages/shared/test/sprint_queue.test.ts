import { describe, expect, it } from 'vitest';
import {
  compareTicketsNaturally,
  formatSprintDisplayLabel,
  isCompletedSprintStatus,
  parseTicketKeyNumber,
  partitionAndRankSprints,
  sortTicketsBySprintRank,
  type SortableTicketInput,
  type SprintQueueItemInput,
} from '../src/index';

function makeSprint(
  overrides: Partial<SprintQueueItemInput> & Pick<SprintQueueItemInput, 'id' | 'name'>,
): SprintQueueItemInput {
  return {
    status: 'active',
    orderIndex: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('isCompletedSprintStatus', () => {
  it('returns false for active and planned statuses and true for completed and archived', () => {
    expect(isCompletedSprintStatus('active')).toBe(false);
    expect(isCompletedSprintStatus('planned')).toBe(false);
    expect(isCompletedSprintStatus('completed')).toBe(true);
    expect(isCompletedSprintStatus('archived')).toBe(true);
  });
});

describe('formatSprintDisplayLabel', () => {
  it('formats ranked open sprints with N. prefix and unranked open sprints as raw name', () => {
    const openSprint = makeSprint({ id: 's1', name: 'Sprint Alpha', status: 'active' });
    expect(formatSprintDisplayLabel(openSprint, 1)).toBe('1. Sprint Alpha');
    expect(formatSprintDisplayLabel(openSprint, 3.9)).toBe('3. Sprint Alpha');
    expect(formatSprintDisplayLabel(openSprint)).toBe('Sprint Alpha');
    expect(formatSprintDisplayLabel(openSprint, null)).toBe('Sprint Alpha');
    expect(formatSprintDisplayLabel(openSprint, 0)).toBe('Sprint Alpha');
  });

  it('formats completed and archived sprints with ✓ prefix and ignores any queueRank', () => {
    const completed = makeSprint({ id: 's2', name: 'Sprint Beta', status: 'completed' });
    const archived = makeSprint({ id: 's3', name: 'Sprint Gamma', status: 'archived' });
    expect(formatSprintDisplayLabel(completed)).toBe('✓ Sprint Beta');
    expect(formatSprintDisplayLabel(completed, 2)).toBe('✓ Sprint Beta');
    expect(formatSprintDisplayLabel(archived, 1)).toBe('✓ Sprint Gamma');
  });

  it('applies uniform prefixes on SPRINT 1 without special-casing', () => {
    const sprintOneOpen = makeSprint({ id: 's1', name: 'SPRINT 1', status: 'active' });
    const sprintOneDone = makeSprint({ id: 's1', name: 'SPRINT 1', status: 'completed' });
    expect(formatSprintDisplayLabel(sprintOneOpen, 1)).toBe('1. SPRINT 1');
    expect(formatSprintDisplayLabel(sprintOneDone)).toBe('✓ SPRINT 1');
  });
});

describe('partitionAndRankSprints', () => {
  it('returns empty collections for empty input', () => {
    const result = partitionAndRankSprints([]);
    expect(result.open).toEqual([]);
    expect(result.completed).toEqual([]);
    expect(result.all).toEqual([]);
    expect(result.byId.size).toBe(0);
  });

  it('partitions open (active/planned) and completed (completed/archived) with dynamic 1-based queue ranks', () => {
    const s1 = makeSprint({ id: 's1', name: 'SPRINT 1', status: 'active', orderIndex: 1 });
    const s2 = makeSprint({ id: 's2', name: 'Sprint Two', status: 'planned', orderIndex: 2 });
    const s3 = makeSprint({ id: 's3', name: 'Sprint Three', status: 'active', orderIndex: 3 });
    const s0Done = makeSprint({ id: 's0', name: 'Sprint Zero', status: 'completed', orderIndex: 0 });
    const sNegArch = makeSprint({ id: 's-1', name: 'Old Archive', status: 'archived', orderIndex: -1 });

    const initial = partitionAndRankSprints([s3, s0Done, s2, sNegArch, s1]);

    expect(initial.open.map((r) => ({ id: r.sprint.id, rank: r.queueRank, label: r.displayLabel }))).toEqual([
      { id: 's1', rank: 1, label: '1. SPRINT 1' },
      { id: 's2', rank: 2, label: '2. Sprint Two' },
      { id: 's3', rank: 3, label: '3. Sprint Three' },
    ]);
    expect(
      initial.completed.map((r) => ({ id: r.sprint.id, rank: r.queueRank, label: r.displayLabel })),
    ).toEqual([
      { id: 's0', rank: null, label: '✓ Sprint Zero' },
      { id: 's-1', rank: null, label: '✓ Old Archive' },
    ]);
    expect(initial.all.map((r) => r.sprint.id)).toEqual(['s1', 's2', 's3', 's0', 's-1']);
    expect(initial.byId.get('s1')?.displayLabel).toBe('1. SPRINT 1');
    expect(initial.byId.get('s0')?.displayLabel).toBe('✓ Sprint Zero');

    // Dynamic re-ranking when #1 transitions to completed
    const afterCompletion = partitionAndRankSprints([
      s3,
      s0Done,
      s2,
      sNegArch,
      { ...s1, status: 'completed' },
    ]);
    expect(
      afterCompletion.open.map((r) => ({ id: r.sprint.id, rank: r.queueRank, label: r.displayLabel })),
    ).toEqual([
      { id: 's2', rank: 1, label: '1. Sprint Two' },
      { id: 's3', rank: 2, label: '2. Sprint Three' },
    ]);
    expect(
      afterCompletion.completed.map((r) => ({
        id: r.sprint.id,
        rank: r.queueRank,
        label: r.displayLabel,
      })),
    ).toEqual([
      { id: 's1', rank: null, label: '✓ SPRINT 1' },
      { id: 's0', rank: null, label: '✓ Sprint Zero' },
      { id: 's-1', rank: null, label: '✓ Old Archive' },
    ]);
  });

  it('breaks equal orderIndex ties by createdAt ASC for open and DESC for completed, including omitted createdAt', () => {
    const openLater = makeSprint({
      id: 'open-later',
      name: 'Open Later',
      status: 'active',
      orderIndex: 1,
      createdAt: '2026-02-02T00:00:00.000Z',
    });
    const openEarlier = makeSprint({
      id: 'open-earlier',
      name: 'Open Earlier',
      status: 'planned',
      orderIndex: 1,
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    const openNoDate: SprintQueueItemInput = {
      id: 'open-nodate',
      name: 'Open No Date',
      status: 'active',
      orderIndex: 1,
    };

    const doneEarlier = makeSprint({
      id: 'done-earlier',
      name: 'Done Earlier',
      status: 'completed',
      orderIndex: 5,
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    const doneLater = makeSprint({
      id: 'done-later',
      name: 'Done Later',
      status: 'archived',
      orderIndex: 5,
      createdAt: '2026-02-02T00:00:00.000Z',
    });
    const doneNoDate: SprintQueueItemInput = {
      id: 'done-nodate',
      name: 'Done No Date',
      status: 'completed',
      orderIndex: 5,
    };

    const ranked = partitionAndRankSprints([
      openLater,
      doneEarlier,
      openNoDate,
      doneNoDate,
      openEarlier,
      doneLater,
    ]);

    expect(ranked.open.map((r) => r.sprint.id)).toEqual([
      'open-nodate',
      'open-earlier',
      'open-later',
    ]);
    expect(ranked.completed.map((r) => r.sprint.id)).toEqual([
      'done-later',
      'done-earlier',
      'done-nodate',
    ]);
  });

  it('does not mutate the input array or sprint.name', () => {
    const first = makeSprint({ id: 's1', name: 'Alpha', status: 'active', orderIndex: 2 });
    const second = makeSprint({ id: 's2', name: 'Beta', status: 'completed', orderIndex: 1 });
    const input = [first, second];
    const snapshot = input.map((s) => ({ ...s }));

    const result = partitionAndRankSprints(input);

    expect(input).toEqual(snapshot);
    expect(first.name).toBe('Alpha');
    expect(second.name).toBe('Beta');
    expect(result.byId.get('s1')?.sprint.name).toBe('Alpha');
    expect(result.byId.get('s2')?.sprint.name).toBe('Beta');
  });
});

describe('parseTicketKeyNumber', () => {
  it('extracts the trailing numeric segment', () => {
    expect(parseTicketKeyNumber('AP-10')).toBe(10);
    expect(parseTicketKeyNumber('VB-1')).toBe(1);
    expect(parseTicketKeyNumber('PROJ-SUB-42')).toBe(42);
    expect(parseTicketKeyNumber('AP-007')).toBe(7);
  });

  it('returns null when there is no numeric suffix', () => {
    expect(parseTicketKeyNumber('AP-')).toBeNull();
    expect(parseTicketKeyNumber('AP-abc')).toBeNull();
    expect(parseTicketKeyNumber('AP-12x')).toBeNull();
    expect(parseTicketKeyNumber('')).toBeNull();
    expect(parseTicketKeyNumber('JUSTAKEY')).toBeNull();
  });
});

describe('compareTicketsNaturally', () => {
  it('orders numeric suffixes numerically (AP-9 before AP-10)', () => {
    const keys = ['AP-10', 'AP-2', 'AP-9', 'AP-1'].map((ticketKey) => ({ ticketKey }));
    expect([...keys].sort(compareTicketsNaturally).map((t) => t.ticketKey)).toEqual([
      'AP-1',
      'AP-2',
      'AP-9',
      'AP-10',
    ]);
  });

  it('sorts numeric keys before non-numeric keys', () => {
    const keys = [{ ticketKey: 'AP-abc' }, { ticketKey: 'AP-2' }, { ticketKey: 'AP-xyz' }];
    expect([...keys].sort(compareTicketsNaturally).map((t) => t.ticketKey)).toEqual([
      'AP-2',
      'AP-abc',
      'AP-xyz',
    ]);
  });

  it('falls back to case-insensitive key text when numeric suffixes tie', () => {
    const a = { ticketKey: 'ap-3' };
    const b = { ticketKey: 'BP-3' };
    expect(compareTicketsNaturally(a, b)).toBeLessThan(0);
    expect(compareTicketsNaturally(b, a)).toBeGreaterThan(0);
    expect(compareTicketsNaturally({ ticketKey: 'AP-3' }, { ticketKey: 'ap-3' })).toBe(0);
  });

  it('breaks ties by position and then createdAt', () => {
    expect(
      compareTicketsNaturally({ ticketKey: 'AP-1', position: 0 }, { ticketKey: 'AP-1', position: 2 }),
    ).toBeLessThan(0);
    expect(
      compareTicketsNaturally({ ticketKey: 'AP-1' }, { ticketKey: 'AP-1', position: 1 }),
    ).toBeLessThan(0);
    expect(
      compareTicketsNaturally(
        { ticketKey: 'AP-1', position: 1, createdAt: '2026-01-01T00:00:00.000Z' },
        { ticketKey: 'AP-1', position: 1, createdAt: '2026-01-02T00:00:00.000Z' },
      ),
    ).toBeLessThan(0);
    expect(compareTicketsNaturally({ ticketKey: 'AP-1' }, { ticketKey: 'AP-1' })).toBe(0);
  });
});

describe('sortTicketsBySprintRank', () => {
  function makeTicket(
    overrides: Partial<SortableTicketInput> & Pick<SortableTicketInput, 'ticketKey'>,
  ): SortableTicketInput {
    return {
      sprintId: null,
      position: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  it('orders open sprints first, then completed newest-first, then unassigned backlog', () => {
    const sprints = [
      makeSprint({ id: 'open-1', name: 'Open One', status: 'active', orderIndex: 1 }),
      makeSprint({ id: 'open-2', name: 'Open Two', status: 'planned', orderIndex: 2 }),
      makeSprint({ id: 'done-old', name: 'Done Old', status: 'completed', orderIndex: 1 }),
      makeSprint({ id: 'done-new', name: 'Done New', status: 'archived', orderIndex: 5 }),
    ];

    const tickets = [
      makeTicket({ ticketKey: 'AP-7' }),
      makeTicket({ ticketKey: 'AP-4', sprintId: 'done-old' }),
      makeTicket({ ticketKey: 'AP-6', sprintId: 'open-2' }),
      makeTicket({ ticketKey: 'AP-2', sprintId: 'open-1' }),
      makeTicket({ ticketKey: 'AP-5', sprintId: 'done-new' }),
      makeTicket({ ticketKey: 'AP-1', sprintId: 'open-1' }),
      makeTicket({ ticketKey: 'AP-8', sprintId: 'ghost-sprint' }),
    ];

    const sorted = sortTicketsBySprintRank(tickets, sprints);

    expect(sorted.map((t) => t.ticketKey)).toEqual([
      'AP-1',
      'AP-2',
      'AP-6',
      'AP-5',
      'AP-4',
      'AP-7',
      'AP-8',
    ]);
  });

  it('un-scrambles overlapping positions across sprints without mutating the input', () => {
    const sprints = [
      makeSprint({ id: 'done', name: 'SPRINT 1', status: 'completed', orderIndex: 1 }),
      makeSprint({ id: 'active', name: 'SPRINT 2', status: 'active', orderIndex: 2 }),
    ];

    const tickets = [
      makeTicket({ ticketKey: 'AP-10', sprintId: 'done', position: 0 }),
      makeTicket({ ticketKey: 'AP-9', sprintId: 'done', position: 1 }),
      makeTicket({ ticketKey: 'AP-3', sprintId: 'active', position: 1 }),
      makeTicket({ ticketKey: 'AP-2', sprintId: 'active', position: 0 }),
    ];
    const input = [...tickets];
    const snapshot = tickets.map((t) => ({ ...t }));

    const sorted = sortTicketsBySprintRank(input, sprints);

    expect(sorted.map((t) => t.ticketKey)).toEqual(['AP-2', 'AP-3', 'AP-9', 'AP-10']);
    // Input array and ticket objects are untouched.
    expect(input).toEqual(snapshot);
    expect(sorted).not.toBe(input);
  });

  it('returns an empty array for empty input', () => {
    expect(sortTicketsBySprintRank([], [])).toEqual([]);
  });
});
