export const CANONICAL_STATUSES = [
  'backlog',
  'ready',
  'in_progress',
  'in_review',
  'done',
] as const;

export type TicketStatus = (typeof CANONICAL_STATUSES)[number];

export const STATUS_LABELS: Record<TicketStatus, string> = {
  backlog: 'Backlog',
  ready: 'Ready',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
};

export interface PublicConfig {
  vaultPath: string;
  source: string;
  configPath: string;
  lastProjectId?: string;
}

export interface VaultHealthInfo {
  ok: boolean;
  vaultPath: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  isStreamDrive: boolean;
  conflictCount: number;
  conflicts: string[];
  warnings: string[];
  errors: string[];
}

export function isVaultConfigured(config: PublicConfig | null | undefined): boolean {
  return Boolean(config?.vaultPath && config.vaultPath.trim().length > 0);
}

export function formatVaultConflictWarning(health: VaultHealthInfo | null | undefined): string | null {
  if (!health) return null;
  const parts: string[] = [];
  if (health.conflictCount > 0 && health.conflicts.length > 0) {
    const names = health.conflicts.slice(0, 3).join(', ');
    const more = health.conflicts.length > 3 ? ` (+${health.conflicts.length - 3} more)` : '';
    parts.push(
      `${health.conflictCount} Google Drive conflict copy file(s) detected and ignored: ${names}${more}`,
    );
  }
  if (health.isStreamDrive) {
    parts.push(
      'Vault is on a Google Drive stream mount (G:). Pin it "Available offline" to avoid sync write retries.',
    );
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

export interface ConversationServiceStatus {
  available: boolean;
  lsAddress?: string;
  hasCsrfToken?: boolean;
  conversationId?: string;
  projectId?: string;
  currentRepoPath?: string | null;
  missing?: string[];
  reason?: string;
}

export type FactoryPolicy = 'standard' | 'strict';
export type GitIsolationMode = 'none' | 'branch' | 'worktree';

export interface ProjectSummary {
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
}

export interface SprintTelemetry {
  tasksCompleted: number;
  firstPassVerifyCount: number;
  verifyRetryCount: number;
  holdoutPassCount: number;
  holdoutFailCount: number;
  totalRollovers: number;
  parkCountsByKind: Record<string, number>;
}

export interface SprintSummary {
  id: string;
  projectId: string;
  name: string;
  goal?: string;
  status: 'planned' | 'active' | 'completed' | 'archived';
  orderIndex: number;
  telemetry?: SprintTelemetry;
  changelog?: string;
  createdAt?: string;
}

export interface TicketTaskItem {
  id: string;
  ticketId: string;
  taskKey: string;
  orderIndex: number;
  title: string;
  isDone: boolean;
  blockedBy: string[];
  handoffDelta?: string;
}

export interface TicketItem {
  id: string;
  projectId: string;
  sprintId?: string | null;
  ticketKey: string;
  title: string;
  type: string;
  priority: 'critical' | 'high' | 'medium' | 'low' | string;
  status: TicketStatus;
  position: number;
  claimedBy: string | null;
  blockedBy: string[];
  externalBlockers: string[];
  blocks: string[];
  isBlocker: boolean;
  isBlocked: boolean;
  tasks: TicketTaskItem[];
  scenarios?: string[];
  twins?: string[];
  hasHoldouts?: boolean;
  verify?: string;
  guard?: string;
}

export type RunScope = 'ticket' | 'sprint';

export type RunStatus = 'running' | 'paused' | 'stopped' | 'completed';

export type RunPausedItemKind =
  | 'blocker'
  | 'decision_needed'
  | 'verify_failed'
  | 'holdout_failed'
  | 'merge_conflict'
  | 'dirty_tree'
  | 'rollover_limit'
  | 'chat_ended'
  | 'executor_error'
  | 'other';

export interface ActiveBranchRecord {
  branch: string;
  baseBranch: string;
  worktreePath?: string;
  createdAt: string;
}

export interface RunPausedItem {
  ticketKey?: string;
  taskKey?: string;
  kind: RunPausedItemKind;
  reason: string;
  pausedAt: string;
}

export interface ActiveRunSummary {
  runId: string;
  projectId: string;
  scope: RunScope;
  ticketKey?: string;
  sprintId?: string;
  status: RunStatus;
  conversationId?: string;
  rolloverCount: number;
  maxRollovers: number;
  currentTicketKey?: string;
  activeBranches?: Record<string, ActiveBranchRecord>;
  pausedItems: RunPausedItem[];
  startedAt: string;
  updatedAt: string;
  stopRequestedAt?: string;
}

export interface BoardSnapshot {
  project: ProjectSummary;
  sprints: SprintSummary[];
  tickets: TicketItem[];
  activeRun?: ActiveRunSummary | null;
  version: number;
  generatedAt: string;
}

export interface ConnectionErrorInfo {
  code: string;
  message: string;
  status?: number;
}

export interface OpenVibeBoardPayload {
  openId?: string;
  explicitProjectRequested?: boolean;
  configured: boolean;
  config: PublicConfig;
  vaultHealth?: VaultHealthInfo | null;
  conversationService?: ConversationServiceStatus;
  projects: ProjectSummary[];
  selectedProjectId: string | null;
  board: BoardSnapshot | null;
  focusedTicketKey: string | null;
  connectionError: ConnectionErrorInfo | null;
}

export function findMatchingProject(
  projects: readonly ProjectSummary[],
  candidate: string | null | undefined,
): ProjectSummary | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;

  const exact = projects.find(
    (p) => p.id === trimmed || p.keyPrefix === trimmed || p.slug === trimmed,
  );
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  return projects.find(
    (p) => p.keyPrefix?.toLowerCase() === lower || p.slug?.toLowerCase() === lower,
  );
}

export function resolveProjectIdFromList(
  projects: readonly ProjectSummary[],
  preferredIds: ReadonlyArray<string | null | undefined>,
): string {
  for (const candidate of preferredIds) {
    const matched = findMatchingProject(projects, candidate);
    if (matched) {
      return matched.id || matched.keyPrefix || matched.slug || '';
    }
  }
  const first = projects[0];
  return first?.id ?? first?.keyPrefix ?? first?.slug ?? '';
}

export function shouldIgnoreIncomingOpenPayload(params: {
  payload: OpenVibeBoardPayload;
  seenOpenIds: ReadonlySet<string>;
  activeProjectId: string;
  isConfigured: boolean;
}): boolean {
  const { payload, seenOpenIds, activeProjectId, isConfigured } = params;
  if (payload.openId && seenOpenIds.has(payload.openId)) {
    return true;
  }

  if (isConfigured && activeProjectId && payload.configured && !payload.explicitProjectRequested) {
    const activeMatch = findMatchingProject(payload.projects, activeProjectId);
    const incomingMatch = findMatchingProject(payload.projects, payload.selectedProjectId);
    if (payload.projects.length === 0 || activeMatch !== undefined) {
      const activeCanon = activeMatch
        ? activeMatch.id || activeMatch.keyPrefix || activeMatch.slug
        : activeProjectId;
      const incomingCanon = incomingMatch
        ? incomingMatch.id || incomingMatch.keyPrefix || incomingMatch.slug
        : payload.selectedProjectId ?? '';
      if (incomingCanon && incomingCanon !== activeCanon) {
        return true;
      }
    }
  }

  return false;
}

export interface ToolCallResultLike {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export function extractStructuredPayload<T = Record<string, unknown>>(
  result: ToolCallResultLike | null | undefined,
): T | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent as T;
  }
  const textBlock = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (textBlock?.text) {
    try {
      const parsed: unknown = JSON.parse(textBlock.text);
      if (parsed && typeof parsed === 'object') {
        return parsed as T;
      }
    } catch {
      // Ignore plain-text responses
    }
  }
  return null;
}

