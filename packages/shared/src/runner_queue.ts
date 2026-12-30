import {
  computeTicketBlockerDetails,
  type BlockerMetaTicketInput,
  type TicketBlockerDetails,
} from './blocker_meta.js';
import type { TicketPriority, TicketStatus } from './schemas.js';

export interface RunnerQueueTicketInput extends BlockerMetaTicketInput {
  sprintId?: string | null;
  priority?: TicketPriority;
  position?: number;
  createdAt?: string;
}

export interface SprintRunQueueResult<
  T extends RunnerQueueTicketInput = RunnerQueueTicketInput,
> {
  runnableTickets: T[];
  parkedTickets: T[];
  blockedTickets: T[];
  completedCount: number;
}

const PRIORITY_RANK: Record<TicketPriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const DEFAULT_PRIORITY_RANK = PRIORITY_RANK.medium;
const MAX_POSITION = Number.MAX_SAFE_INTEGER;

function statusRank(status: TicketStatus): number {
  if (status === 'in_progress') {
    return 0;
  }
  if (status === 'ready') {
    return 1;
  }
  return 2;
}

function statusPriorityRank(priority?: TicketPriority): number {
  if (!priority) {
    return DEFAULT_PRIORITY_RANK;
  }
  return PRIORITY_RANK[priority] ?? DEFAULT_PRIORITY_RANK;
}

function positionRank(position?: number): number {
  if (typeof position === 'number' && Number.isFinite(position)) {
    return position;
  }
  return MAX_POSITION;
}

/**
 * Returns true when the incomplete tasks of `ticket` contain an intra-ticket task
 * dependency cycle (including self-dependencies). Only references that resolve to
 * tasks owned by `ticket` itself are considered edges; cross-ticket references are
 * handled at ticket level by the caller.
 */
function hasIntraTicketTaskCycle(
  ticket: RunnerQueueTicketInput,
  details: TicketBlockerDetails,
  taskToTicketKey: Map<string, string>,
): boolean {
  const incompleteTaskKeys: string[] = [];
  for (const task of ticket.tasks ?? []) {
    if (!task.isDone) {
      incompleteTaskKeys.push(task.taskKey);
    }
  }
  if (incompleteTaskKeys.length === 0) {
    return false;
  }

  const incompleteKeySet = new Set(incompleteTaskKeys);
  const inDegree = new Map<string, number>();
  const dependentsByTaskKey = new Map<string, string[]>();

  for (const taskKey of incompleteTaskKeys) {
    inDegree.set(taskKey, 0);
  }

  for (const taskKey of incompleteTaskKeys) {
    const refs = details.unresolvedTaskBlockers[taskKey] ?? [];
    const intraTicketDeps = new Set<string>();
    for (const ref of refs) {
      if (taskToTicketKey.get(ref) !== ticket.ticketKey) {
        continue;
      }
      if (!incompleteKeySet.has(ref)) {
        continue;
      }
      intraTicketDeps.add(ref);
    }

    inDegree.set(taskKey, intraTicketDeps.size);
    for (const depKey of intraTicketDeps) {
      const dependents = dependentsByTaskKey.get(depKey);
      if (dependents) {
        dependents.push(taskKey);
      } else {
        dependentsByTaskKey.set(depKey, [taskKey]);
      }
    }
  }

  const readyTaskKeys: string[] = [];
  for (const taskKey of incompleteTaskKeys) {
    if ((inDegree.get(taskKey) ?? 0) === 0) {
      readyTaskKeys.push(taskKey);
    }
  }

  let orderedCount = 0;
  while (readyTaskKeys.length > 0) {
    const current = readyTaskKeys.shift();
    if (current === undefined) {
      break;
    }
    orderedCount += 1;
    for (const dependentKey of dependentsByTaskKey.get(current) ?? []) {
      const nextDegree = (inDegree.get(dependentKey) ?? 0) - 1;
      inDegree.set(dependentKey, nextDegree);
      if (nextDegree === 0) {
        readyTaskKeys.push(dependentKey);
      }
    }
  }

  return orderedCount !== incompleteTaskKeys.length;
}

