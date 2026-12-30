import { z } from 'zod';

/**
 * Canonical VibeBoard ticket statuses. These five statuses are the single
 * source of truth across the whole board (UI, API, MCP, websocket events).
 */
export const CANONICAL_STATUSES = [
  'backlog',
  'ready',
  'in_progress',
  'in_review',
  'done',
] as const;

export const TicketStatusSchema = z.enum(CANONICAL_STATUSES);
export type TicketStatus = z.infer<typeof TicketStatusSchema>;

export const TicketTypeSchema = z.enum([
  'feature',
  'bug',
  'chore',
  'spike',
  'refactor',
  'docs',
]);
export type TicketType = z.infer<typeof TicketTypeSchema>;

export const TicketPrioritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type TicketPriority = z.infer<typeof TicketPrioritySchema>;

export const TicketSourceSchema = z.enum(['manual', 'handoff_paste', 'mcp', 'import']);
export type TicketSource = z.infer<typeof TicketSourceSchema>;

export const SprintStatusSchema = z.enum(['planned', 'active', 'completed', 'archived']);
export type SprintStatus = z.infer<typeof SprintStatusSchema>;

export const TicketLogKindSchema = z.enum([
  'status_change',
  'claim',
  'release',
  'task_toggle',
  'handoff_delta',
  'comment',
  'system',
]);
export type TicketLogKind = z.infer<typeof TicketLogKindSchema>;

/**
 * Task keys are always `<TICKET_KEY>.T<N>` where N is a positive integer.
 */
export const TaskKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+\.T[1-9]\d*$/, 'taskKey must match <TICKET_KEY>.T<N>');
export type TaskKey = z.infer<typeof TaskKeySchema>;

const NonEmptyString = z.string().min(1);

export const FactoryPolicySchema = z.enum(['standard', 'strict']);
export type FactoryPolicy = z.infer<typeof FactoryPolicySchema>;

export const GitIsolationModeSchema = z.enum(['none', 'branch', 'worktree']);
export type GitIsolationMode = z.infer<typeof GitIsolationModeSchema>;

export function resolveEffectiveGitIsolationMode(project: {
  gitIsolationMode?: GitIsolationMode;
  repoPath?: string;
}): GitIsolationMode {
  if (project.gitIsolationMode !== undefined) return project.gitIsolationMode;
  return project.repoPath && project.repoPath.trim().length > 0 ? 'branch' : 'none';
}

export const ProjectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  keyPrefix: z.string().default('VB'),
  description: z.string().optional(),
  repoPath: z.string().optional(),
  antigravityProjectId: z.string().optional(),
  factoryPolicy: FactoryPolicySchema.optional(),
  gitIsolationMode: GitIsolationModeSchema.optional(),
  baseBranch: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const SprintTelemetrySchema = z.object({
  tasksCompleted: z.number().int().min(0).default(0),
  firstPassVerifyCount: z.number().int().min(0).default(0),
  verifyRetryCount: z.number().int().min(0).default(0),
  holdoutPassCount: z.number().int().min(0).default(0),
  holdoutFailCount: z.number().int().min(0).default(0),
  totalRollovers: z.number().int().min(0).default(0),
  parkCountsByKind: z.record(z.string(), z.number().int().min(0)).default({}),
});
export type SprintTelemetry = z.infer<typeof SprintTelemetrySchema>;

