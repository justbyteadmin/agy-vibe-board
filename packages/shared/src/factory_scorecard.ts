import type {
  ActiveRun,
  HoldoutSpec,
  RunPausedItemKind,
  Sprint,
  Ticket,
} from './schemas.js';

export interface SprintScorecard {
  sprintId: string;
  sprintName: string;
  totalTickets: number;
  completedTickets: number;
  totalTasks: number;
  completedTasks: number;
  firstPassVerifyPct: number | null;
  holdoutPassPct: number | null;
  autonomyPct: number | null;
  rolloversPerTicket: number;
  totalRollovers: number;
  topParkKind: RunPausedItemKind | null;
  parkCountsByKind: Record<string, number>;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function computeSprintScorecard(
  tickets: readonly Ticket[],
  sprint: Pick<Sprint, 'id' | 'name' | 'telemetry'>,
  activeRun?: Pick<ActiveRun, 'sprintId' | 'rolloverCount' | 'pausedItems'> | null,
): SprintScorecard {
  const sprintTickets = tickets.filter((t) => t.sprintId === sprint.id);
  const totalTickets = sprintTickets.length;
  const completedTickets = sprintTickets.filter((t) => t.status === 'done').length;

  let totalTasks = 0;
  let completedTasks = 0;
  for (const ticket of sprintTickets) {
    totalTasks += ticket.tasks.length;
    completedTasks += ticket.tasks.filter((task) => task.isDone).length;
  }

  const telemetry = sprint.telemetry;
  const firstPassCount = telemetry?.firstPassVerifyCount ?? 0;
  const retryCount = telemetry?.verifyRetryCount ?? 0;
  const verifyTotal = firstPassCount + retryCount;
  const firstPassVerifyPct = verifyTotal > 0 ? round1((firstPassCount / verifyTotal) * 100) : null;

  const holdoutPass = telemetry?.holdoutPassCount ?? 0;
  const holdoutFail = telemetry?.holdoutFailCount ?? 0;
  const holdoutTotal = holdoutPass + holdoutFail;
  const holdoutPassPct = holdoutTotal > 0 ? round1((holdoutPass / holdoutTotal) * 100) : null;

  const parkCountsByKind: Record<string, number> = { ...(telemetry?.parkCountsByKind ?? {}) };
  let totalParks = Object.values(parkCountsByKind).reduce((sum, count) => sum + count, 0);

  if (totalParks === 0 && activeRun?.sprintId === sprint.id && activeRun.pausedItems.length > 0) {
    for (const item of activeRun.pausedItems) {
      parkCountsByKind[item.kind] = (parkCountsByKind[item.kind] ?? 0) + 1;
      totalParks += 1;
    }
  }

  let topParkKind: RunPausedItemKind | null = null;
  let topParkCount = 0;
  for (const [kind, count] of Object.entries(parkCountsByKind)) {
    if (count > topParkCount) {
      topParkCount = count;
      topParkKind = kind as RunPausedItemKind;
    }
  }

  const parkedTicketsFromRun =
    activeRun?.sprintId === sprint.id
      ? new Set(
          activeRun.pausedItems
            .map((item) => item.ticketKey?.toUpperCase())
            .filter((k): k is string => Boolean(k)),
        ).size
      : 0;

  const autonomyBase = Math.max(completedTickets, 0);
  const autonomyPct =
    autonomyBase > 0
      ? round1((Math.max(0, autonomyBase - Math.min(autonomyBase, Math.max(totalParks, parkedTicketsFromRun))) / autonomyBase) * 100)
      : null;

  const totalRollovers =
    telemetry?.totalRollovers ??
    (activeRun?.sprintId === sprint.id ? activeRun.rolloverCount : 0);
  const rolloversPerTicket =
    completedTickets > 0 ? round1(totalRollovers / completedTickets) : totalRollovers > 0 ? totalRollovers : 0;

  return {
    sprintId: sprint.id,
    sprintName: sprint.name,
    totalTickets,
    completedTickets,
    totalTasks,
    completedTasks,
    firstPassVerifyPct,
    holdoutPassPct,
    autonomyPct,
    rolloversPerTicket,
    totalRollovers,
    topParkKind,
    parkCountsByKind,
  };
}

export interface CompileSprintChangelogInput {
  sprint: Pick<Sprint, 'id' | 'name' | 'goal'>;
  tickets: readonly Ticket[];
  holdoutsByTicketKey?: ReadonlyMap<string, HoldoutSpec>;
  scorecard: SprintScorecard;
}

export function compileSprintChangelogMarkdown(input: CompileSprintChangelogInput): string {
  const { sprint, tickets, holdoutsByTicketKey, scorecard } = input;
  const sprintTickets = tickets
    .filter((t) => t.sprintId === sprint.id && t.status === 'done')
    .sort((a, b) => a.position - b.position || a.ticketKey.localeCompare(b.ticketKey));

  const lines: string[] = [];
  const summaryParts = [
    `Tickets: ${scorecard.completedTickets}/${scorecard.totalTickets}`,
    `Tasks: ${scorecard.completedTasks}/${scorecard.totalTasks}`,
    `First-Pass Verify: ${scorecard.firstPassVerifyPct === null ? 'N/A' : `${scorecard.firstPassVerifyPct}%`}`,
    `Holdout Pass: ${scorecard.holdoutPassPct === null ? 'N/A' : `${scorecard.holdoutPassPct}%`}`,
    `Autonomy: ${scorecard.autonomyPct === null ? 'N/A' : `${scorecard.autonomyPct}%`}`,
    `Rollovers/Ticket: ${scorecard.rolloversPerTicket}`,
  ];
  if (scorecard.topParkKind) {
    summaryParts.push(`Top Park: ${scorecard.topParkKind}`);
  }
  lines.push(`**Factory Scorecard:** ${summaryParts.join(' · ')}`);
  lines.push('');

  if (sprintTickets.length === 0) {
    lines.push('_No completed tickets in this sprint yet._');
    return lines.join('\n');
  }

  for (const ticket of sprintTickets) {
    const holdout = holdoutsByTicketKey?.get(ticket.ticketKey.toUpperCase());
    const holdoutBadge = holdout?.lastResult
      ? holdout.lastResult.status === 'passed'
        ? ` · Holdout: PASSED${holdout.lastResult.satisfactionScore !== undefined ? ` (${holdout.lastResult.satisfactionScore}%)` : ''}`
        : ` · Holdout: FAILED`
      : '';
    lines.push(`### ${ticket.ticketKey}: ${ticket.title}${holdoutBadge}`);

    const deltas = ticket.tasks
      .filter((task) => task.handoffDelta && task.handoffDelta.trim().length > 0)
      .sort((a, b) => a.orderIndex - b.orderIndex);

    if (deltas.length === 0) {
      lines.push('- _Completed (no handoff delta recorded)._');
    } else {
      for (const task of deltas) {
        const compact = task.handoffDelta!
          .replace(/\r\n/g, '\n')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .join(' | ');
        lines.push(`- **${task.taskKey}**: ${compact}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}