export function extractToolErrorMessage(result: ToolCallResultLike | null | undefined): string {
  if (!result) return 'Unknown error';
  const structured = extractStructuredPayload<{ message?: string; error?: string; code?: string }>(result);
  if (structured?.message) return structured.message;
  if (structured?.error) return structured.error;
  const text = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text;
  return text || 'Tool call failed';
}

export function extractTextContent(result: ToolCallResultLike | null | undefined): string {
  if (!result?.content) return '';
  return result.content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text ?? '')
    .join('\n')
    .trim();
}

export function extractLineOne(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  return firstLine.trim();
}

export function buildLineOneTitle(ticketKey: string, hydratedSpec?: string, taskKey?: string): string {
  if (hydratedSpec) {
    const firstLine = extractLineOne(hydratedSpec);
    if (firstLine) return firstLine;
  }
  return taskKey ? `VibeBoard Ref: ${ticketKey} / ${taskKey}` : `VibeBoard Ref: ${ticketKey}`;
}

export const BACKGROUND_POLL_INTERVAL_MS = 15_000;

export function extractConnectionError(
  result: ToolCallResultLike | null | undefined,
  fallbackCode = 'RPC_ERROR',
): ConnectionErrorInfo {
  const structured = extractStructuredPayload<{
    code?: string;
    message?: string;
    error?: string;
    status?: number;
  }>(result);
  const message =
    structured?.message || structured?.error || extractToolErrorMessage(result);
  let code = structured?.code || fallbackCode;
  const status = typeof structured?.status === 'number' ? structured.status : undefined;

  if (code === fallbackCode) {
    if (status === 401 || /\b401\b|unauthorized|invalid.*api\s*key/i.test(message)) {
      code = 'UNAUTHORIZED';
    } else if (/CONFIG_MISSING|configuration is incomplete/i.test(message)) {
      code = 'CONFIG_MISSING';
    } else if (/OFFLINE|unable to reach|timed out|fetch failed|econnrefused|enotfound/i.test(message)) {
      code = 'OFFLINE';
    }
  }

  return {
    code,
    message,
    ...(status !== undefined ? { status } : {}),
  };
}

export function classifyConnectionError(
  err: ConnectionErrorInfo,
): 'unauthorized' | 'offline' | 'unconfigured' | 'vault' | 'error' {
  if (err.code === 'UNAUTHORIZED' || err.status === 401) return 'unauthorized';
  if (err.code === 'VAULT_UNAVAILABLE') return 'vault';
  if (err.code === 'OFFLINE') return 'offline';
  if (err.code === 'CONFIG_MISSING') return 'unconfigured';
  return 'error';
}

export function formatConnectionErrorTitle(err: ConnectionErrorInfo): string {
  const kind = classifyConnectionError(err);
  if (kind === 'unauthorized') return '401 Unauthorized';
  if (kind === 'vault') return 'Vault Unavailable';
  if (kind === 'offline') return 'Offline';
  if (kind === 'unconfigured') return 'Unconfigured';
  return err.code;
}

export function isUpstreamBlockedError(result: ToolCallResultLike | null | undefined): boolean {
  if (!result?.isError) return false;
  const structured = extractStructuredPayload<{ code?: string }>(result);
  if (structured?.code === 'UPSTREAM_BLOCKED') return true;
  const text = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text ?? '';
  return text.includes('UPSTREAM_BLOCKED') || /blocked by unresolved upstream/i.test(text);
}

export interface ActiveTicketBlockers {
  isBlocked: boolean;
  isBlocker: boolean;
  blockerRefs: string[];
  ticketLevelBlockers: string[];
  externalBlockers: string[];
  blocks: string[];
  unresolvedTaskBlockers: Record<string, string[]>;
  canPullToChat: boolean;
}

export function resolveActiveTicketBlockers(
  ticket: TicketItem,
  allTickets?: readonly TicketItem[],
): ActiveTicketBlockers {
  if (ticket.status === 'done') {
    return {
      isBlocked: false,
      isBlocker: false,
      blockerRefs: [],
      ticketLevelBlockers: [],
      externalBlockers: [],
      blocks: [],
      unresolvedTaskBlockers: {},
      canPullToChat: true,
    };
  }

  const hasAllTickets = Boolean(allTickets && allTickets.length > 0);
  const ticketByKey = new Map<string, TicketItem>();
  const taskByKey = new Map<string, { ticket: TicketItem; task: TicketTaskItem }>();

  if (allTickets) {
    for (const candidate of allTickets) {
      ticketByKey.set(candidate.ticketKey, candidate);
      ticketByKey.set(candidate.id, candidate);
      for (const task of candidate.tasks) {
        taskByKey.set(task.taskKey, { ticket: candidate, task });
      }
    }
  }

  // Always index the target ticket last so intra-ticket references see current state.
  ticketByKey.set(ticket.ticketKey, ticket);
  ticketByKey.set(ticket.id, ticket);
  for (const task of ticket.tasks) {
    taskByKey.set(task.taskKey, { ticket, task });
  }

  const isRefResolved = (ref: string): boolean => {
    const upstreamTicket = ticketByKey.get(ref);
    if (upstreamTicket) {
      return upstreamTicket.status === 'done';
    }
    const upstreamTask = taskByKey.get(ref);
    if (upstreamTask) {
      return upstreamTask.task.isDone || upstreamTask.ticket.status === 'done';
    }
    if (!hasAllTickets) {
      return ticket.isBlocked === false;
    }
    return false;
  };

  const ticketLevelSet = new Set<string>();
  for (const ref of ticket.blockedBy) {
    if (!isRefResolved(ref)) {
      ticketLevelSet.add(ref);
    }
  }
  const ticketLevelBlockers = [...ticketLevelSet];
  const blockerRefSet = new Set<string>(ticketLevelBlockers);

  const unresolvedTaskBlockers: Record<string, string[]> = {};
  let incompleteTaskCount = 0;
  let hasUnblockedIncompleteTask = false;

  for (const task of ticket.tasks) {
    if (task.isDone) continue;
    incompleteTaskCount += 1;

    const effectiveSet = new Set<string>(ticketLevelBlockers);
    for (const ref of task.blockedBy) {
      if (!isRefResolved(ref)) {
        effectiveSet.add(ref);
        blockerRefSet.add(ref);
      }
    }

    if (effectiveSet.size > 0) {
      unresolvedTaskBlockers[task.taskKey] = [...effectiveSet];
    } else {
      hasUnblockedIncompleteTask = true;
    }
  }

  const hasUnresolvedInternal = blockerRefSet.size > 0;
  const fallbackBlocked = !hasAllTickets && ticket.isBlocked && !hasUnresolvedInternal;
  const isBlocked = hasUnresolvedInternal || fallbackBlocked;
  const canPullToChat =
    !fallbackBlocked &&
    ticketLevelBlockers.length === 0 &&
    (ticket.tasks.length === 0 || incompleteTaskCount === 0 || hasUnblockedIncompleteTask);
  const externalBlockers = [
    ...new Set((ticket.externalBlockers ?? []).map((entry) => entry.trim()).filter(Boolean)),
  ];

  const activeBlocks = hasAllTickets
    ? ticket.blocks.filter((key) => {
        const downstream = ticketByKey.get(key);
        return !downstream || downstream.status !== 'done';
      })
    : ticket.blocks;

  return {
    isBlocked,
    isBlocker: activeBlocks.length > 0,
    blockerRefs: [...blockerRefSet],
    ticketLevelBlockers,
    externalBlockers,
    blocks: activeBlocks,
    unresolvedTaskBlockers,
    canPullToChat,
  };
}

