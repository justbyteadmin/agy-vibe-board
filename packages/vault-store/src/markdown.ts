import {
  SprintTelemetrySchema,
  type FactoryPolicy,
  type GitIsolationMode,
  type HoldoutResult,
  type HoldoutSpec,
  type SprintStatus,
  type SprintTelemetry,
  type Ticket,
  type TicketLog,
  type TicketLogKind,
  type TicketPriority,
  type TicketSource,
  type TicketStatus,
  type TicketTask,
  type TicketType,
} from '@vibeboard/shared';
import {
  asNullableString,
  asNumber,
  asString,
  asStringArray,
  parseFrontmatter,
  serializeFrontmatter,
  type YamlMapping,
} from './yaml.js';

export const PROJECT_NOTE_FILENAME = '_project.md';
export const TICKETS_DIR = 'Tickets';
export const SPRINTS_DIR = 'Sprints';
export const SCENARIOS_DIR = 'Scenarios';
export const ATTACHMENTS_DIR = 'Attachments';
export const PROJECT_TAG = 'vibeboard/project';
export const SPRINT_TAG = 'vibeboard/sprint';
export const TICKET_TAG = 'vibeboard/ticket';
export const HOLDOUT_TAG = 'vibeboard/holdout';

export const NOTES_PLACEHOLDER = '_Scratch space — edits here are preserved verbatim by VibeBoard._';
export const TASKS_PLACEHOLDER = '_No tasks yet._';
export const LOG_PLACEHOLDER = '_No activity recorded yet._';

export interface ProjectNoteData {
  id: string;
  slug: string;
  name: string;
  keyPrefix: string;
  description?: string;
  repoPath?: string;
  antigravityProjectId?: string;
  factoryPolicy?: FactoryPolicy;
  gitIsolationMode?: GitIsolationMode;
  baseBranch?: string;
  nextTicketNumber: number;
  boardVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface SprintNoteData {
  id: string;
  projectId: string;
  name: string;
  goal?: string;
  status: SprintStatus;
  orderIndex: number;
  telemetry?: SprintTelemetry;
  changelog?: string;
  customSections?: CustomSection[];
  startedAt?: string;
  endedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomSection {
  heading: string;
  body: string;
}

export interface ParsedTicketNote {
  ticket: Ticket;
  logs: TicketLog[];
  customSections: CustomSection[];
  /** Monotonic per-ticket task counter persisted as `next_task_number`. */
  nextTaskNumber?: number;
}

export interface SerializeTicketOptions {
  customSections?: readonly CustomSection[];
  notes?: string;
  /** Only written when provided so untouched ticket notes stay byte-identical. */
  nextTaskNumber?: number;
}

const PROJECT_FRONTMATTER_ORDER = [
  'id', 'slug', 'name', 'key_prefix', 'description', 'repo_path',
  'antigravity_project_id', 'factory_policy', 'git_isolation_mode', 'base_branch',
  'next_ticket_number', 'board_version', 'created_at', 'updated_at', 'tags',
] as const;

const SPRINT_FRONTMATTER_ORDER = [
  'id', 'project_id', 'name', 'goal', 'status', 'order_index',
  'telemetry_json',
  'started_at', 'ended_at', 'created_at', 'updated_at', 'tags',
] as const;

const TICKET_FRONTMATTER_ORDER = [
  'id', 'project_id', 'sprint_id', 'ticket_key', 'title', 'type', 'priority',
  'status', 'position', 'claimed_by', 'source', 'source_harness', 'blocked_by',
  'external_blockers', 'files', 'contracts', 'twins', 'next_task_number', 'created_at', 'updated_at', 'tags',
] as const;

const HOLDOUT_FRONTMATTER_ORDER = [
  'ticket_key', 'verify_command', 'require_satisfaction_judge',
  'last_status', 'last_checked_at', 'last_summary', 'last_satisfaction_score',
  'last_git_sha', 'last_receipt_id', 'updated_at', 'tags',
] as const;

const KNOWN_TICKET_SECTIONS = new Set([
  'tasks', 'precheck', 'scenarios', 'verify', 'guard', 'notes', 'activity log',
]);

const KNOWN_SPRINT_SECTIONS = new Set([
  'goal', 'tickets', 'sprint changelog',
]);

const WIKILINK_RE = /^\[\[\s*([^\]|#]+?)(?:\s*[|#][^\]]*)?\s*\]\]$/;

export function toWikilink(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) return trimmed;
  return '[[' + trimmed + ']]';
}

export function fromWikilink(value: string): string {
  const trimmed = value.trim();
  const match = WIKILINK_RE.exec(trimmed);
  if (match) return (match[1] ?? '').trim();
  return trimmed
    .replace(/^\[\[/, '')
    .replace(/\]\]$/, '')
    .split('|')[0]!
    .split('#')[0]!
    .trim();
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)="([^"]*)"/g;
  let match: RegExpExecArray | null = re.exec(raw);
  while (match !== null) {
    attrs[match[1]!] = unescapeAttr(match[2] ?? '');
    match = re.exec(raw);
  }
  return attrs;
}

function splitSections(body: string): { intro: string[]; sections: { heading: string; lines: string[] }[] } {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const intro: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) inFence = !inFence;