export const SprintSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  goal: z.string().optional(),
  status: SprintStatusSchema.default('active'),
  orderIndex: z.number().int().default(0),
  telemetry: SprintTelemetrySchema.optional(),
  changelog: z.string().optional(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Sprint = z.infer<typeof SprintSchema>;

export const TicketTaskSchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  taskKey: TaskKeySchema,
  orderIndex: z.number().int().min(0),
  title: z.string(),
  isDone: z.boolean().default(false),
  blockedBy: z.array(NonEmptyString).default([]),
  handoffDelta: z.string().optional(),
  completedAt: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type TicketTask = z.infer<typeof TicketTaskSchema>;

export const TaskSummarySchema = z.object({
  ticketKey: z.string(),
  taskKey: TaskKeySchema,
  title: z.string(),
  status: TicketStatusSchema,
  priority: TicketPrioritySchema,
  isDone: z.boolean(),
  blockedBy: z.array(NonEmptyString).default([]),
  isBlocker: z.boolean().default(false),
  isBlocked: z.boolean().default(false),
  blocks: z.array(z.string()).default([]),
});
export type TaskSummary = z.infer<typeof TaskSummarySchema>;

export const TicketSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  sprintId: z.string().nullable().optional(),
  ticketKey: z.string(),
  title: z.string(),
  type: TicketTypeSchema.default('feature'),
  priority: TicketPrioritySchema.default('medium'),
  status: TicketStatusSchema.default('backlog'),
  position: z.number().int().default(0),
  claimedBy: z.string().nullable().default(null),
  source: TicketSourceSchema.default('manual'),
  sourceHarness: z.string().nullable().optional(),
  blockedBy: z.array(z.string()).default([]),
  externalBlockers: z.array(z.string()).default([]),
  blocks: z.array(z.string()).default([]),
  isBlocker: z.boolean().default(false),
  isBlocked: z.boolean().default(false),
  files: z.array(z.string()).default([]),
  precheck: z.string().optional(),
  contracts: z.array(z.string()).default([]),
  scenarios: z.array(z.string()).optional(),
  twins: z.array(z.string()).optional(),
  hasHoldouts: z.boolean().optional(),
  verify: z.string().optional(),
  guard: z.string().optional(),
  notes: z.string().optional(),
  tasks: z.array(TicketTaskSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Ticket = z.infer<typeof TicketSchema>;

export const HoldoutResultSchema = z.object({
  status: z.enum(['passed', 'failed']),
  checkedAt: z.string(),
  summary: z.string(),
  satisfactionScore: z.number().min(0).max(100).optional(),
  gitSha: z.string().optional(),
  receiptId: z.string().optional(),
});
export type HoldoutResult = z.infer<typeof HoldoutResultSchema>;

export const HoldoutSpecSchema = z.object({
  ticketKey: z.string(),
  scenarios: z.array(z.string()).default([]),
  verifyCommand: z.string().optional(),
  requireSatisfactionJudge: z.boolean().default(false),
  lastResult: HoldoutResultSchema.optional(),
  updatedAt: z.string().optional(),
});
export type HoldoutSpec = z.infer<typeof HoldoutSpecSchema>;

export const VerifyReceiptScopeSchema = z.enum(['task', 'ticket', 'holdout']);
export type VerifyReceiptScope = z.infer<typeof VerifyReceiptScopeSchema>;

export const VerifyReceiptSchema = z.object({
  receiptId: z.string(),
  projectId: z.string(),
  ticketKey: z.string(),
  taskKey: TaskKeySchema.optional(),
  scope: VerifyReceiptScopeSchema,
  command: z.string(),
  exitCode: z.number().int(),
  passed: z.boolean(),
  gitHead: z.string().optional(),
  diffHash: z.string().optional(),
  tamperWarnings: z.array(z.string()).default([]),
  acknowledgedTamperReason: z.string().optional(),
  outputTail: z.string(),
  verifiedAt: z.string(),
});
export type VerifyReceipt = z.infer<typeof VerifyReceiptSchema>;

export interface HandoffDeltaFields {
  changed: string;
  contracts: string;
  verified: string;
  nextOrCaveats: string;
}

export type HandoffDeltaValidationResult =
  | { ok: true; fields: HandoffDeltaFields }
  | { ok: false; missingFields: string[] };

/**
 * Validates that a task `handoffDelta` contains all 4 required structured lines:
 * `Changed:`, `Contracts:`, `Verified:`, and `Next/Caveats:` (or `Deviations:`/`Next:`/`Caveats:`).
 */
export function validateHandoffDelta(raw: string | undefined): HandoffDeltaValidationResult {
  const missingFields: string[] = [];
  if (!raw || raw.trim().length === 0) {
    return { ok: false, missingFields: ['Changed', 'Contracts', 'Verified', 'Next/Caveats'] };
  }

  let changed = '';
  let contracts = '';
  let verified = '';
  let nextOrCaveats = '';

  for (const rawLine of raw.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    const match = /^(Changed|Contracts|Verified|Next\/Caveats|Deviations|Next|Caveats)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const key = (match[1] ?? '').toLowerCase();
    const val = (match[2] ?? '').trim();
    if (key === 'changed') changed = val;
    else if (key === 'contracts') contracts = val;
    else if (key === 'verified') verified = val;
    else if (key === 'next/caveats' || key === 'deviations' || key === 'next' || key === 'caveats') {
      nextOrCaveats = val;
    }
  }

  if (!changed) missingFields.push('Changed');
  if (!contracts) missingFields.push('Contracts');
  if (!verified) missingFields.push('Verified');
  if (!nextOrCaveats) missingFields.push('Next/Caveats');

  if (missingFields.length > 0) {
    return { ok: false, missingFields };
  }

  return { ok: true, fields: { changed, contracts, verified, nextOrCaveats } };
}

export const TicketLogSchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  ticketKey: z.string().optional(),
  taskKey: TaskKeySchema.optional(),
  actor: z.string(),
  kind: TicketLogKindSchema,
  message: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
});
export type TicketLog = z.infer<typeof TicketLogSchema>;

export const RunScopeSchema = z.enum(['ticket', 'sprint']);
export type RunScope = z.infer<typeof RunScopeSchema>;