export interface SpecBlockerState {
  ticketKey?: string;
  taskKey?: string;
  isBlocked: boolean;
  canPullToChat: boolean;
  unresolvedBlockers: string[];
  ticketLevelBlockers: string[];
  unresolvedTaskBlockers: Record<string, string[]>;
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
}

function toTaskBlockerMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(value)) {
    const refs = toStringList(v);
    if (refs.length > 0) {
      out[k] = refs;
    }
  }
  return out;
}

export function extractSpecBlockerState(
  result: ToolCallResultLike | null | undefined,
): SpecBlockerState | null {
  if (!result || result.isError) return null;

  const structured = extractStructuredPayload<Record<string, unknown>>(result);
  const hasStructuredBlockerMeta = Boolean(
    structured &&
      (typeof structured.canPullToChat === 'boolean' ||
        typeof structured.isBlocked === 'boolean' ||
        Array.isArray(structured.unresolvedBlockers) ||
        Array.isArray(structured.ticketLevelBlockers) ||
        (structured.unresolvedTaskBlockers !== null &&
          typeof structured.unresolvedTaskBlockers === 'object' &&
          !Array.isArray(structured.unresolvedTaskBlockers))),
  );

  if (hasStructuredBlockerMeta && structured) {
    const ticketKey =
      typeof structured.ticketKey === 'string' && structured.ticketKey.trim()
        ? structured.ticketKey.trim()
        : undefined;
    const taskKey =
      typeof structured.taskKey === 'string' && structured.taskKey.trim()
        ? structured.taskKey.trim()
        : undefined;
    const ticketLevelBlockers = toStringList(structured.ticketLevelBlockers);
    const unresolvedTaskBlockers = toTaskBlockerMap(structured.unresolvedTaskBlockers);
    const unresolvedBlockers = Array.isArray(structured.unresolvedBlockers)
      ? toStringList(structured.unresolvedBlockers)
      : [...new Set([...ticketLevelBlockers, ...Object.values(unresolvedTaskBlockers).flat()])];
    const isBlocked =
      typeof structured.isBlocked === 'boolean'
        ? structured.isBlocked
        : unresolvedBlockers.length > 0;
    const canPullToChat =
      typeof structured.canPullToChat === 'boolean'
        ? structured.canPullToChat
        : taskKey
          ? !isBlocked
          : ticketLevelBlockers.length === 0 && !isBlocked;

    return {
      ...(ticketKey ? { ticketKey } : {}),
      ...(taskKey ? { taskKey } : {}),
      isBlocked,
      canPullToChat,
      unresolvedBlockers,
      ticketLevelBlockers,
      unresolvedTaskBlockers,
    };
  }

  const text = extractTextContent(result);
  if (text) {
    for (const line of text.split(/\r?\n/)) {
      const match = /^WARNING:\s*BLOCKED BY\s+(.+?)(?:\s+(?:—|--|-)\s+.*)?$/i.exec(line.trim());
      if (match?.[1]) {
        const refs = [
          ...new Set(
            match[1]
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean),
          ),
        ];
        if (refs.length > 0) {
          return {
            isBlocked: true,
            canPullToChat: false,
            unresolvedBlockers: refs,
            ticketLevelBlockers: [],
            unresolvedTaskBlockers: {},
          };
        }
      }
    }
  }

  return null;
}

export interface LiveSpecBlockerCheckResult {
  blocked: boolean;
  blockers: string[];
}

export function evaluateLiveSpecBlockerCheck(
  blockerState: SpecBlockerState | null | undefined,
  taskKey?: string,
): LiveSpecBlockerCheckResult {
  if (!blockerState) {
    return { blocked: false, blockers: [] };
  }

  if (taskKey) {
    const taskSpecific = blockerState.unresolvedTaskBlockers[taskKey] ?? [];
    const ticketLevel = blockerState.ticketLevelBlockers;
    const isTaskScopedSpec = blockerState.taskKey === taskKey;
    const blocked =
      !blockerState.canPullToChat ||
      taskSpecific.length > 0 ||
      ticketLevel.length > 0 ||
      (isTaskScopedSpec && blockerState.isBlocked);
    if (!blocked) {
      return { blocked: false, blockers: [] };
    }
    const blockers =
      taskSpecific.length > 0
        ? taskSpecific
        : blockerState.unresolvedBlockers.length > 0
          ? blockerState.unresolvedBlockers
          : ticketLevel;
    return { blocked: true, blockers };
  }

  const blocked = !blockerState.canPullToChat || blockerState.ticketLevelBlockers.length > 0;
  if (!blocked) {
    return { blocked: false, blockers: [] };
  }
  const blockers =
    blockerState.ticketLevelBlockers.length > 0
      ? blockerState.ticketLevelBlockers
      : blockerState.unresolvedBlockers.length > 0
        ? blockerState.unresolvedBlockers
        : [...new Set(Object.values(blockerState.unresolvedTaskBlockers).flat())];
  return { blocked: true, blockers };
}

export interface BlockerCascadeSummary {
  unblockedTickets: string[];
  unblockedTasks: string[];
  reblockedTickets: string[];
  reblockedTasks: string[];
}

export type ActionBannerKind = 'error' | 'warning' | 'success' | 'info';

export interface ActionBannerMessage {
  kind: ActionBannerKind;
  text: string;
}

export function extractBlockerCascadeSummary(
  result: ToolCallResultLike | null | undefined,
): BlockerCascadeSummary {
  if (!result || result.isError) {
    return {
      unblockedTickets: [],
      unblockedTasks: [],
      reblockedTickets: [],
      reblockedTasks: [],
    };
  }

  const structured = extractStructuredPayload<Record<string, unknown>>(result);
  return {
    unblockedTickets: toStringList(structured?.unblockedTickets),
    unblockedTasks: toStringList(structured?.unblockedTasks),
    reblockedTickets: toStringList(structured?.reblockedTickets),
    reblockedTasks: toStringList(structured?.reblockedTasks),
  };
}

export function formatBlockerCascadeBanner(
  cascade: BlockerCascadeSummary,
): ActionBannerMessage | null {
  const unblocked = [...new Set([...cascade.unblockedTickets, ...cascade.unblockedTasks])];
  const reblocked = [...new Set([...cascade.reblockedTickets, ...cascade.reblockedTasks])];
  if (unblocked.length === 0 && reblocked.length === 0) {
    return null;
  }

  const parts: string[] = [];
  if (unblocked.length > 0) {
    parts.push(`Unblocked ${unblocked.join(', ')}`);
  }
  if (reblocked.length > 0) {
    parts.push(`Re-blocked ${reblocked.join(', ')}`);
  }
  return {
    kind: unblocked.length > 0 ? 'success' : 'info',
    text: `${parts.join(' · ')}.`,
  };
}

export type SprintStatus = SprintSummary['status'];

export type CompletedSprintStatus = 'completed' | 'archived';

export interface SprintQueueItemInput {
  id: string;
  name: string;
  status: SprintStatus | string;
  orderIndex: number;
  createdAt?: string;
}

