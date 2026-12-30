import type {
  FactoryPolicy,
  GitIsolationMode,
  HoldoutSpec,
  Project,
  SprintScorecard,
  VerifyReceipt,
  VerifyReceiptScope,
} from '@vibeboard/shared';
import {
  MCP_TOOL_NAMES,
  ObsidianVaultStore,
  VaultFsError,
  VaultStoreError,
  checkVaultHealth,
  type CreateProjectInput,
  type DismissRunInput,
  type DismissRunResult,
  type GetBoardResult,
  type GetRunStateInput,
  type GetRunStateResult,
  type LinkProjectWorkspaceInput,
  type LinkProjectWorkspaceResult,
  type StartRunInput,
  type StartRunResult,
  type UpdateRunStateInput,
  type UpdateRunStateResult,
  type UpdateTaskArgs,
  type UpdateTaskResult,
  type VaultHealth,
} from '@vibeboard/vault-store';
import { loadConfig, normalizeVaultPathInput, type ConfigOptions } from './config.js';

/**
 * VibeBoard runs 100% locally against an Obsidian vault on disk. There is ZERO
 * network access here: no sockets, no HTTP, no remote credentials.
 */
export type VibeBoardErrorCode =
  | 'CONFIG_MISSING'
  | 'VAULT_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'UPSTREAM_BLOCKED'
  | 'CYCLE_DETECTED'
  | 'RPC_ERROR'
  | 'OFFLINE'
  | 'INVALID_RESPONSE';

export interface VibeBoardClientErrorOptions {
  details?: unknown;
  cause?: unknown;
}

export class VibeBoardClientError extends Error {
  readonly code: VibeBoardErrorCode;
  readonly details?: unknown;

  constructor(code: VibeBoardErrorCode, message: string, options: VibeBoardClientErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'VibeBoardClientError';
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
  }

