import type {
  ActiveRun,
  FactoryPolicy,
  GitIsolationMode,
  HoldoutSpec,
  Sprint,
  Ticket,
  TicketPriority,
  TicketStatus,
  TicketTask,
  TicketType,
} from './schemas.js';

export interface ParsedHandoffTask {
  taskKey: string;
  title: string;
  isDone: boolean;
  blockedBy: string[];
  handoffDelta?: string;
}

export interface ParsedHandoffTicket {
  ticketKey: string;
  title: string;
  type: TicketType;
  priority: TicketPriority;
  status: TicketStatus;
  blockedBy: string[];
  files: string[];
  precheck?: string;
  contracts: string[];
  scenarios: string[];
  twins: string[];
  holdoutScenarios: string[];
  holdoutVerify?: string;
  tasks: ParsedHandoffTask[];
  verify?: string;
  guard?: string;
}

export interface HoldoutSummaryNotice {
  count: number;
  hasVerify: boolean;
  lastStatus?: 'passed' | 'failed';
}

export interface HydratedPromptOptions {
  holdoutSummary?: HoldoutSummaryNotice;
  holdoutSpec?: HoldoutSpec | null;
}

export interface ParseHandoffOptions {
  keyPrefix?: string;
}

export interface UpstreamDelta {
  taskKey: string;
  title?: string;
  handoffDelta: string;
}

export type UpstreamDeltaInput = readonly UpstreamDelta[] | Readonly<Record<string, string>>;

export interface AutonomousRunQueueSummary {
  runnableTickets: readonly Ticket[];
  parkedTickets?: readonly Ticket[];
  blockedTickets?: readonly Ticket[];
  completedCount?: number;
}

export interface AutonomousRunPromptInput {
  run: Pick<ActiveRun, 'runId' | 'scope' | 'rolloverCount' | 'maxRollovers'> &
    Partial<
      Pick<
        ActiveRun,
        'projectId' | 'ticketKey' | 'sprintId' | 'currentTicketKey' | 'pausedItems' | 'status'
      >
    >;
  ticket?: Ticket | null;
  task?: TicketTask | null;
  sprint?: Pick<Sprint, 'id' | 'name' | 'goal'> | null;
  sprintInvariantLine?: string;
  sprintQueue?: AutonomousRunQueueSummary | null;
  upstreamDeltas?: UpstreamDeltaInput;
  unresolvedBlockers?: readonly string[];
  resumeContext?: string;
  repoPath?: string;
  factoryPolicy?: FactoryPolicy;
  gitIsolationMode?: GitIsolationMode;
  baseBranch?: string;
  holdoutCount?: number;
}

const TICKET_TYPES: readonly TicketType[] = ['feature', 'bug', 'chore', 'spike', 'refactor', 'docs'];
const TICKET_STATUSES: readonly TicketStatus[] = [
  'backlog',
  'ready',
  'in_progress',
  'in_review',
  'done',
];
const PRIORITY_ALIASES: Readonly<Record<string, TicketPriority>> = {
  p0: 'critical',
  p1: 'high',
  p2: 'medium',
  p3: 'low',
  critical: 'critical',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

const EMPTY_TOKENS = new Set(['none', 'n/a', 'na', '-', '']);

const TICKET_HEADING_RE = /^(?:#{1,6}\s*)?(?:ticket\s+(\d+)|([A-Za-z][A-Za-z0-9_-]*-\d+)|t(\d+))\s*[:\-–]\s*(.+)$/i;
const LABEL_RE = /^(?:[-*+]\s+)?(?:#{1,6}\s*)?(?:\*\*)?([A-Za-z][A-Za-z0-9 _/-]*?)(?:\*\*)?\s*:\s*(.*)$/;
const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const TASK_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s*)?(.*)$/;
const BLOCKED_BY_RE = /[([{]\s*blocked\s*by\s*:\s*([^)\]}]+)[)\]}]\s*$/i;
const TASK_KEY_RE = /^([A-Za-z0-9_-]+)\.T([1-9]\d*)$/;
const H1_HEADING_RE = /^\s*#(?!#)\s+(.+?)\s*$/;
const BLOCKER_KEY_RE = /^(?:[A-Za-z][A-Za-z0-9_-]*-\d+|t\d+)(?:\.T[1-9]\d*)?$/i;