export interface RankedSprint<T extends SprintQueueItemInput = SprintSummary> {
  sprint: T;
  queueRank: number | null;
  displayLabel: string;
  isCompleted: boolean;
}

export interface PartitionedSprints<T extends SprintQueueItemInput = SprintSummary> {
  open: RankedSprint<T>[];
  completed: RankedSprint<T>[];
  all: RankedSprint<T>[];
  byId: Map<string, RankedSprint<T>>;
}

/**
 * Returns true when a sprint status represents a completed or archived sprint.
 * Mirrors `@vibeboard/shared` without introducing a workspace runtime dependency.
 */
export function isCompletedSprintStatus(
  status: SprintStatus | string,
): status is CompletedSprintStatus {
  return status === 'completed' || status === 'archived';
}

/**
 * Formats a display-only sprint label (`N. <name>` for ranked open sprints,
 * `✓ <name>` for completed/archived sprints) without mutating `sprint.name`.
 */
export function formatSprintDisplayLabel(
  sprint: Pick<SprintQueueItemInput, 'name' | 'status'>,
  queueRank?: number | null,
): string {
  if (isCompletedSprintStatus(sprint.status)) {
    return `✓ ${sprint.name}`;
  }
  if (typeof queueRank === 'number' && Number.isFinite(queueRank) && queueRank >= 1) {
    return `${Math.floor(queueRank)}. ${sprint.name}`;
  }
  return sprint.name;
}

/**
 * Partitions sprints into open (`active`/`planned`, sorted oldest-open-first with
 * 1-based `queueRank`) and completed (`completed`/`archived`, sorted newest-first),
 * returning ranked entries and an `id` lookup map without mutating inputs.
 */
export function partitionAndRankSprints<T extends SprintQueueItemInput>(
  sprints: readonly T[],
): PartitionedSprints<T> {
  const openRaw: T[] = [];
  const completedRaw: T[] = [];

  for (const sprint of sprints) {
    if (isCompletedSprintStatus(sprint.status)) {
      completedRaw.push(sprint);
    } else {
      openRaw.push(sprint);
    }
  }

  openRaw.sort((a, b) => {
    const orderDiff = (a.orderIndex ?? 0) - (b.orderIndex ?? 0);
    if (orderDiff !== 0) {
      return orderDiff;
    }
    return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
  });

  completedRaw.sort((a, b) => {
    const orderDiff = (b.orderIndex ?? 0) - (a.orderIndex ?? 0);
    if (orderDiff !== 0) {
      return orderDiff;
    }
    return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
  });

  const open: RankedSprint<T>[] = openRaw.map((sprint, index) => {
    const queueRank = index + 1;
    return {
      sprint,
      queueRank,
      displayLabel: formatSprintDisplayLabel(sprint, queueRank),
      isCompleted: false,
    };
  });

  const completed: RankedSprint<T>[] = completedRaw.map((sprint) => ({
    sprint,
    queueRank: null,
    displayLabel: formatSprintDisplayLabel(sprint, null),
    isCompleted: true,
  }));

  const all: RankedSprint<T>[] = [...open, ...completed];
  const byId = new Map<string, RankedSprint<T>>(
    all.map((entry) => [entry.sprint.id, entry]),
  );

  return { open, completed, all, byId };
}

/**
 * Formats a sprint `<option>` label (`1. <name> (active)` for ranked open sprints,
 * `✓ <name> (completed)` for completed/archived sprints) without mutating `sprint.name`.
 */
export function formatSprintOptionLabel(entry: {
  sprint: Pick<SprintQueueItemInput, 'name' | 'status'>;
  queueRank?: number | null;
}): string;
export function formatSprintOptionLabel(
  sprint: Pick<SprintQueueItemInput, 'name' | 'status'>,
  queueRank?: number | null,
): string;
export function formatSprintOptionLabel(
  sprintOrEntry:
    | { sprint: Pick<SprintQueueItemInput, 'name' | 'status'>; queueRank?: number | null }
    | Pick<SprintQueueItemInput, 'name' | 'status'>,
  queueRank?: number | null,
): string {
  const sprint = 'sprint' in sprintOrEntry ? sprintOrEntry.sprint : sprintOrEntry;
  const resolvedRank = 'sprint' in sprintOrEntry ? sprintOrEntry.queueRank : queueRank;
  return `${formatSprintDisplayLabel(sprint, resolvedRank)} (${sprint.status})`;
}

/**
 * Picks the default sprint selection: the #1 oldest open sprint (`active`/`planned`),
 * or `'all'` when no open sprints exist.
 */
export function pickDefaultSprintId(sprints: readonly SprintQueueItemInput[]): string {
  const { open } = partitionAndRankSprints(sprints);
  return open[0]?.sprint.id ?? 'all';
}

/**
 * Resolves the active sprint selection against the current sprint list and completed
 * visibility flag, preserving `'all'`, `'backlog'`, open sprints, and revealed completed
 * sprints while auto-advancing away from hidden completed or missing sprints to the
 * oldest open #1 sprint (or `'all'` when 0 open sprints remain).
 */
export function resolveVisibleSprintSelection(
  prevId: string | null | undefined,
  sprints: readonly SprintQueueItemInput[],
  showCompleted: boolean,
): string {
  if (prevId === 'all' || prevId === 'backlog') {
    return prevId;
  }

  const { open, byId } = partitionAndRankSprints(sprints);
  if (prevId) {
    const existing = byId.get(prevId);
    if (existing && (!existing.isCompleted || showCompleted)) {
      return prevId;
    }
  }

  return open[0]?.sprint.id ?? 'all';
}

/**
 * Filters board tickets for the active sprint dropdown selection.
 * When `selectedSprintId === 'all'`, scopes to open sprints + unassigned backlog while
 * `showCompleted` is `false` ("All Open Sprints") and all tickets while `true` ("All Sprints").
 */
export function filterTicketsForSprintSelection<T extends Pick<TicketItem, 'sprintId'>>(
  tickets: readonly T[],
  sprints: readonly Pick<SprintQueueItemInput, 'id' | 'status'>[],
  selectedSprintId: string,
  showCompleted: boolean,
): T[] {
  if (selectedSprintId === 'backlog') {
    return tickets.filter((t) => !t.sprintId);
  }
  if (selectedSprintId === 'all') {
    if (showCompleted) {
      return [...tickets];
    }
    const completedSprintIds = new Set<string>();
    for (const sprint of sprints) {
      if (isCompletedSprintStatus(sprint.status)) {
        completedSprintIds.add(sprint.id);
      }
    }
    return tickets.filter((t) => !t.sprintId || !completedSprintIds.has(t.sprintId));
  }
  return tickets.filter((t) => t.sprintId === selectedSprintId);
}

/**
 * Extracts the trailing numeric suffix of a ticket key (`AS-12` -> `12`) so ticket
 * keys can be compared naturally instead of lexicographically (`AS-9` before `AS-10`).
 */
