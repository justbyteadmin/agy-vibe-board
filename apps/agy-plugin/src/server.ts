import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  computeSprintRunQueue,
  formatAutonomousRunPrompt,
  resolveEffectiveGitIsolationMode,
  type ActiveRun,
  type FactoryPolicy,
  type GitIsolationMode,
  type Project,
  type RunPausedItem,
  type RunPausedItemKind,
  type RunScope,
  type RunStatus,
  type Sprint,
  type Ticket,
  type TicketTask,
} from '@vibeboard/shared';
import type { BoardResult, VaultHealth } from '@vibeboard/vault-store';
import { loadConfig, saveConfig, toPublicConfig, type ConfigOptions } from './config.js';
import {
  ConversationServiceClient,
  DEFAULT_ORCHESTRATOR_MODEL,
  FALLBACK_ORCHESTRATOR_MODEL,
  type ConversationServiceEnvStatus,
  type ConversationServiceOptions,
} from './conversation_service.js';
import { mergeTicketIsolation, prepareTicketIsolation } from './git_isolation.js';
import {
  computeGitTreeFingerprint,
  detectTestTampering,
  executeVerifyCommand,
} from './verify_runner.js';
import {
  VibeBoardClient,
  VibeBoardClientError,
  type McpToolCallResult,
  type VibeBoardClientOptions,
} from './vibeboard_client.js';

export const APP_RESOURCE_URI = 'ui://vibeboard/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const TICKET_STATUS_ENUM = ['backlog', 'ready', 'in_progress', 'in_review', 'done'] as const;
const SPRINT_DELETE_TICKET_ACTION_ENUM = ['none', 'move_to_backlog', 'delete_tickets'] as const;
const RUN_SCOPE_ENUM = ['ticket', 'sprint'] as const;
const RUN_STATUS_ENUM = ['running', 'paused', 'stopped', 'completed'] as const;
const RUN_PAUSED_ITEM_KIND_ENUM = [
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
] as const;