export const RunStatusSchema = z.enum(['running', 'paused', 'stopped', 'completed']);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunPausedItemKindSchema = z.enum([
  'blocker',
  'decision_needed',
  'verify_failed',
  'holdout_failed',
  'merge_conflict',
  'dirty_tree',
  'rollover_limit',
  'chat_ended',
  'executor_error',
  'other',
]);
export type RunPausedItemKind = z.infer<typeof RunPausedItemKindSchema>;

export const ActiveBranchRecordSchema = z.object({
  branch: NonEmptyString,
  baseBranch: NonEmptyString,
  worktreePath: z.string().optional(),
  createdAt: z.string(),
});
export type ActiveBranchRecord = z.infer<typeof ActiveBranchRecordSchema>;

export const RunPausedItemSchema = z.object({
  ticketKey: z.string().optional(),
  taskKey: TaskKeySchema.optional(),
  kind: RunPausedItemKindSchema.default('other'),
  reason: NonEmptyString,
  pausedAt: z.string(),
});
export type RunPausedItem = z.infer<typeof RunPausedItemSchema>;

export const ActiveRunSchema = z.object({
  runId: NonEmptyString,
  projectId: z.string(),
  scope: RunScopeSchema,
  ticketKey: z.string().optional(),
  sprintId: z.string().optional(),
  status: RunStatusSchema,
  conversationId: z.string().optional(),
  rolloverCount: z.number().int().min(0).default(0),
  maxRollovers: z.number().int().min(0).default(10),
  currentTicketKey: z.string().optional(),
  activeBranches: z.record(z.string(), ActiveBranchRecordSchema).optional(),
  pausedItems: z.array(RunPausedItemSchema).default([]),
  startedAt: z.string(),
  updatedAt: z.string(),
  stopRequestedAt: z.string().optional(),
});
export type ActiveRun = z.infer<typeof ActiveRunSchema>;

export const BoardSnapshotSchema = z.object({
  project: ProjectSchema,
  sprints: z.array(SprintSchema),
  tickets: z.array(TicketSchema),
  logs: z.array(TicketLogSchema).default([]),
  version: z.number().int().min(0).default(0),
  activeRun: ActiveRunSchema.nullable().optional(),
  generatedAt: z.string(),
});
export type BoardSnapshot = z.infer<typeof BoardSnapshotSchema>;

export const SprintDeleteTicketActionSchema = z.enum([
  'none',
  'move_to_backlog',
  'delete_tickets',
]);
export type SprintDeleteTicketAction = z.infer<typeof SprintDeleteTicketActionSchema>;

export const WsBoardEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('board.snapshot'),
    payload: BoardSnapshotSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('ticket.created'),
    payload: TicketSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('ticket.upserted'),
    payload: TicketSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('ticket.updated'),
    payload: TicketSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('ticket.deleted'),
    payload: z.object({
      ticketId: z.string(),
      ticketKey: z.string().optional(),
    }),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('ticket.moved'),
    payload: z.object({
      ticketId: z.string(),
      status: TicketStatusSchema,
      position: z.number(),
    }),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('ticket.claimed'),
    payload: z.object({
      ticketId: z.string(),
      claimedBy: z.string().nullable(),
    }),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('task.updated'),
    payload: z.object({
      ticketId: z.string(),
      task: TicketTaskSchema,
    }),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('log.appended'),
    payload: TicketLogSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('project.updated'),
    payload: ProjectSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('sprint.updated'),
    payload: SprintSchema,
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('sprint.deleted'),
    payload: z.object({
      sprintId: z.string(),
      ticketAction: SprintDeleteTicketActionSchema.optional(),
      deletedTicketIds: z.array(z.string()).optional(),
      unassignedTicketIds: z.array(z.string()).optional(),
    }),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal('error'),
    payload: z.object({
      code: z.string(),
      message: z.string(),
    }),
    timestamp: z.string(),
  }),
]);
export type WsBoardEvent = z.infer<typeof WsBoardEventSchema>;

/**
 * Build a slim task projection suitable for board payloads and MCP responses.
 */
export function toTaskSummary(
  ticket: Pick<Ticket, 'ticketKey' | 'status' | 'priority'>,
  task: Pick<TicketTask, 'taskKey' | 'title' | 'isDone' | 'blockedBy'>,
  blockerMeta?: Partial<Pick<TaskSummary, 'isBlocker' | 'isBlocked' | 'blocks'>>,
): TaskSummary {
  return {
    ticketKey: ticket.ticketKey,
    taskKey: task.taskKey,
    title: task.title,
    status: ticket.status,
    priority: ticket.priority,
    isDone: task.isDone,
    blockedBy: [...task.blockedBy],
    isBlocker: blockerMeta?.isBlocker ?? false,
    isBlocked: blockerMeta?.isBlocked ?? false,
    blocks: blockerMeta?.blocks ? [...blockerMeta.blocks] : [],
  };
}
