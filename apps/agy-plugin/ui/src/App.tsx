import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  BACKGROUND_POLL_INTERVAL_MS,
  CANONICAL_STATUSES,
  STATUS_LABELS,
  buildLineOneTitle,
  classifyConnectionError,
  computeActiveRunProgress,
  computeSprintRunQueueSummary,
  computeWorkspaceBindingStatus,
  evaluateLiveSpecBlockerCheck,
  extractBlockerCascadeSummary,
  extractConnectionError,
  extractHostSpawnConversationId,
  extractLsUnavailableError,
  extractSpecBlockerState,
  extractStructuredPayload,
  extractTextContent,
  extractToolErrorMessage,
  extractWorkspaceMismatchError,
  filterTicketsForSprintSelection,
  findMatchingProject,
  formatBlockerCascadeBanner,
  formatCompactPathLabel,
  formatConnectionErrorTitle,
  formatLsUnavailableMessage,
  formatPausedItemKindLabel,
  formatRunRolloverLabel,
  formatRunScopeLabel,
  formatRunStatusLabel,
  formatSprintOptionLabel,
  formatVaultConflictWarning,
  formatWorkspaceMismatchSummary,
  getActiveRunControlAvailability,
  getSprintRunControlState,
  getTicketRunControlState,
  groupTicketsBySprint,
  isUpstreamBlockedError,
  isVaultConfigured,
  partitionAndRankSprints,
  resolveActiveTicketBlockers,
  resolveOpenSprintForRun,
  resolveProjectIdFromList,
  resolveVisibleSprintSelection,
  shouldIgnoreIncomingOpenPayload,
  sortTicketsForBoardView,
  type ActionBannerMessage,
  type ActiveRunSummary,
  type ActiveTicketBlockers,
  type BoardSnapshot,
  type ConnectionErrorInfo,
  type ConversationServiceStatus,
  type OpenVibeBoardPayload,
  type ProjectSummary,
  type PublicConfig,
  type RunScope,
  type SpecBlockerState,
  type SprintSummary,
  type TicketItem,
  type TicketStatus,
  type TicketTaskItem,
  type ToolCallResultLike,
  type VaultHealthInfo,
  type WorkspaceMismatchErrorInfo,
} from './types';

interface PendingOverrideAction {
  ticketKey: string;
  blockers: string[];
  description: string;
  args: Record<string, unknown>;
}

interface PendingWorkspaceMismatchAction {
  mismatch: WorkspaceMismatchErrorInfo;
  actionLabel: string;
  retryWithConfirm: () => Promise<void>;
  retryAfterLink?: () => Promise<void>;
}

interface HostCapabilitiesState {
  message: boolean;
  updateModelContext: boolean;
}

function getTaskBlockerInfo(
  task: TicketTaskItem,
  activeBlockers: ActiveTicketBlockers,
): { taskBlockers: string[]; isTaskBlocked: boolean } {
  const taskBlockers = activeBlockers.unresolvedTaskBlockers[task.taskKey] ?? [];
  const fallbackBlocked =
    !activeBlockers.canPullToChat &&
    activeBlockers.isBlocked &&
    activeBlockers.blockerRefs.length === 0;
  const isTaskBlocked = !task.isDone && (taskBlockers.length > 0 || fallbackBlocked);
  return { taskBlockers, isTaskBlocked };
}

function getTicketLevelBlockedInfo(activeBlockers: ActiveTicketBlockers): {
  isTicketLevelBlocked: boolean;
  ticketBlockers: string[];
} {
  const fallbackBlocked =
    !activeBlockers.canPullToChat &&
    activeBlockers.isBlocked &&
    activeBlockers.blockerRefs.length === 0;
  const isTicketLevelBlocked = activeBlockers.ticketLevelBlockers.length > 0 || fallbackBlocked;
  const ticketBlockers =
    activeBlockers.ticketLevelBlockers.length > 0
      ? activeBlockers.ticketLevelBlockers
      : activeBlockers.blockerRefs;
  return { isTicketLevelBlocked, ticketBlockers };
}

export interface DeleteTicketAudit {
  taskCount: number;
  isInProgressOrDone: boolean;
  claimedBy: string | null;
  downstreamTickets: string[];
  requiresTypedKey: boolean;
}