    if (!inFence) {
      const headingMatch = /^##\s+(.+?)\s*$/.exec(line);
      if (headingMatch) {
        if (current) sections.push(current);
        current = { heading: (headingMatch[1] ?? '').trim(), lines: [] };
        continue;
      }
    }

    if (current) current.lines.push(line);
    else intro.push(line);
  }

  if (current) sections.push(current);
  return { intro, sections };
}

function trimBlankEdges(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? '').trim().length === 0) start += 1;
  while (end > start && (lines[end - 1] ?? '').trim().length === 0) end -= 1;
  return lines
    .slice(start, end)
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n');
}

/* --------------------------------- project -------------------------------- */

export function serializeProjectNote(data: ProjectNoteData): string {
  const fm: YamlMapping = {
    id: data.id,
    slug: data.slug,
    name: data.name,
    key_prefix: data.keyPrefix,
    description: data.description ?? null,
    repo_path: data.repoPath ?? null,
    antigravity_project_id: data.antigravityProjectId ?? null,
    ...(data.factoryPolicy && data.factoryPolicy !== 'standard' ? { factory_policy: data.factoryPolicy } : {}),
    ...(data.gitIsolationMode !== undefined ? { git_isolation_mode: data.gitIsolationMode } : {}),
    ...(data.baseBranch !== undefined ? { base_branch: data.baseBranch } : {}),
    next_ticket_number: data.nextTicketNumber,
    board_version: data.boardVersion,
    created_at: data.createdAt,
    updated_at: data.updatedAt,
    tags: [PROJECT_TAG],
  };

  const lines: string[] = [];
  lines.push('# ' + data.name);
  lines.push('');
  lines.push(
    data.description && data.description.trim().length > 0
      ? data.description.trim()
      : 'VibeBoard project board backed by an Obsidian vault.',
  );
  lines.push('');
  lines.push('## Board');
  lines.push('');
  lines.push('- Board view: [[Board.base]]');
  lines.push('- Sprint notes live in `' + SPRINTS_DIR + '/`.');
  lines.push('- Ticket notes live in `' + TICKETS_DIR + '/` and are named by ticket key only (e.g. `VB-12.md`).');
  lines.push('');
  lines.push('## Conventions');
  lines.push('');
  lines.push('- Ticket key prefix: `' + data.keyPrefix + '`');
  lines.push('- Blockers are written as Obsidian wikilinks, e.g. `[[VB-11]]`.');
  lines.push('- Everything below this line is free-form: edit it however you like.');
  lines.push('');

  return serializeFrontmatter(fm, PROJECT_FRONTMATTER_ORDER) + lines.join('\n');
}