  toJSON(): {
    code: VibeBoardErrorCode;
    message: string;
    details?: unknown;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export type SprintDeleteTicketAction = 'none' | 'move_to_backlog' | 'delete_tickets';

export interface DeleteSprintOptions {
  ticketAction?: SprintDeleteTicketAction;
  confirmName?: string;
}

export interface DeleteSprintResult {
  deleted: true;
  sprintId: string;
  ticketAction?: SprintDeleteTicketAction;
  affectedTicketCount?: number;
  deletedTicketIds?: string[];
  unassignedTicketIds?: string[];
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: {
    name?: string;
    version?: string;
  };
}

export interface TestConnectionOptions {
  vaultPath?: string;
  createIfMissing?: boolean;
}

export type TestConnectionResult =
  | {
      ok: true;
      vaultPath: string;
      health: VaultHealth;
      projectCount: number;
      toolCount: number;
    }
  | {
      ok: false;
      code: VibeBoardErrorCode;
      message: string;
      health?: VaultHealth;
    };

export interface VibeBoardClientOptions extends ConfigOptions {
  vaultPath?: string;
  /** Lock/backup/state directory kept outside the Google Drive synced vault. */
  stateDir?: string;
  actor?: string;
}

export const VIBEBOARD_TOOL_NAMES = [...MCP_TOOL_NAMES];

function mapVaultError(error: VaultStoreError): VibeBoardErrorCode {
  switch (error.code) {
    case 'NOT_FOUND':
      return 'NOT_FOUND';
    case 'VALIDATION_ERROR':
    case 'INVALID_STATUS':
    case 'INVALID_SPRINT':
    case 'SPRINT_ALREADY_COMPLETED':
    case 'SPRINT_NOT_EMPTY':
    case 'CONFIRM_NAME_MISMATCH':
    case 'CONFIRM_KEY_MISMATCH':
    case 'CONFLICT':
    case 'EMPTY_HANDOFF':
    case 'ATTACHMENT_TOO_LARGE':
    case 'CROSS_PROJECT_DEPENDENCY':
      return 'VALIDATION_ERROR';
    case 'UPSTREAM_BLOCKED':
      return 'UPSTREAM_BLOCKED';
    case 'CYCLE_DETECTED':
      return 'CYCLE_DETECTED';
    default:
      return 'RPC_ERROR';
  }
}

function toClientError(error: unknown): VibeBoardClientError {
  if (error instanceof VibeBoardClientError) return error;
  if (error instanceof VaultStoreError) {
    return new VibeBoardClientError(mapVaultError(error), error.message, {
      details: { code: error.code, ...error.extra },
      cause: error,
    });
  }
  if (error instanceof VaultFsError) {
    return new VibeBoardClientError('VAULT_UNAVAILABLE', error.message, {
      details: { code: error.code },
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : 'Unexpected VibeBoard vault error.';
  return new VibeBoardClientError('RPC_ERROR', message, { cause: error });
}

export class VibeBoardClient {
  private readonly options: VibeBoardClientOptions;
  private readonly actor: string;

  constructor(options: VibeBoardClientOptions = {}) {
    this.options = options;
    this.actor = options.actor ?? 'agent';
  }

  /** Resolves the vault path from options -> env -> config.json. */
  async resolveVaultPath(override?: string): Promise<string> {
    const fromOverride =
      override !== undefined ? normalizeVaultPathInput(override) : undefined;
    if (fromOverride) return fromOverride;

    const fromOption =
      this.options.vaultPath !== undefined
        ? normalizeVaultPathInput(this.options.vaultPath)
        : '';
    if (fromOption) return fromOption;

    const loaded = await loadConfig({
      pluginDataDir: this.options.pluginDataDir,
      env: this.options.env,
    });
    const resolved = normalizeVaultPathInput(loaded.vaultPath);
    if (!resolved) {
      throw new VibeBoardClientError(
        'CONFIG_MISSING',
        'VibeBoard vault path is not configured yet. Set the Obsidian vault path in the VibeBoard pane (or set VIBEBOARD_VAULT_PATH).',
        { details: { missing: ['vaultPath (VIBEBOARD_VAULT_PATH)'] } },
      );
    }
    return resolved;
  }

  private async openStore(override?: string): Promise<ObsidianVaultStore> {
    const vaultPath = await this.resolveVaultPath(override);
    return new ObsidianVaultStore({
      vaultPath,
      ...(this.options.stateDir !== undefined ? { stateDir: this.options.stateDir } : {}),
    });
  }

  /** Kept for backwards compatibility with older callers. */
  async initialize(): Promise<McpInitializeResult> {
    const vaultPath = await this.resolveVaultPath();
    return {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'vibeboard-local-vault', version: '0.1.0' },
    };
  }

  /** Lists the 12 local vault MCP tool names exposed by @vibeboard/vault-store. */
  async listTools(): Promise<unknown[]> {
    await this.resolveVaultPath();
    return VIBEBOARD_TOOL_NAMES.map((name) => ({ name }));
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    actor?: string,
  ): Promise<McpToolCallResult> {
    const store = await this.openStore();
    const result = await store.executeMcpTool(name, args, actor ?? this.actor);
    return result as unknown as McpToolCallResult;
  }

  async deleteSprint(
    projectId: string,
    sprintId: string,
    options: DeleteSprintOptions = {},
  ): Promise<DeleteSprintResult> {
    const store = await this.openStore();
    try {
      const res = await store.deleteSprint({
        projectId,
        sprintId,
        ...(options.ticketAction !== undefined ? { ticketAction: options.ticketAction } : {}),
        ...(options.confirmName !== undefined ? { confirmName: options.confirmName } : {}),
      });
      return {
        deleted: true,
        sprintId: res.sprintId,
        ticketAction: res.ticketAction,
        affectedTicketCount: res.affectedTicketCount,
        deletedTicketIds: res.deletedTicketIds,
        unassignedTicketIds: res.unassignedTicketIds,
      };
    } catch (error) {
      throw toClientError(error);
    }
  }

  async createProject(input: CreateProjectInput): Promise<Project> {
    const store = await this.openStore();
    try {
      return await store.createProject(input);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async getBoard(args: {
    projectId: string;
    ifVersion?: number;
    includeLogs?: boolean;
  }): Promise<GetBoardResult> {
    const store = await this.openStore();
    try {
      return await store.getBoard({
        projectId: args.projectId,
        ...(args.ifVersion !== undefined ? { ifVersion: args.ifVersion } : {}),
        ...(args.includeLogs !== undefined ? { includeLogs: args.includeLogs } : {}),
      });
    } catch (error) {
      throw toClientError(error);
    }
  }

  async linkProjectWorkspace(
    input: LinkProjectWorkspaceInput,
  ): Promise<LinkProjectWorkspaceResult> {
    const store = await this.openStore();
    try {
      return await store.linkProjectWorkspace({
        projectId: input.projectId,
        ...(input.antigravityProjectId !== undefined
          ? { antigravityProjectId: input.antigravityProjectId }
          : {}),
        ...(input.repoPath !== undefined ? { repoPath: input.repoPath } : {}),
      });
    } catch (error) {
      throw toClientError(error);
    }
  }

  async getRunState(input: GetRunStateInput): Promise<GetRunStateResult> {
    const store = await this.openStore();
    try {
      return await store.getRunState({ projectId: input.projectId });
    } catch (error) {
      throw toClientError(error);
    }
  }

  async startRun(input: StartRunInput): Promise<StartRunResult> {
    const store = await this.openStore();
    try {
      return await store.startRun({
        projectId: input.projectId,
        scope: input.scope,
        ...(input.ticketKey !== undefined ? { ticketKey: input.ticketKey } : {}),
        ...(input.sprintId !== undefined ? { sprintId: input.sprintId } : {}),
        ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
        ...(input.maxRollovers !== undefined ? { maxRollovers: input.maxRollovers } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
      });
    } catch (error) {
      throw toClientError(error);
    }
  }

  async updateRunState(input: UpdateRunStateInput): Promise<UpdateRunStateResult> {
    const store = await this.openStore();
    try {
      return await store.updateRunState({
        projectId: input.projectId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
        ...(input.rolloverCount !== undefined ? { rolloverCount: input.rolloverCount } : {}),
        ...(input.incrementRollover !== undefined ? { incrementRollover: input.incrementRollover } : {}),
        ...(input.maxRollovers !== undefined ? { maxRollovers: input.maxRollovers } : {}),
        ...(input.currentTicketKey !== undefined ? { currentTicketKey: input.currentTicketKey } : {}),
        ...(input.stopRequested !== undefined ? { stopRequested: input.stopRequested } : {}),
        ...(input.parkItem !== undefined
          ? {
              parkItem: {
                ...(input.parkItem.ticketKey !== undefined ? { ticketKey: input.parkItem.ticketKey } : {}),
                ...(input.parkItem.taskKey !== undefined ? { taskKey: input.parkItem.taskKey } : {}),
                ...(input.parkItem.kind !== undefined ? { kind: input.parkItem.kind } : {}),
                reason: input.parkItem.reason,
                ...(input.parkItem.pausedAt !== undefined ? { pausedAt: input.parkItem.pausedAt } : {}),
              },
            }
          : {}),
        ...(input.clearParkedTicketKey !== undefined
          ? { clearParkedTicketKey: input.clearParkedTicketKey }
          : {}),
        ...(input.setActiveBranch !== undefined ? { setActiveBranch: input.setActiveBranch } : {}),
        ...(input.clearActiveBranchTicketKey !== undefined
          ? { clearActiveBranchTicketKey: input.clearActiveBranchTicketKey }
          : {}),
      });
    } catch (error) {
      throw toClientError(error);
    }
  }

  async updateTask(args: UpdateTaskArgs, actor = 'agent'): Promise<UpdateTaskResult> {
    const store = await this.openStore();
    try {
      return await store.updateTask(args, actor);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async getHoldoutSpec(input: { ticketKey: string }): Promise<{
    ticketKey: string;
    projectId: string;
    holdoutSpec: HoldoutSpec | null;
  }> {
    const store = await this.openStore();
    try {
      return await store.getHoldoutSpec(input);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async setHoldoutSpec(input: {
    ticketKey: string;
    scenarios: string[];
    verifyCommand?: string;
    requireSatisfactionJudge?: boolean;
  }): Promise<{ saved: true; ticketKey: string; holdoutSpec: HoldoutSpec }> {
    const store = await this.openStore();
    try {
      return await store.setHoldoutSpec(input);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async recordHoldoutResult(
    input: {
      ticketKey: string;
      status: 'passed' | 'failed';
      summary: string;
      satisfactionScore?: number;
      gitSha?: string;
      receiptId?: string;
    },
    actor = 'agent',
  ): Promise<{ recorded: true; ticketKey: string; holdoutSpec: HoldoutSpec }> {
    const store = await this.openStore();
    try {
      return await store.recordHoldoutResult(input, actor);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async recordVerifyReceipt(input: {
    projectId: string;
    ticketKey: string;
    taskKey?: string;
    scope: VerifyReceiptScope;
    command: string;
    exitCode: number;
    passed: boolean;
    gitHead?: string;
    diffHash?: string;
    tamperWarnings?: string[];
    acknowledgedTamperReason?: string;
    outputTail: string;
  }): Promise<VerifyReceipt> {
    const store = await this.openStore();
    try {
      return await store.recordVerifyReceipt(input);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async getSprintScorecard(input: {
    projectId: string;
    sprintId?: string;
    includeChangelogPreview?: boolean;
  }): Promise<{ scorecard: SprintScorecard; changelog?: string }> {
    const store = await this.openStore();
    try {
      return await store.getSprintScorecard(input);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async updateProjectFactorySettings(input: {
    projectId: string;
    factoryPolicy?: FactoryPolicy;
    gitIsolationMode?: GitIsolationMode;
    baseBranch?: string | null;
  }): Promise<{ project: Project }> {
    const store = await this.openStore();
    try {
      return await store.updateProjectFactorySettings(input);
    } catch (error) {
      throw toClientError(error);
    }
  }

  async dismissRun(input: DismissRunInput): Promise<DismissRunResult> {
    const store = await this.openStore();
    try {
      return await store.dismissRun({
        projectId: input.projectId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
      });
    } catch (error) {
      throw toClientError(error);
    }
  }

  async testConnection(options: TestConnectionOptions = {}): Promise<TestConnectionResult> {
    let vaultPath: string;
    try {
      vaultPath = await this.resolveVaultPath(options.vaultPath);
    } catch (error) {
      const err = toClientError(error);
      return { ok: false, code: err.code, message: err.message };
    }

    let health: VaultHealth;
    try {
      const store = new ObsidianVaultStore({
        vaultPath,
        ...(this.options.stateDir !== undefined ? { stateDir: this.options.stateDir } : {}),
      });
      if (options.createIfMissing) {
        await store.ensureInitialized();
      }
      health = await store.health();
    } catch (error) {
      const err = toClientError(error);
      const fallbackHealth = await checkVaultHealth(vaultPath).catch(() => undefined);
      return {
        ok: false,
        code: 'VAULT_UNAVAILABLE',
        message: err.message,
        ...(fallbackHealth ? { health: fallbackHealth } : {}),
      };
    }

    if (!health.exists) {
      return {
        ok: false,
        code: 'VAULT_UNAVAILABLE',
        message: `Vault path does not exist: ${health.vaultPath}`,
        health,
      };
    }

    if (!health.ok) {
      return {
        ok: false,
        code: 'VAULT_UNAVAILABLE',
        message: health.errors[0] ?? `Vault is not readable: ${health.vaultPath}`,
        health,
      };
    }

    let projectCount = 0;
    try {
      const store = new ObsidianVaultStore({
        vaultPath,
        ...(this.options.stateDir !== undefined ? { stateDir: this.options.stateDir } : {}),
      });
      projectCount = (await store.listProjects()).length;
    } catch (error) {
      const err = toClientError(error);
      return { ok: false, code: 'VAULT_UNAVAILABLE', message: err.message, health };
    }

    return {
      ok: true,
      vaultPath: health.vaultPath,
      health,
      projectCount,
      toolCount: VIBEBOARD_TOOL_NAMES.length,
    };
  }
}