export function parseTicketKeyNumber(ticketKey: string): number | null {
  const match = /^.*-(\d+)$/.exec(ticketKey);
  if (!match) {
    return null;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Natural ticket comparator: numeric key suffix first (numeric keys before non-numeric),
 * then case-insensitive key, then board position, then creation time.
 */
export function compareTicketsNaturally(
  a: Pick<TicketItem, 'ticketKey' | 'position'> & { createdAt?: string },
  b: Pick<TicketItem, 'ticketKey' | 'position'> & { createdAt?: string },
): number {
  const numA = parseTicketKeyNumber(a.ticketKey);
  const numB = parseTicketKeyNumber(b.ticketKey);
  if (numA !== null && numB !== null) {
    if (numA !== numB) {
      return numA - numB;
    }
  } else if (numA !== null) {
    return -1;
  } else if (numB !== null) {
    return 1;
  }

  const keyDiff = a.ticketKey.localeCompare(b.ticketKey, undefined, { sensitivity: 'base' });
  if (keyDiff !== 0) {
    return keyDiff;
  }

  const positionDiff = (a.position ?? 0) - (b.position ?? 0);
  if (positionDiff !== 0) {
    return positionDiff;
  }

  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
}

/**
 * Sorts board tickets by sprint queue rank (open sprints first by rank, then completed
 * sprints newest-first, then unassigned/unknown sprints) and natural ticket key order.
 */
export function sortTicketsForBoardView<
  T extends Pick<TicketItem, 'ticketKey' | 'sprintId' | 'position'> & { createdAt?: string },
>(tickets: readonly T[], sprints: readonly SprintQueueItemInput[]): T[] {
  const partitioned = partitionAndRankSprints(sprints);
  const rankBySprintId = new Map<string, number>();
  partitioned.all.forEach((entry, index) => {
    rankBySprintId.set(entry.sprint.id, index);
  });
  const fallbackRank = partitioned.all.length;

  return [...tickets].sort((a, b) => {
    const rankA = a.sprintId ? (rankBySprintId.get(a.sprintId) ?? fallbackRank) : fallbackRank;
    const rankB = b.sprintId ? (rankBySprintId.get(b.sprintId) ?? fallbackRank) : fallbackRank;
    return rankA - rankB || compareTicketsNaturally(a, b);
  });
}

export interface SprintTicketGroup<T> {
  key: string;
  sprintId: string | null;
  label: string;
  status: string | null;
  isCompleted: boolean;
  tickets: T[];
}

/**
 * Groups board tickets into sprint sections in sprint queue order, with naturally sorted
 * tickets inside each section and a trailing `Unassigned / Backlog` section.
 */
export function groupTicketsBySprint<
  T extends Pick<TicketItem, 'ticketKey' | 'sprintId' | 'position'> & { createdAt?: string },
>(tickets: readonly T[], sprints: readonly SprintQueueItemInput[]): SprintTicketGroup<T>[] {
  const partitioned = partitionAndRankSprints(sprints);
  const sorted = sortTicketsForBoardView(tickets, sprints);

  const groups: SprintTicketGroup<T>[] = [];
  for (const ticket of sorted) {
    const entry = ticket.sprintId ? partitioned.byId.get(ticket.sprintId) : undefined;
    const key = entry ? entry.sprint.id : 'backlog';
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.tickets.push(ticket);
      continue;
    }
    groups.push(
      entry
        ? {
            key,
            sprintId: entry.sprint.id,
            label: entry.displayLabel,
            status: entry.sprint.status,
            isCompleted: entry.isCompleted,
            tickets: [ticket],
          }
        : {
            key: 'backlog',
            sprintId: null,
            label: 'Unassigned / Backlog',
            status: null,
            isCompleted: false,
            tickets: [ticket],
          },
    );
  }

  return groups.filter((group) => group.tickets.length > 0);
}

export interface ActiveRunProgress {
  completed: number;
  total: number;
  unit: 'tasks' | 'tickets';
  percent: number;
  label: string;
}

export function computeActiveRunProgress(
  run: ActiveRunSummary,
  tickets: readonly TicketItem[],
): ActiveRunProgress {
  if (run.scope === 'ticket') {
    const rawKey = (run.ticketKey ?? run.currentTicketKey ?? '').trim().toLowerCase();
    const matched = rawKey
      ? tickets.find(
          (t) => t.ticketKey.toLowerCase() === rawKey || t.id.toLowerCase() === rawKey,
        )
      : undefined;

    if (!matched) {
      return {
        completed: 0,
        total: 0,
        unit: 'tasks',
        percent: run.status === 'completed' ? 100 : 0,
        label: run.status === 'completed' ? 'Completed' : '0/0 tasks',
      };
    }

    if (matched.tasks.length === 0) {
      const completed = matched.status === 'done' ? 1 : 0;
      return {
        completed,
        total: 1,
        unit: 'tickets',
        percent: completed * 100,
        label: completed === 1 ? '1/1 ticket' : '0/1 ticket',
      };
    }

    const total = matched.tasks.length;
    const completed = matched.tasks.filter((t) => t.isDone).length;
    return {
      completed,
      total,
      unit: 'tasks',
      percent: Math.round((completed / total) * 100),
      label: `${completed}/${total} tasks`,
    };
  }

  const sprintTickets = tickets.filter((t) => t.sprintId === run.sprintId);
  const total = sprintTickets.length;
  const completed = sprintTickets.filter((t) => t.status === 'done').length;
  return {
    completed,
    total,
    unit: 'tickets',
    percent: total > 0 ? Math.round((completed / total) * 100) : run.status === 'completed' ? 100 : 0,
    label: `${completed}/${total} tickets`,
  };
}

export function formatRunScopeLabel(
  run: ActiveRunSummary,
  sprints?: readonly SprintSummary[],
): string {
  if (run.scope === 'ticket') {
    return `Ticket ${run.ticketKey ?? run.currentTicketKey ?? 'Unknown'}`;
  }
  const sprint = sprints?.find((s) => s.id === run.sprintId);
  return `Sprint: ${sprint?.name ?? run.sprintId ?? 'Unknown'}`;
}

export function formatRunStatusLabel(run: ActiveRunSummary): string {
  if (run.status === 'running' && Boolean(run.stopRequestedAt)) {
    return 'Stopping…';
  }
  switch (run.status) {
    case 'running':
      return 'Running';
    case 'paused':
      return 'Paused';
    case 'stopped':
      return 'Stopped';
    case 'completed':
      return 'Completed';
  }
}

export function formatRunRolloverLabel(run: ActiveRunSummary): string {
  const count =
    typeof run.rolloverCount === 'number' && Number.isFinite(run.rolloverCount) && run.rolloverCount >= 0
      ? Math.floor(run.rolloverCount)
      : 0;
  const max =
    typeof run.maxRollovers === 'number' && Number.isFinite(run.maxRollovers) && run.maxRollovers >= 0
      ? Math.floor(run.maxRollovers)
      : 10;
  return `${count}/${max}`;
}

export function formatPausedItemKindLabel(kind: RunPausedItemKind | string): string {
  switch (kind) {
    case 'blocker':
      return 'Blocker';
    case 'decision_needed':
      return 'Decision needed';
    case 'verify_failed':
      return 'Verify failed';
    case 'dirty_tree':
      return 'Dirty tree';
    case 'rollover_limit':
      return 'Rollover limit';
    case 'chat_ended':
      return 'Chat ended';
    case 'executor_error':
      return 'Executor error';
    default:
      return 'Paused';
  }
}

export function getActiveRunControlAvailability(run: ActiveRunSummary): {
  canStop: boolean;
  canResume: boolean;
  canDismiss: boolean;
  stopLabel: string;
  forceStopOnClick: boolean;
} {
  const forceStopOnClick = run.status === 'running' && Boolean(run.stopRequestedAt);
  return {
    canStop: run.status === 'running' || run.status === 'paused',
    canResume: run.status === 'paused' || run.status === 'stopped',
    canDismiss: run.status !== 'running',
    stopLabel: forceStopOnClick ? 'Stop Run (Force)' : 'Stop Run',
    forceStopOnClick,
  };
}

export type WorkspaceBindingStateKind =
  | 'linked_match'
  | 'linked_other'
  | 'linked_unknown'
  | 'repo_bound'
  | 'host_session'
  | 'unlinked';

export interface WorkspaceBindingStatus {
  kind: WorkspaceBindingStateKind;
  linkedProjectId: string | null;
  currentProjectId: string | null;
  repoPath: string | null;
  currentRepoPath?: string | null;
  canLinkCurrent: boolean;
  showLinkButton: boolean;
  linkButtonLabel: string;
  badgeLabel: string;
  detailTitle: string;
}

/**
 * Browser-safe repo path normalizer used for UI comparisons only.
 * Trims, unifies separators to `/`, strips trailing `/`, and lowercases
 * Windows drive-letter paths (case-insensitive filesystem).
 */
export function normalizeRepoPathForUi(raw: string): string {
  let value = raw.trim().replace(/\\/g, '/');
  value = value.replace(/\/+$/, '');
  if (/^[a-z]:\//i.test(value)) {
    value = value.toLowerCase();
  }
  return value;
}

export function formatCompactPathLabel(repoPath: string | null | undefined): string | null {
  const trimmed = repoPath?.trim();
  if (!trimmed) return null;
  const withoutTrailing = trimmed.replace(/[\\/]+$/, '');
  if (!withoutTrailing) return null;
  const segments = withoutTrailing.split(/[\\/]+/).filter(Boolean);
  const last = segments[segments.length - 1];
  return last ? last : null;
}

export function computeWorkspaceBindingStatus(
  project: ProjectSummary | null | undefined,
  conversationService: ConversationServiceStatus | null | undefined,
  options?: { hostMessageAvailable?: boolean },
): WorkspaceBindingStatus {
  const linkedProjectId = project?.antigravityProjectId?.trim() || null;
  const currentProjectId = conversationService?.projectId?.trim() || null;
  const repoPath = project?.repoPath?.trim() || null;
  const currentRepoPath = conversationService?.currentRepoPath?.trim() || null;
  const canLinkCurrent = Boolean(project && currentProjectId);
  const repoSuffix = repoPath ? ` · Repo: ${repoPath}` : '';

  // Repo-path based comparison: the authoritative signal when both sides are known.
  if (repoPath && currentRepoPath) {
    if (normalizeRepoPathForUi(repoPath) !== normalizeRepoPathForUi(currentRepoPath)) {
      return {
        kind: 'linked_other',
        linkedProjectId,
        currentProjectId,
        repoPath,
        currentRepoPath,
        canLinkCurrent,
        showLinkButton: Boolean(currentProjectId),
        linkButtonLabel: 'Link to Current Workspace',
        badgeLabel: 'Wrong Workspace',
        detailTitle: `Board expects repo ${repoPath}, but open workspace is ${currentRepoPath}.`,
      };
    }
    if (!linkedProjectId && !currentProjectId) {
      return {
        kind: 'linked_match',
        linkedProjectId: null,
        currentProjectId: null,
        repoPath,
        currentRepoPath,
        canLinkCurrent: false,
        showLinkButton: false,
        linkButtonLabel: 'Link to Current Workspace',
        badgeLabel: 'Workspace Matched',
        detailTitle: `Open workspace matches bound repo (${repoPath}).`,
      };
    }
  }

  if (options?.hostMessageAvailable === true && !linkedProjectId && !currentProjectId) {
    if (repoPath) {
      return {
        kind: 'repo_bound',
        linkedProjectId: null,
        currentProjectId: null,
        repoPath,
        currentRepoPath,
        canLinkCurrent: false,
        showLinkButton: false,
        linkButtonLabel: 'Link to Current Workspace',
        badgeLabel: 'Repo Bound',
        detailTitle:
          `Board targets ${repoPath}. Open workspace folder could not be detected automatically; ` +
          'autonomous runs enforce this repo on Turn 1.',
      };
    }
    return {
      kind: 'unlinked',
      linkedProjectId: null,
      currentProjectId: null,
      repoPath: null,
      currentRepoPath,
      canLinkCurrent: false,
      showLinkButton: false,
      linkButtonLabel: 'Link to Current Workspace',
      badgeLabel: 'No Repo Bound',
      detailTitle:
        'No repository path is bound to this board yet. Click Set Repo to prevent cross-folder runs.',
    };
  }

  let kind: WorkspaceBindingStateKind;
  if (!linkedProjectId) {
    kind = 'unlinked';
  } else if (!currentProjectId) {
    kind = 'linked_unknown';
  } else if (linkedProjectId === currentProjectId) {
    kind = 'linked_match';
  } else {
    kind = 'linked_other';
  }

  const showLinkButton = kind === 'unlinked' || kind === 'linked_other';
  const badgeLabel =
    kind === 'linked_match' || kind === 'linked_unknown'
      ? 'Workspace Linked'
      : kind === 'linked_other'
        ? 'Other Workspace'
        : 'Unlinked';

  let detailTitle: string;
  switch (kind) {
    case 'linked_match':
      detailTitle = `Linked to current Antigravity workspace (${linkedProjectId})${repoSuffix}`;
      break;
    case 'linked_unknown':
      detailTitle = `Linked to Antigravity workspace (${linkedProjectId}). Current workspace ID is unavailable in this session.${repoSuffix}`;
      break;
    case 'linked_other':
      detailTitle = `Linked to workspace ${linkedProjectId}, but current Antigravity workspace is ${currentProjectId}.${repoSuffix}`;
      break;
    case 'unlinked':
      detailTitle = currentProjectId
        ? `Not linked to an Antigravity workspace yet. Current workspace: ${currentProjectId}.${repoSuffix}`
        : `Not linked to an Antigravity workspace yet. Current workspace ID is unavailable in this session.${repoSuffix}`;
      break;
  }

  return {
    kind,
    linkedProjectId,
    currentProjectId,
    repoPath,
    currentRepoPath,
    canLinkCurrent,
    showLinkButton,
    linkButtonLabel: 'Link to Current Workspace',
    badgeLabel,
    detailTitle,
  };
}

export type WorkspaceMismatchReason =
  | 'unlinked'
  | 'project_id_mismatch'
  | 'repo_path_mismatch';

export interface WorkspaceMismatchErrorInfo {
  code: 'WORKSPACE_MISMATCH';
  reason: WorkspaceMismatchReason;
  requiresConfirmation: true;
  projectId: string;
  linkedAntigravityProjectId: string | null;
  currentAntigravityProjectId: string | null;
  repoPath?: string | null;
  expectedRepoPath?: string;
  currentRepoPath?: string;
  message: string;
}

const VALID_WORKSPACE_MISMATCH_REASONS = new Set<WorkspaceMismatchReason>([
  'unlinked',
  'project_id_mismatch',
  'repo_path_mismatch',
]);

export function extractWorkspaceMismatchError(
  res: ToolCallResultLike,
): WorkspaceMismatchErrorInfo | null {
  if (!res.isError) return null;
  const payload = extractStructuredPayload<Record<string, unknown>>(res);
  if (!payload || payload.code !== 'WORKSPACE_MISMATCH') return null;

  const rawReason = typeof payload.reason === 'string' ? payload.reason : '';
  const reason: WorkspaceMismatchReason = VALID_WORKSPACE_MISMATCH_REASONS.has(
    rawReason as WorkspaceMismatchReason,
  )
    ? (rawReason as WorkspaceMismatchReason)
    : 'unlinked';

  const projectId = typeof payload.projectId === 'string' ? payload.projectId : '';
  const linkedAntigravityProjectId =
    typeof payload.linkedAntigravityProjectId === 'string' &&
    payload.linkedAntigravityProjectId.trim().length > 0
      ? payload.linkedAntigravityProjectId.trim()
      : null;
  const currentAntigravityProjectId =
    typeof payload.currentAntigravityProjectId === 'string' &&
    payload.currentAntigravityProjectId.trim().length > 0
      ? payload.currentAntigravityProjectId.trim()
      : null;

  const info: WorkspaceMismatchErrorInfo = {
    code: 'WORKSPACE_MISMATCH',
    reason,
    requiresConfirmation: true,
    projectId,
    linkedAntigravityProjectId,
    currentAntigravityProjectId,
    message:
      typeof payload.message === 'string' && payload.message.trim().length > 0
        ? payload.message
        : extractToolErrorMessage(res),
  };

  if ('repoPath' in payload) {
    info.repoPath =
      typeof payload.repoPath === 'string' && payload.repoPath.trim().length > 0
        ? payload.repoPath.trim()
        : null;
  }
  if (typeof payload.expectedRepoPath === 'string' && payload.expectedRepoPath.trim().length > 0) {
    info.expectedRepoPath = payload.expectedRepoPath.trim();
  }
  if (typeof payload.currentRepoPath === 'string' && payload.currentRepoPath.trim().length > 0) {
    info.currentRepoPath = payload.currentRepoPath.trim();
  }

  return info;
}

export function formatWorkspaceMismatchSummary(info: WorkspaceMismatchErrorInfo): {
  title: string;
  summary: string;
  primaryProceedLabel: string;
  canLinkAndContinue: boolean;
} {
  switch (info.reason) {
    case 'unlinked':
      return {
        title: 'Workspace Not Linked',
        summary:
          'This board is not linked to an Antigravity workspace yet. Link it to the current workspace now, or proceed once anyway.',
        primaryProceedLabel: 'Proceed Anyway',
        canLinkAndContinue: Boolean(info.currentAntigravityProjectId),
      };
    case 'project_id_mismatch':
      return {
        title: 'Workspace Mismatch',
        summary:
          'This board is linked to a different Antigravity workspace than the one currently open. Link it to the current workspace or proceed once anyway.',
        primaryProceedLabel: 'Proceed Anyway',
        canLinkAndContinue: Boolean(info.currentAntigravityProjectId),
      };
    case 'repo_path_mismatch':
      return {
        title: 'Repository Path Mismatch',
        summary:
          'This board expects a different local repository path than the current workspace. Verify your repository before proceeding.',
        primaryProceedLabel: 'Proceed Anyway',
        canLinkAndContinue: false,
      };
  }
}

export function isRunActive(activeRun: ActiveRunSummary | null | undefined): boolean {
  return Boolean(activeRun && activeRun.status === 'running');
}

export interface LsUnavailableErrorInfo {
  code: 'LS_UNAVAILABLE';
  message: string;
  missing: string[];
}

export function extractLsUnavailableError(
  res: ToolCallResultLike,
): LsUnavailableErrorInfo | null {
  if (!res.isError) return null;
  const payload = extractStructuredPayload<Record<string, unknown>>(res);
  if (!payload || payload.code !== 'LS_UNAVAILABLE') return null;

  const missing = Array.isArray(payload.missing)
    ? payload.missing
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  const message =
    typeof payload.message === 'string' && payload.message.trim().length > 0
      ? payload.message.trim()
      : extractToolErrorMessage(res);

  return {
    code: 'LS_UNAVAILABLE',
    message,
    missing,
  };
}

export function extractHostSpawnConversationId(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;
  const metaContainers = [record._meta, record.meta];
  for (const container of metaContainers) {
    if (!container || typeof container !== 'object') continue;
    const messageMeta = (container as Record<string, unknown>)['com.google.antigravity/message'];
    if (!messageMeta || typeof messageMeta !== 'object') continue;
    const conversationId = (messageMeta as Record<string, unknown>).conversationId;
    if (typeof conversationId === 'string') {
      const trimmed = conversationId.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

export function formatLsUnavailableMessage(
  conversationService: ConversationServiceStatus | null | undefined,
  options?: { hostMessageAvailable?: boolean },
): string | null {
  if (
    options?.hostMessageAvailable === true ||
    conversationService == null ||
    conversationService.available === true
  ) {
    return null;
  }

  const missing = (conversationService.missing ?? [])
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (missing.length > 0) {
    return `Antigravity Language Server is unavailable (missing ${missing.join(', ')}). Run Ticket, Run Sprint, and Resume Run are disabled until the Language Server environment is active; Pull into Current Chat and Attach to Chat still work.`;
  }

  const reason = conversationService.reason?.trim();
  if (reason) {
    return `Antigravity Language Server is unavailable (${reason}). Run Ticket, Run Sprint, and Resume Run are disabled until the Language Server environment is active; Pull into Current Chat and Attach to Chat still work.`;
  }

  return 'Antigravity Language Server is unavailable. Run Ticket, Run Sprint, and Resume Run are disabled until the Language Server environment is active; Pull into Current Chat and Attach to Chat still work.';
}

export interface SprintRunQueueSummary {
  runnableTicketKeys: string[];
  runnableCount: number;
  blockedEligibleCount: number;
}

function hasIntraTicketIncompleteTaskCycle(
  ticket: TicketItem,
  unresolvedTaskBlockers: Record<string, string[]>,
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
    const refs = unresolvedTaskBlockers[taskKey] ?? [];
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
    if (current === undefined) break;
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

export function computeSprintRunQueueSummary(
  tickets: readonly TicketItem[],
  sprintId: string,
): SprintRunQueueSummary {
  const ticketByKey = new Map<string, TicketItem>();
  const taskToTicketKey = new Map<string, string>();

  for (const ticket of tickets) {
    ticketByKey.set(ticket.ticketKey, ticket);
    for (const task of ticket.tasks ?? []) {
      taskToTicketKey.set(task.taskKey, ticket.ticketKey);
    }
  }

  const activeCandidates: TicketItem[] = [];
  const activeCandidateByKey = new Map<string, TicketItem>();
  for (const ticket of tickets) {
    if (ticket.sprintId !== sprintId) continue;
    if (ticket.status !== 'ready' && ticket.status !== 'in_progress') continue;
    activeCandidates.push(ticket);
    activeCandidateByKey.set(ticket.ticketKey, ticket);
  }

  const dependentsByKey = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  const unresolvableKeys = new Set<string>();

  for (const ticket of activeCandidates) {
    const details = resolveActiveTicketBlockers(ticket, tickets);
    const upstreamKeys = new Set<string>();
    let unresolvable = false;

    for (const ref of details.ticketLevelBlockers) {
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

    if (
      !unresolvable &&
      hasIntraTicketIncompleteTaskCycle(ticket, details.unresolvedTaskBlockers, taskToTicketKey)
    ) {
      unresolvable = true;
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

  const runnableTicketKeys: string[] = [];
  const readyQueue: string[] = [];
  for (const ticket of activeCandidates) {
    if (unresolvableKeys.has(ticket.ticketKey)) continue;
    if ((inDegree.get(ticket.ticketKey) ?? 0) === 0) {
      readyQueue.push(ticket.ticketKey);
    }
  }

  while (readyQueue.length > 0) {
    const current = readyQueue.shift();
    if (current === undefined) break;
    runnableTicketKeys.push(current);

    for (const dependentKey of dependentsByKey.get(current) ?? []) {
      const nextDegree = (inDegree.get(dependentKey) ?? 0) - 1;
      inDegree.set(dependentKey, nextDegree);
      if (nextDegree === 0 && !unresolvableKeys.has(dependentKey)) {
        readyQueue.push(dependentKey);
      }
    }
  }

  const runnableCount = runnableTicketKeys.length;
  return {
    runnableTicketKeys,
    runnableCount,
    blockedEligibleCount: activeCandidates.length - runnableCount,
  };
}

export function resolveOpenSprintForRun(
  sprints: readonly SprintSummary[],
  selectedSprintId: string,
): SprintSummary | undefined {
  if (selectedSprintId === 'backlog') {
    return undefined;
  }
  if (selectedSprintId !== 'all') {
    const sprint = sprints.find((s) => s.id === selectedSprintId);
    if (!sprint || isCompletedSprintStatus(sprint.status)) {
      return undefined;
    }
    return sprint;
  }
  const { open } = partitionAndRankSprints(sprints);
  return open.length === 1 ? open[0]?.sprint : undefined;
}

export interface RunControlState {
  disabled: boolean;
  locked: boolean;
  reason: string | null;
  tooltip: string;
  ariaLabel: string;
}

function isRunLaunchInFlight(busyKey: string | null | undefined): boolean {
  return (
    busyKey === 'run-start' ||
    busyKey === 'run-sprint' ||
    Boolean(busyKey?.startsWith('run-ticket-'))
  );
}

function formatActiveRunTarget(activeRun: ActiveRunSummary): string {
  if (activeRun.scope === 'ticket') {
    return activeRun.ticketKey ?? activeRun.currentTicketKey ?? 'ticket';
  }
  return activeRun.currentTicketKey
    ? `sprint run (${activeRun.currentTicketKey})`
    : 'sprint run';
}

function formatMissingLsVars(
  conversationService: ConversationServiceStatus,
): string {
  const missing = (conversationService.missing ?? [])
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return missing.length > 0 ? ` (missing ${missing.join(', ')})` : '';
}

export function getTicketRunControlState(params: {
  ticket: TicketItem;
  allTickets?: readonly TicketItem[];
  activeRun?: ActiveRunSummary | null;
  conversationService?: ConversationServiceStatus | null;
  hostMessageAvailable?: boolean;
  busyKey?: string | null;
}): RunControlState {
  const { ticket, allTickets, activeRun, conversationService, hostMessageAvailable, busyKey } =
    params;

  if (conversationService != null && !conversationService.available && !hostMessageAvailable) {
    const reason = `Antigravity Language Server unavailable${formatMissingLsVars(conversationService)} — cannot spawn a fresh chat.`;
    return {
      disabled: true,
      locked: true,
      reason,
      tooltip: reason,
      ariaLabel: `Run Ticket ${ticket.ticketKey} (disabled: ${reason})`,
    };
  }

  if (isRunActive(activeRun)) {
    const target = formatActiveRunTarget(activeRun!);
    const reason = `Another autonomous run is already active (${target}). Stop it before starting ${ticket.ticketKey}.`;
    return {
      disabled: true,
      locked: false,
      reason,
      tooltip: reason,
      ariaLabel: `Run Ticket ${ticket.ticketKey} (disabled: ${reason})`,
    };
  }

  if (isRunLaunchInFlight(busyKey)) {
    const reason = 'Starting autonomous run…';
    return {
      disabled: true,
      locked: false,
      reason,
      tooltip: reason,
      ariaLabel: `Run Ticket ${ticket.ticketKey} (disabled: ${reason})`,
    };
  }

  if (ticket.status !== 'ready' && ticket.status !== 'in_progress') {
    const reason =
      ticket.status === 'done'
        ? `${ticket.ticketKey} is already Done.`
        : `Move ${ticket.ticketKey} to Ready or In Progress to run autonomously (currently ${STATUS_LABELS[ticket.status] ?? ticket.status}).`;
    return {
      disabled: true,
      locked: false,
      reason,
      tooltip: reason,
      ariaLabel: `Run Ticket ${ticket.ticketKey} (disabled: ${reason})`,
    };
  }

  const blockers = resolveActiveTicketBlockers(ticket, allTickets);
  if (!blockers.canPullToChat) {
    const blockerList = blockers.blockerRefs.join(', ') || 'upstream dependency';
    const reason = `Blocked by ${blockerList} — resolve upstream blockers first`;
    return {
      disabled: true,
      locked: true,
      reason,
      tooltip: reason,
      ariaLabel: `Run Ticket ${ticket.ticketKey} (disabled: ${reason})`,
    };
  }

  return {
    disabled: false,
    locked: false,
    reason: null,
    tooltip: `Start autonomous fresh-chat run for ${ticket.ticketKey}`,
    ariaLabel: `Run Ticket ${ticket.ticketKey}`,
  };
}

export function getSprintRunControlState(params: {
  sprint: SprintSummary;
  runnableCount: number;
  blockedEligibleCount?: number;
  activeRun?: ActiveRunSummary | null;
  conversationService?: ConversationServiceStatus | null;
  hostMessageAvailable?: boolean;
  busyKey?: string | null;
}): RunControlState {
  const {
    sprint,
    runnableCount,
    blockedEligibleCount = 0,
    activeRun,
    conversationService,
    hostMessageAvailable,
    busyKey,
  } = params;

  if (conversationService != null && !conversationService.available && !hostMessageAvailable) {
    const reason = `Antigravity Language Server unavailable${formatMissingLsVars(conversationService)} — cannot run "${sprint.name}".`;
    return {
      disabled: true,
      locked: true,
      reason,
      tooltip: reason,
      ariaLabel: `Run Sprint ${sprint.name} (${runnableCount} ready, disabled: ${reason})`,
    };
  }

  if (isRunActive(activeRun)) {
    const target = formatActiveRunTarget(activeRun!);
    const reason = `Another autonomous run is already active (${target}). Stop it before running "${sprint.name}".`;
    return {
      disabled: true,
      locked: false,
      reason,
      tooltip: reason,
      ariaLabel: `Run Sprint ${sprint.name} (${runnableCount} ready, disabled: ${reason})`,
    };
  }

  if (isRunLaunchInFlight(busyKey)) {
    const reason = 'Starting autonomous run…';
    return {
      disabled: true,
      locked: false,
      reason,
      tooltip: reason,
      ariaLabel: `Run Sprint ${sprint.name} (${runnableCount} ready, disabled: ${reason})`,
    };
  }

  if (runnableCount === 0) {
    const reason =
      blockedEligibleCount > 0
        ? `No runnable tickets in "${sprint.name}" (${blockedEligibleCount} ready/in-progress blocked by unresolved dependencies).`
        : `No runnable Ready or In Progress tickets in "${sprint.name}". Move tickets to Ready or In Progress first.`;
    return {
      disabled: true,
      locked: false,
      reason,
      tooltip: reason,
      ariaLabel: `Run Sprint ${sprint.name} (0 ready, disabled: ${reason})`,
    };
  }

  return {
    disabled: false,
    locked: false,
    reason: null,
    tooltip: `Start autonomous sprint run for "${sprint.name}" (${runnableCount} runnable ${runnableCount === 1 ? 'ticket' : 'tickets'})`,
    ariaLabel: `Run Sprint ${sprint.name} (${runnableCount} ready)`,
  };
}