export function parseProjectNote(raw: string): ProjectNoteData | null {
  const { data } = parseFrontmatter(raw);
  const id = asString(data['id']);
  if (!id) return null;

  const antigravityProjectId = asNullableString(data['antigravity_project_id']) ?? undefined;
  const rawFactoryPolicy = asNullableString(data['factory_policy']);
  const factoryPolicy: FactoryPolicy | undefined =
    rawFactoryPolicy === 'strict' || rawFactoryPolicy === 'standard' ? rawFactoryPolicy : undefined;
  const rawIsolation = asNullableString(data['git_isolation_mode']);
  const gitIsolationMode: GitIsolationMode | undefined =
    rawIsolation === 'none' || rawIsolation === 'branch' || rawIsolation === 'worktree'
      ? rawIsolation
      : undefined;
  const baseBranch = asNullableString(data['base_branch']) ?? undefined;

  return {
    id,
    slug: asString(data['slug']) ?? id,
    name: asString(data['name']) ?? id,
    keyPrefix: asString(data['key_prefix']) ?? 'VB',
    description: asNullableString(data['description']) ?? undefined,
    repoPath: asNullableString(data['repo_path']) ?? undefined,
    ...(antigravityProjectId !== undefined ? { antigravityProjectId } : {}),
    ...(factoryPolicy !== undefined ? { factoryPolicy } : {}),
    ...(gitIsolationMode !== undefined ? { gitIsolationMode } : {}),
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    nextTicketNumber: Math.max(1, asNumber(data['next_ticket_number'], 1)),
    boardVersion: Math.max(0, asNumber(data['board_version'], 0)),
    createdAt: asString(data['created_at']) ?? new Date(0).toISOString(),
    updatedAt: asString(data['updated_at']) ?? new Date(0).toISOString(),
  };
}

/* ---------------------------------- sprint -------------------------------- */

export function serializeSprintNote(data: SprintNoteData): string {
  const fm: YamlMapping = {
    id: data.id,
    project_id: data.projectId,
    name: data.name,
    goal: data.goal ?? null,
    status: data.status,
    order_index: data.orderIndex,
    ...(data.telemetry !== undefined ? { telemetry_json: JSON.stringify(data.telemetry) } : {}),
    started_at: data.startedAt ?? null,
    ended_at: data.endedAt ?? null,
    created_at: data.createdAt,
    updated_at: data.updatedAt,
    tags: [SPRINT_TAG],
  };

  const lines: string[] = [];
  lines.push('# ' + data.name);
  lines.push('');
  if (data.goal && data.goal.trim().length > 0) {
    lines.push('> ' + data.goal.trim().split('\n').join('\n> '));
    lines.push('');
  }
  lines.push('## Goal');
  lines.push('');
  lines.push(data.goal && data.goal.trim().length > 0 ? data.goal.trim() : '_No goal recorded for this sprint._');
  lines.push('');
  lines.push('## Tickets');
  lines.push('');
  lines.push('_Ticket membership lives on each ticket note via `sprint_id`._');
  lines.push('');

  if (data.changelog && data.changelog.trim().length > 0) {
    lines.push('## Sprint Changelog');
    lines.push('');
    lines.push(data.changelog.trim());
    lines.push('');
  }

  for (const section of data.customSections ?? []) {
    lines.push('## ' + section.heading);
    lines.push('');
    if (section.body.trim().length > 0) {
      lines.push(section.body.trim());
      lines.push('');
    }
  }

  return serializeFrontmatter(fm, SPRINT_FRONTMATTER_ORDER) + lines.join('\n');
}