/**
 * Computes the deterministic run queue for a single sprint:
 * - `completedCount`: number of tickets in the sprint with status `done`.
 * - `runnableTickets`: eligible (`ready`/`in_progress`) sprint tickets whose blocker
 *   graph resolves inside the sprint, ordered topologically (dependencies first) with
 *   deterministic tie-breaking.
 * - `parkedTickets`: eligible sprint tickets paused via `pausedTicketKeys`.
 * - `blockedTickets`: eligible sprint tickets that cannot run yet because of parked
 *   tickets (including transitive dependents), non-eligible, cross-sprint, missing,
 *   or cyclic upstream blockers.
 *
 * Inputs are never mutated.
 */
export function computeSprintRunQueue<T extends RunnerQueueTicketInput>(
  tickets: readonly T[],
  sprintId: string,
  pausedTicketKeys?: Iterable<string>,
): SprintRunQueueResult<T> {
  const ticketByKey = new Map<string, T>();
  const taskToTicketKey = new Map<string, string>();
  const inputIndexByKey = new Map<string, number>();

  for (let index = 0; index < tickets.length; index += 1) {
    const ticket = tickets[index];
    if (!ticket) {
      continue;
    }
    ticketByKey.set(ticket.ticketKey, ticket);
    inputIndexByKey.set(ticket.ticketKey, index);
    for (const task of ticket.tasks ?? []) {
      taskToTicketKey.set(task.taskKey, ticket.ticketKey);
    }
  }

  const blockerDetailsByKey = computeTicketBlockerDetails(tickets);

  const pausedSet = new Set<string>();
  if (pausedTicketKeys) {
    for (const rawKey of pausedTicketKeys) {
      const normalizedKey = rawKey.trim();
      if (normalizedKey.length > 0) {
        pausedSet.add(normalizedKey);
      }
    }
  }

  const parkedTickets: T[] = [];
  const activeCandidates: T[] = [];
  const activeCandidateByKey = new Map<string, T>();
  let completedCount = 0;

  for (const ticket of tickets) {
    if (ticket.sprintId !== sprintId) {
      continue;
    }
    if (ticket.status === 'done') {
      completedCount += 1;
      continue;
    }
    if (ticket.status !== 'ready' && ticket.status !== 'in_progress') {
      continue;
    }
    if (pausedSet.has(ticket.ticketKey)) {
      parkedTickets.push(ticket);
      continue;
    }
    activeCandidates.push(ticket);
    activeCandidateByKey.set(ticket.ticketKey, ticket);
  }

  const compareQueueTickets = (a: T, b: T): number => {
    const statusDelta = statusRank(a.status) - statusRank(b.status);
    if (statusDelta !== 0) {
      return statusDelta;
    }

    const positionDelta = positionRank(a.position) - positionRank(b.position);
    if (positionDelta !== 0) {
      return positionDelta;
    }

    const priorityDelta = statusPriorityRank(a.priority) - statusPriorityRank(b.priority);
    if (priorityDelta !== 0) {
      return priorityDelta;
    }

    const createdAtDelta = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
    if (createdAtDelta !== 0) {
      return createdAtDelta;
    }

    const ticketKeyDelta = a.ticketKey.localeCompare(b.ticketKey, undefined, { numeric: true });
    if (ticketKeyDelta !== 0) {
      return ticketKeyDelta;
    }

    const indexA = inputIndexByKey.get(a.ticketKey) ?? MAX_POSITION;
    const indexB = inputIndexByKey.get(b.ticketKey) ?? MAX_POSITION;
    return indexA - indexB;
  };

  const dependentsByKey = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const unresolvableKeys = new Set<string>();

  for (const ticket of activeCandidates) {
    const details = blockerDetailsByKey.get(ticket.ticketKey);
    const upstreamKeys = new Set<string>();
    let unresolvable = false;

    for (const ref of details?.ticketLevelBlockers ?? []) {
      if (ref === ticket.ticketKey) {
        unresolvable = true;
        continue;
      }
      if (ticketByKey.has(ref)) {
        if (activeCandidateByKey.has(ref)) {
          upstreamKeys.add(ref);
        } else {
          unresolvable = true;
        }
        continue;
      }
      if (taskToTicketKey.has(ref)) {
        const ownerKey = taskToTicketKey.get(ref);
        if (ownerKey === ticket.ticketKey) {
          unresolvable = true;
        } else if (ownerKey && activeCandidateByKey.has(ownerKey)) {
          upstreamKeys.add(ownerKey);
        } else {
          unresolvable = true;
        }
        continue;
      }
      unresolvable = true;
    }

    if (details) {
      for (const refs of Object.values(details.unresolvedTaskBlockers)) {
        for (const ref of refs) {
          if (ref === ticket.ticketKey) {
            unresolvable = true;
            continue;
          }
          if (ticketByKey.has(ref)) {
            if (activeCandidateByKey.has(ref)) {
              upstreamKeys.add(ref);
            } else {
              unresolvable = true;
            }
            continue;
          }
          if (taskToTicketKey.has(ref)) {
            const ownerKey = taskToTicketKey.get(ref);
            if (ownerKey === ticket.ticketKey) {
              // Intra-ticket task dependency; handled by the task-level cycle check below.
              continue;
            }
            if (ownerKey && activeCandidateByKey.has(ownerKey)) {
              upstreamKeys.add(ownerKey);
            } else {
              unresolvable = true;
            }
            continue;
          }
          unresolvable = true;
        }
      }

      if (!unresolvable && hasIntraTicketTaskCycle(ticket, details, taskToTicketKey)) {
        unresolvable = true;
      }
    }

    if (unresolvable) {
      unresolvableKeys.add(ticket.ticketKey);
      continue;
    }

    inDegree.set(ticket.ticketKey, upstreamKeys.size);
    for (const upstreamKey of upstreamKeys) {
      const dependents = dependentsByKey.get(upstreamKey);
      if (dependents) {
        dependents.add(ticket.ticketKey);
      } else {
        dependentsByKey.set(upstreamKey, new Set<string>([ticket.ticketKey]));
      }
    }
  }

  const runnableTickets: T[] = [];
  const runnableKeySet = new Set<string>();
  const readyQueue: T[] = [];

  for (const ticket of activeCandidates) {
    if (unresolvableKeys.has(ticket.ticketKey)) {
      continue;
    }
    if ((inDegree.get(ticket.ticketKey) ?? 0) === 0) {
      readyQueue.push(ticket);
    }
  }

  while (readyQueue.length > 0) {
    readyQueue.sort(compareQueueTickets);
    const current = readyQueue.shift();
    if (!current) {
      break;
    }

    runnableTickets.push(current);
    runnableKeySet.add(current.ticketKey);

    for (const dependentKey of dependentsByKey.get(current.ticketKey) ?? []) {
      const nextDegree = (inDegree.get(dependentKey) ?? 0) - 1;
      inDegree.set(dependentKey, nextDegree);
      if (nextDegree === 0 && !unresolvableKeys.has(dependentKey)) {
        const dependent = activeCandidateByKey.get(dependentKey);
        if (dependent) {
          readyQueue.push(dependent);
        }
      }
    }
  }

  const blockedTickets = activeCandidates.filter(
    (ticket) => !runnableKeySet.has(ticket.ticketKey),
  );

  parkedTickets.sort(compareQueueTickets);
  blockedTickets.sort(compareQueueTickets);

  return { runnableTickets, parkedTickets, blockedTickets, completedCount };
}