function normalizeKey(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function collectBlockerRefs(ticket: TicketItem): string[] {
  const refs: string[] = [];
  for (const ref of ticket.blockedBy ?? []) {
    if (typeof ref === 'string') refs.push(ref);
  }
  for (const task of ticket.tasks ?? []) {
    for (const ref of task.blockedBy ?? []) {
      if (typeof ref === 'string') refs.push(ref);
    }
  }
  return refs;
}

export function auditDeleteTicket(
  ticket: TicketItem,
  allTickets: readonly TicketItem[],
): DeleteTicketAudit {
  const deletedKeys = new Set<string>();
  const ticketKeyUpper = normalizeKey(ticket.ticketKey);
  if (ticketKeyUpper) deletedKeys.add(ticketKeyUpper);
  for (const task of ticket.tasks ?? []) {
    const taskKeyUpper = normalizeKey(task.taskKey);
    if (taskKeyUpper) deletedKeys.add(taskKeyUpper);
  }

  const downstream = new Set<string>();
  if (deletedKeys.size > 0) {
    for (const candidate of allTickets) {
      if (candidate.id === ticket.id) continue;
      const refs = collectBlockerRefs(candidate);
      const referencesDeleted = refs.some((ref) => deletedKeys.has(normalizeKey(ref)));
      if (referencesDeleted && candidate.ticketKey.trim()) {
        downstream.add(candidate.ticketKey.trim());
      }
    }
  }

  const downstreamTickets = [...downstream].sort();
  const taskCount = (ticket.tasks ?? []).length;
  const isInProgressOrDone = ticket.status === 'in_progress' || ticket.status === 'done';
  const claimedBy = ticket.claimedBy?.trim() ? ticket.claimedBy.trim() : null;

  return {
    taskCount,
    isInProgressOrDone,
    claimedBy,
    downstreamTickets,
    requiresTypedKey: taskCount > 0 || isInProgressOrDone || downstreamTickets.length > 0,
  };
}

export interface DeleteTaskAudit {
  isLastTask: boolean;
  isDone: boolean;
  parentStatus: TicketItem['status'];
  claimedBy: string | null;
  downstreamRefs: string[];
}

export function auditDeleteTask(
  ticket: TicketItem,
  task: TicketTaskItem,
  allTickets: readonly TicketItem[],
): DeleteTaskAudit {
  const targetUpper = normalizeKey(task.taskKey);
  const downstream = new Set<string>();

  if (targetUpper) {
    for (const candidate of allTickets) {
      const ticketRefsTask = (candidate.blockedBy ?? []).some(
        (ref) => normalizeKey(ref) === targetUpper,
      );
      if (ticketRefsTask) {
        const key = candidate.ticketKey.trim();
        if (key && normalizeKey(key) !== targetUpper) downstream.add(key);
      }
      for (const candidateTask of candidate.tasks ?? []) {
        const taskRefsDeleted = (candidateTask.blockedBy ?? []).some(
          (ref) => normalizeKey(ref) === targetUpper,
        );
        if (!taskRefsDeleted) continue;
        const key = candidateTask.taskKey.trim();
        if (key && normalizeKey(key) !== targetUpper) downstream.add(key);
      }
    }
  }

  const remainingTasks = (ticket.tasks ?? []).filter(
    (candidate) => normalizeKey(candidate.taskKey) !== targetUpper,
  );
  const claimedBy = ticket.claimedBy?.trim() ? ticket.claimedBy.trim() : null;

  return {
    isLastTask: remainingTasks.length === 0,
    isDone: Boolean(task.isDone),
    parentStatus: ticket.status,
    claimedBy,
    downstreamRefs: [...downstream].sort(),
  };
}

function formatUnblockedSuffix(res: ToolCallResultLike): string {
  const payload = extractStructuredPayload<{
    unblockedTickets?: unknown;
    unblockedTasks?: unknown;
  }>(res);
  const collect = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          .map((entry) => entry.trim())
      : [];
  const keys = [
    ...new Set([...collect(payload?.unblockedTickets), ...collect(payload?.unblockedTasks)]),
  ];
  if (keys.length === 0) return '';
  return ` Unblocked: ${keys.join(', ')}.`;
}

export function AppView() {
  const appRef = useRef<App | null>(null);

  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const busyRef = useRef<string | null>(null);
  const modalOpenRef = useRef(false);
  const hasInitializedSprintRef = useRef(false);
  const selectedSprintIdRef = useRef<string>('all');
  const showCompletedSprintsRef = useRef<boolean>(false);
  const configuredRef = useRef(false);
  const selectedProjectIdRef = useRef<string>('');
  const boardVersionRef = useRef<number | null>(null);
  const seenOpenIdsRef = useRef<Set<string>>(new Set());
  const projectSelectionVersionRef = useRef(0);
  const refreshRequestIdRef = useRef(0);
  const legacyGetBoardRef = useRef(false);
  const receivedToolResultRef = useRef(false);
  const loadInitialRef = useRef<() => Promise<void>>(async () => {});
  const refreshBoardRef = useRef<
    (projectIdOverride?: string, options?: { background?: boolean }) => Promise<void>
  >(async () => {});
  const callToolRef = useRef<(name: string, args?: Record<string, unknown>) => Promise<ToolCallResultLike>>(
    async () => {
      throw new Error('MCP App is not connected.');
    },
  );
  const vaultPathInputRef = useRef<HTMLInputElement | null>(null);
  const [hostCaps, setHostCaps] = useState<HostCapabilitiesState>({
    message: false,
    updateModelContext: false,
  });
  const hostBridgeAvailable = hostCaps.message || hostCaps.updateModelContext;

  const [configured, setConfigured] = useState(false);
  const [configLoadFailed, setConfigLoadFailed] = useState(false);
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [vaultHealth, setVaultHealth] = useState<VaultHealthInfo | null>(null);
  const [conversationService, setConversationService] = useState<ConversationServiceStatus | null>(null);
  const [lsBannerDismissed, setLsBannerDismissed] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [vaultPathInput, setVaultPathInput] = useState('');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectKeyPrefix, setNewProjectKeyPrefix] = useState('');
  const [newProjectError, setNewProjectError] = useState<string | null>(null);

  const [configStatusMsg, setConfigStatusMsg] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [board, setBoard] = useState<BoardSnapshot | null>(null);
  const [focusedTicketKey, setFocusedTicketKey] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<ConnectionErrorInfo | null>(null);
  const [actionBanner, setActionBanner] = useState<ActionBannerMessage | null>(null);

  const [selectedSprintId, setSelectedSprintId] = useState<string>('all');
  const [showCompletedSprints, setShowCompletedSprints] = useState(false);
  const [selectedColumn, setSelectedColumn] = useState<TicketStatus | 'all'>('all');
  const [expandedTickets, setExpandedTickets] = useState<Record<string, boolean>>({});
  const [selectedTaskKey, setSelectedTaskKey] = useState<string | null>(null);
  const [newTaskTitles, setNewTaskTitles] = useState<Record<string, string>>({});

  const [overrideModal, setOverrideModal] = useState<PendingOverrideAction | null>(null);
  const [workspaceMismatchModal, setWorkspaceMismatchModal] =
    useState<PendingWorkspaceMismatchAction | null>(null);
  const [completeSprintOpen, setCompleteSprintOpen] = useState(false);
  const [deleteSprintTarget, setDeleteSprintTarget] = useState<SprintSummary | null>(null);
  const [deleteTicketTarget, setDeleteTicketTarget] = useState<TicketItem | null>(null);
  const [deleteTicketTypedKey, setDeleteTicketTypedKey] = useState('');
  const [deleteTaskTarget, setDeleteTaskTarget] = useState<{
    ticket: TicketItem;
    task: TicketTaskItem;
  } | null>(null);
  const [deleteTicketAction, setDeleteTicketAction] = useState<'move_to_backlog' | 'delete_tickets'>('move_to_backlog');
  const [deleteTypedName, setDeleteTypedName] = useState('');
  const [deleteBlockerAck, setDeleteBlockerAck] = useState(false);
  const [deleteServerNonEmpty, setDeleteServerNonEmpty] = useState(false);
  const [renamingSprintId, setRenamingSprintId] = useState<string | null>(null);
  const [renameSprintDraft, setRenameSprintDraft] = useState('');
  const [renamingProject, setRenamingProject] = useState(false);
  const [renameProjectDraft, setRenameProjectDraft] = useState('');
  const [editingRepoPath, setEditingRepoPath] = useState(false);
  const [repoPathDraft, setRepoPathDraft] = useState('');
  const [scorecardOpen, setScorecardOpen] = useState(false);
  const [scorecardData, setScorecardData] = useState<{
    sprintId: string;
    scorecard: {
      totalTickets: number;
      completedTickets: number;
      firstPassVerifyPct: number | null;
      holdoutPassPct: number | null;
      autonomyPct: number | null;
      rolloversPerTicket: number;
      topParkKind: string | null;
    };
    changelog?: string;
  } | null>(null);
  const [holdoutEditorKey, setHoldoutEditorKey] = useState<string | null>(null);
  const [holdoutDraftText, setHoldoutDraftText] = useState('');
  const [holdoutVerifyDraft, setHoldoutVerifyDraft] = useState('');
  const [holdoutJudgeDraft, setHoldoutJudgeDraft] = useState(false);

  const reconcileSprintSelection = useCallback(
    (
      nextSprints: readonly SprintSummary[],
      options?: { showCompleted?: boolean; forceDefault?: boolean },
    ) => {
      const showCompleted = options?.showCompleted ?? showCompletedSprintsRef.current;
      const prevId = selectedSprintIdRef.current;
      const candidatePrevId =
        options?.forceDefault || !hasInitializedSprintRef.current ? null : prevId;
      const nextId = resolveVisibleSprintSelection(
        candidatePrevId,
        nextSprints,
        showCompleted,
      );
      hasInitializedSprintRef.current = true;
      selectedSprintIdRef.current = nextId;
      setSelectedSprintId(nextId);
      if (nextId !== prevId || options?.forceDefault) {
        setRenamingSprintId(null);
      }
    },
    [],
  );

  const applyOpenPayload = useCallback((payload: OpenVibeBoardPayload) => {
    setConfigLoadFailed(false);
    setConfigured(Boolean(payload.configured));
    setConfig(payload.config ?? null);
    if (payload.conversationService !== undefined) {
      setConversationService(payload.conversationService ?? null);
      if (payload.conversationService?.available) {
        setLsBannerDismissed(false);
      }
    }
    if (payload.config?.vaultPath) {
      setVaultPathInput(payload.config.vaultPath);
    }
    if (payload.vaultHealth !== undefined) {
      setVaultHealth(payload.vaultHealth ?? null);
    }
    setProjects(Array.isArray(payload.projects) ? payload.projects : []);
    let projectChanged = false;
    if (payload.selectedProjectId) {
      if (
        !selectedProjectIdRef.current ||
        selectedProjectIdRef.current !== payload.selectedProjectId
      ) {
        projectChanged = true;
        hasInitializedSprintRef.current = false;
        showCompletedSprintsRef.current = false;
        setShowCompletedSprints(false);
        setRenamingSprintId(null);
      }
      selectedProjectIdRef.current = payload.selectedProjectId;
      setSelectedProjectId(payload.selectedProjectId);
    }
    boardVersionRef.current = typeof payload.board?.version === 'number' ? payload.board.version : null;
    setBoard(payload.board ?? null);
    setConnectionError(payload.connectionError ?? null);
    if (payload.focusedTicketKey) {
      setFocusedTicketKey(payload.focusedTicketKey);
      setExpandedTickets((prev) => ({ ...prev, [payload.focusedTicketKey!]: true }));
    }
    if (payload.board?.sprints) {
      reconcileSprintSelection(payload.board.sprints, {
        showCompleted: projectChanged ? false : showCompletedSprintsRef.current,
        forceDefault: projectChanged,
      });
    }
    setLoading(false);
  }, [reconcileSprintSelection]);

  const callTool = useCallback(async (name: string, args: Record<string, unknown> = {}) => {
    const app = appRef.current;
    if (!app) {
      throw new Error('MCP App is not connected.');
    }
    const result = await app.callServerTool({ name, arguments: args });
    return result as ToolCallResultLike;
  }, []);

  const refreshBoard = useCallback(
    async (projectIdOverride?: string, options?: { background?: boolean }) => {
      const targetProject = projectIdOverride ?? selectedProjectId;
      if (!targetProject) return;
      const selectionVersion = projectSelectionVersionRef.current;
      const isBackground = Boolean(options?.background);
      const requestId = isBackground ? refreshRequestIdRef.current : ++refreshRequestIdRef.current;
      if (isBackground) {
        setIsPolling(true);
      } else {
        setBusyKey('refresh');
        setActionBanner(null);
      }
      try {
        const args: Record<string, unknown> = legacyGetBoardRef.current
          ? { projectId: targetProject }
          : {
              projectId: targetProject,
              includeLogs: false,
            };
        if (isBackground && boardVersionRef.current !== null) {
          if (!legacyGetBoardRef.current) {
            args.ifVersion = boardVersionRef.current;
          }
        }
        let res = await callTool('get_board', args);
        if (
          projectSelectionVersionRef.current !== selectionVersion ||
          (selectedProjectIdRef.current && selectedProjectIdRef.current !== targetProject)
        ) {
          return;
        }
        if (
          res.isError &&
          !legacyGetBoardRef.current &&
          ('includeLogs' in args || 'ifVersion' in args) &&
          extractConnectionError(res).code === 'VALIDATION_ERROR'
        ) {
          const legacyRes = await callTool('get_board', { projectId: targetProject });
          if (
            projectSelectionVersionRef.current !== selectionVersion ||
            (selectedProjectIdRef.current && selectedProjectIdRef.current !== targetProject)
          ) {
            return;
          }
          if (!legacyRes.isError) {
            legacyGetBoardRef.current = true;
            res = legacyRes;
          }
        }
        if (res.isError) {
          let errInfo = extractConnectionError(res);
          if (errInfo.code === 'CONFIG_MISSING' && configuredRef.current) {
            try {
              const cfgRes = await callTool('app_get_config', {});
              if (
                projectSelectionVersionRef.current !== selectionVersion ||
                (selectedProjectIdRef.current && selectedProjectIdRef.current !== targetProject)
              ) {
                return;
              }
              const cfgPayload = extractStructuredPayload<{ config?: PublicConfig }>(cfgRes);
              const isCfg = isVaultConfigured(cfgPayload?.config);
              if (isCfg) {
                res = await callTool('get_board', args);
                if (
                  projectSelectionVersionRef.current !== selectionVersion ||
                  (selectedProjectIdRef.current && selectedProjectIdRef.current !== targetProject)
                ) {
                  return;
                }
                if (res.isError) {
                  errInfo = extractConnectionError(res);
                  if (errInfo.code === 'CONFIG_MISSING') {
                    setConnectionError({ code: 'RPC_ERROR', message: errInfo.message });
                  } else {
                    setConnectionError(errInfo);
                  }
                  return;
                }
              } else {
                setConnectionError(errInfo);
                setConfigured(false);
                return;
              }
            } catch {
              setConnectionError(errInfo);
              return;
            }
          } else {
            setConnectionError(errInfo);
            if (errInfo.code === 'CONFIG_MISSING') {
              setConfigured(false);
            }
            return;
          }
        }
        const payload = extractStructuredPayload<
          BoardSnapshot | { unchanged: true; version?: number }
        >(res);
        if (payload && 'unchanged' in payload && payload.unchanged) {
          if (typeof payload.version === 'number') {
            boardVersionRef.current = payload.version;
          }
          setConnectionError(null);
          return;
        }
        const snapshot = payload as BoardSnapshot | null;
        if (snapshot && snapshot.project) {
          boardVersionRef.current = typeof snapshot.version === 'number' ? snapshot.version : null;
          setBoard(snapshot);
          setConnectionError(null);
          reconcileSprintSelection(snapshot.sprints ?? []);
        }
      } catch (err) {
        if (projectSelectionVersionRef.current !== selectionVersion) {
          return;
        }
        setConnectionError({
          code: 'OFFLINE',
          message: err instanceof Error ? err.message : 'Failed to refresh board.',
        });
      } finally {
        if (isBackground) {
          setIsPolling(false);
        } else if (refreshRequestIdRef.current === requestId) {
          setBusyKey(null);
        }
      }
    },
    [callTool, reconcileSprintSelection, selectedProjectId],
  );

  const loadInitialFromServer = useCallback(async () => {
    setLoading(true);
    showCompletedSprintsRef.current = false;
    setShowCompletedSprints(false);
    try {
      const cfgRes = await callTool('app_get_config', {});
      if (cfgRes.isError) {
        setConnectionError(extractConnectionError(cfgRes));
        if (!configuredRef.current) {
          setConfigLoadFailed(true);
        }
        setLoading(false);
        return;
      }
      const cfgPayload = extractStructuredPayload<{
        config?: PublicConfig;
        vaultHealth?: VaultHealthInfo | null;
        conversationService?: ConversationServiceStatus;
      }>(cfgRes);
      if (cfgPayload?.conversationService !== undefined) {
        setConversationService(cfgPayload.conversationService ?? null);
        if (cfgPayload.conversationService?.available) {
          setLsBannerDismissed(false);
        }
      }
      if (cfgPayload?.vaultHealth !== undefined) {
        setVaultHealth(cfgPayload.vaultHealth ?? null);
      }
      if (!cfgPayload?.config) {
        setConnectionError({
          code: 'OFFLINE',
          message: 'Failed to read VibeBoard configuration from MCP server.',
        });
        if (!configuredRef.current) {
          setConfigLoadFailed(true);
        }
        setLoading(false);
        return;
      }
      setConfigLoadFailed(false);
      setConfig(cfgPayload.config);
      setVaultPathInput(cfgPayload.config.vaultPath ?? '');
      const isCfg = isVaultConfigured(cfgPayload.config);
      setConfigured(isCfg);
      if (!isCfg) {
        setConnectionError(null);
        setLoading(false);
        return;
      }

      let projRes = await callTool('list_projects', {});
      if (projRes.isError) {
        let errInfo = extractConnectionError(projRes);
        if (errInfo.code === 'CONFIG_MISSING') {
          try {
            const verifyCfgRes = await callTool('app_get_config', {});
            const verifyCfgPayload = extractStructuredPayload<{ config?: PublicConfig }>(verifyCfgRes);
            const stillCfg = isVaultConfigured(verifyCfgPayload?.config);
            if (stillCfg) {
              projRes = await callTool('list_projects', {});
              if (projRes.isError) {
                errInfo = extractConnectionError(projRes);
                setConnectionError(
                  errInfo.code === 'CONFIG_MISSING'
                    ? { code: 'RPC_ERROR', message: errInfo.message }
                    : errInfo,
                );
                setLoading(false);
                return;
              }
            } else {
              setConnectionError(errInfo);
              setConfigured(false);
              setLoading(false);
              return;
            }
          } catch {
            setConnectionError(errInfo);
            setLoading(false);
            return;
          }
        } else {
          setConnectionError(errInfo);
          setLoading(false);
          return;
        }
      }
      const projPayload = extractStructuredPayload<{ projects?: ProjectSummary[] }>(projRes);
      const list = Array.isArray(projPayload?.projects) ? projPayload.projects : [];
      setProjects(list);
      setConnectionError(null);
      const nextId = resolveProjectIdFromList(list, [
        selectedProjectIdRef.current,
        cfgPayload?.config?.lastProjectId,
      ]);
      if (nextId) {
        if (selectedProjectIdRef.current !== nextId) {
          hasInitializedSprintRef.current = false;
          showCompletedSprintsRef.current = false;
          setShowCompletedSprints(false);
          setRenamingSprintId(null);
        }
        selectedProjectIdRef.current = nextId;
        setSelectedProjectId(nextId);
        await refreshBoard(nextId);
      }
    } catch (err) {
      if (!configuredRef.current) {
        setConfigLoadFailed(true);
      }
      setConnectionError({
        code: 'OFFLINE',
        message: err instanceof Error ? err.message : 'Failed to load VibeBoard.',
      });
    } finally {
      setLoading(false);
    }
  }, [callTool, refreshBoard]);

  useEffect(() => {
    const app = new App({ name: 'VibeBoard', version: '0.1.0' }, {});
    appRef.current = app;

    app.ontoolinput = ({ arguments: args }) => {
      if (args && typeof args === 'object') {
        const ticketKey = typeof args.ticketKey === 'string' ? args.ticketKey : null;
        if (ticketKey) {
          setFocusedTicketKey(ticketKey);
          setExpandedTickets((prev) => ({ ...prev, [ticketKey]: true }));
        }
      }
    };

    app.ontoolresult = (result) => {
      receivedToolResultRef.current = true;
      const payload = extractStructuredPayload<OpenVibeBoardPayload>(result as ToolCallResultLike);
      if (payload && 'configured' in payload) {
        if (
          shouldIgnoreIncomingOpenPayload({
            payload,
            seenOpenIds: seenOpenIdsRef.current,
            activeProjectId: selectedProjectIdRef.current,
            isConfigured: configuredRef.current,
          })
        ) {
          return;
        }
        if (payload.openId) {
          seenOpenIdsRef.current.add(payload.openId);
        }
        if (!payload.configured) {
          if (payload.focusedTicketKey) {
            setFocusedTicketKey(payload.focusedTicketKey);
            setExpandedTickets((prev) => ({ ...prev, [payload.focusedTicketKey!]: true }));
          }
          if (configuredRef.current) {
            // Host may re-deliver a stale initial unconfigured toolResult (e.g. after updateModelContext).
            // Verify live server config before ever dropping the active board state.
            void (async () => {
              try {
                const cfgRes = await callToolRef.current('app_get_config', {});
                const cfgPayload = extractStructuredPayload<{ config?: PublicConfig }>(cfgRes);
                const isCfg = isVaultConfigured(cfgPayload?.config);
                if (!isCfg) {
                  applyOpenPayload(payload);
                }
              } catch {
                // Keep current connected state on transient check failure
              }
            })();
          } else {
            void loadInitialRef.current();
          }
          return;
        }
        if (
          !selectedProjectIdRef.current &&
          !payload.explicitProjectRequested &&
          Array.isArray(payload.projects) &&
          payload.projects.length > 1
        ) {
          const selectionVersionAtStart = projectSelectionVersionRef.current;
          void (async () => {
            try {
              const cfgRes = await callToolRef.current('app_get_config', {});
              if (
                projectSelectionVersionRef.current !== selectionVersionAtStart ||
                selectedProjectIdRef.current
              ) {
                return;
              }
              const cfgPayload = extractStructuredPayload<{ config?: PublicConfig }>(cfgRes);
              const savedMatch = findMatchingProject(
                payload.projects,
                cfgPayload?.config?.lastProjectId,
              );
              const resolvedLiveId = savedMatch
                ? savedMatch.id || savedMatch.keyPrefix || savedMatch.slug || ''
                : '';
              if (resolvedLiveId && resolvedLiveId !== payload.selectedProjectId) {
                applyOpenPayload({
                  ...payload,
                  ...(cfgPayload?.config ? { config: cfgPayload.config } : {}),
                  selectedProjectId: resolvedLiveId,
                  board: null,
                });
                await refreshBoardRef.current(resolvedLiveId);
                return;
              }
            } catch {
              // Fall back to applying the incoming payload below
            }
            if (
              projectSelectionVersionRef.current === selectionVersionAtStart &&
              !selectedProjectIdRef.current
            ) {
              applyOpenPayload(payload);
            }
          })();
          return;
        }
        applyOpenPayload(payload);
      }
    };

    app.ontoolcancelled = () => {
      setLoading(false);
      setBusyKey(null);
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    let cancelled = false;
    void (async () => {
      try {
        await app.connect();
        if (cancelled) return;
        setConnected(true);
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

        const caps = app.getHostCapabilities();
        setHostCaps({
          message: Boolean(caps?.message),
          updateModelContext: Boolean(caps?.updateModelContext),
        });

        if (!receivedToolResultRef.current) {
          window.setTimeout(() => {
            if (!cancelled && !receivedToolResultRef.current) {
              void loadInitialRef.current();
            }
          }, 150);
        }
      } catch (err) {
        if (!cancelled) {
          setConnectionError({
            code: 'CONNECT_FAILED',
            message: err instanceof Error ? err.message : 'Failed to connect MCP App host.',
          });
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [applyOpenPayload]);

  useEffect(() => {
    busyRef.current = busyKey;
  }, [busyKey]);

  useEffect(() => {
    configuredRef.current = configured;
  }, [configured]);

  useEffect(() => {
    selectedProjectIdRef.current = selectedProjectId;
  }, [selectedProjectId]);

  useEffect(() => {
    loadInitialRef.current = loadInitialFromServer;
  }, [loadInitialFromServer]);

  useEffect(() => {
    refreshBoardRef.current = refreshBoard;
  }, [refreshBoard]);

  useEffect(() => {
    callToolRef.current = callTool;
  }, [callTool]);

  useEffect(() => {
    modalOpenRef.current = Boolean(
      overrideModal ||
        completeSprintOpen ||
        deleteSprintTarget ||
        deleteTicketTarget ||
        deleteTaskTarget ||
        workspaceMismatchModal,
    );
  }, [
    overrideModal,
    completeSprintOpen,
    deleteSprintTarget,
    deleteTicketTarget,
    deleteTaskTarget,
    workspaceMismatchModal,
  ]);

  useEffect(() => {
    if (!connected || !configured || !selectedProjectId) return;

    const pollIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (busyRef.current !== null || modalOpenRef.current) {
        return;
      }
      void refreshBoard(undefined, { background: true });
    };

    const timerId = window.setInterval(pollIfVisible, BACKGROUND_POLL_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        pollIfVisible();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.clearInterval(timerId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [connected, configured, selectedProjectId, refreshBoard]);

  const handleProjectChange = async (nextProjectId: string) => {
    const selectionVersion = projectSelectionVersionRef.current + 1;
    projectSelectionVersionRef.current = selectionVersion;
    hasInitializedSprintRef.current = false;
    showCompletedSprintsRef.current = false;
    setShowCompletedSprints(false);
    setRenamingSprintId(null);
    setRenamingProject(false);
    selectedProjectIdRef.current = nextProjectId;
    boardVersionRef.current = null;
    setSelectedProjectId(nextProjectId);
    await callTool('app_save_config', { lastProjectId: nextProjectId }).catch(() => {});
    if (projectSelectionVersionRef.current !== selectionVersion) return;
    await refreshBoard(nextProjectId);
  };

  const handleSaveConfig = async (e: FormEvent, options?: { createIfMissing?: boolean }) => {
    e.preventDefault();
    setBusyKey('config');
    setConfigStatusMsg(null);
    try {
      const vaultPath = vaultPathInput.trim();
      if (!vaultPath) {
        setConfigStatusMsg({ kind: 'error', text: 'Enter an Obsidian vault path.' });
        setBusyKey(null);
        return;
      }

      if (options?.createIfMissing) {
        const initRes = await callTool('app_test_connection', {
          vaultPath,
          createIfMissing: true,
        });
        const initPayload = extractStructuredPayload<{ ok?: boolean; message?: string }>(initRes);
        if (!initPayload?.ok) {
          setConfigStatusMsg({
            kind: 'error',
            text: initPayload?.message || extractToolErrorMessage(initRes),
          });
          return;
        }
      }

      const saveRes = await callTool('app_save_config', { vaultPath });
      if (saveRes.isError) {
        setConfigStatusMsg({ kind: 'error', text: extractToolErrorMessage(saveRes) });
        return;
      }
      const savedPayload = extractStructuredPayload<{ config?: PublicConfig }>(saveRes);
      if (savedPayload?.config) {
        setConfig(savedPayload.config);
      }
      legacyGetBoardRef.current = false;
      setConfigLoadFailed(false);
      setConfigStatusMsg({ kind: 'success', text: 'Vault path saved.' });
      setShowSettings(false);
      await loadInitialFromServer();
    } catch (err) {
      setConfigStatusMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to save config.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleTestConnection = async (options?: { createIfMissing?: boolean }) => {
    setBusyKey('test-conn');
    setConfigStatusMsg(null);
    try {
      const args: Record<string, unknown> = {};
      if (vaultPathInput.trim()) args.vaultPath = vaultPathInput.trim();
      if (options?.createIfMissing) args.createIfMissing = true;
      const res = await callTool('app_test_connection', args);
      const payload = extractStructuredPayload<{
        ok?: boolean;
        code?: string;
        message?: string;
        toolCount?: number;
        projectCount?: number;
        health?: VaultHealthInfo;
      }>(res);
      if (payload?.health) {
        setVaultHealth(payload.health);
      }
      if (payload?.ok) {
        const health = payload.health;
        const warning = formatVaultConflictWarning(health);
        const base = `Vault OK (${payload.projectCount ?? 0} project(s), ${payload.toolCount ?? 0} tool(s) available).`;
        setConfigStatusMsg({
          kind: 'success',
          text: warning ? `${base} ${warning}` : base,
        });
      } else {
        const errInfo: ConnectionErrorInfo = {
          code: payload?.code || 'RPC_ERROR',
          message: payload?.message || extractToolErrorMessage(res),
        };
        setConfigStatusMsg({
          kind: 'error',
          text: `${formatConnectionErrorTitle(errInfo)}: ${errInfo.message}`,
        });
      }
    } catch (err) {
      setConfigStatusMsg({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Connection test failed.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleManualRefresh = () => {
    if (selectedProjectId) {
      void refreshBoard();
    } else if (configured || configLoadFailed) {
      void loadInitialFromServer();
    }
  };

  const openSettingsDrawer = (focusVaultPath = false) => {
    setConfigStatusMsg(null);
    setShowSettings(true);
    if (focusVaultPath) {
      window.setTimeout(() => vaultPathInputRef.current?.focus(), 0);
    }
  };

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    const name = newProjectName.trim();
    if (!name) {
      setNewProjectError('Project name is required.');
      return;
    }
    setBusyKey('create-project');
    setNewProjectError(null);
    try {
      const args: Record<string, unknown> = { name };
      if (newProjectKeyPrefix.trim()) args.keyPrefix = newProjectKeyPrefix.trim();
      const res = await callTool('app_create_project', args);
      if (res.isError) {
        setNewProjectError(extractToolErrorMessage(res));
        return;
      }
      const payload = extractStructuredPayload<{ project?: ProjectSummary }>(res);
      const created = payload?.project;
      setNewProjectOpen(false);
      setNewProjectName('');
      setNewProjectKeyPrefix('');
      setActionBanner({ kind: 'success', text: `Created project ${created?.name ?? name}.` });
      await loadInitialFromServer();
      if (created) {
        const nextId = resolveProjectIdFromList([created], [created.id]);
        if (nextId) {
          await handleProjectChange(nextId);
        }
      }
    } catch (err) {
      setNewProjectError(err instanceof Error ? err.message : 'Failed to create project.');
    } finally {
      setBusyKey(null);
    }
  };

  const surfaceMutationError = useCallback((res: ToolCallResultLike) => {
    const errInfo = extractConnectionError(res);
    const kind = classifyConnectionError(errInfo);
    if (kind === 'unauthorized' || kind === 'offline') {
      setConnectionError(errInfo);
    } else if (kind === 'unconfigured') {
      if (configuredRef.current) {
        void (async () => {
          try {
            const cfgRes = await callToolRef.current('app_get_config', {});
            const cfgPayload = extractStructuredPayload<{ config?: PublicConfig }>(cfgRes);
            const isCfg = isVaultConfigured(cfgPayload?.config);
            if (!isCfg) {
              setConnectionError(errInfo);
              setConfigured(false);
            } else {
              setConnectionError({ code: 'RPC_ERROR', message: errInfo.message });
            }
          } catch {
            setConnectionError(errInfo);
          }
        })();
      } else {
        setConnectionError(errInfo);
        setConfigured(false);
      }
    }
    setActionBanner({ kind: 'error', text: errInfo.message });
  }, []);

  const executeUpdateTask = async (
    args: Record<string, unknown>,
    ticketForOverride?: TicketItem,
    overrideDescription?: string,
  ) => {
    setBusyKey(String(args.taskKey ?? args.ticketKey ?? 'update'));
    setActionBanner(null);
    try {
      const res = await callTool('app_update_task', args);
      if (res.isError) {
        if (isUpstreamBlockedError(res) && !args.forceOverride && ticketForOverride) {
          const structured = extractStructuredPayload<{
            unresolvedBlockers?: unknown[];
            details?: { unresolvedBlockers?: unknown[] };
          }>(res);
          const rawServerBlockers =
            structured?.details?.unresolvedBlockers ?? structured?.unresolvedBlockers;
          const serverBlockers = Array.isArray(rawServerBlockers)
            ? rawServerBlockers
                .map((item) => {
                  if (typeof item === 'string') return item.trim();
                  if (item && typeof item === 'object' && 'ticketKey' in item) {
                    const key = (item as { ticketKey?: unknown }).ticketKey;
                    return typeof key === 'string' ? key.trim() : '';
                  }
                  return '';
                })
                .filter(Boolean)
            : [];
          const activeBlockers = resolveActiveTicketBlockers(
            ticketForOverride,
            board?.tickets,
          );
          const taskKeyArg = typeof args.taskKey === 'string' ? args.taskKey : undefined;
          const fallbackBlockers = taskKeyArg
            ? (activeBlockers.unresolvedTaskBlockers[taskKeyArg] ?? [])
            : activeBlockers.ticketLevelBlockers.length > 0
              ? activeBlockers.ticketLevelBlockers
              : activeBlockers.blockerRefs;
          const blockers = serverBlockers.length > 0 ? serverBlockers : fallbackBlockers;
          setOverrideModal({
            ticketKey: taskKeyArg ?? ticketForOverride.ticketKey,
            blockers,
            description: overrideDescription ?? `Update ${ticketForOverride.ticketKey}`,
            args,
          });
          return;
        }
        surfaceMutationError(res);
        return;
      }
      const cascadeBanner = formatBlockerCascadeBanner(extractBlockerCascadeSummary(res));
      await refreshBoard();
      if (cascadeBanner) {
        setActionBanner(cascadeBanner);
      }
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Update failed.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleMoveColumn = (ticket: TicketItem, nextStatus: TicketStatus) => {
    if (ticket.status === nextStatus) return;
    const args = { ticketKey: ticket.ticketKey, status: nextStatus };
    const activeBlockers = resolveActiveTicketBlockers(ticket, board?.tickets);
    const { isTicketLevelBlocked, ticketBlockers } = getTicketLevelBlockedInfo(activeBlockers);
    if (isTicketLevelBlocked && nextStatus !== 'backlog' && nextStatus !== 'ready') {
      setOverrideModal({
        ticketKey: ticket.ticketKey,
        blockers: ticketBlockers,
        description: `Move ${ticket.ticketKey} to ${STATUS_LABELS[nextStatus]}`,
        args,
      });
      return;
    }
    void executeUpdateTask(args, ticket, `Move ${ticket.ticketKey} to ${STATUS_LABELS[nextStatus]}`);
  };

  const handleToggleTask = (ticket: TicketItem, taskKey: string, nextDone: boolean) => {
    const args = { ticketKey: ticket.ticketKey, taskKey, isDone: nextDone };
    const activeBlockers = resolveActiveTicketBlockers(ticket, board?.tickets);
    const targetTask = ticket.tasks.find((t) => t.taskKey === taskKey);
    const fallbackBlocked =
      !activeBlockers.canPullToChat &&
      activeBlockers.isBlocked &&
      activeBlockers.blockerRefs.length === 0;
    const taskBlockers = activeBlockers.unresolvedTaskBlockers[taskKey] ?? [];
    const isTaskBlocked = targetTask
      ? getTaskBlockerInfo(targetTask, activeBlockers).isTaskBlocked
      : taskBlockers.length > 0 || fallbackBlocked;
    if (isTaskBlocked && nextDone) {
      setOverrideModal({
        ticketKey: taskKey,
        blockers: taskBlockers,
        description: `Mark ${taskKey} as done`,
        args,
      });
      return;
    }
    void executeUpdateTask(args, ticket, `Toggle ${taskKey}`);
  };

  const handleToggleClaim = (ticket: TicketItem) => {
    const nextClaim = !ticket.claimedBy;
    const args = { ticketKey: ticket.ticketKey, claim: nextClaim };
    const activeBlockers = resolveActiveTicketBlockers(ticket, board?.tickets);
    const { isTicketLevelBlocked, ticketBlockers } = getTicketLevelBlockedInfo(activeBlockers);
    if (isTicketLevelBlocked && nextClaim) {
      setOverrideModal({
        ticketKey: ticket.ticketKey,
        blockers: ticketBlockers,
        description: `Claim ${ticket.ticketKey}`,
        args,
      });
      return;
    }
    void executeUpdateTask(args, ticket, `Claim ${ticket.ticketKey}`);
  };

  const handleConfirmOverride = async () => {
    if (!overrideModal) return;
    const pending = overrideModal;
    setOverrideModal(null);
    await executeUpdateTask({ ...pending.args, forceOverride: true });
  };

  const handleAddTask = async (e: FormEvent, ticketKey: string) => {
    e.preventDefault();
    const title = (newTaskTitles[ticketKey] ?? '').trim();
    if (!title) return;
    setBusyKey(`add-${ticketKey}`);
    setActionBanner(null);
    try {
      const res = await callTool('add_task', { ticketKey, title });
      if (res.isError) {
        surfaceMutationError(res);
        return;
      }
      setNewTaskTitles((prev) => ({ ...prev, [ticketKey]: '' }));
      await refreshBoard();
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to add task.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCompleteSprint = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeSprintToComplete || !selectedProjectId) return;
    setBusyKey('complete-sprint');
    setActionBanner(null);
    try {
      const res = await callTool('complete_sprint', {
        projectId: selectedProjectId,
        sprintId: activeSprintToComplete.id,
      });
      if (res.isError) {
        surfaceMutationError(res);
        return;
      }
      setCompleteSprintOpen(false);
      setActionBanner({
        kind: 'success',
        text: `Completed ${activeSprintToComplete.name}.`,
      });
      await refreshBoard();
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to complete sprint.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleRenameSprint = async (e: FormEvent, sprint: SprintSummary) => {
    e.preventDefault();
    if (!selectedProjectId) return;
    const trimmed = renameSprintDraft.trim();
    if (!trimmed) {
      setActionBanner({ kind: 'error', text: 'Sprint name cannot be empty.' });
      return;
    }
    if (trimmed === sprint.name) {
      setRenamingSprintId(null);
      return;
    }
    setBusyKey(`rename-sprint:${sprint.id}`);
    setActionBanner(null);
    try {
      const res = await callTool('rename_sprint', {
        projectId: selectedProjectId,
        sprintId: sprint.id,
        name: trimmed,
      });
      if (res.isError) {
        surfaceMutationError(res);
        return;
      }
      setRenamingSprintId(null);
      setActionBanner({
        kind: 'success',
        text: `Renamed sprint to ${trimmed}.`,
      });
      await refreshBoard();
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to rename sprint.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleRenameProject = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedProject) return;
    const trimmed = renameProjectDraft.trim();
    if (!trimmed) {
      setActionBanner({ kind: 'error', text: 'Project name cannot be empty.' });
      return;
    }
    if (trimmed === selectedProject.name) {
      setRenamingProject(false);
      return;
    }
    setBusyKey(`rename-project:${selectedProject.id}`);
    setActionBanner(null);
    try {
      const res = await callTool('rename_project', {
        projectId: selectedProject.id,
        name: trimmed,
      });
      if (res.isError) {
        surfaceMutationError(res);
        return;
      }
      setRenamingProject(false);
      setActionBanner({
        kind: 'success',
        text: `Renamed project to ${trimmed}.`,
      });
      const projRes = await callTool('list_projects', {});
      if (!projRes.isError) {
        const projPayload = extractStructuredPayload<{ projects?: ProjectSummary[] }>(projRes);
        if (Array.isArray(projPayload?.projects)) {
          setProjects(projPayload.projects);
        }
      }
      await refreshBoard(selectedProject.id);
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to rename project.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const openDeleteSprintModal = useCallback((sprint: SprintSummary) => {
    setDeleteSprintTarget(sprint);
    setDeleteTicketAction('move_to_backlog');
    setDeleteTypedName('');
    setDeleteBlockerAck(false);
    setDeleteServerNonEmpty(false);
  }, []);

  const deleteSprintAudit = useMemo(() => {
    if (!deleteSprintTarget) return null;
    const allTickets = board?.tickets ?? [];
    const sprintTickets = allTickets.filter((t) => (t.sprintId ?? null) === deleteSprintTarget.id);
    const sprintTicketIds = new Set(sprintTickets.map((t) => t.id));
    const sprintTicketKeys = new Set(sprintTickets.map((t) => t.ticketKey));
    const sprintTaskKeys = new Set(sprintTickets.flatMap((t) => t.tasks.map((task) => task.taskKey)));
    const subtaskCount = sprintTickets.reduce((sum, t) => sum + t.tasks.length, 0);
    const inProgressOrClaimedTickets = sprintTickets.filter(
      (t) => t.status === 'in_progress' || Boolean(t.claimedBy?.trim()),
    );
    const crossSprintDownstreamTickets = allTickets.filter((t) => {
      if ((t.sprintId ?? null) === deleteSprintTarget.id) return false;
      const active = resolveActiveTicketBlockers(t, allTickets);
      return active.blockerRefs.some(
        (dep) => sprintTicketIds.has(dep) || sprintTicketKeys.has(dep) || sprintTaskKeys.has(dep),
      );
    });
    return {
      ticketCount: sprintTickets.length,
      subtaskCount,
      inProgressOrClaimedTickets,
      crossSprintDownstreamTickets,
    };
  }, [deleteSprintTarget, board?.tickets]);

  const isDeleteSprintEmpty = Boolean(
    deleteSprintAudit && deleteSprintAudit.ticketCount === 0 && !deleteServerNonEmpty,
  );

  const canConfirmDeleteSprint = useMemo(() => {
    if (!deleteSprintTarget || !deleteSprintAudit) return false;
    if (busyKey === 'delete-sprint') return false;
    if (isDeleteSprintEmpty || deleteTicketAction === 'move_to_backlog') return true;
    const nameMatches =
      deleteTypedName.trim().toLowerCase() === deleteSprintTarget.name.trim().toLowerCase();
    if (!nameMatches) return false;
    if (deleteSprintAudit.crossSprintDownstreamTickets.length > 0 && !deleteBlockerAck) return false;
    return true;
  }, [
    busyKey,
    deleteBlockerAck,
    deleteSprintAudit,
    deleteSprintTarget,
    deleteTicketAction,
    deleteTypedName,
    isDeleteSprintEmpty,
  ]);

  const handleDeleteSprint = async (e: FormEvent) => {
    e.preventDefault();
    if (!deleteSprintTarget || !selectedProjectId || !canConfirmDeleteSprint) return;
    setBusyKey('delete-sprint');
    setActionBanner(null);
    try {
      const toolArgs: Record<string, unknown> = {
        projectId: selectedProjectId,
        sprintId: deleteSprintTarget.id,
      };
      if (!isDeleteSprintEmpty) {
        toolArgs.ticketAction = deleteTicketAction;
        if (deleteTicketAction === 'delete_tickets') {
          toolArgs.confirmName = deleteTypedName.trim();
        }
      }
      const res = await callTool('app_delete_sprint', toolArgs);
      if (res.isError) {
        const msg = extractToolErrorMessage(res);
        const structured = extractStructuredPayload<{
          code?: string;
          details?: { code?: string };
        }>(res);
        const isNotEmpty =
          structured?.code === 'SPRINT_NOT_EMPTY' ||
          structured?.details?.code === 'SPRINT_NOT_EMPTY' ||
          /SPRINT_NOT_EMPTY|not empty|assigned tickets/i.test(msg);
        if (isNotEmpty) {
          setDeleteServerNonEmpty(true);
          setDeleteTicketAction('move_to_backlog');
          await refreshBoard();
          setActionBanner({
            kind: 'warning',
            text: 'This sprint now contains assigned tickets. Choose how to handle them below.',
          });
          return;
        }
        surfaceMutationError(res);
        return;
      }
      const deletedName = deleteSprintTarget.name;
      const ticketCount = deleteSprintAudit?.ticketCount ?? 0;
      selectedSprintIdRef.current = 'all';
      setSelectedSprintId('all');
      setRenamingSprintId(null);
      setDeleteSprintTarget(null);
      setActionBanner({
        kind: 'success',
        text: isDeleteSprintEmpty
          ? `Deleted empty sprint ${deletedName}.`
          : deleteTicketAction === 'move_to_backlog'
            ? `Deleted ${deletedName} and moved ${ticketCount} ${ticketCount === 1 ? 'ticket' : 'tickets'} to Backlog.`
            : `Permanently deleted ${deletedName} and ${ticketCount} ${ticketCount === 1 ? 'ticket' : 'tickets'}.`,
      });
      await refreshBoard();
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete sprint.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const deleteTicketAudit = useMemo(() => {
    if (!deleteTicketTarget) return null;
    return auditDeleteTicket(deleteTicketTarget, board?.tickets ?? []);
  }, [deleteTicketTarget, board?.tickets]);

  const deleteTaskAudit = useMemo(() => {
    if (!deleteTaskTarget) return null;
    return auditDeleteTask(deleteTaskTarget.ticket, deleteTaskTarget.task, board?.tickets ?? []);
  }, [deleteTaskTarget, board?.tickets]);

  const openDeleteTicketModal = useCallback((ticket: TicketItem) => {
    setDeleteTicketTypedKey('');
    setDeleteTicketTarget(ticket);
  }, []);

  const openDeleteTaskModal = useCallback((ticket: TicketItem, task: TicketTaskItem) => {
    setDeleteTaskTarget({ ticket, task });
  }, []);

  const closeDeleteTicketModal = useCallback(() => {
    setDeleteTicketTarget(null);
    setDeleteTicketTypedKey('');
  }, []);

  const canConfirmDeleteTicket = useMemo(() => {
    if (!deleteTicketTarget || !deleteTicketAudit) return false;
    if (busyKey === 'delete-ticket') return false;
    if (!deleteTicketAudit.requiresTypedKey) return true;
    return (
      deleteTicketTypedKey.trim().toLowerCase() ===
      deleteTicketTarget.ticketKey.trim().toLowerCase()
    );
  }, [busyKey, deleteTicketAudit, deleteTicketTarget, deleteTicketTypedKey]);

  const handleDeleteTicket = async (e: FormEvent) => {
    e.preventDefault();
    if (!deleteTicketTarget || !deleteTicketAudit || !canConfirmDeleteTicket) return;
    const target = deleteTicketTarget;
    const audit = deleteTicketAudit;
    setBusyKey('delete-ticket');
    setActionBanner(null);
    try {
      const res = await callTool('delete_ticket', {
        ticketKey: deleteTicketTarget.ticketKey,
        ...(audit.requiresTypedKey ? { confirmTicketKey: deleteTicketTypedKey.trim() } : {}),
      });
      if (res.isError) {
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      const deletedTaskKeys = new Set(target.tasks.map((task) => task.taskKey));
      setExpandedTickets((prev) => {
        if (!(target.ticketKey in prev)) return prev;
        const next = { ...prev };
        delete next[target.ticketKey];
        return next;
      });
      setSelectedTaskKey((prev) => (prev && deletedTaskKeys.has(prev) ? null : prev));
      setDeleteTicketTarget(null);
      setDeleteTicketTypedKey('');
      setActionBanner({
        kind: 'success',
        text: `Deleted ${target.ticketKey}.${formatUnblockedSuffix(res)}`,
      });
      await refreshBoard();
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete ticket.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!deleteTaskTarget || busyKey === 'delete-task') return;
    const { ticket, task } = deleteTaskTarget;
    setBusyKey('delete-task');
    setActionBanner(null);
    try {
      const res = await callTool('delete_task', {
        ticketKey: ticket.ticketKey,
        taskKey: task.taskKey,
      });
      if (res.isError) {
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      setSelectedTaskKey((prev) => (prev === task.taskKey ? null : prev));
      setDeleteTaskTarget(null);
      setActionBanner({
        kind: 'success',
        text: `Deleted ${task.taskKey}.${formatUnblockedSuffix(res)}`,
      });
      await refreshBoard();
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to delete task.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleStopRun = async (run: ActiveRunSummary) => {
    if (!board) return;
    setBusyKey('run-stop');
    setActionBanner(null);
    try {
      const res = await callTool('app_stop_run', {
        projectId: board.project.id,
        runId: run.runId,
        ...(run.status === 'running' && run.stopRequestedAt ? { immediate: true } : {}),
      });
      if (res.isError) {
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      const payload = extractStructuredPayload<{ activeRun?: ActiveRunSummary }>(res);
      await refreshBoard();
      setActionBanner({
        kind: 'success',
        text:
          payload?.activeRun?.status === 'stopped'
            ? 'Autonomous run stopped.'
            : 'Stop requested for autonomous run.',
      });
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to stop autonomous run.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleLinkProjectWorkspace = async (options?: {
    silentSuccessBanner?: boolean;
  }): Promise<boolean> => {
    if (!activeProject) return false;
    setBusyKey('link-workspace');
    if (!options?.silentSuccessBanner) {
      setActionBanner(null);
    }
    try {
      const res = await callTool('app_link_project_workspace', {
        projectId: activeProject.id,
      });
      if (res.isError) {
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return false;
      }
      const payload = extractStructuredPayload<{ project?: ProjectSummary }>(res);
      const updatedProject = payload?.project;
      if (updatedProject) {
        setProjects((prev) =>
          prev.map((p) => (p.id === updatedProject.id ? { ...p, ...updatedProject } : p)),
        );
      }
      await refreshBoard(activeProject.id);
      if (!options?.silentSuccessBanner) {
        const updatedName = updatedProject?.name ?? activeProject.name;
        const linkedId =
          updatedProject?.antigravityProjectId ?? conversationService?.projectId ?? 'current';
        setActionBanner({
          kind: 'success',
          text: `Linked ${updatedName} to current workspace (${linkedId}).`,
        });
      }
      return true;
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to link project workspace.',
      });
      return false;
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveRepoPath = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProject) return;
    const trimmed = repoPathDraft.trim();
    if (!trimmed) {
      setActionBanner({ kind: 'error', text: 'Repository path cannot be empty.' });
      return;
    }
    setBusyKey('save-repo-path');
    setActionBanner(null);
    try {
      const res = await callTool('app_link_project_workspace', {
        projectId: activeProject.id,
        repoPath: trimmed,
      });
      if (res.isError) {
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      const payload = extractStructuredPayload<{ project?: ProjectSummary }>(res);
      const updatedProject = payload?.project;
      if (updatedProject) {
        setProjects((prev) =>
          prev.map((p) => (p.id === updatedProject.id ? { ...p, ...updatedProject } : p)),
        );
      }
      setEditingRepoPath(false);
      await refreshBoard(activeProject.id);
      setActionBanner({
        kind: 'success',
        text: `Repo path set to ${updatedProject?.repoPath ?? trimmed}.`,
      });
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to save repository path.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const spawnBackgroundChatViaHost = async (
    prompt: string,
    label: string,
  ): Promise<
    | { ok: true; delivery: 'background_chat' | 'composer_context'; conversationId: string | null }
    | { ok: false; message: string }
  > => {
    const app = appRef.current;
    if (!app) {
      return { ok: false, message: 'Host app bridge is unavailable.' };
    }
    let tier1Error = 'Antigravity host declined starting a new background chat.';
    // Tier 1: Direct background chat (attempt even if hostCaps.message was not advertised).
    try {
      const msgRes = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        _meta: { 'com.google.antigravity/message': { target: 'new' } },
      } as Parameters<App['sendMessage']>[0]);
      if (
        !(
          msgRes &&
          typeof msgRes === 'object' &&
          'isError' in msgRes &&
          (msgRes as { isError?: boolean }).isError
        )
      ) {
        const conversationId = extractHostSpawnConversationId(msgRes);
        return { ok: true, delivery: 'background_chat', conversationId };
      }
    } catch (err) {
      tier1Error =
        err instanceof Error
          ? err.message
          : 'Failed to start background chat via host bridge.';
    }
    // Tier 2: updateModelContext composer pill fallback.
    if (hostCaps.updateModelContext) {
      try {
        await app.updateModelContext({
          content: [
            {
              type: 'text',
              text: prompt,
              _meta: {
                'com.google.antigravity/ui': {
                  label,
                  description: 'Autonomous VibeBoard run prompt — press Enter in chat to launch.',
                },
              },
            } as NonNullable<Parameters<App['updateModelContext']>[0]['content']>[number],
          ],
        });
        return { ok: true, delivery: 'composer_context', conversationId: null };
      } catch (err) {
        const tier2Error =
          err instanceof Error
            ? err.message
            : 'Failed to attach run prompt via composer context bridge.';
        return { ok: false, message: `${tier1Error} Fallback failed: ${tier2Error}` };
      }
    }
    return { ok: false, message: tier1Error };
  };

  const handleStartRun = async (params: {
    scope: RunScope;
    ticketKey?: string;
    sprintId?: string;
    confirmWorkspaceMismatch?: boolean;
  }) => {
    if (!board) return;
    const startBusyKey =
      params.scope === 'ticket' && params.ticketKey
        ? `run-ticket-${params.ticketKey}`
        : 'run-sprint';
    const useHostSpawn = Boolean(
      conversationService !== null &&
        !conversationService.available &&
        hostBridgeAvailable &&
        appRef.current,
    );
    setBusyKey(startBusyKey);
    setActionBanner(null);
    try {
      const res = await callTool('app_start_run', {
        projectId: board.project.id,
        scope: params.scope,
        ...(params.ticketKey ? { ticketKey: params.ticketKey } : {}),
        ...(params.sprintId ? { sprintId: params.sprintId } : {}),
        ...(params.confirmWorkspaceMismatch ? { confirmWorkspaceMismatch: true } : {}),
        ...(useHostSpawn ? { spawnMode: 'host_message' } : {}),
        ...(conversationService?.currentRepoPath
          ? { currentRepoPath: conversationService.currentRepoPath }
          : {}),
      });
      if (res.isError) {
        const lsErr = extractLsUnavailableError(res);
        if (lsErr) {
          setConversationService({
            ...(conversationService ?? {}),
            available: false,
            missing: lsErr.missing.length ? lsErr.missing : conversationService?.missing,
            reason: lsErr.message,
          });
          setLsBannerDismissed(false);
          setActionBanner({ kind: 'warning', text: lsErr.message });
          return;
        }
        const mismatch = extractWorkspaceMismatchError(res);
        if (mismatch && !params.confirmWorkspaceMismatch) {
          const summary = formatWorkspaceMismatchSummary(mismatch);
          const actionLabel =
            params.scope === 'ticket'
              ? `Run Ticket ${params.ticketKey ?? ''}`.trim()
              : 'Run Sprint';
          setWorkspaceMismatchModal({
            mismatch,
            actionLabel,
            retryWithConfirm: () =>
              handleStartRun({ ...params, confirmWorkspaceMismatch: true }),
            ...(summary.canLinkAndContinue
              ? {
                  retryAfterLink: async () => {
                    const linked = await handleLinkProjectWorkspace({
                      silentSuccessBanner: true,
                    });
                    if (linked) {
                      await handleStartRun(params);
                    }
                  },
                }
              : {}),
          });
          return;
        }
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      const startPayload = extractStructuredPayload<{
        needsHostSpawn?: boolean;
        activeRun?: ActiveRunSummary;
        prompt?: string;
      }>(res);
      let deliveredViaComposer = false;
      if (startPayload?.needsHostSpawn && startPayload.prompt && startPayload.activeRun) {
        const spawnLabel =
          params.scope === 'ticket'
            ? `Run Ticket ${params.ticketKey ?? ''}`.trim()
            : 'Run Sprint';
        const spawned = await spawnBackgroundChatViaHost(startPayload.prompt, spawnLabel);
        if (!spawned.ok) {
          await callTool('app_stop_run', {
            projectId: board.project.id,
            runId: startPayload.activeRun.runId,
            immediate: true,
          }).catch(() => {});
          await callTool('app_dismiss_run', {
            projectId: board.project.id,
            runId: startPayload.activeRun.runId,
          }).catch(() => {});
          await refreshBoard();
          setActionBanner({ kind: 'error', text: spawned.message });
          return;
        }
        deliveredViaComposer = spawned.delivery === 'composer_context';
        if (spawned.conversationId) {
          await callTool('update_run_state', {
            projectId: board.project.id,
            runId: startPayload.activeRun.runId,
            conversationId: spawned.conversationId,
          }).catch(() => {});
        }
      }
      await refreshBoard();
      setActionBanner({
        kind: 'success',
        text: deliveredViaComposer
          ? params.scope === 'ticket'
            ? `Autonomous run for ${params.ticketKey ?? 'ticket'} attached to the chat composer — press Enter in chat to launch.`
            : 'Autonomous sprint run attached to the chat composer — press Enter in chat to launch.'
          : params.scope === 'ticket'
            ? `Started autonomous run for ${params.ticketKey ?? 'ticket'}.`
            : 'Started autonomous sprint run.',
      });
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to start autonomous run.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmWorkspaceMismatchProceed = async () => {
    const pending = workspaceMismatchModal;
    if (!pending) return;
    setWorkspaceMismatchModal(null);
    await pending.retryWithConfirm();
  };

  const handleConfirmWorkspaceMismatchLinkAndProceed = async () => {
    const pending = workspaceMismatchModal;
    if (!pending?.retryAfterLink) return;
    setWorkspaceMismatchModal(null);
    await pending.retryAfterLink();
  };

  const handleResumeRun = async (
    run: ActiveRunSummary,
    options?: { confirmWorkspaceMismatch?: boolean; resumeContext?: string },
  ) => {
    if (!board) return;
    const useHostSpawn = Boolean(
      conversationService !== null &&
        !conversationService.available &&
        hostBridgeAvailable &&
        appRef.current,
    );
    setBusyKey('run-resume');
    setActionBanner(null);
    try {
      const res = await callTool('app_resume_run', {
        projectId: board.project.id,
        runId: run.runId,
        ...(options?.confirmWorkspaceMismatch ? { confirmWorkspaceMismatch: true } : {}),
        ...(options?.resumeContext ? { resumeContext: options.resumeContext } : {}),
        ...(useHostSpawn ? { spawnMode: 'host_message' } : {}),
        ...(conversationService?.currentRepoPath
          ? { currentRepoPath: conversationService.currentRepoPath }
          : {}),
      });
      if (res.isError) {
        const lsErr = extractLsUnavailableError(res);
        if (lsErr) {
          setConversationService({
            ...(conversationService ?? {}),
            available: false,
            missing: lsErr.missing.length ? lsErr.missing : conversationService?.missing,
            reason: lsErr.message,
          });
          setLsBannerDismissed(false);
          setActionBanner({ kind: 'warning', text: lsErr.message });
          return;
        }
        const mismatch = extractWorkspaceMismatchError(res);
        if (mismatch && !options?.confirmWorkspaceMismatch) {
          const summary = formatWorkspaceMismatchSummary(mismatch);
          setWorkspaceMismatchModal({
            mismatch,
            actionLabel: 'Resume Run',
            retryWithConfirm: () =>
              handleResumeRun(run, { ...options, confirmWorkspaceMismatch: true }),
            ...(summary.canLinkAndContinue
              ? {
                  retryAfterLink: async () => {
                    const linked = await handleLinkProjectWorkspace({
                      silentSuccessBanner: true,
                    });
                    if (linked) {
                      await handleResumeRun(run, options);
                    }
                  },
                }
              : {}),
          });
          return;
        }
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      const resumePayload = extractStructuredPayload<{
        needsHostSpawn?: boolean;
        previousStatus?: ActiveRunSummary['status'];
        activeRun?: ActiveRunSummary;
        prompt?: string;
      }>(res);
      let deliveredViaComposer = false;
      if (resumePayload?.needsHostSpawn && resumePayload.prompt && resumePayload.activeRun) {
        const spawned = await spawnBackgroundChatViaHost(
          resumePayload.prompt,
          'Resume Autonomous Run',
        );
        if (!spawned.ok) {
          await callTool('update_run_state', {
            projectId: board.project.id,
            runId: resumePayload.activeRun.runId,
            status: resumePayload.previousStatus ?? run.status,
          }).catch(() => {});
          await refreshBoard();
          setActionBanner({ kind: 'error', text: spawned.message });
          return;
        }
        deliveredViaComposer = spawned.delivery === 'composer_context';
        if (spawned.conversationId) {
          await callTool('update_run_state', {
            projectId: board.project.id,
            runId: resumePayload.activeRun.runId,
            conversationId: spawned.conversationId,
          }).catch(() => {});
        }
      }
      await refreshBoard();
      setActionBanner({
        kind: 'success',
        text: deliveredViaComposer
          ? 'Autonomous run resume prompt attached to the chat composer — press Enter in chat to launch.'
          : 'Resumed autonomous run in a fresh chat.',
      });
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to resume autonomous run.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismissRun = async (run: ActiveRunSummary) => {
    if (!board) return;
    setBusyKey('run-dismiss');
    setActionBanner(null);
    try {
      const res = await callTool('app_dismiss_run', {
        projectId: board.project.id,
        runId: run.runId,
      });
      if (res.isError) {
        setActionBanner({ kind: 'error', text: extractToolErrorMessage(res) });
        return;
      }
      await refreshBoard();
      setActionBanner({ kind: 'success', text: 'Dismissed autonomous run banner.' });
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to dismiss autonomous run.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const fetchHydratedTicketSpec = useCallback(
    async (
      ticket: TicketItem,
      taskKey?: string,
    ): Promise<{ hydratedSpec: string; lineOneTitle: string; blockerState: SpecBlockerState | null } | null> => {
      let specRes: ToolCallResultLike;
      try {
        specRes = await callTool(
          'get_ticket_spec',
          taskKey ? { taskKey } : { ticketKey: ticket.ticketKey },
        );
      } catch (err) {
        await refreshBoard(undefined, { background: true });
        setActionBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to fetch live ticket spec.',
        });
        return null;
      }

      if (specRes.isError) {
        await refreshBoard(undefined, { background: true });
        surfaceMutationError(specRes);
        return null;
      }

      const blockerState = extractSpecBlockerState(specRes);
      const liveCheck = evaluateLiveSpecBlockerCheck(blockerState, taskKey);
      if (liveCheck.blocked) {
        await refreshBoard(undefined, { background: true });
        setActionBanner({
          kind: 'error',
          text: `Cannot ${taskKey ? 'attach' : 'pull'} ${taskKey ?? ticket.ticketKey}: blocked by ${liveCheck.blockers.join(', ') || 'upstream dependency'}.`,
        });
        return null;
      }

      const rawText = extractTextContent(specRes);
      const hydratedSpec =
        rawText ||
        `VibeBoard Ref: ${ticket.ticketKey}${taskKey ? ` / ${taskKey}` : ''}\nTicket: ${ticket.ticketKey} — ${ticket.title}`;
      const lineOneTitle = buildLineOneTitle(ticket.ticketKey, hydratedSpec, taskKey);
      return { hydratedSpec, lineOneTitle, blockerState };
    },
    [callTool, refreshBoard, surfaceMutationError],
  );

  const handleAttachContext = async (ticket: TicketItem, task: TicketTaskItem) => {
    const app = appRef.current;
    if (!app || !hostCaps.updateModelContext) return;
    const activeBlockers = resolveActiveTicketBlockers(ticket, board?.tickets);
    const { taskBlockers, isTaskBlocked } = getTaskBlockerInfo(task, activeBlockers);
    if (isTaskBlocked) {
      setActionBanner({
        kind: 'error',
        text: `Cannot attach ${task.taskKey}: blocked by ${taskBlockers.join(', ') || 'upstream dependency'}.`,
      });
      return;
    }
    setBusyKey(`attach-${ticket.ticketKey}`);
    setActionBanner(null);
    try {
      const spec = await fetchHydratedTicketSpec(ticket, task.taskKey);
      if (!spec) return;
      const liveCheck = evaluateLiveSpecBlockerCheck(spec.blockerState, task.taskKey);
      if (liveCheck.blocked) {
        await refreshBoard(undefined, { background: true });
        setActionBanner({
          kind: 'error',
          text: `Cannot attach ${task.taskKey}: blocked by ${liveCheck.blockers.join(', ') || 'upstream dependency'}.`,
        });
        return;
      }
      await app.updateModelContext({
        content: [{ type: 'text', text: spec.hydratedSpec }],
      });
      setActionBanner({ kind: 'success', text: `Attached ${task.taskKey} to chat context.` });
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to attach task to chat.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handlePullIntoCurrentChat = async (ticket: TicketItem) => {
    const app = appRef.current;
    if (!app || !hostCaps.message) return;
    const activeBlockers = resolveActiveTicketBlockers(ticket, board?.tickets);
    if (!activeBlockers.canPullToChat) {
      setActionBanner({
        kind: 'error',
        text: `Cannot pull ${ticket.ticketKey}: blocked by ${activeBlockers.blockerRefs.join(', ') || 'upstream dependency'}.`,
      });
      return;
    }
    setBusyKey(`pull-${ticket.ticketKey}`);
    setActionBanner(null);
    try {
      const spec = await fetchHydratedTicketSpec(ticket);
      if (!spec) return;
      const liveCheck = evaluateLiveSpecBlockerCheck(spec.blockerState);
      if (liveCheck.blocked) {
        await refreshBoard(undefined, { background: true });
        setActionBanner({
          kind: 'error',
          text: `Cannot pull ${ticket.ticketKey}: blocked by ${liveCheck.blockers.join(', ') || 'upstream dependency'}.`,
        });
        return;
      }
      const { hydratedSpec, lineOneTitle } = spec;

      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: hydratedSpec }],
      });

      const lsKnownUnavailable = conversationService !== null && !conversationService.available;
      if (lsKnownUnavailable) {
        setActionBanner({
          kind: 'success',
          text: `Pulled ${ticket.ticketKey} into current chat (chat rename skipped: LS unavailable).`,
        });
        return;
      }

      const renameRes = await callTool('app_rename_conversation', { title: lineOneTitle });
      const renamePayload = extractStructuredPayload<{ ok?: boolean; code?: string }>(renameRes);
      if (!renameRes.isError && renamePayload?.ok !== false) {
        setActionBanner({
          kind: 'success',
          text: `Pulled ${ticket.ticketKey} into current chat and renamed chat to "${lineOneTitle}".`,
        });
      } else {
        setActionBanner({
          kind: 'success',
          text: `Pulled ${ticket.ticketKey} into current chat (chat rename skipped: ${extractToolErrorMessage(renameRes)}).`,
        });
      }
    } catch (err) {
      setActionBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to pull into current chat.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const sprintFilteredTickets = useMemo(
    () =>
      filterTicketsForSprintSelection(
        board?.tickets ?? [],
        board?.sprints ?? [],
        selectedSprintId,
        showCompletedSprints,
      ),
    [board?.tickets, board?.sprints, selectedSprintId, showCompletedSprints],
  );

  const columnCounts = useMemo(() => {
    const counts: Record<TicketStatus, number> = {
      backlog: 0,
      ready: 0,
      in_progress: 0,
      in_review: 0,
      done: 0,
    };
    for (const ticket of sprintFilteredTickets) {
      if (ticket.status in counts) {
        counts[ticket.status] += 1;
      }
    }
    return counts;
  }, [sprintFilteredTickets]);

  const visibleTickets = useMemo(() => {
    const filtered =
      selectedColumn === 'all'
        ? sprintFilteredTickets
        : sprintFilteredTickets.filter((t) => t.status === selectedColumn);
    return sortTicketsForBoardView(filtered, board?.sprints ?? []);
  }, [sprintFilteredTickets, selectedColumn, board?.sprints]);

  const groupedVisibleTickets = useMemo(() => {
    if (selectedSprintId !== 'all') return null;
    return groupTicketsBySprint(visibleTickets, board?.sprints ?? []);
  }, [selectedSprintId, visibleTickets, board?.sprints]);

  const selectedProject: ProjectSummary | undefined = useMemo(
    () =>
      projects.find((p) => p.id === selectedProjectId || p.keyPrefix === selectedProjectId) ??
      board?.project,
    [projects, selectedProjectId, board?.project],
  );

  const activeProject: ProjectSummary | undefined = useMemo(() => {
    if (
      board?.project &&
      (!selectedProjectId ||
        board.project.id === selectedProjectId ||
        board.project.keyPrefix === selectedProjectId)
    ) {
      return board.project;
    }
    return selectedProject;
  }, [board?.project, selectedProjectId, selectedProject]);

  const workspaceBinding = useMemo(
    () =>
      computeWorkspaceBindingStatus(activeProject, conversationService, {
        hostMessageAvailable: hostBridgeAvailable,
      }),
    [activeProject, conversationService, hostBridgeAvailable],
  );

  const workspaceDetailLabel = useMemo(() => {
    const repoLabel = formatCompactPathLabel(workspaceBinding.repoPath);
    if (repoLabel) return repoLabel;
    const id = workspaceBinding.linkedProjectId;
    if (!id) return null;
    return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  }, [workspaceBinding.repoPath, workspaceBinding.linkedProjectId]);

  const activeProjectId = activeProject?.id ?? '';

  useEffect(() => {
    setEditingRepoPath(false);
    setRepoPathDraft('');
  }, [activeProjectId]);

  const selectedSprint: SprintSummary | undefined = useMemo(() => {
    if (selectedSprintId === 'all' || selectedSprintId === 'backlog') return undefined;
    return (board?.sprints ?? []).find((s) => s.id === selectedSprintId);
  }, [board?.sprints, selectedSprintId]);

  const selectedSprintTicketCount = useMemo(() => {
    if (!selectedSprint) return 0;
    return (board?.tickets ?? []).filter((t) => t.sprintId === selectedSprint.id).length;
  }, [board?.tickets, selectedSprint]);

  const partitionedSprints = useMemo(
    () => partitionAndRankSprints(board?.sprints ?? []),
    [board?.sprints],
  );

  const completedSprintCount = partitionedSprints.completed.length;

  const visibleRankedSprints = useMemo(
    () => (showCompletedSprints ? partitionedSprints.all : partitionedSprints.open),
    [partitionedSprints, showCompletedSprints],
  );

  const allOptionTicketCount = useMemo(
    () =>
      filterTicketsForSprintSelection(
        board?.tickets ?? [],
        board?.sprints ?? [],
        'all',
        showCompletedSprints,
      ).length,
    [board?.tickets, board?.sprints, showCompletedSprints],
  );

  const handleToggleShowCompleted = useCallback(() => {
    const nextShowCompleted = !showCompletedSprintsRef.current;
    showCompletedSprintsRef.current = nextShowCompleted;
    setShowCompletedSprints(nextShowCompleted);
    if (!nextShowCompleted && board?.sprints) {
      reconcileSprintSelection(board.sprints, { showCompleted: false });
    }
  }, [board?.sprints, reconcileSprintSelection]);

  const activeSprintToComplete: SprintSummary | undefined = useMemo(() => {
    const sprints = board?.sprints ?? [];
    if (selectedSprintId !== 'all' && selectedSprintId !== 'backlog') {
      const selected = sprints.find((s) => s.id === selectedSprintId);
      if (selected?.status === 'active') return selected;
    }
    return partitionedSprints.open.find((entry) => entry.sprint.status === 'active')?.sprint;
  }, [board?.sprints, partitionedSprints.open, selectedSprintId]);

  const activeSprintStats = useMemo(() => {
    if (!activeSprintToComplete) return { done: 0, rollover: 0 };
    const inSprint = (board?.tickets ?? []).filter((t) => t.sprintId === activeSprintToComplete.id);
    const done = inSprint.filter((t) => t.status === 'done').length;
    return { done, rollover: inSprint.length - done };
  }, [activeSprintToComplete, board?.tickets]);

  const lsUnavailableMessage = useMemo(
    () =>
      formatLsUnavailableMessage(conversationService, {
        hostMessageAvailable: hostBridgeAvailable,
      }),
    [conversationService, hostBridgeAvailable],
  );

  const openSprintToRun = useMemo(
    () => resolveOpenSprintForRun(board?.sprints ?? [], selectedSprintId),
    [board?.sprints, selectedSprintId],
  );

  const sprintRunQueue = useMemo(
    () =>
      openSprintToRun
        ? computeSprintRunQueueSummary(board?.tickets ?? [], openSprintToRun.id)
        : { runnableTicketKeys: [], runnableCount: 0, blockedEligibleCount: 0 },
    [board?.tickets, openSprintToRun],
  );

  const sprintRunControl = useMemo(
    () =>
      openSprintToRun
        ? getSprintRunControlState({
            sprint: openSprintToRun,
            runnableCount: sprintRunQueue.runnableCount,
            blockedEligibleCount: sprintRunQueue.blockedEligibleCount,
            activeRun: board?.activeRun ?? null,
            conversationService,
            hostMessageAvailable: hostBridgeAvailable,
            busyKey,
          })
        : null,
    [
      board?.activeRun,
      busyKey,
      conversationService,
      hostBridgeAvailable,
      openSprintToRun,
      sprintRunQueue.blockedEligibleCount,
      sprintRunQueue.runnableCount,
    ],
  );

  return (
    <div className="vb-shell">
      <header className="vb-header">
        <div className="vb-brand">
          <span className={`vb-dot ${connectionError ? 'err' : configured && connected ? 'ok' : ''}`} />
          <span>VibeBoard</span>
        </div>

        <div className="vb-header-controls">
          {projects.length > 0 &&
            (selectedProject && renamingProject ? (
              <form
                className="vb-project-rename-form"
                onSubmit={(e) => void handleRenameProject(e)}
              >
                <input
                  type="text"
                  aria-label={`New name for ${selectedProject.name}`}
                  className="vb-input vb-select-project"
                  value={renameProjectDraft}
                  onChange={(e) => setRenameProjectDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setRenamingProject(false);
                    }
                  }}
                  disabled={busyKey === `rename-project:${selectedProject.id}`}
                  autoFocus
                />
                <button
                  type="submit"
                  className="vb-btn vb-btn-primary vb-btn-xs"
                  disabled={
                    busyKey === `rename-project:${selectedProject.id}` ||
                    !renameProjectDraft.trim()
                  }
                >
                  {busyKey === `rename-project:${selectedProject.id}` ? 'Saving…' : 'Save'}
                </button>
                <button
                  type="button"
                  className="vb-btn vb-btn-xs"
                  onClick={() => setRenamingProject(false)}
                  disabled={busyKey === `rename-project:${selectedProject.id}`}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <>
                <select
                  aria-label="Project"
                  className="vb-select vb-select-project"
                  value={selectedProjectId}
                  onChange={(e) => void handleProjectChange(e.target.value)}
                  disabled={busyKey === 'refresh'}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.keyPrefix} · {p.name}
                    </option>
                  ))}
                </select>
                {selectedProject && (
                  <button
                    type="button"
                    className="vb-btn vb-btn-xs"
                    aria-label={`Rename ${selectedProject.name}`}
                    title="Rename project"
                    disabled={busyKey === 'refresh'}
                    onClick={() => {
                      setRenamingProject(true);
                      setRenameProjectDraft(selectedProject.name);
                    }}
                  >
                    ✎
                  </button>
                )}
                <button
                  type="button"
                  className="vb-btn vb-btn-xs"
                  title="Create a new project in the vault"
                  disabled={busyKey === 'create-project'}
                  onClick={() => {
                    setNewProjectError(null);
                    setNewProjectName('');
                    setNewProjectKeyPrefix('');
                    setNewProjectOpen(true);
                  }}
                >
                  + New Project
                </button>
              </>
            ))}

          {configured && (
            <button
              type="button"
              className="vb-btn"
              onClick={handleManualRefresh}
              disabled={busyKey === 'refresh'}
              title="Refresh board (auto-polls every 15s while visible)"
            >
              {busyKey === 'refresh' || isPolling ? 'Syncing…' : 'Refresh'}
            </button>
          )}

          <button
            type="button"
            className="vb-btn"
            onClick={() => {
              setShowSettings((v) => {
                const next = !v;
                if (next) setConfigStatusMsg(null);
                return next;
              });
            }}
            title="Connection settings"
            aria-expanded={(!loading && !configured && !configLoadFailed) || showSettings}
          >
            {showSettings && (configured || configLoadFailed) ? 'Close' : 'Settings'}
          </button>
        </div>

        {configured && activeProject && (
          <div className="vb-workspace-bar" role="status" aria-label="Workspace binding status">
            <div className="vb-workspace-meta">
              <span
                className={`vb-workspace-badge is-${workspaceBinding.kind}`}
                title={workspaceBinding.detailTitle}
              >
                <span className="vb-workspace-dot" aria-hidden="true" />
                {workspaceBinding.badgeLabel}
              </span>
              {workspaceDetailLabel && (
                <span
                  className="vb-workspace-detail"
                  title={workspaceBinding.detailTitle}
                >
                  {workspaceDetailLabel}
                </span>
              )}
            </div>
            <div className="vb-workspace-actions">
              {editingRepoPath ? (
                <form className="vb-workspace-repo-form" onSubmit={(e) => void handleSaveRepoPath(e)}>
                  <input
                    type="text"
                    aria-label="Repository path"
                    className="vb-input vb-workspace-repo-input"
                    value={repoPathDraft}
                    placeholder="D:\GitHub\my-repo"
                    onChange={(e) => setRepoPathDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setEditingRepoPath(false);
                      }
                    }}
                    disabled={busyKey === 'save-repo-path'}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="vb-btn vb-btn-primary vb-btn-xs"
                    disabled={busyKey === 'save-repo-path' || !repoPathDraft.trim()}
                  >
                    {busyKey === 'save-repo-path' ? 'Saving…' : 'Save'}
                  </button>
                  <button
                    type="button"
                    className="vb-btn vb-btn-xs"
                    onClick={() => setEditingRepoPath(false)}
                    disabled={busyKey === 'save-repo-path'}
                  >
                    Cancel
                  </button>
                  {conversationService?.currentRepoPath &&
                    conversationService.currentRepoPath !== repoPathDraft && (
                      <button
                        type="button"
                        className="vb-btn vb-btn-xs"
                        onClick={() => setRepoPathDraft(conversationService.currentRepoPath ?? '')}
                        disabled={busyKey === 'save-repo-path'}
                        title={`Use the open workspace folder: ${conversationService.currentRepoPath}`}
                      >
                        Use open
                      </button>
                    )}
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    className="vb-btn vb-btn-xs vb-workspace-repo-btn"
                    onClick={() => {
                      setRepoPathDraft(
                        workspaceBinding.repoPath ?? conversationService?.currentRepoPath ?? '',
                      );
                      setEditingRepoPath(true);
                    }}
                    title={
                      workspaceBinding.repoPath
                        ? `Edit bound repository path (${workspaceBinding.repoPath})`
                        : 'Bind this board to a repository folder path'
                    }
                  >
                    {workspaceBinding.repoPath ? 'Edit Repo' : 'Set Repo'}
                  </button>
                  {board?.project && (
                    <>
                      <select
                        className="vb-select vb-select-compact"
                        aria-label="Factory Policy"
                        title="Factory verification policy (standard = warnings, strict = hard MCP gates)"
                        value={board.project.factoryPolicy ?? 'standard'}
                        disabled={busyKey === 'factory-settings'}
                        onChange={async (e) => {
                          const factoryPolicy = e.target.value as 'standard' | 'strict';
                          setBusyKey('factory-settings');
                          try {
                            await callTool('app_update_factory_settings', {
                              projectId: board.project.id,
                              factoryPolicy,
                            });
                            await refreshBoard(board.project.id, { background: true });
                            setActionBanner({
                              kind: 'success',
                              text: `Factory policy set to ${factoryPolicy}.`,
                            });
                          } finally {
                            setBusyKey(null);
                          }
                        }}
                      >
                        <option value="standard">Policy: Standard</option>
                        <option value="strict">Policy: Strict</option>
                      </select>
                      <select
                        className="vb-select vb-select-compact"
                        aria-label="Git Isolation Mode"
                        title="Git isolation mode for autonomous runs"
                        value={board.project.gitIsolationMode ?? (board.project.repoPath ? 'branch' : 'none')}
                        disabled={busyKey === 'factory-settings'}
                        onChange={async (e) => {
                          const gitIsolationMode = e.target.value as 'none' | 'branch' | 'worktree';
                          setBusyKey('factory-settings');
                          try {
                            await callTool('app_update_factory_settings', {
                              projectId: board.project.id,
                              gitIsolationMode,
                            });
                            await refreshBoard(board.project.id, { background: true });
                            setActionBanner({
                              kind: 'success',
                              text: `Git isolation set to ${gitIsolationMode}.`,
                            });
                          } finally {
                            setBusyKey(null);
                          }
                        }}
                      >
                        <option value="branch">Git: Branch</option>
                        <option value="worktree">Git: Worktree</option>
                        <option value="none">Git: None</option>
                      </select>
                    </>
                  )}
                  {workspaceBinding.showLinkButton && (
                    <button
                      type="button"
                      className="vb-btn vb-btn-xs vb-workspace-link-btn"
                      onClick={() => void handleLinkProjectWorkspace()}
                      disabled={busyKey === 'link-workspace' || !workspaceBinding.canLinkCurrent}
                      title={
                        workspaceBinding.canLinkCurrent
                          ? 'Bind this board to the current Antigravity workspace'
                          : 'Current Antigravity workspace ID (ANTIGRAVITY_PROJECT_ID) is unavailable in this session.'
                      }
                    >
                      {busyKey === 'link-workspace'
                        ? 'Linking…'
                        : workspaceBinding.linkButtonLabel}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </header>

      {!loading && !configured && !configLoadFailed && (
        <div className="vb-banner warning" role="status">
          <span>
            <strong>Unconfigured:</strong> Enter the absolute path to your local Obsidian vault below to connect. Everything runs 100% locally — no internet required.
          </span>
        </div>
      )}

      {vaultHealth && formatVaultConflictWarning(vaultHealth) && (
        <div className="vb-banner warning vb-conflict-banner" role="status">
          <span>
            <strong>Google Drive sync warning:</strong> {formatVaultConflictWarning(vaultHealth)}
          </span>
          <button
            type="button"
            className="vb-btn vb-btn-xs"
            onClick={() => setVaultHealth((prev) => (prev ? { ...prev, conflictCount: 0, conflicts: [], isStreamDrive: false } : prev))}
          >
            Dismiss
          </button>
        </div>
      )}

      {connectionError && (
        <div className="vb-banner error" role="alert">
          <span>
            <strong>{formatConnectionErrorTitle(connectionError)}:</strong> {connectionError.message}
          </span>
          <div className="vb-action-group">
            {(classifyConnectionError(connectionError) === 'offline' || configLoadFailed) && (
              <button
                type="button"
                className="vb-btn vb-btn-xs"
                onClick={handleManualRefresh}
                disabled={busyKey === 'refresh'}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className="vb-btn vb-btn-xs"
              onClick={() =>
                openSettingsDrawer(
                  classifyConnectionError(connectionError) === 'vault' ||
                    classifyConnectionError(connectionError) === 'unconfigured',
                )
              }
            >
              {classifyConnectionError(connectionError) === 'vault' ? 'Fix Vault Path' : 'Settings'}
            </button>
          </div>
        </div>
      )}

      {actionBanner && (
        <div className={`vb-banner ${actionBanner.kind}`} role="status">
          <span>{actionBanner.text}</span>
          <button type="button" className="vb-btn vb-btn-xs" onClick={() => setActionBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {((!loading && !configured && !configLoadFailed) || showSettings) && (
        <section className="vb-card vb-drawer" aria-label="Connection Settings">
          <div className="vb-drawer-header">
            <div className="vb-action-group">
              <strong>Connection Settings</strong>
              {config?.source && <span className="vb-pill">{config.source}</span>}
            </div>
            {(configured || configLoadFailed) && (
              <button
                type="button"
                className="vb-btn vb-btn-xs"
                onClick={() => setShowSettings(false)}
              >
                Close
              </button>
            )}
          </div>

          <form className="vb-drawer-form" onSubmit={(e) => void handleSaveConfig(e)}>
            <div className="vb-field">
              <label className="vb-label" htmlFor="vb-vault-path">
                Obsidian Vault Path
              </label>
              <input
                ref={vaultPathInputRef}
                id="vb-vault-path"
                className="vb-input"
                type="text"
                placeholder="C:\Users\you\Obsidian\VibeBoard"
                value={vaultPathInput}
                onChange={(e) => setVaultPathInput(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                required
              />
              <p className="vb-hint">
                The absolute path to a local folder. VibeBoard reads and writes Markdown notes directly — no
                server, no API key, no internet.
              </p>
            </div>

            {vaultHealth && (
              <div className="vb-hint">
                <span>
                  status: {vaultHealth.ok ? 'ok' : 'unavailable'} · exists: {String(vaultHealth.exists)} ·
                  readable: {String(vaultHealth.readable)} · writable: {String(vaultHealth.writable)}
                </span>
                {vaultHealth.errors.length > 0 && (
                  <span className="vb-error-text">{vaultHealth.errors.join(' ')}</span>
                )}
              </div>
            )}

            <div className="vb-hint">
              host bridge: message={String(hostCaps.message)} · updateModelContext=
              {String(hostCaps.updateModelContext)}
            </div>

            {configStatusMsg && (
              <div className={`vb-banner ${configStatusMsg.kind}`}>{configStatusMsg.text}</div>
            )}

            <div className="vb-action-group">
              <button
                type="button"
                className="vb-btn"
                onClick={() => void handleTestConnection()}
                disabled={busyKey === 'test-conn' || busyKey === 'config'}
              >
                {busyKey === 'test-conn' ? 'Testing…' : 'Test Vault'}
              </button>
              <button
                type="button"
                className="vb-btn"
                onClick={() => void handleTestConnection({ createIfMissing: true })}
                disabled={busyKey === 'test-conn' || busyKey === 'config'}
                title="Create the vault folder and overview base if it does not exist yet"
              >
                Initialize &amp; Connect
              </button>
              <button
                type="submit"
                className="vb-btn vb-btn-primary"
                disabled={busyKey === 'config' || !vaultPathInput.trim()}
              >
                {busyKey === 'config' ? 'Saving…' : 'Save Vault Path'}
              </button>
            </div>
          </form>
        </section>
      )}

      {loading ? (
        <div className="vb-empty">Loading VibeBoard…</div>
      ) : configured && board ? (
        <>
          {lsUnavailableMessage && !lsBannerDismissed && (
            <div className="vb-banner warning vb-ls-unavailable-banner" role="status">
              <span>
                <strong>Autonomous Runner unavailable:</strong> {lsUnavailableMessage}
              </span>
              <button
                type="button"
                className="vb-btn vb-btn-xs"
                onClick={() => setLsBannerDismissed(true)}
              >
                Dismiss
              </button>
            </div>
          )}
          {board.activeRun &&
            (() => {
              const activeRun = board.activeRun;
              const isStopping =
                activeRun.status === 'running' && Boolean(activeRun.stopRequestedAt);
              const progress = computeActiveRunProgress(activeRun, board.tickets);
              const controls = getActiveRunControlAvailability(activeRun);
              const isRunBusy =
                busyKey === 'run-stop' || busyKey === 'run-resume' || busyKey === 'run-dismiss';
              const lsUnavailable =
                conversationService !== null &&
                !conversationService.available &&
                !hostBridgeAvailable;
              const rolloverCount =
                typeof activeRun.rolloverCount === 'number' &&
                Number.isFinite(activeRun.rolloverCount) &&
                activeRun.rolloverCount >= 0
                  ? Math.floor(activeRun.rolloverCount)
                  : 0;
              const maxRollovers =
                typeof activeRun.maxRollovers === 'number' &&
                Number.isFinite(activeRun.maxRollovers) &&
                activeRun.maxRollovers >= 0
                  ? Math.floor(activeRun.maxRollovers)
                  : 10;
              const rolloverWarn =
                maxRollovers > 0 && rolloverCount >= Math.max(1, maxRollovers - 2);
              const pausedItems = activeRun.pausedItems ?? [];

              return (
                <section
                  className={`vb-run-banner is-${activeRun.status}${isStopping ? ' is-stopping' : ''}`}
                  role="region"
                  aria-label="Active autonomous run"
                >
                  <div className="vb-run-banner-header">
                    <span
                      className={`vb-run-status-badge is-${activeRun.status}${isStopping ? ' is-stopping' : ''}`}
                    >
                      {activeRun.status === 'running' && !activeRun.stopRequestedAt && (
                        <span className="vb-run-live-dot" aria-hidden="true" />
                      )}
                      {formatRunStatusLabel(activeRun)}
                    </span>
                    <span className="vb-run-scope">
                      {formatRunScopeLabel(activeRun, board.sprints)}
                    </span>
                  </div>

                  <div className="vb-run-banner-metrics">
                    <span className="vb-run-metric">{progress.label}</span>
                    {activeRun.scope === 'sprint' && activeRun.currentTicketKey && (
                      <span className="vb-run-metric">
                        Current: {activeRun.currentTicketKey}
                      </span>
                    )}
                    {activeRun.currentTicketKey &&
                      activeRun.activeBranches?.[activeRun.currentTicketKey.toUpperCase()] && (
                        <span
                          className="vb-run-metric"
                          title="Isolated git branch for current ticket"
                        >
                          Branch: {activeRun.activeBranches[activeRun.currentTicketKey.toUpperCase()]!.branch}
                        </span>
                      )}
                    <span className={`vb-run-metric${rolloverWarn ? ' is-warn' : ''}`}>
                      Rollovers {formatRunRolloverLabel(activeRun)}
                    </span>
                  </div>

                  <div
                    className="vb-run-progress-track"
                    role="progressbar"
                    aria-valuenow={progress.percent}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Autonomous run progress"
                  >
                    <div
                      className={`vb-run-progress-fill is-${activeRun.status}${isStopping ? ' is-stopping' : ''}`}
                      style={{ width: `${Math.max(0, Math.min(100, progress.percent))}%` }}
                    />
                  </div>

                  {pausedItems.length > 0 && (
                    <div className="vb-run-paused-section">
                      <div className="vb-run-paused-heading">
                        Parked decisions &amp; blockers ({pausedItems.length})
                      </div>
                      <ul className="vb-run-paused-list">
                        {pausedItems.map((item, idx) => {
                          const keyLabel = item.taskKey ?? item.ticketKey;
                          return (
                            <li
                              key={`${item.kind}-${keyLabel ?? 'item'}-${item.pausedAt}-${idx}`}
                              className="vb-run-paused-item"
                            >
                              <span className="vb-run-paused-kind">
                                {formatPausedItemKindLabel(item.kind)}
                              </span>
                              {keyLabel && <span className="vb-run-paused-key">{keyLabel}</span>}
                              <span className="vb-run-paused-reason">{item.reason}</span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}

                  <div className="vb-run-banner-actions">
                    {controls.canStop && (
                      <button
                        type="button"
                        className="vb-btn vb-btn-xs vb-btn-danger"
                        onClick={() => void handleStopRun(activeRun)}
                        disabled={isRunBusy}
                      >
                        {busyKey === 'run-stop' ? 'Stopping…' : controls.stopLabel}
                      </button>
                    )}
                    {controls.canResume && (
                      <button
                        type="button"
                        className="vb-btn vb-btn-xs vb-btn-primary"
                        onClick={() => void handleResumeRun(activeRun)}
                        disabled={isRunBusy || lsUnavailable}
                        title={
                          lsUnavailable
                            ? 'Antigravity Language Server is unavailable; cannot launch a fresh chat to resume.'
                            : undefined
                        }
                      >
                        {busyKey === 'run-resume' ? 'Resuming…' : 'Resume Run'}
                      </button>
                    )}
                    {controls.canDismiss && (
                      <button
                        type="button"
                        className="vb-btn vb-btn-xs"
                        onClick={() => void handleDismissRun(activeRun)}
                        disabled={isRunBusy}
                      >
                        {busyKey === 'run-dismiss' ? 'Dismissing…' : 'Dismiss'}
                      </button>
                    )}
                  </div>
                </section>
              );
            })()}
          <div className="vb-toolbar">
            <div className="vb-sprint-group">
              {selectedSprint && renamingSprintId === selectedSprint.id ? (
                <form
                  className="vb-sprint-group"
                  onSubmit={(e) => void handleRenameSprint(e, selectedSprint)}
                >
                  <input
                    type="text"
                    aria-label={`New name for ${selectedSprint.name}`}
                    className="vb-input vb-sprint-select"
                    value={renameSprintDraft}
                    onChange={(e) => setRenameSprintDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setRenamingSprintId(null);
                      }
                    }}
                    disabled={busyKey === `rename-sprint:${selectedSprint.id}`}
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="vb-btn vb-btn-primary vb-btn-xs"
                    disabled={
                      busyKey === `rename-sprint:${selectedSprint.id}` ||
                      !renameSprintDraft.trim()
                    }
                  >
                    {busyKey === `rename-sprint:${selectedSprint.id}` ? 'Saving…' : 'Save'}
                  </button>
                  <button
                    type="button"
                    className="vb-btn vb-btn-xs"
                    onClick={() => setRenamingSprintId(null)}
                    disabled={busyKey === `rename-sprint:${selectedSprint.id}`}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <>
                  <select
                    aria-label="Sprint filter"
                    className="vb-select vb-sprint-select"
                    value={selectedSprintId}
                    onChange={(e) => {
                      hasInitializedSprintRef.current = true;
                      selectedSprintIdRef.current = e.target.value;
                      setSelectedSprintId(e.target.value);
                      setRenamingSprintId(null);
                    }}
                  >
                    <option value="all">
                      {showCompletedSprints
                        ? `All Sprints (${allOptionTicketCount})`
                        : `All Open Sprints (${allOptionTicketCount})`}
                    </option>
                    {visibleRankedSprints.map((entry) => (
                      <option key={entry.sprint.id} value={entry.sprint.id}>
                        {formatSprintOptionLabel(entry)}
                      </option>
                    ))}
                    <option value="backlog">Unassigned / Backlog</option>
                  </select>
                  {selectedSprint && (
                    <button
                      type="button"
                      className="vb-btn vb-btn-xs"
                      aria-label={`Rename ${selectedSprint.name}`}
                      title="Rename sprint"
                      onClick={() => {
                        setRenamingSprintId(selectedSprint.id);
                        setRenameSprintDraft(selectedSprint.name);
                      }}
                    >
                      ✎
                    </button>
                  )}
                  {completedSprintCount > 0 && (
                    <button
                      type="button"
                      className={`vb-btn vb-btn-xs vb-completed-toggle${showCompletedSprints ? ' active' : ''}`}
                      aria-pressed={showCompletedSprints}
                      title={
                        showCompletedSprints
                          ? 'Hide completed and archived sprints'
                          : 'Show completed and archived sprints'
                      }
                      onClick={handleToggleShowCompleted}
                    >
                      {`Show completed (${completedSprintCount})`}
                    </button>
                  )}
                </>
              )}
            </div>

            <div className="vb-toolbar-actions">
              {openSprintToRun && sprintRunControl && (
                <button
                  type="button"
                  className={`vb-btn vb-btn-primary vb-run-sprint-btn${sprintRunControl.locked ? ' vb-btn-locked' : ''}`}
                  disabled={sprintRunControl.disabled}
                  aria-disabled={sprintRunControl.disabled}
                  aria-label={sprintRunControl.ariaLabel}
                  title={sprintRunControl.tooltip}
                  onClick={() => {
                    if (!sprintRunControl.disabled) {
                      void handleStartRun({ scope: 'sprint', sprintId: openSprintToRun.id });
                    }
                  }}
                >
                  {busyKey === 'run-sprint'
                    ? 'Starting…'
                    : `Run Sprint (${sprintRunQueue.runnableCount} ready)`}
                </button>
              )}

              {selectedSprint && (
                <button
                  type="button"
                  className="vb-btn"
                  disabled={busyKey === `scorecard:${selectedSprint.id}`}
                  onClick={async () => {
                    if (scorecardOpen && scorecardData?.sprintId === selectedSprint.id) {
                      setScorecardOpen(false);
                      return;
                    }
                    setBusyKey(`scorecard:${selectedSprint.id}`);
                    try {
                      const res = await callTool('get_sprint_scorecard', {
                        projectId: board.project.id,
                        sprintId: selectedSprint.id,
                        includeChangelogPreview: true,
                      });
                      const payload = extractStructuredPayload<{
                        scorecard?: {
                          totalTickets: number;
                          completedTickets: number;
                          firstPassVerifyPct: number | null;
                          holdoutPassPct: number | null;
                          autonomyPct: number | null;
                          rolloversPerTicket: number;
                          topParkKind: string | null;
                        };
                        changelog?: string;
                      }>(res);
                      if (payload?.scorecard) {
                        setScorecardData({
                          sprintId: selectedSprint.id,
                          scorecard: payload.scorecard,
                          changelog: payload.changelog,
                        });
                        setScorecardOpen(true);
                      }
                    } finally {
                      setBusyKey(null);
                    }
                  }}
                >
                  {scorecardOpen && scorecardData?.sprintId === selectedSprint.id
                    ? 'Hide Scorecard'
                    : 'Factory Scorecard'}
                </button>
              )}

              {selectedSprint && (
                <button
                  type="button"
                  className="vb-btn vb-btn-danger"
                  onClick={() => openDeleteSprintModal(selectedSprint)}
                >
                  Delete Sprint
                </button>
              )}

              {activeSprintToComplete && (
                <button
                  type="button"
                  className="vb-btn vb-btn-warning"
                  onClick={() => setCompleteSprintOpen(true)}
                >
                  Complete Sprint
                </button>
              )}
            </div>
          </div>

          {scorecardOpen &&
            selectedSprint &&
            scorecardData &&
            scorecardData.sprintId === selectedSprint.id && (
              <div className="vb-banner" role="region" aria-label="Factory Scorecard" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '6px' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', fontSize: '11.5px' }}>
                  <span>
                    <strong>Tickets:</strong> {scorecardData.scorecard.completedTickets}/{scorecardData.scorecard.totalTickets}
                  </span>
                  <span>
                    <strong>First-Pass Verify:</strong>{' '}
                    {scorecardData.scorecard.firstPassVerifyPct === null
                      ? 'N/A'
                      : `${scorecardData.scorecard.firstPassVerifyPct}%`}
                  </span>
                  <span>
                    <strong>Holdout Pass:</strong>{' '}
                    {scorecardData.scorecard.holdoutPassPct === null
                      ? 'N/A'
                      : `${scorecardData.scorecard.holdoutPassPct}%`}
                  </span>
                  <span>
                    <strong>Autonomy:</strong>{' '}
                    {scorecardData.scorecard.autonomyPct === null
                      ? 'N/A'
                      : `${scorecardData.scorecard.autonomyPct}%`}
                  </span>
                  <span>
                    <strong>Rollovers/Ticket:</strong> {scorecardData.scorecard.rolloversPerTicket}
                  </span>
                  {scorecardData.scorecard.topParkKind && (
                    <span>
                      <strong>Top Park:</strong> {scorecardData.scorecard.topParkKind}
                    </span>
                  )}
                </div>
                {scorecardData.changelog && (
                  <details>
                    <summary style={{ cursor: 'pointer', fontSize: '11.5px', fontWeight: 600 }}>
                      Sprint Changelog Preview
                    </summary>
                    <pre style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap', fontSize: '11px', maxHeight: '220px', overflow: 'auto' }}>
                      {scorecardData.changelog}
                    </pre>
                  </details>
                )}
              </div>
            )}

          <div className="vb-columns" role="tablist" aria-label="Column filter">
            <button
              type="button"
              className={`vb-col-badge ${selectedColumn === 'all' ? 'active' : ''}`}
              onClick={() => setSelectedColumn('all')}
            >
              <span>All</span>
              <span className="vb-col-count">{sprintFilteredTickets.length}</span>
            </button>
            {CANONICAL_STATUSES.map((status) => (
              <button
                key={status}
                type="button"
                className={`vb-col-badge ${selectedColumn === status ? 'active' : ''}`}
                onClick={() => setSelectedColumn((prev) => (prev === status ? 'all' : status))}
              >
                <span>{STATUS_LABELS[status]}</span>
                <span className="vb-col-count">{columnCounts[status]}</span>
              </button>
            ))}
          </div>

          {(() => {
            const renderTicketCard = (ticket: TicketItem) => {
                const isExpanded = Boolean(expandedTickets[ticket.ticketKey]);
                const doneTasks = ticket.tasks.filter((t) => t.isDone).length;
                const activeBlockers = resolveActiveTicketBlockers(ticket, board?.tickets);
                const blockerRefs = activeBlockers.blockerRefs;
                return (
                  <div
                    key={ticket.id}
                    className={`vb-ticket ${focusedTicketKey === ticket.ticketKey ? 'focused' : ''}`}
                  >
                    <div
                      className="vb-ticket-row"
                      onClick={() =>
                        setExpandedTickets((prev) => ({
                          ...prev,
                          [ticket.ticketKey]: !prev[ticket.ticketKey],
                        }))
                      }
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setExpandedTickets((prev) => ({
                            ...prev,
                            [ticket.ticketKey]: !prev[ticket.ticketKey],
                          }));
                        }
                      }}
                    >
                      <div className="vb-ticket-main">
                        <div className="vb-ticket-top">
                          <span className="vb-chevron">{isExpanded ? '▾' : '▸'}</span>
                          <span className="vb-key">{ticket.ticketKey}</span>
                          <span className="vb-title">{ticket.title}</span>
                        </div>
                      </div>

                      <div className="vb-badges">
                        {activeBlockers.isBlocked && (
                          <span
                            className="vb-pill blocked"
                            title={`Blocked by: ${blockerRefs.join(', ') || 'upstream dependency'}`}
                          >
                            Blocked{blockerRefs.length > 0 ? ` (${blockerRefs.length})` : ''}
                          </span>
                        )}
                        {activeBlockers.isBlocker && (
                          <span
                            className="vb-pill blocker"
                            title={`Blocks: ${activeBlockers.blocks.join(', ')}`}
                          >
                            Blocks {activeBlockers.blocks.length}
                          </span>
                        )}
                        {ticket.hasHoldouts && (
                          <span
                            className="vb-pill"
                            title="Hidden Holdout Scenarios stored in vault Scenarios/ (withheld from coding executors)"
                          >
                            Holdout
                          </span>
                        )}
                        {ticket.claimedBy && <span className="vb-pill">@{ticket.claimedBy}</span>}
                        <span className={`vb-pill prio-${ticket.priority}`}>{ticket.priority}</span>
                        <span className={`vb-pill ${ticket.status === 'done' ? 'done' : ''}`}>
                          {STATUS_LABELS[ticket.status] ?? ticket.status}
                        </span>
                        {ticket.tasks.length > 0 && (
                          <span className="vb-pill">
                            {doneTasks}/{ticket.tasks.length}
                          </span>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="vb-ticket-body">
                        {activeBlockers.isBlocked && (
                          <div className="vb-banner error" role="alert">
                            <span>
                              Blocked by: <strong>{blockerRefs.join(', ') || 'unresolved dependency'}</strong>
                            </span>
                          </div>
                        )}

                        {activeBlockers.externalBlockers.length > 0 && (
                          <div className="vb-banner warning vb-external-blocker-banner" role="note">
                            <span>
                              External blocker warning:{' '}
                              <strong>{activeBlockers.externalBlockers.join(', ')}</strong>
                            </span>
                          </div>
                        )}

                        {ticket.scenarios && ticket.scenarios.length > 0 && (
                          <div className="vb-banner" role="note">
                            <span>
                              <strong>Scenarios:</strong> {ticket.scenarios.join(' · ')}
                            </span>
                          </div>
                        )}

                        {ticket.twins && ticket.twins.length > 0 && (
                          <div className="vb-banner" role="note">
                            <span>
                              <strong>Local Twins:</strong> {ticket.twins.join(', ')}
                            </span>
                          </div>
                        )}

                        {holdoutEditorKey === ticket.ticketKey && (
                          <div className="vb-banner" role="region" aria-label={`Holdout Scenarios for ${ticket.ticketKey}`} style={{ flexDirection: 'column', alignItems: 'stretch', gap: '6px' }}>
                            <strong style={{ fontSize: '11.5px' }}>Holdout Scenarios (hidden from coding executors)</strong>
                            <textarea
                              className="vb-input"
                              rows={3}
                              placeholder="One hidden scenario per line"
                              value={holdoutDraftText}
                              onChange={(e) => setHoldoutDraftText(e.target.value)}
                            />
                            <input
                              type="text"
                              className="vb-input"
                              placeholder="Optional Holdout Verify command"
                              value={holdoutVerifyDraft}
                              onChange={(e) => setHoldoutVerifyDraft(e.target.value)}
                            />
                            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px' }}>
                              <input
                                type="checkbox"
                                checked={holdoutJudgeDraft}
                                onChange={(e) => setHoldoutJudgeDraft(e.target.checked)}
                              />
                              Require independent satisfaction judge review
                            </label>
                            <div style={{ display: 'flex', gap: '6px' }}>
                              <button
                                type="button"
                                className="vb-btn vb-btn-xs vb-btn-primary"
                                disabled={busyKey === `save-holdout:${ticket.ticketKey}`}
                                onClick={async () => {
                                  setBusyKey(`save-holdout:${ticket.ticketKey}`);
                                  try {
                                    const scenarios = holdoutDraftText
                                      .split('\n')
                                      .map((line) => line.trim())
                                      .filter(Boolean);
                                    await callTool('set_holdout_spec', {
                                      ticketKey: ticket.ticketKey,
                                      scenarios,
                                      ...(holdoutVerifyDraft.trim() ? { verifyCommand: holdoutVerifyDraft.trim() } : {}),
                                      requireSatisfactionJudge: holdoutJudgeDraft,
                                    });
                                    await refreshBoard(board.project.id, { background: true });
                                    setHoldoutEditorKey(null);
                                    setActionBanner({
                                      kind: 'success',
                                      text: `Saved holdout spec for ${ticket.ticketKey}.`,
                                    });
                                  } finally {
                                    setBusyKey(null);
                                  }
                                }}
                              >
                                Save Holdouts
                              </button>
                              <button
                                type="button"
                                className="vb-btn vb-btn-xs"
                                onClick={() => setHoldoutEditorKey(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="vb-ticket-actions">
                          <div className="vb-action-group">
                            <label className="vb-label" htmlFor={`col-${ticket.ticketKey}`}>
                              Column
                            </label>
                            <select
                              id={`col-${ticket.ticketKey}`}
                              className="vb-select"
                              value={ticket.status}
                              disabled={busyKey === ticket.ticketKey}
                              onChange={(e) => handleMoveColumn(ticket, e.target.value as TicketStatus)}
                            >
                              {CANONICAL_STATUSES.map((st) => (
                                <option key={st} value={st}>
                                  {STATUS_LABELS[st]}
                                </option>
                              ))}
                            </select>

                            <button
                              type="button"
                              className="vb-btn vb-btn-xs"
                              disabled={busyKey === ticket.ticketKey}
                              onClick={() => handleToggleClaim(ticket)}
                            >
                              {ticket.claimedBy ? 'Release' : 'Claim'}
                            </button>

                            <button
                              type="button"
                              className="vb-btn vb-btn-xs"
                              disabled={busyKey === `holdout:${ticket.ticketKey}`}
                              onClick={async () => {
                                if (holdoutEditorKey === ticket.ticketKey) {
                                  setHoldoutEditorKey(null);
                                  return;
                                }
                                setBusyKey(`holdout:${ticket.ticketKey}`);
                                try {
                                  const res = await callTool('get_holdout_spec', {
                                    ticketKey: ticket.ticketKey,
                                  });
                                  const payload = extractStructuredPayload<{
                                    holdoutSpec?: {
                                      scenarios?: string[];
                                      verifyCommand?: string;
                                      requireSatisfactionJudge?: boolean;
                                    } | null;
                                  }>(res);
                                  const spec = payload?.holdoutSpec;
                                  setHoldoutDraftText((spec?.scenarios ?? []).join('\n'));
                                  setHoldoutVerifyDraft(spec?.verifyCommand ?? '');
                                  setHoldoutJudgeDraft(Boolean(spec?.requireSatisfactionJudge));
                                  setHoldoutEditorKey(ticket.ticketKey);
                                } finally {
                                  setBusyKey(null);
                                }
                              }}
                            >
                              {holdoutEditorKey === ticket.ticketKey ? 'Close Holdouts' : 'Holdouts'}
                            </button>
                          </div>

                          <div className="vb-action-group">
                            {(() => {
                              const ticketRunControl = getTicketRunControlState({
                                ticket,
                                allTickets: board.tickets,
                                activeRun: board.activeRun ?? null,
                                conversationService,
                                hostMessageAvailable: hostBridgeAvailable,
                                busyKey,
                              });
                              const isThisTicketStarting =
                                busyKey === `run-ticket-${ticket.ticketKey}`;
                              return (
                                <button
                                  type="button"
                                  className={`vb-btn vb-btn-xs vb-btn-primary vb-run-ticket-btn${ticketRunControl.locked ? ' vb-btn-locked' : ''}`}
                                  disabled={ticketRunControl.disabled}
                                  aria-disabled={ticketRunControl.disabled}
                                  aria-label={ticketRunControl.ariaLabel}
                                  title={ticketRunControl.tooltip}
                                  onClick={() => {
                                    if (!ticketRunControl.disabled) {
                                      void handleStartRun({
                                        scope: 'ticket',
                                        ticketKey: ticket.ticketKey,
                                      });
                                    }
                                  }}
                                >
                                  {isThisTicketStarting ? 'Starting…' : 'Run Ticket'}
                                </button>
                              );
                            })()}

                            {hostCaps.message && (() => {
                              const isPullBlocked = !activeBlockers.canPullToChat;
                              const pullBlockerList =
                                activeBlockers.blockerRefs.join(', ') || 'upstream dependency';
                              return (
                                <button
                                  type="button"
                                  className={`vb-btn vb-btn-xs${isPullBlocked ? ' vb-btn-locked' : ''}`}
                                  disabled={isPullBlocked || busyKey === `pull-${ticket.ticketKey}`}
                                  aria-disabled={isPullBlocked || busyKey === `pull-${ticket.ticketKey}`}
                                  title={
                                    isPullBlocked
                                      ? `Blocked by ${pullBlockerList} — resolve upstream blockers first`
                                      : `Pull ${ticket.ticketKey} into current chat`
                                  }
                                  onClick={() => {
                                    if (!isPullBlocked) void handlePullIntoCurrentChat(ticket);
                                  }}
                                >
                                  {busyKey === `pull-${ticket.ticketKey}`
                                    ? 'Pulling…'
                                    : 'Pull into Current Chat'}
                                </button>
                              );
                            })()}

                            {hostCaps.updateModelContext && (() => {
                              const selectedTask =
                                ticket.tasks.find((t) => t.taskKey === selectedTaskKey) ?? null;
                              const selectedTaskInfo = selectedTask
                                ? getTaskBlockerInfo(selectedTask, activeBlockers)
                                : null;
                              const isSelectedTaskBlocked = Boolean(selectedTaskInfo?.isTaskBlocked);
                              const ticketAllBlockedForAttach =
                                !selectedTask &&
                                !activeBlockers.canPullToChat &&
                                activeBlockers.isBlocked;
                              const attachBlockerList = isSelectedTaskBlocked
                                ? selectedTaskInfo!.taskBlockers.join(', ') || 'upstream dependency'
                                : activeBlockers.ticketLevelBlockers.join(', ') ||
                                  activeBlockers.blockerRefs.join(', ') ||
                                  'upstream dependency';
                              const isAttachDisabled =
                                !selectedTask ||
                                isSelectedTaskBlocked ||
                                busyKey === `attach-${ticket.ticketKey}`;
                              return (
                                <button
                                  type="button"
                                  className={`vb-btn vb-btn-xs${isSelectedTaskBlocked || ticketAllBlockedForAttach ? ' vb-btn-locked' : ''}`}
                                  disabled={isAttachDisabled}
                                  aria-disabled={isAttachDisabled}
                                  title={
                                    isSelectedTaskBlocked || ticketAllBlockedForAttach
                                      ? `Blocked by ${attachBlockerList} — resolve upstream blockers first`
                                      : selectedTask
                                        ? `Attach ${selectedTask.taskKey} to chat context`
                                        : 'Select a single task below to attach to chat'
                                  }
                                  onClick={() => {
                                    if (selectedTask && !isSelectedTaskBlocked) {
                                      void handleAttachContext(ticket, selectedTask);
                                    }
                                  }}
                                >
                                  {busyKey === `attach-${ticket.ticketKey}`
                                    ? 'Attaching…'
                                    : selectedTask
                                      ? `Attach ${selectedTask.taskKey} to Chat`
                                      : 'Attach to Chat'}
                                </button>
                              );
                            })()}
                          </div>

                          <div className="vb-action-group">
                            <button
                              type="button"
                              className="vb-btn vb-btn-xs vb-btn-danger"
                              disabled={busyKey === `delete-ticket-${ticket.ticketKey}`}
                              title={`Delete ${ticket.ticketKey}`}
                              aria-label={`Delete ticket ${ticket.ticketKey}`}
                              onClick={() => openDeleteTicketModal(ticket)}
                            >
                              Delete
                            </button>
                          </div>
                        </div>

                        <div className="vb-tasks">
                          {ticket.tasks.length === 0 ? (
                            <span className="vb-label">No tasks yet.</span>
                          ) : (
                            ticket.tasks.map((task) => {
                              const isSelected = selectedTaskKey === task.taskKey;
                              const { taskBlockers, isTaskBlocked } = getTaskBlockerInfo(
                                task,
                                activeBlockers,
                              );
                              const taskBlockerList =
                                taskBlockers.join(', ') || 'upstream dependency';
                              const taskBlockedTooltip = `Blocked by ${taskBlockerList} — resolve upstream blockers first`;
                              return (
                                <div
                                  key={task.id}
                                  className={`vb-task-row ${isSelected && !isTaskBlocked ? 'is-selected' : ''}${isTaskBlocked ? ' is-blocked' : ''}`}
                                >
                                  <input
                                    type="radio"
                                    name="vb-attach-task"
                                    checked={isSelected && !isTaskBlocked}
                                    disabled={isTaskBlocked}
                                    onChange={() => {
                                      if (!isTaskBlocked) setSelectedTaskKey(task.taskKey);
                                    }}
                                    aria-label={
                                      isTaskBlocked
                                        ? `${task.taskKey} is blocked by ${taskBlockerList}`
                                        : `Select ${task.taskKey} for Attach to Chat`
                                    }
                                    title={
                                      isTaskBlocked
                                        ? taskBlockedTooltip
                                        : 'Select single task for Attach to Chat'
                                    }
                                  />
                                  <input
                                    type="checkbox"
                                    checked={task.isDone}
                                    disabled={busyKey === task.taskKey}
                                    onChange={() =>
                                      handleToggleTask(ticket, task.taskKey, !task.isDone)
                                    }
                                    aria-label={`Mark ${task.taskKey} as ${task.isDone ? 'not done' : 'done'}`}
                                    title={
                                      isTaskBlocked
                                        ? `Blocked by ${taskBlockerList} — marking done requires override`
                                        : task.isDone
                                          ? 'Mark task not done'
                                          : 'Mark task done'
                                    }
                                  />
                                  <span
                                    className={`vb-task-title ${task.isDone ? 'is-done' : ''}${isTaskBlocked ? ' is-blocked' : ''}`}
                                    title={isTaskBlocked ? taskBlockedTooltip : undefined}
                                    onClick={() => {
                                      if (!isTaskBlocked) setSelectedTaskKey(task.taskKey);
                                    }}
                                  >
                                    <span className="vb-key">{task.taskKey}</span> {task.title}
                                  </span>
                                  {taskBlockers.length > 0 && !task.isDone && (
                                    <span className="vb-pill blocked">
                                      Blocked: {taskBlockers.join(', ')}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className="vb-task-delete-btn"
                                    disabled={busyKey !== null}
                                    title={`Delete ${task.taskKey}`}
                                    aria-label={`Delete task ${task.taskKey}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openDeleteTaskModal(ticket, task);
                                    }}
                                  >
                                    <span aria-hidden="true">✕</span>
                                  </button>
                                </div>
                              );
                            })
                          )}
                        </div>

                        <form
                          className="vb-add-task"
                          onSubmit={(e) => void handleAddTask(e, ticket.ticketKey)}
                        >
                          <input
                            className="vb-input"
                            type="text"
                            placeholder={`Add task to ${ticket.ticketKey}…`}
                            value={newTaskTitles[ticket.ticketKey] ?? ''}
                            onChange={(e) =>
                              setNewTaskTitles((prev) => ({
                                ...prev,
                                [ticket.ticketKey]: e.target.value,
                              }))
                            }
                          />
                          <button
                            type="submit"
                            className="vb-btn vb-btn-xs"
                            disabled={
                              busyKey === `add-${ticket.ticketKey}` ||
                              !(newTaskTitles[ticket.ticketKey] ?? '').trim()
                            }
                          >
                            Add Task
                          </button>
                        </form>
                      </div>
                    )}
                  </div>
                );
            };

            if (visibleTickets.length === 0) {
              return (
                <div className="vb-empty">
                  No tickets match the current sprint and column filter.
                </div>
              );
            }

            if (groupedVisibleTickets !== null) {
              return (
                <div className="vb-sprint-groups">
                  {groupedVisibleTickets.map((group) => (
                    <section key={group.key} className="vb-sprint-group" aria-label={group.label}>
                      <button
                        type="button"
                        className={`vb-sprint-group-header${group.isCompleted ? ' is-completed' : ''}`}
                        title={`Filter to ${group.label}`}
                        onClick={() => {
                          hasInitializedSprintRef.current = true;
                          const nextId = group.sprintId ?? 'backlog';
                          selectedSprintIdRef.current = nextId;
                          setSelectedSprintId(nextId);
                          setRenamingSprintId(null);
                        }}
                      >
                        <span className="vb-sprint-group-title">{group.label}</span>
                        <span className="vb-sprint-group-meta">
                          {group.status && (
                            <span className="vb-sprint-group-status">{group.status}</span>
                          )}
                          <span className="vb-sprint-group-count">{group.tickets.length}</span>
                        </span>
                      </button>
                      <div className="vb-list">{group.tickets.map(renderTicketCard)}</div>
                    </section>
                  ))}
                </div>
              );
            }

            return <div className="vb-list">{visibleTickets.map(renderTicketCard)}</div>;
          })()}
        </>
      ) : configured ? (
        <div className="vb-empty">
          {projects.length === 0 ? (
            <>
              <p>This vault has no projects yet.</p>
              <button
                type="button"
                className="vb-btn vb-btn-primary"
                onClick={() => {
                  setNewProjectError(null);
                  setNewProjectName('');
                  setNewProjectKeyPrefix('');
                  setNewProjectOpen(true);
                }}
              >
                + New Project
              </button>
            </>
          ) : (
            'Select a project to view its board.'
          )}
        </div>
      ) : null}

      {newProjectOpen && (
        <div className="vb-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="vb-new-project-title">
          <form className="vb-modal" onSubmit={(e) => void handleCreateProject(e)}>
            <h3 id="vb-new-project-title">New Project</h3>
            <p>Create a new project folder inside your Obsidian vault.</p>

            <div className="vb-field">
              <label className="vb-label" htmlFor="vb-new-project-name">
                Project Name
              </label>
              <input
                id="vb-new-project-name"
                className="vb-input"
                type="text"
                placeholder="VibeBoard Studio"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                autoFocus
              />
            </div>

            <div className="vb-field">
              <label className="vb-label" htmlFor="vb-new-project-prefix">
                Key Prefix (optional)
              </label>
              <input
                id="vb-new-project-prefix"
                className="vb-input"
                type="text"
                placeholder="VB"
                value={newProjectKeyPrefix}
                onChange={(e) => setNewProjectKeyPrefix(e.target.value)}
              />
            </div>

            {newProjectError && <div className="vb-banner error">{newProjectError}</div>}

            <div className="vb-modal-footer">
              <button
                type="button"
                className="vb-btn"
                onClick={() => setNewProjectOpen(false)}
                disabled={busyKey === 'create-project'}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="vb-btn vb-btn-primary"
                disabled={busyKey === 'create-project' || !newProjectName.trim()}
              >
                {busyKey === 'create-project' ? 'Creating…' : 'Create Project'}
              </button>
            </div>
          </form>
        </div>
      )}

      {overrideModal && (
        <div className="vb-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="vb-override-title">
          <div className="vb-modal">
            <h3 id="vb-override-title">Blocker Override Required</h3>
            <p>
              <strong>{overrideModal.ticketKey}</strong> has unresolved upstream blockers:{' '}
              <code>{overrideModal.blockers.join(', ') || 'upstream dependency'}</code>.
            </p>
            <p>
              Proceeding with <strong>{overrideModal.description}</strong> will pass{' '}
              <code>forceOverride: true</code>.
            </p>
            <div className="vb-modal-footer">
              <button type="button" className="vb-btn" onClick={() => setOverrideModal(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="vb-btn vb-btn-danger"
                onClick={() => void handleConfirmOverride()}
              >
                Override &amp; Proceed
              </button>
            </div>
          </div>
        </div>
      )}

      {workspaceMismatchModal && (() => {
        const { mismatch, actionLabel, retryAfterLink } = workspaceMismatchModal;
        const summary = formatWorkspaceMismatchSummary(mismatch);
        const showLinkAndProceed = Boolean(summary.canLinkAndContinue && retryAfterLink);
        const expectedRepo = mismatch.expectedRepoPath ?? mismatch.repoPath ?? null;
        return (
          <div
            className="vb-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="vb-workspace-mismatch-title"
          >
            <div className="vb-modal">
              <h3 id="vb-workspace-mismatch-title">{summary.title}</h3>
              <p>{summary.summary}</p>
              <dl className="vb-workspace-mismatch-meta">
                <dt>Board</dt>
                <dd>{activeProject?.name ?? mismatch.projectId}</dd>
                <dt>Action</dt>
                <dd>{actionLabel}</dd>
                <dt>Linked Workspace</dt>
                <dd>{mismatch.linkedAntigravityProjectId ?? 'None'}</dd>
                <dt>Current Workspace</dt>
                <dd>{mismatch.currentAntigravityProjectId ?? 'Unavailable'}</dd>
                {expectedRepo && (
                  <>
                    <dt>Expected Repo</dt>
                    <dd>{expectedRepo}</dd>
                  </>
                )}
                {mismatch.currentRepoPath && (
                  <>
                    <dt>Current Repo</dt>
                    <dd>{mismatch.currentRepoPath}</dd>
                  </>
                )}
              </dl>
              <p className="vb-hint">
                Proceeding without linking will pass <code>confirmWorkspaceMismatch: true</code>{' '}
                for this run.
              </p>
              <div className="vb-modal-footer">
                <button
                  type="button"
                  className="vb-btn"
                  onClick={() => setWorkspaceMismatchModal(null)}
                >
                  Cancel
                </button>
                {showLinkAndProceed && (
                  <button
                    type="button"
                    className="vb-btn vb-btn-primary"
                    onClick={() => void handleConfirmWorkspaceMismatchLinkAndProceed()}
                  >
                    Link &amp; Proceed
                  </button>
                )}
                <button
                  type="button"
                  className={showLinkAndProceed ? 'vb-btn vb-btn-warning' : 'vb-btn vb-btn-primary'}
                  onClick={() => void handleConfirmWorkspaceMismatchProceed()}
                >
                  {summary.primaryProceedLabel}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {completeSprintOpen && activeSprintToComplete && (
        <div className="vb-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="vb-complete-sprint-title">
          <form className="vb-modal" onSubmit={(e) => void handleCompleteSprint(e)}>
            <h3 id="vb-complete-sprint-title">Complete {activeSprintToComplete.name}</h3>
            <p>
              Mark <strong>{activeSprintToComplete.name}</strong> as completed?{' '}
              <strong>{activeSprintStats.done}</strong> done ticket(s);{' '}
              <strong>{activeSprintStats.rollover}</strong> unfinished ticket(s) will remain in this sprint.
            </p>

            <div className="vb-modal-footer">
              <button
                type="button"
                className="vb-btn"
                onClick={() => setCompleteSprintOpen(false)}
                disabled={busyKey === 'complete-sprint'}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="vb-btn vb-btn-primary"
                disabled={busyKey === 'complete-sprint'}
              >
                {busyKey === 'complete-sprint' ? 'Completing…' : 'Confirm Complete Sprint'}
              </button>
            </div>
          </form>
        </div>
      )}

      {deleteSprintTarget && deleteSprintAudit && (
        <div className="vb-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="vb-delete-sprint-title">
          <form className="vb-modal vb-modal-wide" onSubmit={(e) => void handleDeleteSprint(e)}>
            <h3 id="vb-delete-sprint-title">Delete {deleteSprintTarget.name}</h3>
            <p>
              {isDeleteSprintEmpty ? (
                <>
                  Delete <strong>{deleteSprintTarget.name}</strong>? This sprint has 0 tickets and will be
                  permanently removed.
                </>
              ) : (
                <>
                  <strong>{deleteSprintTarget.name}</strong> ({deleteSprintTarget.status}) currently has{' '}
                  <strong>{deleteSprintAudit.ticketCount}</strong>{' '}
                  {deleteSprintAudit.ticketCount === 1 ? 'ticket' : 'tickets'}. Choose how to handle them
                  before deleting this sprint.
                </>
              )}
            </p>

            {!isDeleteSprintEmpty && (
              <div className="vb-radio-group">
                <label
                  className={`vb-radio-card ${deleteTicketAction === 'move_to_backlog' ? 'is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="vb-sprint-delete-action"
                    value="move_to_backlog"
                    checked={deleteTicketAction === 'move_to_backlog'}
                    onChange={() => setDeleteTicketAction('move_to_backlog')}
                  />
                  <div>
                    <div className="vb-radio-title">Move tickets to Backlog</div>
                    <div className="vb-radio-desc">
                      Unassigns {deleteSprintAudit.ticketCount}{' '}
                      {deleteSprintAudit.ticketCount === 1 ? 'ticket' : 'tickets'} from{' '}
                      {deleteSprintTarget.name} and moves them to Backlog. Subtasks, logs, and blockers stay intact.
                    </div>
                  </div>
                </label>

                <label
                  className={`vb-radio-card is-danger ${deleteTicketAction === 'delete_tickets' ? 'is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="vb-sprint-delete-action"
                    value="delete_tickets"
                    checked={deleteTicketAction === 'delete_tickets'}
                    onChange={() => setDeleteTicketAction('delete_tickets')}
                  />
                  <div>
                    <div className="vb-radio-title is-danger">Delete sprint &amp; all tickets permanently</div>
                    <div className="vb-radio-desc">
                      Permanently deletes {deleteSprintTarget.name}, {deleteSprintAudit.ticketCount}{' '}
                      {deleteSprintAudit.ticketCount === 1 ? 'ticket' : 'tickets'}, and{' '}
                      {deleteSprintAudit.subtaskCount}{' '}
                      {deleteSprintAudit.subtaskCount === 1 ? 'subtask' : 'subtasks'}.
                    </div>
                  </div>
                </label>
              </div>
            )}

            {!isDeleteSprintEmpty && deleteTicketAction === 'delete_tickets' && (
              <div className="vb-audit-section">
                <div className="vb-audit-box">
                  <div className="vb-audit-title">Safe-Delete Audit</div>
                  <ul className="vb-audit-list">
                    <li className="vb-audit-item">
                      <strong>1. Ticket &amp; Subtask Scope:</strong> {deleteSprintAudit.ticketCount}{' '}
                      {deleteSprintAudit.ticketCount === 1 ? 'ticket' : 'tickets'} and{' '}
                      {deleteSprintAudit.subtaskCount}{' '}
                      {deleteSprintAudit.subtaskCount === 1 ? 'subtask' : 'subtasks'} (plus activity logs) will be
                      permanently deleted.
                    </li>
                    <li
                      className={`vb-audit-item ${deleteSprintAudit.inProgressOrClaimedTickets.length > 0 ? 'is-warn' : ''}`}
                    >
                      <strong>2. In Progress / Agent-Claimed:</strong>{' '}
                      {deleteSprintAudit.inProgressOrClaimedTickets.length > 0
                        ? `${deleteSprintAudit.inProgressOrClaimedTickets.length} active or claimed ${
                            deleteSprintAudit.inProgressOrClaimedTickets.length === 1 ? 'ticket' : 'tickets'
                          } (${deleteSprintAudit.inProgressOrClaimedTickets
                            .map((t) => (t.claimedBy ? `${t.ticketKey} [${t.claimedBy}]` : t.ticketKey))
                            .join(', ')}).`
                        : 'No In Progress or agent-claimed tickets in this sprint.'}
                    </li>
                    <li
                      className={`vb-audit-item ${deleteSprintAudit.crossSprintDownstreamTickets.length > 0 ? 'is-danger' : ''}`}
                    >
                      <strong>3. Cross-Sprint Downstream Blockers:</strong>{' '}
                      {deleteSprintAudit.crossSprintDownstreamTickets.length > 0
                        ? `${deleteSprintAudit.crossSprintDownstreamTickets.length} cross-sprint ${
                            deleteSprintAudit.crossSprintDownstreamTickets.length === 1 ? 'ticket' : 'tickets'
                          } (${deleteSprintAudit.crossSprintDownstreamTickets
                            .map((t) => t.ticketKey)
                            .join(', ')}) will be detached.`
                        : 'No cross-sprint downstream tickets depend on this sprint.'}
                    </li>
                  </ul>
                </div>

                {deleteSprintAudit.crossSprintDownstreamTickets.length > 0 && (
                  <label className="vb-ack-checkbox">
                    <input
                      type="checkbox"
                      checked={deleteBlockerAck}
                      onChange={(e) => setDeleteBlockerAck(e.target.checked)}
                    />
                    <span>
                      I acknowledge that permanently deleting <strong>{deleteSprintTarget.name}</strong> will
                      detach {deleteSprintAudit.crossSprintDownstreamTickets.length} cross-sprint downstream{' '}
                      {deleteSprintAudit.crossSprintDownstreamTickets.length === 1
                        ? 'dependency'
                        : 'dependencies'}
                      .
                    </span>
                  </label>
                )}

                <div className="vb-confirm-name-field">
                  <label htmlFor="vb-delete-sprint-name-input">
                    Type <code>{deleteSprintTarget.name}</code> to confirm permanent deletion
                  </label>
                  <input
                    id="vb-delete-sprint-name-input"
                    type="text"
                    className="vb-input"
                    value={deleteTypedName}
                    onChange={(e) => setDeleteTypedName(e.target.value)}
                    placeholder={deleteSprintTarget.name}
                    autoComplete="off"
                  />
                </div>
              </div>
            )}

            <div className="vb-modal-footer">
              <button
                type="button"
                className="vb-btn"
                onClick={() => setDeleteSprintTarget(null)}
                disabled={busyKey === 'delete-sprint'}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="vb-btn vb-btn-danger"
                disabled={!canConfirmDeleteSprint}
              >
                {busyKey === 'delete-sprint'
                  ? 'Deleting…'
                  : isDeleteSprintEmpty
                    ? 'Confirm Delete Sprint'
                    : deleteTicketAction === 'move_to_backlog'
                      ? 'Move to Backlog & Delete Sprint'
                      : 'Delete Sprint & All Tickets'}
              </button>
            </div>
          </form>
        </div>
      )}

      {deleteTicketTarget && deleteTicketAudit && (
        <div
          className="vb-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="vb-delete-ticket-title"
        >
          <form className="vb-modal vb-modal-wide" onSubmit={(e) => void handleDeleteTicket(e)}>
            <h3 id="vb-delete-ticket-title">Delete {deleteTicketTarget.ticketKey}</h3>

            <p>
              <strong>{deleteTicketTarget.ticketKey}</strong> — {deleteTicketTarget.title}
            </p>

            <div className="vb-delete-facts">
              <span className="vb-pill">
                {deleteTicketAudit.taskCount}{' '}
                {deleteTicketAudit.taskCount === 1 ? 'task' : 'tasks'}
              </span>
              <span className="vb-pill">
                {STATUS_LABELS[deleteTicketTarget.status] ?? deleteTicketTarget.status}
              </span>
              {deleteTicketAudit.claimedBy && (
                <span className="vb-pill">@{deleteTicketAudit.claimedBy}</span>
              )}
            </div>

            {(deleteTicketAudit.isInProgressOrDone || deleteTicketAudit.claimedBy) && (
              <div className="vb-delete-warning" role="note">
                <span className="vb-pill warning">Warning</span>
                <span>
                  {deleteTicketAudit.isInProgressOrDone
                    ? `This ticket is ${STATUS_LABELS[deleteTicketTarget.status] ?? deleteTicketTarget.status}`
                    : 'This ticket has active work in flight'}
                  {deleteTicketAudit.claimedBy
                    ? ` and is claimed by @${deleteTicketAudit.claimedBy}`
                    : ''}
                  . Deleting it removes its task notes and activity logs.
                </span>
              </div>
            )}

            {deleteTicketAudit.downstreamTickets.length > 0 && (
              <div className="vb-delete-warning" role="note">
                <span className="vb-pill warning">Downstream</span>
                <span>
                  Blocker references on <strong>{deleteTicketAudit.downstreamTickets.join(', ')}</strong>{' '}
                  will be removed automatically.
                </span>
              </div>
            )}

            <p className="vb-delete-note">
              A pre-delete backup copy of this ticket note is saved automatically outside the vault.
            </p>

            {deleteTicketAudit.requiresTypedKey ? (
              <div className="vb-confirm-name-field">
                <label htmlFor="vb-delete-ticket-key-input">
                  Type <code>{deleteTicketTarget.ticketKey}</code> to confirm deletion
                </label>
                <input
                  id="vb-delete-ticket-key-input"
                  type="text"
                  className="vb-input"
                  value={deleteTicketTypedKey}
                  onChange={(e) => setDeleteTicketTypedKey(e.target.value)}
                  placeholder={deleteTicketTarget.ticketKey}
                  autoComplete="off"
                />
              </div>
            ) : (
              <p className="vb-delete-note">
                This ticket has no tasks, no active status, and no downstream blockers — one click
                confirms.
              </p>
            )}

            <div className="vb-modal-footer">
              <button
                type="button"
                className="vb-btn"
                onClick={closeDeleteTicketModal}
                disabled={busyKey === 'delete-ticket'}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="vb-btn vb-btn-danger"
                disabled={!canConfirmDeleteTicket}
              >
                {busyKey === 'delete-ticket' ? 'Deleting…' : 'Confirm Delete Ticket'}
              </button>
            </div>
          </form>
        </div>
      )}

      {deleteTaskTarget && deleteTaskAudit && (
        <div
          className="vb-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="vb-delete-task-title"
        >
          <form className="vb-modal vb-modal-wide" onSubmit={(e) => void handleDeleteTask(e)}>
            <h3 id="vb-delete-task-title">Delete {deleteTaskTarget.task.taskKey}</h3>

            <p>
              <strong>{deleteTaskTarget.task.taskKey}</strong> — {deleteTaskTarget.task.title}
            </p>

            {(deleteTaskAudit.isDone ||
              deleteTaskAudit.parentStatus === 'in_progress' ||
              deleteTaskAudit.claimedBy) && (
              <div className="vb-delete-warning" role="note">
                <span className="vb-pill warning">Warning</span>
                <span>
                  {deleteTaskAudit.isDone ? 'This task is marked done' : 'This task is still open'}
                  {deleteTaskAudit.parentStatus === 'in_progress'
                    ? ` and its ticket ${deleteTaskTarget.ticket.ticketKey} is In Progress`
                    : ''}
                  {deleteTaskAudit.claimedBy
                    ? ` and the ticket is claimed by @${deleteTaskAudit.claimedBy}`
                    : ''}
                  .
                </span>
              </div>
            )}

            {deleteTaskAudit.isLastTask && (
              <p className="vb-delete-note">
                Parent ticket will remain with 0 tasks and keep its current status.
              </p>
            )}

            {deleteTaskAudit.downstreamRefs.length > 0 && (
              <div className="vb-delete-warning" role="note">
                <span className="vb-pill warning">Downstream</span>
                <span>
                  Blocker references on <strong>{deleteTaskAudit.downstreamRefs.join(', ')}</strong>{' '}
                  will be removed automatically.
                </span>
              </div>
            )}

            <div className="vb-modal-footer">
              <button
                type="button"
                className="vb-btn"
                onClick={() => setDeleteTaskTarget(null)}
                disabled={busyKey === 'delete-task'}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="vb-btn vb-btn-danger"
                disabled={busyKey === 'delete-task'}
              >
                {busyKey === 'delete-task' ? 'Deleting…' : 'Confirm Delete Task'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