export function parseSprintNote(raw: string): SprintNoteData | null {
  const { data, body } = parseFrontmatter(raw);
  const id = asString(data['id']);
  if (!id) return null;

  const statusRaw = asString(data['status']) ?? 'active';
  const validStatuses: readonly SprintStatus[] = ['planned', 'active', 'completed', 'archived'];
  const status = (validStatuses as readonly string[]).includes(statusRaw)
    ? (statusRaw as SprintStatus)
    : 'active';

  let telemetry: SprintTelemetry | undefined;
  const telemetryJson = asNullableString(data['telemetry_json']);
  if (telemetryJson) {
    try {
      const parsed = SprintTelemetrySchema.safeParse(JSON.parse(telemetryJson));
      if (parsed.success) telemetry = parsed.data;
    } catch {
      // Ignore malformed telemetry_json so sprint notes remain readable.
    }
  }

  const { sections } = splitSections(body);
  const changelogSection = sections.find((s) => s.heading.toLowerCase() === 'sprint changelog');
  const changelogBody = changelogSection ? trimBlankEdges(changelogSection.lines) : '';
  const changelog = changelogBody.length > 0 ? changelogBody : undefined;
  const customSections: CustomSection[] = sections
    .filter((section) => !KNOWN_SPRINT_SECTIONS.has(section.heading.toLowerCase()))
    .map((section) => ({ heading: section.heading, body: trimBlankEdges(section.lines) }));

  return {
    id,
    projectId: asString(data['project_id']) ?? '',
    name: asString(data['name']) ?? id,
    goal: asNullableString(data['goal']) ?? undefined,
    status,
    orderIndex: asNumber(data['order_index'], 0),
    ...(telemetry !== undefined ? { telemetry } : {}),
    ...(changelog !== undefined ? { changelog } : {}),
    ...(customSections.length > 0 ? { customSections } : {}),
    startedAt: asNullableString(data['started_at']) ?? undefined,
    endedAt: asNullableString(data['ended_at']) ?? undefined,
    createdAt: asString(data['created_at']) ?? new Date(0).toISOString(),
    updatedAt: asString(data['updated_at']) ?? new Date(0).toISOString(),
  };
}

/* ---------------------------------- ticket -------------------------------- */

function serializeTaskLine(task: TicketTask): string[] {
  const attrs: string[] = [
    'id="' + escapeAttr(task.id) + '"',
    'order="' + task.orderIndex + '"',
    'blocked_by="' + escapeAttr(task.blockedBy.join(',')) + '"',
  ];
  if (task.completedAt !== undefined) attrs.push('completed="' + escapeAttr(task.completedAt) + '"');

  const lines = [
    '- [' + (task.isDone ? 'x' : ' ') + '] **' + task.taskKey + '**: ' + task.title +
      ' <!-- vb:task ' + attrs.join(' ') + ' -->',
  ];

  if (task.handoffDelta !== undefined && task.handoffDelta.trim().length > 0) {
    lines.push('  > Handoff Delta:');
    for (const raw of task.handoffDelta.replace(/\r\n/g, '\n').split('\n')) {
      lines.push(raw.trim().length === 0 ? '  >' : '  > ' + raw);
    }
  }

  return lines;
}

function serializeLogLine(log: TicketLog): string {
  const attrs: string[] = [
    'id="' + escapeAttr(log.id) + '"',
    'kind="' + escapeAttr(log.kind) + '"',
    'actor="' + escapeAttr(log.actor) + '"',
  ];
  if (log.taskKey !== undefined) attrs.push('task_key="' + escapeAttr(log.taskKey) + '"');
  const prUrl = log.metadata !== undefined && typeof log.metadata['prUrl'] === 'string'
    ? (log.metadata['prUrl'] as string)
    : undefined;
  if (prUrl !== undefined) attrs.push('pr_url="' + escapeAttr(prUrl) + '"');

  const message = log.message.replace(/\r?\n/g, ' ').trim();
  return '- ' + log.createdAt + ' — `' + log.kind + '` (' + log.actor + '): ' + message +
    ' <!-- vb:log ' + attrs.join(' ') + ' -->';
}