function stripInline(value: string): string {
  return value.replace(/`/g, '').trim();
}

function normalizeLabel(raw: string): string {
  return raw
    .replace(/[*#]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isBlank(value: string): boolean {
  return EMPTY_TOKENS.has(value.trim().toLowerCase());
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((part) => stripInline(part))
    .filter((part) => part.length > 0 && !isBlank(part));
}

function normalizeBlockerRef(raw: string, keyPrefix?: string): string {
  const value = stripInline(raw);
  const ticketMatch = /^ticket\s+(\d+)$/i.exec(value);
  if (ticketMatch) {
    const num = ticketMatch[1];
    return keyPrefix ? `${keyPrefix}-${num}` : `T${num}`;
  }
  return value;
}

function parseBlockers(value: string, keyPrefix?: string): string[] {
  if (isBlank(value)) return [];
  const hasExplicitDelimiter = value.includes(',') || value.includes(';');
  let parts: string[];
  if (hasExplicitDelimiter) {
    parts = value.split(/[;,]/);
  } else {
    const tokens = value.trim().split(/\s+/);
    const allKeys = tokens.length > 1 && tokens.every((token) => BLOCKER_KEY_RE.test(stripInline(token)));
    parts = allKeys ? tokens : [value];
  }
  return parts
    .map((part) => normalizeBlockerRef(part, keyPrefix))
    .filter((part) => part.length > 0 && !isBlank(part));
}

function parseFiles(value: string): string[] {
  if (isBlank(value)) return [];
  return splitList(value);
}

function parseContracts(value: string): string[] {
  if (isBlank(value)) return [];
  return splitList(value);
}

function parseOptionalText(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || isBlank(trimmed)) return undefined;
  return trimmed;
}

function parseBulletOrCsvList(lines: readonly string[]): string[] {
  const items: string[] = [];
  const hasBullets = lines.some((line) => BULLET_RE.test(line));
  if (hasBullets) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = TASK_ITEM_RE.exec(line);
      const raw = match ? (match[2] ?? '') : trimmed;
      const cleaned = stripInline(raw);
      if (cleaned.length > 0 && !isBlank(cleaned)) items.push(cleaned);
    }
    return items;
  }

  const joined = lines.join('\n').trim();
  if (joined.length === 0 || isBlank(joined)) return [];
  if (joined.includes('\n')) {
    return joined
      .split('\n')
      .map((line) => stripInline(line))
      .filter((line) => line.length > 0 && !isBlank(line));
  }
  const single = stripInline(joined);
  return single.length > 0 && !isBlank(single) ? [single] : [];
}

function parseType(value: string): TicketType {
  const normalized = value.trim().toLowerCase();
  const match = TICKET_TYPES.find((type) => type === normalized);
  return match ?? 'feature';
}

function parsePriority(value: string): TicketPriority {
  const normalized = value.trim().toLowerCase();
  return PRIORITY_ALIASES[normalized] ?? 'medium';
}

function parseStatus(value: string): TicketStatus {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '_');
  const match = TICKET_STATUSES.find((status) => status === normalized);
  return match ?? 'backlog';
}

function splitExplicitTaskKey(value: string): { taskKey: string; title: string } | undefined {
  const match = TASK_KEY_RE.exec(value);
  if (match) return { taskKey: value, title: '' };
  const prefixed = /^([A-Za-z0-9_-]+\.T[1-9]\d*)\s*(?:[:.]|\s-\s)\s*(.+)$/.exec(value);
  if (prefixed) return { taskKey: prefixed[1] ?? '', title: (prefixed[2] ?? '').trim() };
  return undefined;
}

function parseTasks(lines: readonly string[], ticketKey: string): ParsedHandoffTask[] {
  const tasks: ParsedHandoffTask[] = [];
  for (const line of lines) {
    const match = TASK_ITEM_RE.exec(line);
    if (!match) continue;
    const done = (match[1] ?? '').trim().toLowerCase() === 'x';
    let title = stripInline(match[2] ?? '');
    if (title.length === 0) continue;

    let blockedBy: string[] = [];
    const blockedMatch = BLOCKED_BY_RE.exec(title);
    if (blockedMatch) {
      blockedBy = parseBlockers(blockedMatch[1] ?? '');
      title = title.slice(0, blockedMatch.index).trim();
    }

    const explicit = splitExplicitTaskKey(title);
    const taskKey = explicit?.taskKey ?? `${ticketKey}.T${tasks.length + 1}`;
    const taskTitle = explicit ? explicit.title : title;
    if (taskTitle.length === 0 && explicit === undefined) continue;

    tasks.push({ taskKey, title: taskTitle, isDone: done, blockedBy });
  }
  return tasks;
}

function parseTicketBlock(
  heading: string,
  body: readonly string[],
  options: ParseHandoffOptions | undefined,
): ParsedHandoffTicket {
  const headingMatch = TICKET_HEADING_RE.exec(heading);
  let ticketKey = 'T1';
  let title = heading.trim();
  if (headingMatch) {
    const numeric = headingMatch[1] ?? headingMatch[3];
    const explicit = headingMatch[2];
    if (numeric !== undefined) {
      ticketKey = options?.keyPrefix ? `${options.keyPrefix}-${numeric}` : `T${numeric}`;
    } else if (explicit !== undefined) {
      ticketKey = explicit;
    }
    title = (headingMatch[4] ?? '').trim();
  }

  const ticket: ParsedHandoffTicket = {
    ticketKey,
    title,
    type: 'feature',
    priority: 'medium',
    status: 'backlog',
    blockedBy: [],
    files: [],
    contracts: [],
    scenarios: [],
    twins: [],
    holdoutScenarios: [],
    tasks: [],
  };

  let current: keyof ParsedHandoffTicket | undefined;
  let buffer: string[] = [];

  const flush = (): void => {
    if (current === undefined) return;
    const value = buffer.join('\n').trim();
    switch (current) {
      case 'type':
        ticket.type = parseType(value);
        break;
      case 'priority':
        ticket.priority = parsePriority(value);
        break;
      case 'status':
        ticket.status = parseStatus(value);
        break;
      case 'blockedBy':
        ticket.blockedBy = parseBlockers(value, options?.keyPrefix);
        break;
      case 'files':
        ticket.files = parseFiles(value);
        break;
      case 'precheck':
        ticket.precheck = parseOptionalText(value);
        break;
      case 'contracts':
        ticket.contracts = parseContracts(value);
        break;
      case 'scenarios':
        ticket.scenarios = parseBulletOrCsvList(buffer);
        break;
      case 'twins':
        ticket.twins = parseBulletOrCsvList(buffer);
        break;
      case 'holdoutScenarios':
        ticket.holdoutScenarios = parseBulletOrCsvList(buffer);
        break;
      case 'holdoutVerify':
        ticket.holdoutVerify = parseOptionalText(value);
        break;
      case 'tasks':
        ticket.tasks = parseTasks(buffer, ticketKey);
        break;
      case 'verify':
        ticket.verify = parseOptionalText(value);
        break;
      case 'guard':
        ticket.guard = parseOptionalText(value);
        break;
      default:
        break;
    }
    buffer = [];
  };

  for (const line of body) {
    const labelMatch = LABEL_RE.exec(line);
    const field = labelMatch ? resolveField(labelMatch[1] ?? '') : undefined;
    if (labelMatch && field !== undefined) {
      flush();
      current = field;
      buffer = [(labelMatch[2] ?? '').trim()];
      continue;
    }
    if (current !== undefined) {
      buffer.push(line);
    }
  }
  flush();

  return ticket;
}

function resolveField(label: string): keyof ParsedHandoffTicket | undefined {
  const normalized = normalizeLabel(label);
  switch (normalized) {
    case 'type':
    case 'kind':
    case 'category':
      return 'type';
    case 'priority':
    case 'severity':
    case 'urgency':
      return 'priority';
    case 'status':
      return 'status';
    case 'blocked by':
    case 'blockedby':
    case 'dependencies':
    case 'depends on':
    case 'blockers':
      return 'blockedBy';
    case 'files':
    case 'target files':
    case 'affected files':
    case 'files to modify':
    case 'files to touch':
    case 'scope':
      return 'files';
    case 'precheck':
    case 'pre check':
    case 'preconditions':
    case 'prerequisites':
    case 'before starting':
    case 'pre flight':
      return 'precheck';
    case 'contracts':
    case 'interfaces':
    case 'invariants':
    case 'api contracts':
    case 'data contracts':
    case 'specs':
    case 'acceptance criteria':
      return 'contracts';
    case 'tasks':
    case 'checklist':
    case 'subtasks':
    case 'action items':
    case 'steps':
    case 'implementation steps':
    case 'work items':
      return 'tasks';
    case 'verify':
    case 'verification':
    case 'verification command':
    case 'test':
    case 'tests':
    case 'test plan':
    case 'check':
      return 'verify';
    case 'guard':
    case 'guardrails':
    case 'edge cases':
    case 'constraints':
    case 'safety':
    case 'caveats':
      return 'guard';
    case 'scenarios':
    case 'acceptance scenarios':
    case 'scenario':
      return 'scenarios';
    case 'twins':
    case 'digital twins':
    case 'local fakes':
    case 'fixtures':
      return 'twins';
    case 'holdout':
    case 'holdouts':
    case 'holdout scenarios':
      return 'holdoutScenarios';
    case 'holdout verify':
      return 'holdoutVerify';
    default:
      return undefined;
  }
}

function isTicketHeading(line: string): boolean {
  return TICKET_HEADING_RE.test(line.trim());
}

function splitTickets(markdown: string): { heading: string; body: string[] }[] {
  const lines = markdown.split('\n');
  const blocks: { heading: string; body: string[] }[] = [];
  let current: { heading: string; body: string[] } | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (isTicketHeading(trimmed)) {
      if (current) blocks.push(current);
      current = { heading: trimmed, body: [] };
      continue;
    }
    if (trimmed === '---' && current) {
      blocks.push(current);
      current = undefined;
      continue;
    }
    if (current) current.body.push(line);
  }
  if (current) blocks.push(current);
  return blocks;
}

export function extractHandoffHeading(markdown: string): string | undefined {
  const normalized = markdown.replace(/\r\n/g, '\n');
  let inFence = false;
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = H1_HEADING_RE.exec(line);
    if (match) {
      const heading = stripInline(match[1] ?? '').replace(/\s+#+\s*$/, '').trim();
      if (heading.length > 0) return heading;
    }
  }
  return undefined;
}

export function parseHandoffMarkdown(
  raw: string,
  options?: ParseHandoffOptions,
): ParsedHandoffTicket[] {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (normalized.trim().length === 0) return [];

  const blocks = splitTickets(normalized);
  if (blocks.length === 0) {
    return [parseTicketBlock('', normalized.split('\n'), options)];
  }
  return blocks.map((block) => parseTicketBlock(block.heading, block.body, options));
}

function normalizeUnresolvedBlockers(unresolvedBlockers?: readonly string[]): string[] {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const rawBlocker of unresolvedBlockers ?? []) {
    const trimmed = rawBlocker.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
  }
  return cleaned;
}

function formatParentInvariants(ticket: Ticket): string[] {
  const invariants: string[] = [];
  if (ticket.files.length > 0) invariants.push(`Files: ${ticket.files.join(', ')}`);
  if (ticket.precheck !== undefined && ticket.precheck.trim().length > 0) {
    invariants.push(`Precheck: ${ticket.precheck}`);
  }
  if (ticket.contracts.length > 0) invariants.push(`Contracts: ${ticket.contracts.join(', ')}`);
  if (ticket.scenarios && ticket.scenarios.length > 0) {
    invariants.push(`Scenarios: ${ticket.scenarios.join(' | ')}`);
  }
  if (ticket.twins && ticket.twins.length > 0) {
    invariants.push(`Twins: ${ticket.twins.join(', ')}`);
  }
  if (ticket.verify !== undefined && ticket.verify.trim().length > 0) {
    invariants.push(`Verify: ${ticket.verify}`);
  }
  if (ticket.guard !== undefined && ticket.guard.trim().length > 0) {
    invariants.push(`Guard: ${ticket.guard}`);
  }
  return invariants;
}

function formatSprintInvariantLine(
  sprintInvariantLine?: string,
  sprint?: Pick<Sprint, 'id' | 'name' | 'goal'> | null,
): string | undefined {
  const trimmedSprint = sprintInvariantLine?.trim();
  if (trimmedSprint) {
    return /^Sprint Invariants:/i.test(trimmedSprint)
      ? trimmedSprint
      : `Sprint Invariants: ${trimmedSprint}`;
  }
  const name = sprint?.name?.trim() ?? '';
  const goal = sprint?.goal?.trim() ?? '';
  if (name && goal) return `Sprint Invariants: ${name} — ${goal}`;
  if (name) return `Sprint Invariants: ${name}`;
  if (goal) return `Sprint Invariants: ${goal}`;
  return undefined;
}

function normalizeExplicitDeltas(upstreamDeltas?: UpstreamDeltaInput): UpstreamDelta[] {
  const merged = new Map<string, UpstreamDelta>();

  const add = (delta: UpstreamDelta): void => {
    if (delta.handoffDelta.trim().length === 0) return;
    if (merged.has(delta.taskKey)) return;
    merged.set(delta.taskKey, delta);
  };

  if (upstreamDeltas) {
    if (Array.isArray(upstreamDeltas)) {
      for (const delta of upstreamDeltas as readonly UpstreamDelta[]) add(delta);
    } else {
      const record = upstreamDeltas as Readonly<Record<string, string>>;
      for (const [taskKey, handoffDelta] of Object.entries(record)) {
        add({ taskKey, handoffDelta });
      }
    }
  }

  return [...merged.values()];
}

function pushUpstreamDeltaLines(lines: string[], deltas: readonly UpstreamDelta[]): void {
  if (deltas.length === 0) return;
  lines.push('Upstream Handoff Deltas:');
  for (const delta of deltas) {
    const label = delta.title ? `${delta.taskKey} — ${delta.title}` : delta.taskKey;
    lines.push(`- ${label}: ${delta.handoffDelta}`);
  }
}

function collectUpstreamDeltas(
  ticket: Ticket,
  task: TicketTask | null,
  upstreamDeltas: UpstreamDeltaInput | undefined,
): UpstreamDelta[] {
  const merged = new Map<string, UpstreamDelta>();

  const add = (delta: UpstreamDelta): void => {
    if (delta.handoffDelta.trim().length === 0) return;
    if (merged.has(delta.taskKey)) return;
    merged.set(delta.taskKey, delta);
  };

  for (const delta of normalizeExplicitDeltas(upstreamDeltas)) add(delta);

  const blockerKeys = new Set([...ticket.blockedBy, ...(task ? task.blockedBy : [])]);
  for (const candidate of ticket.tasks) {
    if (!blockerKeys.has(candidate.taskKey)) continue;
    const delta = candidate.handoffDelta;
    if (delta === undefined || delta.trim().length === 0) continue;
    add({ taskKey: candidate.taskKey, title: candidate.title, handoffDelta: delta });
  }

  return [...merged.values()];
}

function resolveBlockers(ticket: Ticket, task: TicketTask | null): string[] {
  const refs = [...ticket.blockedBy, ...(task ? task.blockedBy : [])];
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const ref of refs) {
    if (seen.has(ref)) continue;
    seen.add(ref);

    const match = TASK_KEY_RE.exec(ref);
    if (match && match[1] === ticket.ticketKey) {
      const target = ticket.tasks.find((candidate) => candidate.taskKey === ref);
      if (target) {
        const state = target.isDone ? '[done]' : '[pending]';
        lines.push(`${ref} ${state} ${target.title}`.trim());
        continue;
      }
    }
    lines.push(`${ref} [external]`);
  }

  return lines;
}

export function formatHydratedTaskPrompt(
  ticket: Ticket,
  task: TicketTask | null,
  upstreamDeltas?: UpstreamDeltaInput,
  sprintInvariantLine?: string,
  unresolvedBlockers?: readonly string[],
  options?: HydratedPromptOptions,
): string {
  const lines: string[] = [];
  lines.push(task ? `VibeBoard Ref: ${ticket.ticketKey} / ${task.taskKey}` : `VibeBoard Ref: ${ticket.ticketKey}`);

  const cleanedUnresolvedBlockers = normalizeUnresolvedBlockers(unresolvedBlockers);
  if (cleanedUnresolvedBlockers.length > 0) {
    lines.push(
      `WARNING: BLOCKED BY ${cleanedUnresolvedBlockers.join(', ')} — do not start until upstream blockers complete.`,
    );
  }

  const sprintInvariantText = formatSprintInvariantLine(sprintInvariantLine);
  if (sprintInvariantText) {
    lines.push(sprintInvariantText);
  }

  lines.push(`Ticket: ${ticket.ticketKey} — ${ticket.title}`);
  if (task) {
    lines.push(`Task: ${task.taskKey} — ${task.title}`);
  } else if (ticket.tasks.length > 0) {
    lines.push('Tasks:');
    for (const candidate of ticket.tasks) {
      const mark = candidate.isDone ? 'x' : ' ';
      lines.push(`- [${mark}] ${candidate.taskKey} — ${candidate.title}`);
    }
  }

  const invariants = formatParentInvariants(ticket);
  if (invariants.length > 0) {
    lines.push('Parent Invariants:');
    for (const invariant of invariants) lines.push(`- ${invariant}`);
  }

  if (options?.holdoutSpec) {
    lines.push('Holdout Verification (Verifier Audience Only):');
    if (options.holdoutSpec.scenarios.length > 0) {
      for (const scenario of options.holdoutSpec.scenarios) {
        lines.push(`- ${scenario}`);
      }
    }
    if (options.holdoutSpec.verifyCommand) {
      lines.push(`- Holdout Verify: ${options.holdoutSpec.verifyCommand}`);
    }
    if (options.holdoutSpec.requireSatisfactionJudge) {
      lines.push('- Require Satisfaction Judge: yes');
    }
  } else if (
    options?.holdoutSummary &&
    (options.holdoutSummary.count > 0 || options.holdoutSummary.hasVerify)
  ) {
    const countLabel =
      options.holdoutSummary.count > 0
        ? `${options.holdoutSummary.count} hidden scenario(s)`
        : 'hidden verify command';
    lines.push(
      `Holdout Gate: ${countLabel} will be evaluated independently after implementation (do not self-grade).`,
    );
  }

  const blockers = resolveBlockers(ticket, task);
  if (blockers.length > 0) {
    lines.push('Resolved Blockers:');
    for (const blocker of blockers) lines.push(`- ${blocker}`);
  } else {
    lines.push('Resolved Blockers: None');
  }

  const deltas = collectUpstreamDeltas(ticket, task, upstreamDeltas);
  if (deltas.length > 0) {
    lines.push('Upstream Handoff Deltas:');
    for (const delta of deltas) {
      const label = delta.title ? `${delta.taskKey} — ${delta.title}` : delta.taskKey;
      lines.push(`- ${label}: ${delta.handoffDelta}`);
    }
  }

  return lines.join('\n');
}

/**
 * Formats the full autonomous runner prompt for a ticket or sprint scoped run:
 * a mandatory `VibeBoard Ref:` line 1, run metadata, sprint queue summary,
 * recorded paused items, the target ticket/task details, optional resume context
 * and the always-included autonomous runner rules.
 */
export function formatAutonomousRunPrompt(input: AutonomousRunPromptInput): string {
  const lines: string[] = [];

  const activeTicket = input.ticket ?? input.sprintQueue?.runnableTickets[0] ?? null;
  const activeTask = input.task ?? null;
  const sprintLabel = input.sprint?.name?.trim() || input.run.sprintId?.trim() || '';
  const refTicketKey =
    activeTicket?.ticketKey ??
    (input.run.currentTicketKey?.trim() || input.run.ticketKey?.trim() || '');

  if (input.run.scope === 'ticket') {
    const baseKey = refTicketKey || 'RUN';
    lines.push(
      activeTask
        ? `VibeBoard Ref: ${baseKey} / ${activeTask.taskKey}`
        : `VibeBoard Ref: ${baseKey}`,
    );
  } else {
    const suffix = sprintLabel ? ` (Sprint: ${sprintLabel})` : ' (Sprint Run)';
    if (refTicketKey) {
      lines.push(
        activeTask
          ? `VibeBoard Ref: ${refTicketKey} / ${activeTask.taskKey}${suffix}`
          : `VibeBoard Ref: ${refTicketKey}${suffix}`,
      );
    } else {
      lines.push(`VibeBoard Ref: Sprint ${sprintLabel || 'Run'}`);
    }
  }

  const cleanedUnresolvedBlockers = normalizeUnresolvedBlockers(input.unresolvedBlockers);
  if (cleanedUnresolvedBlockers.length > 0) {
    lines.push(
      `WARNING: BLOCKED BY ${cleanedUnresolvedBlockers.join(', ')} — do not start until upstream blockers complete.`,
    );
  }

  const sprintInvariantText = formatSprintInvariantLine(input.sprintInvariantLine, input.sprint);
  if (sprintInvariantText) {
    lines.push(sprintInvariantText);
  }

  const rolloverCount = Math.max(0, Math.trunc(input.run.rolloverCount ?? 0));
  const maxRollovers = Math.max(0, Math.trunc(input.run.maxRollovers ?? 10));

  lines.push('Autonomous Run Metadata:');
  lines.push(`- Run ID: ${input.run.runId}`);
  lines.push(
    `- Mode: ${
      input.run.scope === 'sprint'
        ? 'sprint (Autonomous Sprint Run)'
        : 'ticket (Autonomous Ticket Run)'
    }`,
  );
  lines.push(`- Rollover: ${rolloverCount}/${maxRollovers}`);

  const sprintId = (input.sprint?.id ?? input.run.sprintId ?? '').trim();
  const sprintName = input.sprint?.name?.trim() ?? '';
  if (sprintId) {
    lines.push(`- Sprint: ${sprintName ? `${sprintName} (${sprintId})` : sprintId}`);
  }
  if (refTicketKey) {
    lines.push(`- Current Ticket: ${refTicketKey}`);
  }
  const repoPath = input.repoPath?.trim();
  if (repoPath) {
    lines.push(`- Workspace Repo: ${repoPath}`);
  }

  if (input.run.scope === 'sprint' || input.sprintQueue) {
    const runnable = input.sprintQueue?.runnableTickets ?? [];
    const parked = input.sprintQueue?.parkedTickets ?? [];
    const blocked = input.sprintQueue?.blockedTickets ?? [];
    const completedCount = Math.max(0, Math.trunc(input.sprintQueue?.completedCount ?? 0));

    lines.push('Sprint Queue:');
    lines.push(
      `- Summary: ${completedCount} completed, ${runnable.length} runnable, ${parked.length} parked, ${blocked.length} blocked`,
    );

    if (runnable.length > 0) {
      lines.push('Runnable Tickets (topological order):');
      for (let index = 0; index < runnable.length; index += 1) {
        const queueTicket = runnable[index];
        if (!queueTicket) continue;
        const doneCount = queueTicket.tasks.filter((item) => item.isDone).length;
        const currentTag = queueTicket.ticketKey === refTicketKey ? ' [current]' : '';
        lines.push(
          `${index + 1}. ${queueTicket.ticketKey} [${queueTicket.status}]${currentTag} — ${queueTicket.title} (${doneCount}/${queueTicket.tasks.length} tasks done)`,
        );
      }
    } else {
      lines.push('- Runnable Tickets: None');
    }

    if (parked.length > 0) {
      lines.push('Parked Tickets (skip and exclude transitive dependents):');
      for (const parkedTicket of parked) {
        let reason: string | undefined;
        for (const pausedItem of input.run.pausedItems ?? []) {
          if (pausedItem.ticketKey !== parkedTicket.ticketKey) continue;
          const trimmedReason = pausedItem.reason.trim();
          if (trimmedReason.length > 0) {
            reason = trimmedReason;
            break;
          }
        }
        lines.push(
          `- ${parkedTicket.ticketKey} — ${parkedTicket.title}${reason ? ` (paused: ${reason})` : ''}`,
        );
      }
    }

    if (blocked.length > 0) {
      lines.push('Blocked Tickets:');
      for (const blockedTicket of blocked) {
        lines.push(`- ${blockedTicket.ticketKey} — ${blockedTicket.title}`);
      }
    }
  }

  const recordedPausedItems = input.run.pausedItems ?? [];
  if (recordedPausedItems.length > 0) {
    lines.push('Paused Items:');
    for (const pausedItem of recordedPausedItems) {
      lines.push(
        `- ${pausedItem.taskKey ?? pausedItem.ticketKey ?? 'Run'} [${pausedItem.kind}]: ${pausedItem.reason}`,
      );
    }
  }

  if (activeTicket) {
    lines.push(`Ticket: ${activeTicket.ticketKey} — ${activeTicket.title}`);
    if (activeTask) {
      lines.push(`Task: ${activeTask.taskKey} — ${activeTask.title}`);
    } else if (activeTicket.tasks.length > 0) {
      lines.push('Tasks:');
      for (const candidate of activeTicket.tasks) {
        const mark = candidate.isDone ? 'x' : ' ';
        lines.push(`- [${mark}] ${candidate.taskKey} — ${candidate.title}`);
      }
    }

    const invariants = formatParentInvariants(activeTicket);
    if (invariants.length > 0) {
      lines.push('Parent Invariants:');
      for (const invariant of invariants) lines.push(`- ${invariant}`);
    }

    const blockers = resolveBlockers(activeTicket, activeTask);
    if (blockers.length > 0) {
      lines.push('Resolved Blockers:');
      for (const blocker of blockers) lines.push(`- ${blocker}`);
    } else {
      lines.push('Resolved Blockers: None');
    }

    pushUpstreamDeltaLines(
      lines,
      collectUpstreamDeltas(activeTicket, activeTask, input.upstreamDeltas),
    );
  } else {
    pushUpstreamDeltaLines(lines, normalizeExplicitDeltas(input.upstreamDeltas));
  }

  const resumeContext = input.resumeContext?.trim();
  if (resumeContext) {
    lines.push('Resume Context:');
    lines.push(resumeContext);
  }

  lines.push('Autonomous Runner Rules:');
  if (repoPath) {
    lines.push(
      '- Workspace Repo Preflight (Turn 1): before claiming, editing, or running tests, verify the ' +
        'active workspace root (`git rev-parse --show-toplevel` or active workspace path) matches ' +
        `\`Workspace Repo: ${repoPath}\` (case-insensitive on Windows). If it does NOT match, ` +
        'immediately halt and park/pause with `kind: "decision_needed"` citing expected vs. actual ' +
        'folder — never edit files or run commands in the wrong repo.',
    );
  }
  lines.push(
    '- Kill-Switch & State Check: call `get_run_state` before starting every task and before ' +
      'spawning any rollover chat; if `stopRequestedAt` is set or `status !== "running"`, halt ' +
      'immediately without starting new work or rolling over.',
  );
  lines.push(
    '- Executor Routing: the orchestrator owns planning, review, VibeBoard updates, and git ' +
      'commits/pushes, and executes or delegates each task according to the workspace rules ' +
      '(respecting hard stops without silently bypassing guardrails).',
  );
  lines.push(
    `- Strict Pause & Retry Gates: run the ticket's \`Verify:\` command(s) after each task, ` +
      'retrying the same error at most 2 times before pausing. Never guess on ambiguous ' +
      'product/design decisions, unresolved blockers, or missing credentials — record a paused ' +
      'item via `update_run_state` (`parkItem` with `kind` + `reason`). ' +
      (input.run.scope === 'sprint'
        ? 'In sprint mode, park the blocked/failing ticket (skipping its transitive dependents) and continue to the next runnable ticket; pause the run only when no runnable tickets remain.'
        : 'In ticket mode, pause the run immediately (`status: "paused"`) and stop.'),
  );
  lines.push(
    `- Rollover & Context Chaining: keep \`rolloverCount < maxRollovers\` (currently ` +
      `${rolloverCount}/${maxRollovers}). Roll over to a fresh chat via \`rollover_run_chat\` only ` +
      'at clean task/ticket boundaries. If `rolloverCount >= maxRollovers`, pause ' +
      'with `rollover_limit` and stop.',
  );
  lines.push(
    '- Dirty-Tree & Git Discipline: check `git status --short` before editing; if uncommitted ' +
      'changes overlap target files, pause with `dirty_tree` instead of overwriting or reverting ' +
      'unrelated edits. Mark each verified task `isDone: true` with a 4-line `handoffDelta` via ' +
      '`update_task`, commit per task with a <=72-char subject referencing the task key plus a ' +
      'bulleted body (`- ...`), and `git push` after completing each ticket, before pausing, and ' +
      'before rolling over (never force-push).',
  );
  if (input.gitIsolationMode && input.gitIsolationMode !== 'none') {
    const baseNote = input.baseBranch ? ` (base: \`${input.baseBranch}\`)` : '';
    lines.push(
      `- Branch Isolation (${input.gitIsolationMode})${baseNote}: call \`prepare_ticket_branch\` ` +
        'before claiming/editing, and call `merge_ticket_branch` only after ticket & holdout ' +
        'verification pass (park with `merge_conflict` on conflict).',
    );
  }
  if (input.factoryPolicy === 'strict') {
    lines.push(
      '- Factory Policy (STRICT): run `run_verify` for every task/ticket `Verify:` command and ' +
        'do not skip the 4-line `handoffDelta` (`Changed`, `Contracts`, `Verified`, `Next/Caveats`).',
    );
  }
  if ((input.holdoutCount ?? 0) > 0 || activeTicket?.hasHoldouts) {
    lines.push(
      '- Holdout Separation: coding executors never see holdout scenarios. After all tasks pass, ' +
        'Orchestrator runs `run_verify({ scope: "holdout" })` + `get_holdout_spec` + ' +
        '`record_holdout_result` before transitioning the ticket to `done`.',
    );
  }
  if (activeTicket?.twins && activeTicket.twins.length > 0) {
    lines.push(
      `- Local Digital Twins: verify declared local fake(s)/emulator(s) exist (${activeTicket.twins.join(', ')}) before running integration paths.`,
    );
  }

  return lines.join('\n');
}
