export type ModelTier = 'flash_lite' | 'flash' | 'pro' | (string & {});

export const DEFAULT_ORCHESTRATOR_MODEL = 'Gemini Neon (High)' as const;

export const FALLBACK_ORCHESTRATOR_MODEL: ModelTier = 'pro';

const STANDARD_MODEL_TIERS = new Set<string>(['flash_lite', 'flash', 'pro']);

const MODEL_REJECTION_CONNECT_CODES = new Set<string>([
  'invalid_argument',
  'not_found',
  'failed_precondition',
  'unimplemented',
]);

const MODEL_REJECTION_RETRYABLE_STATUSES = new Set<number>([400, 404, 422]);

const MODEL_REJECTION_TEXT_PATTERN = /\bmodel\b|\btier\b|unsupported|unknown/i;

const NON_MODEL_FIELD_TEXT_PATTERN = /\b(project_?id|environment_?id|title|prompt|csrf|token|auth)\b/i;

export type ConversationServiceErrorCode =
  | 'LS_UNAVAILABLE'
  | 'CONVERSATION_ID_MISSING'
  | 'INVALID_INPUT'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE';

export interface ConversationServiceErrorOptions {
  status?: number;
  details?: unknown;
  cause?: unknown;
}

export class ConversationServiceError extends Error {
  readonly code: ConversationServiceErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    code: ConversationServiceErrorCode,
    message: string,
    options: ConversationServiceErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ConversationServiceError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.details !== undefined) this.details = options.details;
  }

  toJSON(): {
    code: ConversationServiceErrorCode;
    message: string;
    status?: number;
    details?: unknown;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export interface ConversationMetadata {
  createTime?: string;
  projectId?: string;
  environmentId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  tags?: string[];
}

export interface ConversationAnnotations {
  title?: string;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
}

export interface ConversationState {
  summary?: string;
  runState?: 'RUN_STATE_IDLE' | 'RUN_STATE_RUNNING' | 'RUN_STATE_CANCELLING' | (string & {});
  updateTime?: string;
}

export interface Conversation {
  id: string;
  metadata?: ConversationMetadata;
  annotations?: ConversationAnnotations;
  state?: ConversationState;
}

export interface PromptItem {
  text: string;
}

export interface CreateConversationInput {
  title?: string;
  prompt?: string | PromptItem[];
  model?: ModelTier;
  fallbackModel?: ModelTier;
  projectId?: string;
  environmentId?: string;
  tags?: string[];
}

export interface UpdateConversationInput {
  conversationId?: string;
  annotations: ConversationAnnotations;
}

export interface StartFreshChatInput {
  title: string;
  prompt?: string | PromptItem[];
  model?: ModelTier;
  fallbackModel?: ModelTier;
  projectId?: string;
  environmentId?: string;
  tags?: string[];
}

export interface RenameConversationInput {
  title: string;
  conversationId?: string;
  allowLatestFallback?: boolean;
}

export type ConversationActionResult =
  | {
      ok: true;
      conversation: Conversation;
      resolvedModel?: ModelTier;
      modelFallbackUsed?: boolean;
    }
  | {
      ok: false;
      code: ConversationServiceErrorCode;
      message: string;
      status?: number;
      missing?: string[];
    };

export interface ConversationServiceEnvStatus {
  available: boolean;
  lsAddress?: string;
  hasCsrfToken: boolean;
  projectId?: string;
  conversationId?: string;
  missing: string[];
}

export interface ConversationServiceOptions {
  lsAddress?: string;
  csrfToken?: string;
  projectId?: string;
  conversationId?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export function extractLineOneTitle(input: string): string {
  const firstLine = input.split(/\r?\n/, 1)[0] ?? '';
  return firstLine.trim();
}

function normalizeLsBaseUrl(address: string): string {
  const trimmed = address.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toNonEmptyStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  if (!value.every((item) => typeof item === 'string')) {
    return undefined;
  }
  return value as string[];
}

export function isModelRejectionError(error: unknown): boolean {
  if (!(error instanceof ConversationServiceError) || error.code !== 'HTTP_ERROR') {
    return false;
  }

  const status = error.status;
  if (status !== undefined && !MODEL_REJECTION_RETRYABLE_STATUSES.has(status)) {
    return false;
  }

  const details = isPlainObject(error.details) ? error.details : undefined;
  const detailsCode =
    details && typeof details.code === 'string' ? details.code.trim().toLowerCase() : undefined;

  if (detailsCode && !MODEL_REJECTION_CONNECT_CODES.has(detailsCode)) {
    return false;
  }

  const textParts: string[] = [error.message];
  if (details) {
    if (typeof details.message === 'string') textParts.push(details.message);
    if (typeof details.code === 'string') textParts.push(details.code);
    try {
      textParts.push(JSON.stringify(details));
    } catch {
      // Ignore non-serializable details payloads.
    }
  } else if (typeof error.details === 'string') {
    textParts.push(error.details);
  }

  const combinedText = textParts.join(' ');
  if (MODEL_REJECTION_TEXT_PATTERN.test(combinedText)) {
    return true;
  }

  if (status === 400 || status === 422 || detailsCode === 'invalid_argument') {
    if (NON_MODEL_FIELD_TEXT_PATTERN.test(combinedText)) {
      return false;
    }
    return true;
  }

  return false;
}

export class ConversationServiceClient {
  private readonly options: ConversationServiceOptions;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: ConversationServiceOptions = {}) {
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  getEnvironmentStatus(): ConversationServiceEnvStatus {
    const env = this.getEnv();
    const lsAddress = (this.options.lsAddress ?? env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
    const csrfToken = (this.options.csrfToken ?? env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    const projectId = (this.options.projectId ?? env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
    const conversationId = (
      this.options.conversationId ??
      env.ANTIGRAVITY_CONVERSATION_ID ??
      ''
    ).trim();

    const missing: string[] = [];
    if (!lsAddress) missing.push('ANTIGRAVITY_LS_ADDRESS');
    if (!csrfToken) missing.push('ANTIGRAVITY_CSRF_TOKEN');

    return {
      available: missing.length === 0,
      ...(lsAddress ? { lsAddress } : {}),
      hasCsrfToken: Boolean(csrfToken),
      ...(projectId ? { projectId } : {}),
      ...(conversationId ? { conversationId } : {}),
      missing,
    };
  }

  private resolveConnection(): {
    lsAddress: string;
    csrfToken: string;
    projectId?: string;
    conversationId?: string;
  } {
    const env = this.getEnv();
    const lsAddress = (this.options.lsAddress ?? env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
    const csrfToken = (this.options.csrfToken ?? env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
    const projectId = (this.options.projectId ?? env.ANTIGRAVITY_PROJECT_ID ?? '').trim();
    const conversationId = (
      this.options.conversationId ??
      env.ANTIGRAVITY_CONVERSATION_ID ??
      ''
    ).trim();

    const missing: string[] = [];
    if (!lsAddress) missing.push('ANTIGRAVITY_LS_ADDRESS');
    if (!csrfToken) missing.push('ANTIGRAVITY_CSRF_TOKEN');

    if (missing.length > 0) {
      throw new ConversationServiceError(
        'LS_UNAVAILABLE',
        `Antigravity Language Server is unavailable (missing ${missing.join(', ')}).`,
        { details: { missing } },
      );
    }

    return {
      lsAddress,
      csrfToken,
      ...(projectId ? { projectId } : {}),
      ...(conversationId ? { conversationId } : {}),
    };
  }

  private toActionError(error: ConversationServiceError): Extract<ConversationActionResult, { ok: false }> {
    const missing =
      error.code === 'LS_UNAVAILABLE' && isPlainObject(error.details)
        ? toNonEmptyStringArray(error.details.missing)
        : undefined;

    return {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(missing ? { missing } : {}),
    };
  }

  private async callMethod<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const { lsAddress, csrfToken } = this.resolveConnection();

    if (typeof this.fetchImpl !== 'function') {
      throw new ConversationServiceError(
        'LS_UNAVAILABLE',
        'Fetch implementation is unavailable for Antigravity Language Server requests.',
      );
    }

    const endpoint = `${normalizeLsBaseUrl(lsAddress)}/product.v1.ConversationService/${method}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      throw new ConversationServiceError(
        'LS_UNAVAILABLE',
        isTimeout
          ? `Antigravity Language Server request timed out after ${this.timeoutMs}ms (${lsAddress}).`
          : `Unable to reach Antigravity Language Server at ${lsAddress}.`,
        { cause: error },
      );
    } finally {
      clearTimeout(timeoutId);
    }

    const rawText = await response.text();
    let parsed: unknown = undefined;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const errorMessage =
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).message === 'string'
          ? String((parsed as Record<string, unknown>).message)
          : `ConversationService.${method} failed with HTTP ${response.status}.`;

      throw new ConversationServiceError('HTTP_ERROR', errorMessage, {
        status: response.status,
        details: parsed ?? rawText,
      });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ConversationServiceError(
        'INVALID_RESPONSE',
        `ConversationService.${method} returned an invalid JSON response.`,
        { status: response.status, details: rawText },
      );
    }

    return parsed as T;
  }

  private extractCreatedConversation(result: { conversation?: unknown }): Conversation {
    const conversation = result.conversation;
    if (
      !conversation ||
      typeof conversation !== 'object' ||
      Array.isArray(conversation) ||
      typeof (conversation as Conversation).id !== 'string'
    ) {
      throw new ConversationServiceError(
        'INVALID_RESPONSE',
        'ConversationService.CreateConversation response is missing conversation.id.',
        { details: result },
      );
    }

    return conversation as Conversation;
  }

  private resolveFallbackModel(
    requestedModel: ModelTier | undefined,
    input: CreateConversationInput,
  ): ModelTier | undefined {
    if (input.fallbackModel !== undefined) {
      return input.fallbackModel.trim() || undefined;
    }
    if (requestedModel && !STANDARD_MODEL_TIERS.has(requestedModel)) {
      return FALLBACK_ORCHESTRATOR_MODEL;
    }
    return undefined;
  }

  private async createConversationWithMeta(
    input: CreateConversationInput = {},
  ): Promise<{ conversation: Conversation; resolvedModel?: ModelTier; modelFallbackUsed: boolean }> {
    const conn = this.resolveConnection();
    const projectId = (input.projectId ?? conn.projectId ?? '').trim();
    const environmentId = (input.environmentId ?? '').trim();

    if (environmentId && !projectId) {
      throw new ConversationServiceError(
        'INVALID_INPUT',
        'projectId (or ANTIGRAVITY_PROJECT_ID) is required when environmentId is set.',
      );
    }

    const payload: Record<string, unknown> = {};

    if (projectId) {
      payload.projectId = projectId;
    }
    if (environmentId) {
      payload.environmentId = environmentId;
    }
    if (input.title !== undefined) {
      const lineOneTitle = extractLineOneTitle(input.title);
      if (lineOneTitle) {
        payload.title = lineOneTitle;
      }
    }
    if (input.model !== undefined) {
      const model = input.model.trim();
      if (model) {
        payload.model = model;
      }
    }
    if (input.tags && input.tags.length > 0) {
      payload.tags = input.tags;
    }
    if (input.prompt !== undefined) {
      if (typeof input.prompt === 'string') {
        if (input.prompt.trim()) {
          payload.prompt = [{ text: input.prompt }];
        }
      } else if (Array.isArray(input.prompt) && input.prompt.length > 0) {
        payload.prompt = input.prompt;
      }
    }

    const requestedModel = input.model?.trim() || undefined;
    const fallbackModel = this.resolveFallbackModel(requestedModel, input);

    try {
      const result = await this.callMethod<{ conversation?: unknown }>('CreateConversation', payload);
      return { conversation: this.extractCreatedConversation(result), modelFallbackUsed: false };
    } catch (error) {
      if (fallbackModel && fallbackModel !== requestedModel && isModelRejectionError(error)) {
        const result = await this.callMethod<{ conversation?: unknown }>('CreateConversation', {
          ...payload,
          model: fallbackModel,
        });
        return {
          conversation: this.extractCreatedConversation(result),
          resolvedModel: fallbackModel,
          modelFallbackUsed: true,
        };
      }
      throw error;
    }
  }

  async createConversation(input: CreateConversationInput = {}): Promise<Conversation> {
    const { conversation } = await this.createConversationWithMeta(input);
    return conversation;
  }

  async updateConversation(input: UpdateConversationInput): Promise<Conversation> {
    const conn = this.resolveConnection();
    const conversationId = (input.conversationId ?? conn.conversationId ?? '').trim();

    if (!conversationId) {
      throw new ConversationServiceError(
        'CONVERSATION_ID_MISSING',
        'Cannot update conversation: conversationId and ANTIGRAVITY_CONVERSATION_ID are absent.',
      );
    }

    const annotations: ConversationAnnotations = { ...input.annotations };
    if (annotations.title !== undefined) {
      annotations.title = extractLineOneTitle(annotations.title);
    }

    const result = await this.callMethod<{ conversation?: unknown } & Record<string, unknown>>(
      'UpdateConversation',
      {
        conversationId,
        annotations,
      },
    );

    const candidate = result.conversation ?? result;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      typeof (candidate as Conversation).id !== 'string'
    ) {
      throw new ConversationServiceError(
        'INVALID_RESPONSE',
        'ConversationService.UpdateConversation response is missing conversation.id.',
        { details: result },
      );
    }

    return candidate as Conversation;
  }

  async listConversations(input: {
    pageSize?: number;
    projectId?: string;
    includeArchived?: boolean;
  } = {}): Promise<Conversation[]> {
    const payload: Record<string, unknown> = {
      pageSize: input.pageSize ?? 10,
      includeArchived: input.includeArchived ?? false,
    };
    if (input.projectId) {
      payload.projectId = input.projectId;
    }

    const result = await this.callMethod<{ conversations?: unknown }>('ListConversations', payload);
    return Array.isArray(result.conversations)
      ? (result.conversations.filter(
          (item): item is Conversation =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item) && typeof (item as Conversation).id === 'string',
        ))
      : [];
  }

  async startFreshChat(input: StartFreshChatInput): Promise<ConversationActionResult> {
    const lineOneTitle = extractLineOneTitle(input.title);
    if (!lineOneTitle) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: 'A non-empty line-1 title is required to start a fresh chat.',
      };
    }

    try {
      const { conversation, resolvedModel, modelFallbackUsed } = await this.createConversationWithMeta({
        ...input,
        title: lineOneTitle,
      });
      return {
        ok: true,
        conversation,
        ...(modelFallbackUsed && resolvedModel
          ? { resolvedModel, modelFallbackUsed: true }
          : {}),
      };
    } catch (error) {
      if (error instanceof ConversationServiceError) {
        return this.toActionError(error);
      }
      throw error;
    }
  }

  async getConversation(conversationId?: string): Promise<Conversation> {
    const conn = this.resolveConnection();
    const targetId = (conversationId !== undefined ? conversationId : (conn.conversationId ?? '')).trim();

    if (!targetId) {
      throw new ConversationServiceError(
        'CONVERSATION_ID_MISSING',
        'Cannot get conversation: conversationId and ANTIGRAVITY_CONVERSATION_ID are absent.',
      );
    }

    const result = await this.callMethod<{ conversation?: unknown } & Record<string, unknown>>(
      'GetConversation',
      { conversationId: targetId },
    );

    const candidate = result.conversation ?? result;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      typeof (candidate as Conversation).id !== 'string'
    ) {
      throw new ConversationServiceError(
        'INVALID_RESPONSE',
        'ConversationService.GetConversation response is missing conversation.id.',
        { details: result },
      );
    }

    return candidate as Conversation;
  }

  async getConversationResult(conversationId?: string): Promise<ConversationActionResult> {
    try {
      const conversation = await this.getConversation(conversationId);
      return { ok: true, conversation };
    } catch (error) {
      if (error instanceof ConversationServiceError) {
        return this.toActionError(error);
      }
      throw error;
    }
  }

  async renameConversation(input: RenameConversationInput): Promise<ConversationActionResult> {
    const lineOneTitle = extractLineOneTitle(input.title);
    if (!lineOneTitle) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: 'A non-empty line-1 title is required to rename a conversation.',
      };
    }

    try {
      let targetConversationId = input.conversationId?.trim();
      if (!targetConversationId) {
        const envStatus = this.getEnvironmentStatus();
        targetConversationId = envStatus.conversationId?.trim();
      }

      if (!targetConversationId && input.allowLatestFallback) {
        const envStatus = this.getEnvironmentStatus();
        const conversations = await this.listConversations({
          pageSize: 10,
          includeArchived: false,
          ...(envStatus.projectId ? { projectId: envStatus.projectId } : {}),
        });
        const running = conversations.find((c) => c.state?.runState === 'RUN_STATE_RUNNING');
        targetConversationId = (running ?? conversations[0])?.id;
      }

      const conversation = await this.updateConversation({
        conversationId: targetConversationId,
        annotations: { title: lineOneTitle },
      });
      return { ok: true, conversation };
    } catch (error) {
      if (error instanceof ConversationServiceError) {
        return this.toActionError(error);
      }
      throw error;
    }
  }
}