export function serializeTicketNote(
  ticket: Ticket,
  logs: readonly TicketLog[] = [],
  options: SerializeTicketOptions = {},
): string {
  const keyPrefix = ticket.ticketKey.split('-')[0] ?? 'VB';

  const fm: YamlMapping = {
    id: ticket.id,
    project_id: ticket.projectId,
    sprint_id: ticket.sprintId ?? null,
    ticket_key: ticket.ticketKey,
    title: ticket.title,
    type: ticket.type,
    priority: ticket.priority,
    status: ticket.status,
    position: ticket.position,
    claimed_by: ticket.claimedBy ?? null,
    source: ticket.source,
    source_harness: ticket.sourceHarness ?? null,
    blocked_by: ticket.blockedBy.map(toWikilink),
    external_blockers: [...ticket.externalBlockers],
    files: [...ticket.files],
    contracts: [...ticket.contracts],
    ...(ticket.twins && ticket.twins.length > 0 ? { twins: [...ticket.twins] } : {}),
    ...(options.nextTaskNumber !== undefined ? { next_task_number: options.nextTaskNumber } : {}),
    created_at: ticket.createdAt,
    updated_at: ticket.updatedAt,
    tags: [TICKET_TAG, 'vibeboard/' + keyPrefix],
  };

  const lines: string[] = [];
  lines.push('# ' + ticket.ticketKey + ': ' + ticket.title);
  lines.push('');

  lines.push('## Tasks');
  lines.push('');
  const orderedTasks = [...ticket.tasks].sort((a, b) =>
    a.orderIndex === b.orderIndex ? a.taskKey.localeCompare(b.taskKey) : a.orderIndex - b.orderIndex,
  );
  if (orderedTasks.length === 0) {
    lines.push(TASKS_PLACEHOLDER);
  } else {
    for (const task of orderedTasks) lines.push(...serializeTaskLine(task));
  }
  lines.push('');

  lines.push('## Precheck');
  lines.push('');
  lines.push(ticket.precheck && ticket.precheck.trim().length > 0 ? ticket.precheck.trim() : '_None._');
  lines.push('');

  if (ticket.scenarios && ticket.scenarios.length > 0) {
    lines.push('## Scenarios');
    lines.push('');
    for (const scenario of ticket.scenarios) {
      lines.push('- ' + scenario.trim());
    }
    lines.push('');
  }

  lines.push('## Verify');
  lines.push('');
  lines.push(ticket.verify && ticket.verify.trim().length > 0 ? ticket.verify.trim() : '_None._');
  lines.push('');

  lines.push('## Guard');
  lines.push('');
  lines.push(ticket.guard && ticket.guard.trim().length > 0 ? ticket.guard.trim() : '_None._');
  lines.push('');

  lines.push('## Notes');
  lines.push('');
  const notesBody = (options.notes ?? ticket.notes ?? '').replace(/\r\n/g, '\n').trim();
  lines.push(notesBody.length > 0 ? notesBody : NOTES_PLACEHOLDER);
  lines.push('');

  lines.push('## Activity Log');
  lines.push('');
  if (logs.length === 0) {
    lines.push(LOG_PLACEHOLDER);
  } else {
    for (const log of logs) lines.push(serializeLogLine(log));
  }
  lines.push('');

  for (const section of options.customSections ?? []) {
    lines.push('## ' + section.heading);
    lines.push('');
    if (section.body.trim().length > 0) {
      lines.push(section.body.trim());
      lines.push('');
    }
  }

  return serializeFrontmatter(fm, TICKET_FRONTMATTER_ORDER) + lines.join('\n');
}

function parseTaskSection(lines: readonly string[], ticketId: string, ticketKey: string): TicketTask[] {
  const tasks: TicketTask[] = [];
  const TASK_LINE_RE = /^\s*-\s*\[([ xX])\]\s*(.*)$/;
  const COMMENT_RE = /<!--\s*vb:task\s+(.*?)\s*-->/;

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    const match = TASK_LINE_RE.exec(line);
    if (!match) {
      index += 1;
      continue;
    }

    const isDone = (match[1] ?? '').trim().toLowerCase() === 'x';
    let rest = (match[2] ?? '').trim();

    const commentMatch = COMMENT_RE.exec(rest);
    const attrs = commentMatch ? parseAttrs(commentMatch[1] ?? '') : {};
    if (commentMatch) rest = rest.slice(0, commentMatch.index).trim();

    const labelMatch = /^\*\*(.+?)\*\*\s*:\s*(.*)$/.exec(rest);
    const taskKey = attrs['key'] ?? (labelMatch ? (labelMatch[1] ?? '').trim() : ticketKey + '.T' + (tasks.length + 1));
    const title = labelMatch ? (labelMatch[2] ?? '').trim() : rest;
    const orderIndex = attrs['order'] !== undefined ? Number(attrs['order']) : tasks.length;
    const blockedBy = (attrs['blocked_by'] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    const deltaLines: string[] = [];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const nextLine = lines[cursor] ?? '';
      if (!/^\s+>/.test(nextLine)) break;
      deltaLines.push(nextLine.replace(/^\s+>\s?/, ''));
      cursor += 1;
    }

    let handoffDelta: string | undefined;
    if (deltaLines.length > 0) {
      const first = (deltaLines[0] ?? '').trim();
      const payload = /^handoff\s+delta:?$/i.test(first) ? deltaLines.slice(1) : deltaLines;
      const joined = payload.join('\n').trim();
      if (joined.length > 0) handoffDelta = joined;
    }

    tasks.push({
      id: attrs['id'] ?? ticketId + '_task_' + taskKey,
      ticketId,
      taskKey,
      orderIndex: Number.isFinite(orderIndex) ? orderIndex : tasks.length,
      title,
      isDone,
      blockedBy,
      ...(handoffDelta !== undefined ? { handoffDelta } : {}),
      ...(attrs['completed'] !== undefined ? { completedAt: attrs['completed'] } : {}),
    });

    index = cursor;
  }

  return tasks;
}