const PARK_ITEM_INPUT_SCHEMA = z.object({
  ticketKey: z.string().optional(),
  taskKey: z.string().optional(),
  kind: z.enum(RUN_PAUSED_ITEM_KIND_ENUM).optional(),
  reason: z.string().min(1),
  pausedAt: z.string().optional(),
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, '..');

export interface VibeBoardServerOptions {
  configOptions?: ConfigOptions;
  client?: VibeBoardClient;
  clientOptions?: VibeBoardClientOptions;
  conversationService?: ConversationServiceClient;
  conversationServiceOptions?: ConversationServiceOptions;
  appHtmlPath?: string;
  env?: NodeJS.ProcessEnv;
}

const FALLBACK_APP_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>VibeBoard Studio</title>
    <style>
      body {
        margin: 0;
        padding: 20px;
        font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
        background: var(--color-background-primary, #0f1117);
        color: var(--color-text-primary, #e6edf3);
      }
      .card {
        max-width: 560px;
        margin: 24px auto;
        padding: 20px;
        border-radius: 10px;
        border: 1px solid var(--color-border-primary, #2b313c);
        background: var(--color-background-secondary, #161b22);
      }
      h1 {
        margin: 0 0 8px;
        font-size: 18px;
      }
      p {
        margin: 0 0 10px;
        font-size: 13px;
        line-height: 1.5;
        color: var(--color-text-secondary, #9da7b3);
      }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 12px;
      }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>VibeBoard Studio MCP App</h1>
      <p>No bundled VibeBoard UI HTML was found for <code>ui://vibeboard/app.html</code>.</p>
      <p>Build the MCP App bundle into <code>assets/app.html</code> or set <code>VIBEBOARD_APP_HTML</code> to a built HTML file for live development.</p>
    </main>
  </body>
</html>
`;

export async function loadAppHtml(
  options: { appHtmlPath?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ html: string; source: string }> {
  const env = options.env ?? process.env;
  const overridePath = (options.appHtmlPath ?? env.VIBEBOARD_APP_HTML ?? '').trim();

  if (overridePath) {
    const resolvedOverride = path.resolve(overridePath);
    const html = await readFile(resolvedOverride, 'utf8');
    return { html, source: resolvedOverride };
  }

  const candidatePaths = [
    path.join(PACKAGE_ROOT, 'assets', 'app.html'),
    path.join(PACKAGE_ROOT, 'dist', 'app.html'),
    path.resolve(PACKAGE_ROOT, '..', 'web', 'dist', 'index.html'),
  ];

  for (const candidate of candidatePaths) {
    try {
      const html = await readFile(candidate, 'utf8');
      if (html.trim().length > 0) {
        return { html, source: candidate };
      }
    } catch {
      // Try next candidate
    }
  }

  return { html: FALLBACK_APP_HTML, source: 'fallback' };
}

function tryParseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON text payload
  }
  return undefined;
}

function formatToolResult(result: McpToolCallResult): CallToolResult {
  const textBlocks = result.content
    .filter((item): item is { type: 'text'; text: string } => item.type === 'text' && typeof item.text === 'string')
    .map((item) => ({ type: 'text' as const, text: item.text }));

  const content =
    textBlocks.length > 0
      ? textBlocks
      : [{ type: 'text' as const, text: JSON.stringify(result.structuredContent ?? {}) }];

  const structuredContent =
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
      ? (result.structuredContent as Record<string, unknown>)
      : tryParseJsonObject(content[0]?.text);

  return {
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}

function formatErrorResult(error: unknown): CallToolResult {
  if (error instanceof VibeBoardClientError) {
    return {
      isError: true,
      content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
      structuredContent: error.toJSON(),
    };
  }

  const message = error instanceof Error ? error.message : 'Unexpected VibeBoard MCP server error.';
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

function extractProjectsFromToolResult(result: McpToolCallResult): Array<Record<string, unknown>> {
  const structured = result.structuredContent;
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    const projects = (structured as Record<string, unknown>).projects;
    if (Array.isArray(projects)) {
      return projects.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      );
    }
  }

  const text = result.content.find((c) => c.type === 'text' && typeof c.text === 'string')?.text;
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      );
    }
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).projects)) {
      return ((parsed as Record<string, unknown>).projects as unknown[]).filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      );
    }
  } catch {
    // Ignore non-JSON
  }
  return [];
}

function extractBoardFromToolResult(result: McpToolCallResult): Record<string, unknown> | null {
  if (
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
  ) {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = result.content.find((c) => c.type === 'text' && typeof c.text === 'string')?.text;
  return tryParseJsonObject(text) ?? null;
}

function getProjectCanonicalId(project: Record<string, unknown>): string | null {
  for (const key of ['id', 'keyPrefix', 'slug'] as const) {
    const value = project[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function findMatchingProjectId(
  projects: Array<Record<string, unknown>>,
  candidate: string | null,
): string | null {
  const trimmed = candidate?.trim();
  if (!trimmed) return null;

  for (const project of projects) {
    for (const key of ['id', 'keyPrefix', 'slug'] as const) {
      const value = project[key];
      if (typeof value === 'string' && value.trim() === trimmed) {
        return getProjectCanonicalId(project);
      }
    }
  }

  const lower = trimmed.toLowerCase();
  for (const project of projects) {
    for (const key of ['keyPrefix', 'slug'] as const) {
      const value = project[key];
      if (typeof value === 'string' && value.trim().toLowerCase() === lower) {
        return getProjectCanonicalId(project);
      }
    }
  }

  return null;
}

function resolveProjectSelection(
  projects: Array<Record<string, unknown>>,
  explicitProjectId: string | null,
  savedProjectId: string | null,
): string | null {
  if (explicitProjectId) {
    return findMatchingProjectId(projects, explicitProjectId) ?? explicitProjectId;
  }
  if (savedProjectId) {
    const matchedSaved = findMatchingProjectId(projects, savedProjectId);
    if (matchedSaved) {
      return matchedSaved;
    }
  }
  const first = projects[0];
  if (first) {
    return getProjectCanonicalId(first);
  }
  return null;
}

function normalizeRepoPathForCompare(raw: string): string {
  const resolved = path.resolve(raw.trim()).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const ROOTS_LIST_TIMEOUT_MS = 1500;

/**
 * Resolve the repo path of the workspace the host client currently has open.
 *
 * Order of precedence:
 *   1. `VIBEBOARD_WORKSPACE_PATH` (explicit override, also used by tests).
 *   2. MCP `roots/list` — only when the client advertised the `roots` capability.
 *
 * Never throws: any transport/timeout failure degrades to `null`.
 */
async function detectCurrentWorkspaceRepoPath(
  mcpServer: McpServer,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const explicit = env.VIBEBOARD_WORKSPACE_PATH?.trim();
  if (explicit) {
    return explicit;
  }

  const capabilities = mcpServer.server.getClientCapabilities();
  if (!capabilities?.roots) {
    return null;
  }

  try {
    const rootsResult = await Promise.race([
      mcpServer.server.listRoots(),
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), ROOTS_LIST_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    const roots = rootsResult?.roots ?? [];
    for (const root of roots) {
      const uri = typeof root?.uri === 'string' ? root.uri : '';
      if (!/^file:\/\//i.test(uri)) continue;
      try {
        return fileURLToPath(uri);
      } catch {
        // Malformed file:// URI — try the next root.
      }
    }
  } catch {
    // Client does not support roots/list, or the request failed/timed out.
  }

  return null;
}

function formatJsonResult(
  payload: Record<string, unknown>,
  isError = false,
): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

type WorkspaceBindingResult =
  | {
      ok: true;
      targetAntigravityProjectId: string | undefined;
    }
  | {
      ok: false;
      code: 'WORKSPACE_MISMATCH';
      reason: 'unlinked' | 'project_id_mismatch' | 'repo_path_mismatch';
      requiresConfirmation: true;
      projectId: string;
      linkedAntigravityProjectId: string | null;
      currentAntigravityProjectId: string | null;
      repoPath?: string | null;
      expectedRepoPath?: string;
      currentRepoPath?: string;
      message: string;
    };

function checkWorkspaceBinding(input: {
  project: Project;
  envStatus: ConversationServiceEnvStatus;
  requireLinked: boolean;
  targetAntigravityProjectId?: string;
  currentRepoPath?: string;
  confirmWorkspaceMismatch?: boolean;
  env: NodeJS.ProcessEnv;
}): WorkspaceBindingResult {
  const {
    project,
    envStatus,
    requireLinked,
    targetAntigravityProjectId,
    currentRepoPath,
    confirmWorkspaceMismatch,
    env,
  } = input;

  const linkedId = project.antigravityProjectId?.trim() || undefined;
  const currentId = envStatus.projectId?.trim() || undefined;
  const overrideId = targetAntigravityProjectId?.trim() || undefined;
  const effectiveCurrentRepo =
    (currentRepoPath ?? env.VIBEBOARD_WORKSPACE_PATH ?? '').trim() || undefined;
  const projectRepo = project.repoPath?.trim() || undefined;

  if (requireLinked && !linkedId && !confirmWorkspaceMismatch) {
    return {
      ok: false,
      code: 'WORKSPACE_MISMATCH',
      reason: 'unlinked',
      requiresConfirmation: true,
      projectId: project.id,
      linkedAntigravityProjectId: null,
      currentAntigravityProjectId: currentId ?? null,
      repoPath: projectRepo ?? null,
      message: `Project ${project.id} is not linked to an Antigravity workspace yet. Link it (app_link_project_workspace) or pass confirmWorkspaceMismatch: true to proceed anyway.`,
    };
  }

  if (linkedId && currentId && linkedId !== currentId && !confirmWorkspaceMismatch) {
    return {
      ok: false,
      code: 'WORKSPACE_MISMATCH',
      reason: 'project_id_mismatch',
      requiresConfirmation: true,
      projectId: project.id,
      linkedAntigravityProjectId: linkedId,
      currentAntigravityProjectId: currentId,
      repoPath: projectRepo ?? null,
      message: `Project ${project.id} is linked to Antigravity project ${linkedId} but the current workspace is ${currentId}. Pass confirmWorkspaceMismatch: true to proceed anyway.`,
    };
  }

  if (
    projectRepo &&
    effectiveCurrentRepo &&
    normalizeRepoPathForCompare(projectRepo) !== normalizeRepoPathForCompare(effectiveCurrentRepo) &&
    !confirmWorkspaceMismatch
  ) {
    return {
      ok: false,
      code: 'WORKSPACE_MISMATCH',
      reason: 'repo_path_mismatch',
      requiresConfirmation: true,
      projectId: project.id,
      linkedAntigravityProjectId: linkedId ?? null,
      currentAntigravityProjectId: currentId ?? null,
      expectedRepoPath: projectRepo,
      currentRepoPath: effectiveCurrentRepo,
      message: `Project ${project.id} expects repo ${projectRepo} but the current workspace repo is ${effectiveCurrentRepo}. Pass confirmWorkspaceMismatch: true to proceed anyway.`,
    };
  }

  return { ok: true, targetAntigravityProjectId: overrideId ?? linkedId ?? currentId };
}

function buildRunPrompt(input: {
  board: BoardResult;
  run: ActiveRun;
  targetTicketKey?: string;
  targetTaskKey?: string;
  resumeContext?: string;
}): {
  prompt: string;
  title: string;
  activeTicket: Ticket | null;
  activeTask: TicketTask | null;
  sprintQueue: ReturnType<typeof computeSprintRunQueue<Ticket>> | null;
} {
  const { board, run, targetTicketKey, targetTaskKey, resumeContext } = input;

  const pausedTicketKeys: string[] = [];
  for (const item of run.pausedItems ?? []) {
    if (item.ticketKey !== undefined) {
      pausedTicketKeys.push(item.ticketKey);
    }
  }

  let sprintQueue: ReturnType<typeof computeSprintRunQueue<Ticket>> | null = null;
  let sprint: Sprint | null = null;

  if (run.scope === 'sprint' && run.sprintId) {
    sprintQueue = computeSprintRunQueue(board.tickets, run.sprintId, pausedTicketKeys);
    sprint = board.sprints.find((s) => s.id === run.sprintId) ?? null;
  }

  const candidateTicketKey =
    targetTicketKey ??
    run.currentTicketKey ??
    run.ticketKey ??
    sprintQueue?.runnableTickets[0]?.ticketKey;

  const activeTicket =
    (candidateTicketKey
      ? board.tickets.find(
          (t) =>
            t.ticketKey === candidateTicketKey ||
            t.id === candidateTicketKey ||
            t.ticketKey.toUpperCase() === candidateTicketKey.toUpperCase(),
        )
      : undefined) ?? null;

  if (sprint === null && activeTicket?.sprintId) {
    sprint = board.sprints.find((s) => s.id === activeTicket.sprintId) ?? null;
  }

  const activeTask =
    targetTaskKey && activeTicket
      ? (activeTicket.tasks.find(
          (t) =>
            t.taskKey === targetTaskKey ||
            t.id === targetTaskKey ||
            t.taskKey.toUpperCase() === targetTaskKey.toUpperCase(),
        ) ?? null)
      : null;

  const effectiveIsolation = resolveEffectiveGitIsolationMode(board.project);
  const prompt = formatAutonomousRunPrompt({
    run,
    ticket: activeTicket,
    task: activeTask,
    sprint,
    sprintQueue,
    ...(resumeContext ? { resumeContext } : {}),
    ...(board.project.repoPath ? { repoPath: board.project.repoPath } : {}),
    factoryPolicy: board.project.factoryPolicy ?? 'standard',
    gitIsolationMode: effectiveIsolation,
    ...(board.project.baseBranch ? { baseBranch: board.project.baseBranch } : {}),
  });

  return {
    prompt,
    title: prompt.split('\n')[0] || 'VibeBoard Ref: RUN',
    activeTicket,
    activeTask,
    sprintQueue,
  };
}

export function createVibeBoardMcpServer(options: VibeBoardServerOptions = {}): McpServer {
  const env = options.env ?? process.env;
  const configOptions: ConfigOptions = {
    ...(options.configOptions ?? {}),
    ...(options.env ? { env: options.env } : {}),
  };

  const client =
    options.client ??
    new VibeBoardClient({
      ...configOptions,
      ...(options.clientOptions ?? {}),
    });

  const conversationService =
    options.conversationService ??
    new ConversationServiceClient({
      ...(options.env ? { env: options.env } : {}),
      ...(options.conversationServiceOptions ?? {}),
    });

  const server = new McpServer(
    {
      name: 'vibeboard-agy-plugin',
      version: '0.1.0',
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    },
  );

  /**
   * Environment status enriched with the repo path of the workspace the host
   * client currently has open (see `detectCurrentWorkspaceRepoPath`). The UI
   * relies on `currentRepoPath` to avoid showing a false-green
   * "Current Workspace" badge.
   */
  const getConversationStatusWithWorkspace = async (): Promise<
    ConversationServiceEnvStatus & { currentRepoPath: string | null }
  > => ({
    ...conversationService.getEnvironmentStatus(),
    currentRepoPath: await detectCurrentWorkspaceRepoPath(server, env),
  });

  /**
   * Crash-recovery reconciliation: when a run is marked `running` but its
   * Antigravity chat is no longer running (or has vanished), transition the run
   * to `paused` (or `stopped` when a stop was already requested) and record a
   * `chat_ended` paused item so the user can resume it.
   */
  const reconcileActiveRun = async (
    projectId: string,
  ): Promise<{
    projectId: string;
    activeRun: ActiveRun | null;
    reconciled: boolean;
    conversationRunState?: string;
  }> => {
    const { projectId: resolvedProjectId, activeRun } = await client.getRunState({ projectId });

    if (!activeRun || activeRun.status !== 'running' || !activeRun.conversationId) {
      return { projectId: resolvedProjectId, activeRun, reconciled: false };
    }

    if (!conversationService.getEnvironmentStatus().available) {
      return { projectId: resolvedProjectId, activeRun, reconciled: false };
    }

    const targetTicketKey = activeRun.currentTicketKey ?? activeRun.ticketKey;

    const transition = async (
      conversationRunState: string | undefined,
      reason: string,
    ): Promise<{
      projectId: string;
      activeRun: ActiveRun | null;
      reconciled: boolean;
      conversationRunState?: string;
    }> => {
      if (activeRun.stopRequestedAt) {
        const updated = await client.updateRunState({
          projectId: resolvedProjectId,
          runId: activeRun.runId,
          status: 'stopped',
        });
        return {
          projectId: resolvedProjectId,
          activeRun: updated.activeRun,
          reconciled: true,
          ...(conversationRunState !== undefined ? { conversationRunState } : {}),
        };
      }

      const updated = await client.updateRunState({
        projectId: resolvedProjectId,
        runId: activeRun.runId,
        status: 'paused',
        parkItem: {
          ...(targetTicketKey ? { ticketKey: targetTicketKey } : {}),
          kind: 'chat_ended',
          reason,
        },
      });
      return {
        projectId: resolvedProjectId,
        activeRun: updated.activeRun,
        reconciled: true,
        ...(conversationRunState !== undefined ? { conversationRunState } : {}),
      };
    };

    const convResult = await conversationService.getConversationResult(activeRun.conversationId);

    if (convResult.ok) {
      const runState = convResult.conversation.state?.runState;
      if (runState === 'RUN_STATE_RUNNING') {
        return {
          projectId: resolvedProjectId,
          activeRun,
          reconciled: false,
          ...(runState !== undefined ? { conversationRunState: runState } : {}),
        };
      }
      return transition(
        runState,
        `Autonomous run chat ${activeRun.conversationId} is no longer running (runState: ${runState ?? 'UNKNOWN'}).`,
      );
    }

    if (convResult.code === 'HTTP_ERROR' && convResult.status === 404) {
      return transition(
        undefined,
        `Autonomous run chat ${activeRun.conversationId} is no longer available (HTTP 404).`,
      );
    }

    // Transient Language Server errors (LS_UNAVAILABLE, 5xx, network) must never
    // mutate the persisted run state.
    return { projectId: resolvedProjectId, activeRun, reconciled: false };
  };

  const reconcileActiveRunSafe = async (projectId: string): Promise<void> => {
    try {
      await reconcileActiveRun(projectId);
    } catch {
      // Best-effort crash recovery: never fail a tool call because reconciliation failed.
    }
  };

  server.registerResource(
    'VibeBoard Studio App',
    APP_RESOURCE_URI,
    {
      title: 'VibeBoard Studio',
      description: 'Interactive VibeBoard Studio MCP App UI.',
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async (uri) => {
      const { html } = await loadAppHtml({
        appHtmlPath: options.appHtmlPath,
        env,
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: APP_MIME_TYPE,
            text: html,
          },
        ],
      };
    },
  );

  server.registerTool(
    'open_vibeboard',
    {
      title: 'VibeBoard',
      description:
        'Open the VibeBoard Studio pane with initial board state and connection status.',
      inputSchema: {
        projectId: z.string().optional().describe('Optional project ID, keyPrefix, or slug to open'),
        ticketKey: z.string().optional().describe('Optional ticket key to focus'),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'VibeBoard' },
            { type: 'global', title: 'VibeBoard' },
          ],
        },
      },
    },
    async (args) => {
      const loadedConfig = await loadConfig(configOptions);
      let publicConfig = toPublicConfig(loadedConfig);
      const conversationStatus = await getConversationStatusWithWorkspace();
      const configured = Boolean(publicConfig.vaultPath);
      const openId = randomUUID();
      const explicitProjectId = args.projectId?.trim() || null;
      const savedProjectId = loadedConfig.lastProjectId?.trim() || null;

      if (!configured) {
        const structuredContent: Record<string, unknown> = {
          openId,
          explicitProjectRequested: Boolean(explicitProjectId),
          configured: false,
          config: publicConfig,
          vaultHealth: null,
          conversationService: conversationStatus,
          projects: [],
          selectedProjectId: null,
          board: null,
          focusedTicketKey: args.ticketKey ?? null,
          connectionError: null,
        };
        return {
          content: [
            {
              type: 'text',
              text: 'VibeBoard is not configured yet. Set your Obsidian vault path in the VibeBoard pane (or set VIBEBOARD_VAULT_PATH).',
            },
          ],
          structuredContent,
        };
      }

      let projects: Array<Record<string, unknown>> = [];
      let selectedProjectId: string | null = explicitProjectId;
      let board: Record<string, unknown> | null = null;
      let vaultHealth: VaultHealth | null = null;
      let connectionError: { code: string; message: string } | null = null;

      try {
        const probe = await client.testConnection();
        if (probe.ok) {
          vaultHealth = probe.health;
        } else {
          vaultHealth = probe.health ?? null;
          connectionError = { code: probe.code, message: probe.message };
        }
      } catch (error) {
        const err = error instanceof VibeBoardClientError ? error : null;
        connectionError = {
          code: err?.code ?? 'VAULT_UNAVAILABLE',
          message:
            err?.message ??
            (error instanceof Error ? error.message : 'Unable to read the Obsidian vault.'),
        };
      }

      if (!connectionError) {
        try {
          const projectsResult = await client.callTool('list_projects', {});
          if (projectsResult.isError) {
            const message =
              projectsResult.content.find((c) => c.type === 'text' && typeof c.text === 'string')?.text ??
              'Failed to load projects from the Obsidian vault.';
            connectionError = { code: 'RPC_ERROR', message };
          } else {
            projects = extractProjectsFromToolResult(projectsResult);
            selectedProjectId = resolveProjectSelection(projects, explicitProjectId, savedProjectId);

            if (selectedProjectId) {
              await reconcileActiveRunSafe(selectedProjectId);
              const boardResult = await client.callTool('get_board', {
                projectId: selectedProjectId,
              });
              if (boardResult.isError) {
                const message =
                  boardResult.content.find((c) => c.type === 'text' && typeof c.text === 'string')?.text ??
                  `Failed to load board for ${selectedProjectId}.`;
                connectionError = { code: 'RPC_ERROR', message };
              } else {
                board = extractBoardFromToolResult(boardResult);
                if (explicitProjectId && selectedProjectId) {
                  try {
                    await saveConfig({ lastProjectId: selectedProjectId }, configOptions);
                    publicConfig = toPublicConfig(await loadConfig(configOptions));
                  } catch {
                    // Best-effort persistence; never fail open_vibeboard on disk write errors.
                  }
                }
              }
            }
          }
        } catch (error) {
          if (error instanceof VibeBoardClientError) {
            connectionError = { code: error.code, message: error.message };
          } else {
            connectionError = {
              code: 'VAULT_UNAVAILABLE',
              message: error instanceof Error ? error.message : 'Unable to read the Obsidian vault.',
            };
          }
        }
      }

      const structuredContent: Record<string, unknown> = {
        openId,
        explicitProjectRequested: Boolean(explicitProjectId),
        configured: true,
        config: publicConfig,
        vaultHealth,
        conversationService: conversationStatus,
        projects,
        selectedProjectId,
        board,
        focusedTicketKey: args.ticketKey ?? null,
        connectionError,
      };

      const summaryText = connectionError
        ? `Opened VibeBoard (${publicConfig.vaultPath}) with connection issue (${connectionError.code}): ${connectionError.message}`
        : `Opened VibeBoard (${publicConfig.vaultPath}): ${projects.length} project(s) loaded${selectedProjectId ? `, active board ${selectedProjectId}` : ''}.`;

      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent,
      };
    },
  );

  // App-only tools (hidden from model; callable only by the MCP App iframe)
  server.registerTool(
    'app_get_config',
    {
      title: 'Get VibeBoard Config',
      description:
        'Read local Obsidian vault config, vault health (Google Drive conflicts), and Antigravity ConversationService availability.',
      inputSchema: {},
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async () => {
      const publicConfig = toPublicConfig(await loadConfig(configOptions));
      const conversationServiceStatus = await getConversationStatusWithWorkspace();
      let vaultHealth: VaultHealth | null = null;
      if (publicConfig.vaultPath) {
        try {
          const probe = await client.testConnection();
          vaultHealth = probe.ok ? probe.health : (probe.health ?? null);
        } catch {
          vaultHealth = null;
        }
      }
      const structuredContent: Record<string, unknown> = {
        config: publicConfig,
        vaultHealth,
        conversationService: conversationServiceStatus,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        structuredContent,
      };
    },
  );

  server.registerTool(
    'app_save_config',
    {
      title: 'Save VibeBoard Config',
      description: 'Persist the local Obsidian vaultPath and/or lastProjectId to ${PLUGIN_DATA}/config.json.',
      inputSchema: {
        vaultPath: z.string().optional(),
        lastProjectId: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        await saveConfig(
          {
            ...(args.vaultPath !== undefined ? { vaultPath: args.vaultPath } : {}),
            ...(args.lastProjectId !== undefined ? { lastProjectId: args.lastProjectId } : {}),
          },
          configOptions,
        );
        const publicConfig = toPublicConfig(await loadConfig(configOptions));
        const structuredContent: Record<string, unknown> = {
          saved: true,
          config: publicConfig,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_test_connection',
    {
      title: 'Test Obsidian Vault',
      description:
        'Verify the local Obsidian vault path is readable/writable and report Google Drive conflict copies.',
      inputSchema: {
        vaultPath: z.string().optional(),
        createIfMissing: z
          .boolean()
          .optional()
          .describe('Create the vault folder (and overview base) when missing'),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const testClient =
        args.vaultPath !== undefined
          ? new VibeBoardClient({
              ...configOptions,
              ...(options.clientOptions ?? {}),
              vaultPath: args.vaultPath,
            })
          : client;

      const result = await testClient.testConnection({
        ...(args.vaultPath !== undefined ? { vaultPath: args.vaultPath } : {}),
        ...(args.createIfMissing !== undefined ? { createIfMissing: args.createIfMissing } : {}),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_create_project',
    {
      title: 'Create VibeBoard Project',
      description: 'Create a new project folder in the local Obsidian vault.',
      inputSchema: {
        name: z.string().describe('Project display name'),
        keyPrefix: z.string().optional().describe('Ticket key prefix (default VB)'),
        description: z.string().optional(),
        repoPath: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const project = await client.createProject({
          name: args.name,
          ...(args.keyPrefix !== undefined ? { keyPrefix: args.keyPrefix } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.repoPath !== undefined ? { repoPath: args.repoPath } : {}),
        });
        const structuredContent: Record<string, unknown> = { created: true, project };
        return {
          content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_start_fresh_chat',
    {
      title: 'Start Fresh Antigravity Chat',
      description: 'Create a new Antigravity conversation via local Language Server ConversationService.',
      inputSchema: {
        title: z.string(),
        prompt: z.union([z.string(), z.array(z.object({ text: z.string() }))]).optional(),
        model: z.string().optional(),
        projectId: z.string().optional(),
        environmentId: z.string().optional(),
        tags: z.array(z.string()).optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const result = await conversationService.startFreshChat({
        title: args.title,
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        ...(args.environmentId !== undefined ? { environmentId: args.environmentId } : {}),
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
      });
      return {
        ...(result.ok ? {} : { isError: true }),
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_rename_conversation',
    {
      title: 'Rename Antigravity Conversation',
      description: 'Rename the current or specified Antigravity conversation via ConversationService.',
      inputSchema: {
        title: z.string(),
        conversationId: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const result = await conversationService.renameConversation({
        title: args.title,
        allowLatestFallback: true,
        ...(args.conversationId !== undefined ? { conversationId: args.conversationId } : {}),
      });
      return {
        ...(result.ok ? {} : { isError: true }),
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_delete_sprint',
    {
      title: 'Delete Sprint',
      description:
        'Delete a sprint in a project in the local Obsidian vault, optionally moving or deleting assigned tickets.',
      inputSchema: {
        projectId: z.string(),
        sprintId: z.string(),
        ticketAction: z.enum(SPRINT_DELETE_TICKET_ACTION_ENUM).optional(),
        confirmName: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const result = await client.deleteSprint(args.projectId, args.sprintId, {
          ...(args.ticketAction !== undefined ? { ticketAction: args.ticketAction } : {}),
          ...(args.confirmName !== undefined ? { confirmName: args.confirmName } : {}),
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: { ...result },
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_link_project_workspace',
    {
      title: 'Link Project Workspace',
      description:
        'Bind a VibeBoard project to the current Antigravity workspace project ID (and optional repoPath).',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        antigravityProjectId: z
          .string()
          .optional()
          .describe('Antigravity project ID (defaults to ANTIGRAVITY_PROJECT_ID)'),
        repoPath: z.string().optional().describe('Optional workspace repo path to remember'),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        if (args.repoPath !== undefined && !args.repoPath.trim()) {
          return formatJsonResult(
            {
              ok: false,
              code: 'VALIDATION_ERROR',
              message: 'repoPath must be non-empty when provided.',
            },
            true,
          );
        }

        const targetAgProjectId =
          args.antigravityProjectId?.trim() ||
          conversationService.getEnvironmentStatus().projectId?.trim() ||
          undefined;
        const targetRepoPath = args.repoPath?.trim() || undefined;

        if (!targetAgProjectId && !targetRepoPath) {
          return formatJsonResult(
            {
              ok: false,
              code: 'LS_UNAVAILABLE',
              message:
                'Cannot link workspace: ANTIGRAVITY_PROJECT_ID is not available in the current environment.',
              missing: ['ANTIGRAVITY_PROJECT_ID'],
            },
            true,
          );
        }

        const res = await client.linkProjectWorkspace({
          projectId: args.projectId,
          ...(targetAgProjectId ? { antigravityProjectId: targetAgProjectId } : {}),
          ...(targetRepoPath ? { repoPath: targetRepoPath } : {}),
        });

        return formatJsonResult({ ok: true, linked: true, project: res.project });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_start_run',
    {
      title: 'Start Autonomous Run',
      description:
        'Start an autonomous ticket or sprint run: persist run state, build the runner prompt, and spawn a fresh Antigravity chat.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        scope: z.enum(RUN_SCOPE_ENUM).describe('Run scope: ticket or sprint'),
        ticketKey: z.string().optional().describe('Ticket key (required when scope is ticket)'),
        sprintId: z.string().optional().describe('Sprint ID (required when scope is sprint)'),
        maxRollovers: z.number().int().min(0).optional(),
        model: z.string().optional(),
        antigravityProjectId: z.string().optional(),
        currentRepoPath: z.string().optional(),
        confirmWorkspaceMismatch: z.boolean().optional(),
        resumeContext: z.string().optional(),
        spawnMode: z
          .enum(['ls', 'host_message'])
          .optional()
          .describe(
            'Spawn transport: ls (default, Language Server HTTP) or host_message (MCP App sendMessage target:new)',
          ),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const isHostMessageSpawn = args.spawnMode === 'host_message';
        const envStatus = conversationService.getEnvironmentStatus();
        if (!isHostMessageSpawn && !envStatus.available) {
          return formatJsonResult(
            {
              ok: false,
              code: 'LS_UNAVAILABLE',
              message: `Antigravity Language Server is unavailable (missing ${envStatus.missing.join(', ')}).`,
              missing: envStatus.missing,
            },
            true,
          );
        }

        const board = await client.getBoard({ projectId: args.projectId, includeLogs: false });
        if ('unchanged' in board) {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Board for ${args.projectId} is unchanged; cannot start a run from a version-only snapshot.`,
            },
            true,
          );
        }

        const binding = checkWorkspaceBinding({
          project: board.project,
          envStatus,
          requireLinked: !isHostMessageSpawn,
          ...(args.antigravityProjectId !== undefined
            ? { targetAntigravityProjectId: args.antigravityProjectId }
            : {}),
          currentRepoPath:
            args.currentRepoPath ?? (await detectCurrentWorkspaceRepoPath(server, env)) ?? undefined,
          ...(args.confirmWorkspaceMismatch !== undefined
            ? { confirmWorkspaceMismatch: args.confirmWorkspaceMismatch }
            : {}),
          env,
        });
        if (!binding.ok) {
          return formatJsonResult(binding as unknown as Record<string, unknown>, true);
        }

        const started = await client.startRun({
          projectId: board.project.id,
          scope: args.scope as RunScope,
          ...(args.ticketKey !== undefined ? { ticketKey: args.ticketKey } : {}),
          ...(args.sprintId !== undefined ? { sprintId: args.sprintId } : {}),
          ...(args.maxRollovers !== undefined ? { maxRollovers: args.maxRollovers } : {}),
        });

        const built = buildRunPrompt({
          board,
          run: started.activeRun,
          ...(args.ticketKey !== undefined ? { targetTicketKey: args.ticketKey } : {}),
          ...(args.resumeContext !== undefined ? { resumeContext: args.resumeContext } : {}),
        });

        // Host-message spawn mode: the MCP App spawns the chat via sendMessage(target: 'new')
        // and attaches the returned conversationId with update_run_state afterwards.
        if (isHostMessageSpawn) {
          return formatJsonResult({
            ok: true,
            needsHostSpawn: true,
            spawnMode: 'host_message',
            activeRun: started.activeRun,
            runnableTicketKeys: started.runnableTicketKeys,
            title: built.title,
            prompt: built.prompt,
          });
        }

        const rollback = async (): Promise<void> => {
          try {
            await client.updateRunState({
              projectId: board.project.id,
              runId: started.activeRun.runId,
              status: 'stopped',
            });
          } catch {
            // Best-effort rollback.
          }
          try {
            await client.dismissRun({ projectId: board.project.id, runId: started.activeRun.runId });
          } catch {
            // Best-effort rollback.
          }
        };

        let spawnResult: Awaited<ReturnType<ConversationServiceClient['startFreshChat']>>;
        try {
          spawnResult = await conversationService.startFreshChat({
            title: built.title,
            prompt: built.prompt,
            model: args.model ?? DEFAULT_ORCHESTRATOR_MODEL,
            fallbackModel: FALLBACK_ORCHESTRATOR_MODEL,
            ...(binding.targetAntigravityProjectId
              ? { projectId: binding.targetAntigravityProjectId }
              : {}),
            tags: ['vibeboard-runner', `vibeboard-run:${started.activeRun.runId}`],
          });
        } catch (error) {
          await rollback();
          return formatErrorResult(error);
        }

        if (!spawnResult.ok) {
          await rollback();
          return formatJsonResult(spawnResult as unknown as Record<string, unknown>, true);
        }

        const updated = await client.updateRunState({
          projectId: board.project.id,
          runId: started.activeRun.runId,
          conversationId: spawnResult.conversation.id,
        });

        return formatJsonResult({
          ok: true,
          activeRun: updated.activeRun,
          runnableTicketKeys: started.runnableTicketKeys,
          conversation: spawnResult.conversation,
          ...(spawnResult.modelFallbackUsed && spawnResult.resolvedModel
            ? { resolvedModel: spawnResult.resolvedModel, modelFallbackUsed: true }
            : {}),
          prompt: built.prompt,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_stop_run',
    {
      title: 'Stop Autonomous Run',
      description:
        'Request the active autonomous run to stop. Paused runs (or immediate stops) transition straight to stopped.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        runId: z.string().optional(),
        immediate: z.boolean().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const { projectId: resolvedProjectId, activeRun } = await client.getRunState({
          projectId: args.projectId,
        });

        if (!activeRun) {
          return formatJsonResult(
            {
              ok: false,
              code: 'NOT_FOUND',
              message: `No active run found for project ${resolvedProjectId}.`,
            },
            true,
          );
        }

        if (args.runId !== undefined && args.runId.trim() !== activeRun.runId) {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Active run mismatch: expected ${args.runId.trim()}, found ${activeRun.runId}.`,
              activeRunId: activeRun.runId,
            },
            true,
          );
        }

        if (activeRun.status === 'paused' || args.immediate === true) {
          const updated = await client.updateRunState({
            projectId: resolvedProjectId,
            runId: activeRun.runId,
            stopRequested: true,
            status: 'stopped',
          });
          return formatJsonResult({ ok: true, activeRun: updated.activeRun });
        }

        if (activeRun.status === 'running') {
          const updated = await client.updateRunState({
            projectId: resolvedProjectId,
            runId: activeRun.runId,
            stopRequested: true,
          });
          return formatJsonResult({ ok: true, activeRun: updated.activeRun });
        }

        return formatJsonResult({ ok: true, activeRun });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_resume_run',
    {
      title: 'Resume Autonomous Run',
      description:
        'Resume a paused or stopped autonomous run: clear transient parked items, rebuild the prompt, and spawn a fresh Antigravity chat.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        runId: z.string().optional(),
        resumeContext: z.string().optional(),
        clearParkedTicketKeys: z.array(z.string()).optional(),
        clearAllParked: z.boolean().optional(),
        resetRolloverCount: z.boolean().optional(),
        maxRollovers: z.number().int().min(0).optional(),
        model: z.string().optional(),
        antigravityProjectId: z.string().optional(),
        currentRepoPath: z.string().optional(),
        confirmWorkspaceMismatch: z.boolean().optional(),
        spawnMode: z
          .enum(['ls', 'host_message'])
          .optional()
          .describe(
            'Spawn transport: ls (default, Language Server HTTP) or host_message (MCP App sendMessage target:new)',
          ),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const isHostMessageSpawn = args.spawnMode === 'host_message';
        const envStatus = conversationService.getEnvironmentStatus();
        if (!isHostMessageSpawn && !envStatus.available) {
          return formatJsonResult(
            {
              ok: false,
              code: 'LS_UNAVAILABLE',
              message: `Antigravity Language Server is unavailable (missing ${envStatus.missing.join(', ')}).`,
              missing: envStatus.missing,
            },
            true,
          );
        }

        const board = await client.getBoard({ projectId: args.projectId, includeLogs: false });
        if ('unchanged' in board) {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Board for ${args.projectId} is unchanged; cannot resume a run from a version-only snapshot.`,
            },
            true,
          );
        }

        const activeRun = board.activeRun;
        if (!activeRun) {
          return formatJsonResult(
            {
              ok: false,
              code: 'NOT_FOUND',
              message: `No active run found for project ${board.project.id}.`,
            },
            true,
          );
        }

        if (args.runId !== undefined && args.runId.trim() !== activeRun.runId) {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Active run mismatch: expected ${args.runId.trim()}, found ${activeRun.runId}.`,
              activeRunId: activeRun.runId,
            },
            true,
          );
        }

        if (activeRun.status === 'running') {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Run ${activeRun.runId} is already running.`,
              activeRunId: activeRun.runId,
            },
            true,
          );
        }

        if (activeRun.status === 'completed') {
          return formatJsonResult(
            {
              ok: false,
              code: 'VALIDATION_ERROR',
              message: `Run ${activeRun.runId} is already completed and cannot be resumed.`,
              activeRunId: activeRun.runId,
            },
            true,
          );
        }

        const binding = checkWorkspaceBinding({
          project: board.project,
          envStatus,
          requireLinked: !isHostMessageSpawn,
          ...(args.antigravityProjectId !== undefined
            ? { targetAntigravityProjectId: args.antigravityProjectId }
            : {}),
          currentRepoPath:
            args.currentRepoPath ?? (await detectCurrentWorkspaceRepoPath(server, env)) ?? undefined,
          ...(args.confirmWorkspaceMismatch !== undefined
            ? { confirmWorkspaceMismatch: args.confirmWorkspaceMismatch }
            : {}),
          env,
        });
        if (!binding.ok) {
          return formatJsonResult(binding as unknown as Record<string, unknown>, true);
        }

        const TRANSIENT_KINDS: readonly RunPausedItemKind[] = ['chat_ended', 'rollover_limit'];

        let keysToClear: string[] = [];
        if (args.clearAllParked === true) {
          const distinct = new Set<string>();
          for (const item of activeRun.pausedItems) {
            const key = item.ticketKey?.trim();
            if (key) distinct.add(key);
          }
          keysToClear = [...distinct];
        } else if (args.clearParkedTicketKeys !== undefined) {
          const distinct = new Set<string>();
          for (const raw of args.clearParkedTicketKeys) {
            const key = raw.trim();
            if (key) distinct.add(key);
          }
          keysToClear = [...distinct];
        } else {
          const kindsByTicket = new Map<string, RunPausedItemKind[]>();
          for (const item of activeRun.pausedItems) {
            const key = item.ticketKey?.trim();
            if (!key) continue;
            const existing = kindsByTicket.get(key);
            if (existing) existing.push(item.kind);
            else kindsByTicket.set(key, [item.kind]);
          }
          for (const [key, kinds] of kindsByTicket) {
            if (kinds.every((kind) => TRANSIENT_KINDS.includes(kind))) {
              keysToClear.push(key);
            }
          }
        }

        const clearedUpper = keysToClear.map((key) => key.toUpperCase());
        const projectedPausedItems: RunPausedItem[] = activeRun.pausedItems.filter((item) => {
          const itemTicketKey = item.ticketKey?.trim().toUpperCase();
          if (itemTicketKey && clearedUpper.includes(itemTicketKey)) return false;
          const itemTaskKey = item.taskKey?.trim().toUpperCase();
          if (itemTaskKey) {
            for (const cleared of clearedUpper) {
              if (itemTaskKey === cleared || itemTaskKey.startsWith(cleared + '.T')) return false;
            }
          }
          return true;
        });

        const projectedRun: ActiveRun = { ...activeRun, pausedItems: projectedPausedItems };

        let nextCurrentTicketKey: string | undefined;
        let targetTicketKey: string | undefined;

        if (projectedRun.scope === 'sprint') {
          if (!projectedRun.sprintId) {
            return formatJsonResult(
              {
                ok: false,
                code: 'VALIDATION_ERROR',
                message: `Run ${activeRun.runId} is a sprint run without a sprintId.`,
              },
              true,
            );
          }
          const queue = computeSprintRunQueue(board.tickets, projectedRun.sprintId, []);
          if (queue.runnableTickets.length === 0) {
            return formatJsonResult(
              {
                ok: false,
                code: 'VALIDATION_ERROR',
                message: `No runnable ready/in_progress tickets remain in sprint ${projectedRun.sprintId}.`,
                sprintId: projectedRun.sprintId,
                blockedCount: queue.blockedTickets.length,
                completedCount: queue.completedCount,
              },
              true,
            );
          }
          nextCurrentTicketKey = queue.runnableTickets[0]?.ticketKey;
          targetTicketKey = nextCurrentTicketKey;
        } else {
          const ticketRef = projectedRun.ticketKey ?? projectedRun.currentTicketKey;
          if (!ticketRef) {
            return formatJsonResult(
              {
                ok: false,
                code: 'VALIDATION_ERROR',
                message: `Run ${activeRun.runId} is a ticket run without a ticketKey.`,
              },
              true,
            );
          }
          const targetTicket = board.tickets.find(
            (t) =>
              t.ticketKey === ticketRef ||
              t.id === ticketRef ||
              t.ticketKey.toUpperCase() === ticketRef.toUpperCase(),
          );
          if (!targetTicket) {
            return formatJsonResult(
              {
                ok: false,
                code: 'NOT_FOUND',
                message: `Ticket not found: ${ticketRef}`,
              },
              true,
            );
          }
          if (targetTicket.status !== 'ready' && targetTicket.status !== 'in_progress') {
            return formatJsonResult(
              {
                ok: false,
                code: 'VALIDATION_ERROR',
                message: `Ticket ${targetTicket.ticketKey} is not runnable (status: ${targetTicket.status}; expected ready or in_progress).`,
                ticketKey: targetTicket.ticketKey,
                status: targetTicket.status,
              },
              true,
            );
          }
          nextCurrentTicketKey = targetTicket.ticketKey;
          targetTicketKey = targetTicket.ticketKey;
        }

        const nextMaxRollovers = args.maxRollovers ?? activeRun.maxRollovers;
        const nextRolloverCount =
          args.resetRolloverCount === true || activeRun.rolloverCount >= nextMaxRollovers
            ? 0
            : activeRun.rolloverCount;

        const built = buildRunPrompt({
          board,
          run: {
            ...projectedRun,
            rolloverCount: nextRolloverCount,
            maxRollovers: nextMaxRollovers,
            ...(nextCurrentTicketKey ? { currentTicketKey: nextCurrentTicketKey } : {}),
          },
          ...(targetTicketKey !== undefined ? { targetTicketKey } : {}),
          ...(args.resumeContext !== undefined ? { resumeContext: args.resumeContext } : {}),
        });

        // Host-message spawn mode: the MCP App spawns the chat via sendMessage(target: 'new').
        // Transition the run to running BEFORE returning so the spawned chat cannot observe a
        // stale paused/stopped status when it immediately calls get_run_state.
        if (isHostMessageSpawn) {
          for (const extraKey of keysToClear.slice(1)) {
            await client.updateRunState({
              projectId: board.project.id,
              runId: activeRun.runId,
              clearParkedTicketKey: extraKey,
            });
          }

          const updated = await client.updateRunState({
            projectId: board.project.id,
            runId: activeRun.runId,
            status: 'running',
            stopRequested: false,
            rolloverCount: nextRolloverCount,
            ...(args.maxRollovers !== undefined ? { maxRollovers: args.maxRollovers } : {}),
            ...(nextCurrentTicketKey ? { currentTicketKey: nextCurrentTicketKey } : {}),
            ...(keysToClear[0] ? { clearParkedTicketKey: keysToClear[0] } : {}),
          });

          return formatJsonResult({
            ok: true,
            needsHostSpawn: true,
            spawnMode: 'host_message',
            previousStatus: activeRun.status,
            activeRun: updated.activeRun,
            title: built.title,
            prompt: built.prompt,
          });
        }

        const spawnResult = await conversationService.startFreshChat({
          title: built.title,
          prompt: built.prompt,
          model: args.model ?? DEFAULT_ORCHESTRATOR_MODEL,
          fallbackModel: FALLBACK_ORCHESTRATOR_MODEL,
          ...(binding.targetAntigravityProjectId
            ? { projectId: binding.targetAntigravityProjectId }
            : {}),
          tags: ['vibeboard-runner', `vibeboard-run:${activeRun.runId}`],
        });

        if (!spawnResult.ok) {
          return formatJsonResult(spawnResult as unknown as Record<string, unknown>, true);
        }

        // Clear any additional parked keys beyond the first (updateRunState clears one per call).
        for (const extraKey of keysToClear.slice(1)) {
          await client.updateRunState({
            projectId: board.project.id,
            runId: activeRun.runId,
            clearParkedTicketKey: extraKey,
          });
        }

        const updated = await client.updateRunState({
          projectId: board.project.id,
          runId: activeRun.runId,
          status: 'running',
          stopRequested: false,
          conversationId: spawnResult.conversation.id,
          rolloverCount: nextRolloverCount,
          ...(args.maxRollovers !== undefined ? { maxRollovers: args.maxRollovers } : {}),
          ...(nextCurrentTicketKey ? { currentTicketKey: nextCurrentTicketKey } : {}),
          ...(keysToClear[0] ? { clearParkedTicketKey: keysToClear[0] } : {}),
        });

        return formatJsonResult({
          ok: true,
          activeRun: updated.activeRun,
          conversation: spawnResult.conversation,
          ...(spawnResult.modelFallbackUsed && spawnResult.resolvedModel
            ? { resolvedModel: spawnResult.resolvedModel, modelFallbackUsed: true }
            : {}),
          prompt: built.prompt,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_dismiss_run',
    {
      title: 'Dismiss Autonomous Run',
      description: 'Dismiss (remove) the stored active run for a project.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        runId: z.string().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const result = await client.dismissRun({
          projectId: args.projectId,
          ...(args.runId !== undefined ? { runId: args.runId } : {}),
        });
        return formatJsonResult({ ok: true, ...result });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  // Model + App visible local Obsidian vault MCP tools
  const registerProxyTool = (
    name: string,
    description: string,
    inputSchema: Record<string, z.ZodTypeAny>,
  ) => {
    server.registerTool(
      name,
      {
        description,
        inputSchema,
      },
      async (args: Record<string, unknown>) => {
        try {
          const result = await client.callTool(name, args);
          return formatToolResult(result);
        } catch (error) {
          return formatErrorResult(error);
        }
      },
    );
  };

  registerProxyTool('list_projects', 'List accessible VibeBoard projects.', {});

  server.registerTool(
    'get_board',
    {
      description: 'Get full board snapshot (project, sprints, tickets, logs) for a project.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        ifVersion: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            'Optional board_version from a previous snapshot; returns { unchanged: true, version } without querying board rows when unchanged.',
          ),
        includeLogs: z
          .boolean()
          .optional()
          .describe('Include recent ticket logs (default true). Pass false to skip querying ticket_logs.'),
      },
    },
    async (args) => {
      try {
        await reconcileActiveRunSafe(args.projectId);
        const result = await client.callTool('get_board', {
          projectId: args.projectId,
          ...(args.ifVersion !== undefined ? { ifVersion: args.ifVersion } : {}),
          ...(args.includeLogs !== undefined ? { includeLogs: args.includeLogs } : {}),
        });
        return formatToolResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  registerProxyTool('list_tasks', 'List slim TaskSummary[] items without specs or logs.', {
    projectId: z.string().optional(),
    sprintId: z.string().optional(),
    ticketKey: z.string().optional(),
    status: z.enum(TICKET_STATUS_ENUM).optional(),
    isDone: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
  });

  server.registerTool(
    'app_update_task',
    {
      title: 'UI Update Task (Human Actor)',
      description:
        'App-only update_task endpoint for human clicks in the VibeBoard pane; bypasses agent-only factory gates.',
      inputSchema: {
        ticketKey: z.string().optional(),
        taskKey: z.string().optional(),
        claim: z.boolean().optional(),
        claimedBy: z.string().nullable().optional(),
        status: z.enum(TICKET_STATUS_ENUM).optional(),
        isDone: z.boolean().optional(),
        sprintId: z.string().nullable().optional(),
        handoffDelta: z.string().optional(),
        comment: z.string().optional(),
        prUrl: z.string().optional(),
        forceOverride: z.boolean().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const res = await client.updateTask(args, 'ui');
        return formatJsonResult(res as unknown as Record<string, unknown>);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'app_update_factory_settings',
    {
      title: 'Update Factory Settings',
      description: 'Update project factoryPolicy (standard/strict), gitIsolationMode, and baseBranch.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        factoryPolicy: z.enum(['standard', 'strict']).optional(),
        gitIsolationMode: z.enum(['none', 'branch', 'worktree']).optional(),
        baseBranch: z.string().nullable().optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      try {
        const res = await client.updateProjectFactorySettings({
          projectId: args.projectId,
          ...(args.factoryPolicy !== undefined
            ? { factoryPolicy: args.factoryPolicy as FactoryPolicy }
            : {}),
          ...(args.gitIsolationMode !== undefined
            ? { gitIsolationMode: args.gitIsolationMode as GitIsolationMode }
            : {}),
          ...(args.baseBranch !== undefined ? { baseBranch: args.baseBranch } : {}),
        });
        return formatJsonResult({ ok: true, ...res });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  registerProxyTool(
    'get_ticket_spec',
    'Get hydrated prompt with Sprint Invariants, target task, and upstream handoff_deltas. Coding executors must leave includeHoldouts false/omitted.',
    {
      taskKey: z.string().optional().describe('Task key (e.g. VB-1.T1) or task ID'),
      ticketKey: z.string().optional().describe('Ticket key (e.g. VB-1) or ticket ID'),
      includeHoldouts: z
        .boolean()
        .optional()
        .describe('Verifier-only flag to reveal hidden Holdout Scenarios (default false).'),
    },
  );

  registerProxyTool(
    'update_task',
    'Batch update claim/release, status, isDone, handoffDelta, comment, and prUrl.',
    {
      ticketKey: z.string().optional(),
      taskKey: z.string().optional(),
      claim: z.boolean().optional(),
      claimedBy: z.string().nullable().optional(),
      status: z.enum(TICKET_STATUS_ENUM).optional(),
      isDone: z.boolean().optional(),
      sprintId: z.string().nullable().optional(),
      handoffDelta: z.string().optional(),
      comment: z.string().optional(),
      prUrl: z.string().optional(),
      verifyReceiptId: z.string().optional().describe('Optional run_verify receipt ID'),
      currentDiffHash: z.string().optional().describe('Optional git diff hash for staleness check'),
      forceOverride: z.boolean().optional(),
    },
  );

  registerProxyTool(
    'get_holdout_spec',
    'Read hidden holdout scenarios for a ticket (intended for Orchestrator/Verifier after implementation).',
    {
      ticketKey: z.string().describe('Ticket key (e.g. VB-1)'),
    },
  );

  registerProxyTool(
    'set_holdout_spec',
    'Create or update hidden holdout scenarios in vault Scenarios/<ticketKey>.md.',
    {
      ticketKey: z.string().describe('Ticket key (e.g. VB-1)'),
      scenarios: z.array(z.string()).describe('Hidden behavioral scenario assertions'),
      verifyCommand: z.string().optional().describe('Optional holdout verification command'),
      requireSatisfactionJudge: z
        .boolean()
        .optional()
        .describe('Require independent satisfaction judge score/review (default true for [UXUI])'),
    },
  );

  registerProxyTool(
    'record_holdout_result',
    'Record independent holdout verification or [UXUI] satisfaction judge result for a ticket.',
    {
      ticketKey: z.string().describe('Ticket key (e.g. VB-1)'),
      status: z.enum(['passed', 'failed']),
      summary: z.string().describe('Concise verification or satisfaction evaluation summary'),
      satisfactionScore: z.number().min(0).max(100).optional(),
      gitSha: z.string().optional(),
      receiptId: z.string().optional(),
    },
  );

  registerProxyTool(
    'get_sprint_scorecard',
    'Get Factory Scorecard metrics (First-Pass Verify %, Holdout %, Autonomy %, Rollovers/Ticket, park breakdown) and optional Sprint Changelog preview.',
    {
      projectId: z.string().describe('Project ID, keyPrefix, or slug'),
      sprintId: z.string().optional(),
      includeChangelogPreview: z.boolean().optional(),
    },
  );

  server.registerTool(
    'run_verify',
    {
      title: 'Run Mechanical Verification',
      description:
        'Execute a ticket/task/holdout Verify command inside project.repoPath, check git diff for test tampering, persist a VerifyReceipt, and update sprint telemetry.',
      inputSchema: {
        ticketKey: z.string().describe('Ticket key (e.g. VB-1)'),
        taskKey: z.string().optional().describe('Optional task key (e.g. VB-1.T1)'),
        scope: z.enum(['task', 'ticket', 'holdout']).optional().default('task'),
        commandOverride: z.string().optional(),
        timeoutSec: z.number().int().min(5).max(600).optional().default(120),
        acknowledgeTestChangesReason: z
          .string()
          .optional()
          .describe('Required in strict mode when test-tampering warnings are detected'),
      },
    },
    async (args) => {
      try {
        const ticketSpec = await client.getHoldoutSpec({ ticketKey: args.ticketKey });
        const board = await client.getBoard({
          projectId: ticketSpec.projectId,
          includeLogs: false,
        });
        if ('unchanged' in board) {
          return formatJsonResult(
            { ok: false, code: 'CONFLICT', message: 'Could not load board for project.' },
            true,
          );
        }
        const ticket = board.tickets.find(
          (t) => t.ticketKey.toUpperCase() === ticketSpec.ticketKey.toUpperCase(),
        );
        if (!ticket) {
          return formatJsonResult(
            { ok: false, code: 'NOT_FOUND', message: `Ticket not found: ${args.ticketKey}` },
            true,
          );
        }
        const repoPath = board.project.repoPath?.trim();
        if (!repoPath) {
          return formatJsonResult(
            {
              ok: false,
              code: 'REPO_NOT_LINKED',
              message: `Project ${board.project.keyPrefix} has no repoPath linked; link workspace first.`,
            },
            true,
          );
        }

        const command =
          args.commandOverride?.trim() ||
          (args.scope === 'holdout' ? ticketSpec.holdoutSpec?.verifyCommand : ticket.verify)?.trim();
        if (!command) {
          return formatJsonResult(
            {
              ok: false,
              code: 'VALIDATION_ERROR',
              message: `No verify command found for ${ticket.ticketKey} (scope: ${args.scope}).`,
            },
            true,
          );
        }

        const [execRes, fingerprint, tamper] = await Promise.all([
          executeVerifyCommand({ repoPath, command, timeoutMs: (args.timeoutSec ?? 120) * 1000 }),
          computeGitTreeFingerprint(repoPath),
          detectTestTampering(repoPath),
        ]);

        const isStrict = board.project.factoryPolicy === 'strict';
        const tamperBlocked =
          isStrict && tamper.suspicious && !args.acknowledgeTestChangesReason?.trim();
        const passed = execRes.passed && !tamperBlocked;

        const receipt = await client.recordVerifyReceipt({
          projectId: board.project.id,
          ticketKey: ticket.ticketKey,
          ...(args.taskKey ? { taskKey: args.taskKey } : {}),
          scope: args.scope ?? 'task',
          command,
          exitCode: execRes.exitCode,
          passed,
          ...(fingerprint.gitHead ? { gitHead: fingerprint.gitHead } : {}),
          ...(fingerprint.diffHash ? { diffHash: fingerprint.diffHash } : {}),
          tamperWarnings: tamper.warnings,
          ...(args.acknowledgeTestChangesReason?.trim()
            ? { acknowledgedTamperReason: args.acknowledgeTestChangesReason.trim() }
            : {}),
          outputTail: execRes.outputTail,
        });

        return formatJsonResult({
          ok: passed,
          ...(tamperBlocked ? { code: 'TEST_TAMPERING_DETECTED' } : {}),
          passed,
          exitCode: execRes.exitCode,
          timedOut: execRes.timedOut,
          durationMs: execRes.durationMs,
          receiptId: receipt.receiptId,
          gitHead: receipt.gitHead,
          diffHash: receipt.diffHash,
          tamperWarnings: tamper.warnings,
          outputTail: execRes.outputTail,
          ...(args.scope === 'holdout' && ticketSpec.holdoutSpec
            ? {
                holdoutScenarios: ticketSpec.holdoutSpec.scenarios,
                requireSatisfactionJudge: ticketSpec.holdoutSpec.requireSatisfactionJudge,
              }
            : {}),
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'prepare_ticket_branch',
    {
      title: 'Prepare Ticket Branch / Worktree',
      description:
        'Create or switch to an isolated vb/<ticketKey> branch or git worktree for a ticket run.',
      inputSchema: {
        projectId: z.string().optional(),
        ticketKey: z.string().describe('Ticket key (e.g. VB-1)'),
        modeOverride: z.enum(['none', 'branch', 'worktree']).optional(),
        baseBranch: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const info = await client.getHoldoutSpec({ ticketKey: args.ticketKey });
        const projectId = args.projectId ?? info.projectId;
        const board = await client.getBoard({ projectId, includeLogs: false });
        if ('unchanged' in board) {
          return formatJsonResult(
            { ok: false, code: 'CONFLICT', message: 'Could not load board for project.' },
            true,
          );
        }
        const repoPath = board.project.repoPath?.trim();
        if (!repoPath) {
          return formatJsonResult(
            {
              ok: false,
              code: 'REPO_NOT_LINKED',
              message: `Project ${board.project.keyPrefix} has no repoPath linked.`,
            },
            true,
          );
        }
        const mode = args.modeOverride ?? resolveEffectiveGitIsolationMode(board.project);
        const result = await prepareTicketIsolation({
          repoPath,
          projectSlug: board.project.slug,
          ticketKey: info.ticketKey,
          mode,
          ...(args.baseBranch ?? board.project.baseBranch
            ? { baseBranch: args.baseBranch ?? board.project.baseBranch }
            : {}),
        });
        if (!result.ok) {
          return formatJsonResult(result as unknown as Record<string, unknown>, true);
        }
        if (board.activeRun && result.mode !== 'none') {
          await client.updateRunState({
            projectId: board.project.id,
            runId: board.activeRun.runId,
            setActiveBranch: {
              ticketKey: info.ticketKey,
              branch: result.branch,
              baseBranch: result.baseBranch,
              ...(result.worktreePath ? { worktreePath: result.worktreePath } : {}),
            },
          });
        }
        return formatJsonResult(result as unknown as Record<string, unknown>);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'merge_ticket_branch',
    {
      title: 'Merge Ticket Branch / Worktree',
      description:
        'Merge a verified vb/<ticketKey> branch back into baseBranch; aborts cleanly and reports MERGE_CONFLICT on conflicts.',
      inputSchema: {
        projectId: z.string().optional(),
        ticketKey: z.string().describe('Ticket key (e.g. VB-1)'),
        strategy: z.enum(['merge', 'ff-only']).optional().default('merge'),
      },
    },
    async (args) => {
      try {
        const info = await client.getHoldoutSpec({ ticketKey: args.ticketKey });
        const projectId = args.projectId ?? info.projectId;
        const board = await client.getBoard({ projectId, includeLogs: false });
        if ('unchanged' in board) {
          return formatJsonResult(
            { ok: false, code: 'CONFLICT', message: 'Could not load board for project.' },
            true,
          );
        }
        const repoPath = board.project.repoPath?.trim();
        if (!repoPath) {
          return formatJsonResult(
            {
              ok: false,
              code: 'REPO_NOT_LINKED',
              message: `Project ${board.project.keyPrefix} has no repoPath linked.`,
            },
            true,
          );
        }
        const branchRec = board.activeRun?.activeBranches?.[info.ticketKey.toUpperCase()];
        const branch = branchRec?.branch ?? `vb/${info.ticketKey.toLowerCase()}`;
        const baseBranch = branchRec?.baseBranch ?? board.project.baseBranch ?? 'main';

        const ticket = board.tickets.find(
          (t) => t.ticketKey.toUpperCase() === info.ticketKey.toUpperCase(),
        );
        if (board.project.factoryPolicy === 'strict' && ticket?.status !== 'done') {
          return formatJsonResult(
            {
              ok: false,
              code: 'MERGE_GATE_BLOCKED',
              message: `Strict factory policy requires ${info.ticketKey} to pass verification and reach status 'done' before merging.`,
            },
            true,
          );
        }

        const result = await mergeTicketIsolation({
          repoPath,
          branch,
          baseBranch,
          ...(branchRec?.worktreePath ? { worktreePath: branchRec.worktreePath } : {}),
          strategy: args.strategy ?? 'merge',
        });
        if (!result.ok) {
          return formatJsonResult(result as unknown as Record<string, unknown>, true);
        }
        if (board.activeRun) {
          await client.updateRunState({
            projectId: board.project.id,
            runId: board.activeRun.runId,
            clearActiveBranchTicketKey: info.ticketKey,
          });
        }
        return formatJsonResult(result as unknown as Record<string, unknown>);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  registerProxyTool('add_task', 'Add a new subtask to an existing ticket.', {
    ticketKey: z.string().describe('Ticket key (e.g. VB-1) or ticket ID'),
    title: z.string().describe('Task title'),
  });

  registerProxyTool(
    'delete_task',
    'Delete a single subtask (never the parent ticket). Cleans dead blockedBy refs on siblings and other tickets. Requires explicit user confirmation first.',
    {
      taskKey: z.string().describe('Task key (e.g. VB-1.T2) or task ID'),
      ticketKey: z
        .string()
        .optional()
        .describe('Optional owning ticket key (e.g. VB-1); must match or the call fails'),
    },
  );

  registerProxyTool(
    'delete_ticket',
    'Delete a ticket note (and all its subtasks), cleaning downstream blockedBy refs. Tickets with tasks, in_progress/done status, or downstream blockers require confirmTicketKey.',
    {
      ticketKey: z.string().describe('Ticket key (e.g. VB-1) or ticket ID'),
      confirmTicketKey: z
        .string()
        .optional()
        .describe('Exact ticket key confirmation, required for non-empty or blocked/active tickets'),
    },
  );

  registerProxyTool('flag_blocker', 'Link an upstream blocker ticket with cycle detection.', {
    ticketKey: z.string(),
    blockedByTicketKey: z.string(),
    reason: z.string().optional(),
  });

  registerProxyTool('unflag_blocker', 'Remove an upstream blocker dependency link between two tickets.', {
    ticketKey: z.string(),
    blockedByTicketKey: z.string(),
  });

  registerProxyTool(
    'complete_sprint',
    'Mark an active sprint as completed without moving tickets or creating a next sprint.',
    {
      projectId: z.string().describe('Project ID, keyPrefix, or slug'),
      sprintId: z.string().optional().describe('Optional sprint ID (defaults to latest active sprint)'),
    },
  );

  registerProxyTool(
    'rename_sprint',
    'Rename an existing sprint in a project (works on any sprint status).',
    {
      projectId: z.string().describe('Project ID, keyPrefix, or slug'),
      sprintId: z.string().describe('Sprint ID to rename'),
      name: z.string().describe('New sprint name'),
    },
  );

  registerProxyTool(
    'rename_project',
    'Rename a project display name (slug and keyPrefix remain immutable).',
    {
      projectId: z.string().describe('Project ID, keyPrefix, or slug'),
      name: z.string().describe('New project display name'),
    },
  );

  registerProxyTool('import_handoff', 'Import or upsert handoff markdown into a project.', {
    projectId: z.string().describe('Project ID, keyPrefix, or slug'),
    markdown: z.string().describe('Handoff brief markdown'),
    targetStatus: z.string().optional().describe('Optional initial status'),
    upsert: z.boolean().optional().describe('Upsert matching tickets (default true)'),
    sprintId: z.string().nullable().optional().describe('Optional sprint ID override'),
    sprintName: z.string().optional().describe('Optional sprint name when creating a sprint'),
    sprintGoal: z.string().optional().describe('Optional sprint goal override'),
    harness: z.string().optional().describe('Optional source harness identifier'),
  });

  // Model + App visible autonomous runner tools
  server.registerTool(
    'get_run_state',
    {
      title: 'Get Autonomous Run State',
      description:
        'Read the active autonomous run for a project, reconciling crashed runs whose Antigravity chat has ended.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
      },
    },
    async (args) => {
      try {
        const result = await reconcileActiveRun(args.projectId);
        return formatJsonResult(result as unknown as Record<string, unknown>);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'update_run_state',
    {
      title: 'Update Autonomous Run State',
      description:
        'Update the active autonomous run: status, conversationId, rollover counters, current ticket, stop request, and parked items.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        runId: z.string().optional(),
        status: z.enum(RUN_STATUS_ENUM).optional(),
        conversationId: z.string().optional(),
        rolloverCount: z.number().int().min(0).optional(),
        incrementRollover: z.boolean().optional(),
        maxRollovers: z.number().int().min(0).optional(),
        currentTicketKey: z.string().nullable().optional(),
        stopRequested: z.boolean().optional(),
        parkItem: PARK_ITEM_INPUT_SCHEMA.optional(),
        clearParkedTicketKey: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const updated = await client.updateRunState({
          projectId: args.projectId,
          ...(args.runId !== undefined ? { runId: args.runId } : {}),
          ...(args.status !== undefined ? { status: args.status as RunStatus } : {}),
          ...(args.conversationId !== undefined ? { conversationId: args.conversationId } : {}),
          ...(args.rolloverCount !== undefined ? { rolloverCount: args.rolloverCount } : {}),
          ...(args.incrementRollover !== undefined
            ? { incrementRollover: args.incrementRollover }
            : {}),
          ...(args.maxRollovers !== undefined ? { maxRollovers: args.maxRollovers } : {}),
          ...(args.currentTicketKey !== undefined
            ? { currentTicketKey: args.currentTicketKey }
            : {}),
          ...(args.stopRequested !== undefined ? { stopRequested: args.stopRequested } : {}),
          ...(args.parkItem !== undefined
            ? {
                parkItem: {
                  ...(args.parkItem.ticketKey !== undefined
                    ? { ticketKey: args.parkItem.ticketKey }
                    : {}),
                  ...(args.parkItem.taskKey !== undefined
                    ? { taskKey: args.parkItem.taskKey }
                    : {}),
                  ...(args.parkItem.kind !== undefined
                    ? { kind: args.parkItem.kind as RunPausedItemKind }
                    : {}),
                  reason: args.parkItem.reason,
                  ...(args.parkItem.pausedAt !== undefined
                    ? { pausedAt: args.parkItem.pausedAt }
                    : {}),
                },
              }
            : {}),
          ...(args.clearParkedTicketKey !== undefined
            ? { clearParkedTicketKey: args.clearParkedTicketKey }
            : {}),
        });
        return formatJsonResult({ ok: true, activeRun: updated.activeRun });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  server.registerTool(
    'rollover_run_chat',
    {
      title: 'Rollover Autonomous Run Chat',
      description:
        'Roll the active autonomous run into a fresh Antigravity chat, incrementing the rollover counter and pausing at the rollover limit.',
      inputSchema: {
        projectId: z.string().describe('Project ID, keyPrefix, or slug'),
        runId: z.string().optional(),
        currentTicketKey: z.string().optional(),
        taskKey: z.string().optional(),
        resumeContext: z.string().optional(),
        model: z.string().optional(),
        tags: z.array(z.string()).optional(),
        confirmWorkspaceMismatch: z.boolean().optional(),
        prepareOnly: z
          .boolean()
          .optional()
          .describe(
            'When true, validate guards and return the hydrated rollover prompt without calling Language Server HTTP so the agent can spawn via run_command.',
          ),
      },
    },
    async (args) => {
      try {
        // (a) Load the board first; every guard below must pass before we spawn a chat.
        const board = await client.getBoard({ projectId: args.projectId, includeLogs: false });
        if ('unchanged' in board) {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Board for ${args.projectId} is unchanged; cannot roll over from a version-only snapshot.`,
            },
            true,
          );
        }

        // (b) Active run must exist and match the requested runId.
        const activeRun = board.activeRun;
        if (!activeRun) {
          return formatJsonResult(
            {
              ok: false,
              code: 'NOT_FOUND',
              message: `No active run found for project ${board.project.id}.`,
            },
            true,
          );
        }
        if (args.runId !== undefined && args.runId.trim() !== activeRun.runId) {
          return formatJsonResult(
            {
              ok: false,
              code: 'CONFLICT',
              message: `Active run mismatch: expected ${args.runId.trim()}, found ${activeRun.runId}.`,
              activeRunId: activeRun.runId,
            },
            true,
          );
        }

        const targetKey = args.currentTicketKey ?? activeRun.currentTicketKey ?? activeRun.ticketKey;

        // (c) A requested stop always wins over a rollover.
        if (activeRun.stopRequestedAt) {
          return formatJsonResult(
            {
              ok: false,
              code: 'STOP_REQUESTED',
              message: `Run ${activeRun.runId} has a pending stop request (${activeRun.stopRequestedAt}); refusing to roll over.`,
              activeRunId: activeRun.runId,
              stopRequestedAt: activeRun.stopRequestedAt,
              activeRun,
            },
            true,
          );
        }

        // (d) Only running runs may roll over.
        if (activeRun.status !== 'running') {
          return formatJsonResult(
            {
              ok: false,
              code: 'RUN_NOT_RUNNING',
              message: `Run ${activeRun.runId} is not running (status: ${activeRun.status}); refusing to roll over.`,
              activeRunId: activeRun.runId,
              status: activeRun.status,
              activeRun,
            },
            true,
          );
        }

        // (e) Rollover limit reached -> pause the run and report the limit.
        if (activeRun.rolloverCount >= activeRun.maxRollovers) {
          const paused = await client.updateRunState({
            projectId: board.project.id,
            runId: activeRun.runId,
            status: 'paused',
            parkItem: {
              ...(targetKey ? { ticketKey: targetKey } : {}),
              kind: 'rollover_limit',
              reason: `Rollover limit reached (${activeRun.rolloverCount}/${activeRun.maxRollovers}).`,
            },
          });
          return formatJsonResult(
            {
              ok: false,
              code: 'ROLLOVER_LIMIT_REACHED',
              message: `Rollover limit reached (${activeRun.rolloverCount}/${activeRun.maxRollovers}); run ${activeRun.runId} has been paused.`,
              rolloverCount: activeRun.rolloverCount,
              maxRollovers: activeRun.maxRollovers,
              activeRun: paused.activeRun,
            },
            true,
          );
        }

        // (f) Language Server must be reachable — unless the caller only wants the hydrated
        // prompt (prepareOnly) so the agent can spawn the chat itself via run_command.
        const envStatus = conversationService.getEnvironmentStatus();
        if (args.prepareOnly !== true && !envStatus.available) {
          return formatJsonResult(
            {
              ok: false,
              code: 'LS_UNAVAILABLE',
              message: `Antigravity Language Server is unavailable (missing ${envStatus.missing.join(', ')}).`,
              missing: envStatus.missing,
              canPrepareForShellSpawn: true,
            },
            true,
          );
        }

        // (g) Workspace binding guard.
        const binding = checkWorkspaceBinding({
          project: board.project,
          envStatus,
          requireLinked: false,
          currentRepoPath: (await detectCurrentWorkspaceRepoPath(server, env)) ?? undefined,
          ...(args.confirmWorkspaceMismatch !== undefined
            ? { confirmWorkspaceMismatch: args.confirmWorkspaceMismatch }
            : {}),
          env,
        });
        if (!binding.ok) {
          return formatJsonResult(binding as unknown as Record<string, unknown>, true);
        }

        // (h) Build the prompt for the projected (incremented) run state.
        const nextRun: ActiveRun = {
          ...activeRun,
          rolloverCount: activeRun.rolloverCount + 1,
          ...(args.currentTicketKey ? { currentTicketKey: args.currentTicketKey } : {}),
        };
        const built = buildRunPrompt({
          board,
          run: nextRun,
          ...(args.currentTicketKey !== undefined
            ? { targetTicketKey: args.currentTicketKey }
            : {}),
          ...(args.taskKey !== undefined ? { targetTaskKey: args.taskKey } : {}),
          ...(args.resumeContext !== undefined ? { resumeContext: args.resumeContext } : {}),
        });

        // (h2) Shell-spawn fallback: return the hydrated prompt WITHOUT touching rolloverCount.
        // The agent spawns the chat via run_command and only then calls
        // update_run_state({ incrementRollover: true, conversationId }).
        if (args.prepareOnly === true) {
          return formatJsonResult({
            ok: true,
            needsShellSpawn: true,
            projectId: board.project.id,
            runId: activeRun.runId,
            activeRun,
            nextRolloverCount: nextRun.rolloverCount,
            title: built.title,
            prompt: built.prompt,
            model: args.model ?? DEFAULT_ORCHESTRATOR_MODEL,
            fallbackModel: FALLBACK_ORCHESTRATOR_MODEL,
            tags: Array.from(
              new Set([
                'vibeboard-runner',
                `vibeboard-run:${activeRun.runId}`,
                ...(args.tags ?? []),
              ]),
            ),
            linkedAntigravityProjectId: board.project.antigravityProjectId ?? null,
            ...(built.activeTicket ? { currentTicketKey: built.activeTicket.ticketKey } : {}),
          });
        }

        // (i) Spawn the fresh chat. Never mutate rolloverCount when this fails.
        const spawnResult = await conversationService.startFreshChat({
          title: built.title,
          prompt: built.prompt,
          model: args.model ?? DEFAULT_ORCHESTRATOR_MODEL,
          fallbackModel: FALLBACK_ORCHESTRATOR_MODEL,
          ...(binding.targetAntigravityProjectId
            ? { projectId: binding.targetAntigravityProjectId }
            : {}),
          tags: Array.from(
            new Set([
              'vibeboard-runner',
              `vibeboard-run:${activeRun.runId}`,
              ...(args.tags ?? []),
            ]),
          ),
        });
        if (!spawnResult.ok) {
          return formatJsonResult(spawnResult as unknown as Record<string, unknown>, true);
        }

        // (j) Persist the rollover + new conversation.
        const updated = await client.updateRunState({
          projectId: board.project.id,
          runId: activeRun.runId,
          incrementRollover: true,
          conversationId: spawnResult.conversation.id,
          ...(built.activeTicket ? { currentTicketKey: built.activeTicket.ticketKey } : {}),
        });

        // (k) Report the rolled-over run.
        return formatJsonResult({
          ok: true,
          activeRun: updated.activeRun,
          conversation: spawnResult.conversation,
          ...(spawnResult.modelFallbackUsed && spawnResult.resolvedModel
            ? { resolvedModel: spawnResult.resolvedModel, modelFallbackUsed: true }
            : {}),
          prompt: built.prompt,
        });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );

  return server;
}

export async function startStdioServer(options: VibeBoardServerOptions = {}): Promise<McpServer> {
  const server = createVibeBoardMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

const isMainEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainEntrypoint) {
  startStdioServer().catch((error) => {
    console.error('Failed to start VibeBoard MCP server:', error);
    process.exitCode = 1;
  });
}