function parseLogSection(lines: readonly string[], ticketId: string, ticketKey: string): TicketLog[] {
  const logs: TicketLog[] = [];
  const COMMENT_RE = /<!--\s*vb:log\s+(.*?)\s*-->/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('-')) continue;
    const commentMatch = COMMENT_RE.exec(trimmed);
    const attrs = commentMatch ? parseAttrs(commentMatch[1] ?? '') : {};
    const text = (commentMatch ? trimmed.slice(0, commentMatch.index) : trimmed)
      .replace(/^-\s*/, '')
      .trim();
    if (text.length === 0) continue;

    const parts = text.split(' — ');
    const createdAt = parts.length > 1 && /^\d{4}-\d{2}-\d{2}T/.test(parts[0] ?? '') ? parts[0]!.trim() : '';
    const remainder = createdAt.length > 0 ? parts.slice(1).join(' — ') : text;

    const kindMatch = /^`([^`]+)`\s*\(([^)]*)\):\s*([\s\S]*)$/.exec(remainder);
    const kind = (attrs['kind'] ?? (kindMatch ? kindMatch[1] : 'system')) as TicketLogKind;
    const actor = attrs['actor'] ?? (kindMatch ? kindMatch[2] ?? 'system' : 'system');
    const message = (kindMatch ? kindMatch[3] ?? '' : remainder).trim();

    const metadata: Record<string, unknown> = {};
    if (attrs['pr_url'] !== undefined) metadata['prUrl'] = attrs['pr_url'];

    logs.push({
      id: attrs['id'] ?? 'log_' + logs.length,
      ticketId,
      ticketKey,
      ...(attrs['task_key'] !== undefined ? { taskKey: attrs['task_key'] } : {}),
      actor,
      kind,
      message,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      createdAt: createdAt.length > 0 ? createdAt : new Date(0).toISOString(),
    });
  }

  return logs;
}

const TICKET_STATUSES: readonly TicketStatus[] = ['backlog', 'ready', 'in_progress', 'in_review', 'done'];
const TICKET_TYPES: readonly TicketType[] = ['feature', 'bug', 'chore', 'spike', 'refactor', 'docs'];
const TICKET_PRIORITIES: readonly TicketPriority[] = ['critical', 'high', 'medium', 'low'];
const TICKET_SOURCES: readonly TicketSource[] = ['manual', 'handoff_paste', 'mcp', 'import'];

function pickEnum<T extends string>(raw: string | undefined, allowed: readonly T[], fallback: T): T {
  if (raw === undefined) return fallback;
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

export function parseTicketNote(raw: string): ParsedTicketNote | null {
  const { data, body } = parseFrontmatter(raw);
  const ticketKey = asString(data['ticket_key']);
  const id = asString(data['id']);
  if (!ticketKey || !id) return null;

  const { sections } = splitSections(body);
  const byName = new Map<string, string[]>();
  for (const section of sections) byName.set(section.heading.toLowerCase(), section.lines);

  const tasks = parseTaskSection(byName.get('tasks') ?? [], id, ticketKey);
  const logs = parseLogSection(byName.get('activity log') ?? [], id, ticketKey);

  const notesRaw = trimBlankEdges(byName.get('notes') ?? []);
  const notes = notesRaw === NOTES_PLACEHOLDER ? undefined : notesRaw.length > 0 ? notesRaw : undefined;

  const optionalSection = (name: string): string | undefined => {
    const joined = trimBlankEdges(byName.get(name) ?? []);
    if (joined.length === 0 || joined === '_None._') return undefined;
    return joined;
  };

  const customSections: CustomSection[] = sections
    .filter((section) => !KNOWN_TICKET_SECTIONS.has(section.heading.toLowerCase()))
    .map((section) => ({ heading: section.heading, body: trimBlankEdges(section.lines) }));

  const blockedBy = asStringArray(data['blocked_by']).map(fromWikilink).filter((ref) => ref.length > 0);
  const externalBlockers = asStringArray(data['external_blockers']).map(fromWikilink).filter((ref) => ref.length > 0);

  const sprintId = asNullableString(data['sprint_id']);
  const claimedBy = asNullableString(data['claimed_by']);
  const sourceHarness = asNullableString(data['source_harness']);

  const precheck = optionalSection('precheck');
  const verify = optionalSection('verify');
  const guard = optionalSection('guard');
  const scenarios = (byName.get('scenarios') ?? [])
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter((line) => line.length > 0 && line !== '_None._');
  const twins = asStringArray(data['twins']).filter((t) => t.trim().length > 0);

  const rawNextTaskNumber = data['next_task_number'];
  const parsedNextTaskNumber = rawNextTaskNumber === undefined ? 0 : asNumber(rawNextTaskNumber, 0);
  const nextTaskNumber = parsedNextTaskNumber >= 1 ? parsedNextTaskNumber : undefined;

  const ticket: Ticket = {
    id,
    projectId: asString(data['project_id']) ?? '',
    sprintId: sprintId ?? null,
    ticketKey,
    title: asString(data['title']) ?? ticketKey,
    type: pickEnum(asString(data['type']), TICKET_TYPES, 'feature'),
    priority: pickEnum(asString(data['priority']), TICKET_PRIORITIES, 'medium'),
    status: pickEnum(asString(data['status']), TICKET_STATUSES, 'backlog'),
    position: asNumber(data['position'], 0),
    claimedBy: claimedBy ?? null,
    source: pickEnum(asString(data['source']), TICKET_SOURCES, 'manual'),
    sourceHarness: sourceHarness ?? undefined,
    blockedBy,
    externalBlockers,
    blocks: [],
    isBlocker: false,
    isBlocked: false,
    files: asStringArray(data['files']),
    ...(precheck !== undefined ? { precheck } : {}),
    contracts: asStringArray(data['contracts']),
    scenarios,
    twins,
    hasHoldouts: false,
    ...(verify !== undefined ? { verify } : {}),
    ...(guard !== undefined ? { guard } : {}),
    ...(notes !== undefined ? { notes } : {}),
    tasks,
    createdAt: asString(data['created_at']) ?? new Date(0).toISOString(),
    updatedAt: asString(data['updated_at']) ?? new Date(0).toISOString(),
  };

  return {
    ticket,
    logs,
    customSections,
    ...(nextTaskNumber !== undefined ? { nextTaskNumber } : {}),
  };
}

export function ticketNoteFilename(ticketKey: string): string {
  return ticketKey + '.md';
}

/* --------------------------------- holdout -------------------------------- */

export function holdoutNoteFilename(ticketKey: string): string {
  return ticketKey + '.md';
}

export function serializeHoldoutNote(spec: HoldoutSpec): string {
  const last = spec.lastResult;
  const fm: YamlMapping = {
    ticket_key: spec.ticketKey,
    verify_command: spec.verifyCommand ?? null,
    require_satisfaction_judge: spec.requireSatisfactionJudge,
    ...(last
      ? {
          last_status: last.status,
          last_checked_at: last.checkedAt,
          last_summary: last.summary,
          ...(last.satisfactionScore !== undefined ? { last_satisfaction_score: last.satisfactionScore } : {}),
          ...(last.gitSha !== undefined ? { last_git_sha: last.gitSha } : {}),
          ...(last.receiptId !== undefined ? { last_receipt_id: last.receiptId } : {}),
        }
      : {}),
    updated_at: spec.updatedAt ?? new Date().toISOString(),
    tags: [HOLDOUT_TAG],
  };

  const lines: string[] = [];
  lines.push('# Holdout Scenarios: ' + spec.ticketKey);
  lines.push('');
  lines.push('> Withheld from coding executors during implementation. Evaluated independently before `done`.');
  lines.push('');
  lines.push('## Holdout Scenarios');
  lines.push('');
  if (spec.scenarios.length === 0) {
    lines.push('_None._');
  } else {
    for (const scenario of spec.scenarios) {
      lines.push('- ' + scenario.trim());
    }
  }
  lines.push('');
  if (spec.verifyCommand && spec.verifyCommand.trim().length > 0) {
    lines.push('## Holdout Verify');
    lines.push('');
    lines.push('```sh');
    lines.push(spec.verifyCommand.trim());
    lines.push('```');
    lines.push('');
  }
  if (last) {
    lines.push('## Last Verification');
    lines.push('');
    const scorePart = last.satisfactionScore !== undefined ? ` (${last.satisfactionScore}%)` : '';
    lines.push(`- **Status:** ${last.status.toUpperCase()}${scorePart}`);
    lines.push(`- **Checked At:** ${last.checkedAt}`);
    lines.push(`- **Summary:** ${last.summary}`);
    if (last.gitSha) lines.push(`- **Git SHA:** \`${last.gitSha}\``);
    if (last.receiptId) lines.push(`- **Receipt ID:** \`${last.receiptId}\``);
    lines.push('');
  }

  return serializeFrontmatter(fm, HOLDOUT_FRONTMATTER_ORDER) + lines.join('\n');
}

export function parseHoldoutNote(raw: string): HoldoutSpec | null {
  const { data, body } = parseFrontmatter(raw);
  const ticketKey = asString(data['ticket_key']);
  if (!ticketKey) return null;

  const { sections } = splitSections(body);
  const byName = new Map<string, string[]>();
  for (const section of sections) byName.set(section.heading.toLowerCase(), section.lines);

  const scenarios = (byName.get('holdout scenarios') ?? [])
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter((line) => line.length > 0 && line !== '_None._');

  const verifyCommand = asNullableString(data['verify_command']) ?? undefined;
  const requireSatisfactionJudge = data['require_satisfaction_judge'] === true;
  const updatedAt = asNullableString(data['updated_at']) ?? undefined;

  const lastStatusRaw = asNullableString(data['last_status']);
  let lastResult: HoldoutResult | undefined;
  if (lastStatusRaw === 'passed' || lastStatusRaw === 'failed') {
    const scoreRaw = data['last_satisfaction_score'];
    const satisfactionScore =
      typeof scoreRaw === 'number' && Number.isFinite(scoreRaw) ? scoreRaw : undefined;
    const gitSha = asNullableString(data['last_git_sha']) ?? undefined;
    const receiptId = asNullableString(data['last_receipt_id']) ?? undefined;
    lastResult = {
      status: lastStatusRaw,
      checkedAt: asNullableString(data['last_checked_at']) ?? new Date(0).toISOString(),
      summary: asNullableString(data['last_summary']) ?? '',
      ...(satisfactionScore !== undefined ? { satisfactionScore } : {}),
      ...(gitSha !== undefined ? { gitSha } : {}),
      ...(receiptId !== undefined ? { receiptId } : {}),
    };
  }

  return {
    ticketKey,
    scenarios,
    ...(verifyCommand !== undefined ? { verifyCommand } : {}),
    requireSatisfactionJudge,
    ...(lastResult !== undefined ? { lastResult } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}
