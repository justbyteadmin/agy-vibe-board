import { describe, expect, it, vi } from 'vitest';
import {
  ConversationServiceClient,
  ConversationServiceError,
  DEFAULT_ORCHESTRATOR_MODEL,
  FALLBACK_ORCHESTRATOR_MODEL,
  extractLineOneTitle,
  isModelRejectionError,
} from '../src/conversation_service.js';

describe('extractLineOneTitle', () => {
  it('extracts and trims exact line-1 title from single or multi-line input', () => {
    expect(extractLineOneTitle('VibeBoard Ref: VB-7 / VB-7.T2')).toBe(
      'VibeBoard Ref: VB-7 / VB-7.T2',
    );
    expect(
      extractLineOneTitle('  VibeBoard Ref: VB-7 / VB-7.T2  \r\nTicket: VB-7\nTask: VB-7.T2'),
    ).toBe('VibeBoard Ref: VB-7 / VB-7.T2');
    expect(extractLineOneTitle('\nSecond line')).toBe('');
  });
});

describe('ConversationServiceClient', () => {
  it('reports LS_UNAVAILABLE gracefully when ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN are absent', async () => {
    const client = new ConversationServiceClient({ env: {} });

    expect(client.getEnvironmentStatus()).toEqual({
      available: false,
      hasCsrfToken: false,
      missing: ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
    });

    await expect(client.createConversation({ title: 'Test' })).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'LS_UNAVAILABLE',
    });

    const startResult = await client.startFreshChat({ title: 'VibeBoard Ref: VB-7 / VB-7.T2' });
    expect(startResult).toMatchObject({
      ok: false,
      code: 'LS_UNAVAILABLE',
    });

    const renameResult = await client.renameConversation({ title: 'VibeBoard Ref: VB-7 / VB-7.T2' });
    expect(renameResult).toMatchObject({
      ok: false,
      code: 'LS_UNAVAILABLE',
    });
  });

  it('calls CreateConversation with exact line-1 title, ANTIGRAVITY_PROJECT_ID, and optional model tier', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          conversation: {
            id: 'conv-123',
            metadata: { projectId: 'proj-abc' },
            annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T2' },
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new ConversationServiceClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
        ANTIGRAVITY_PROJECT_ID: 'proj-abc',
      },
      fetch: fetchMock,
    });

    const result = await client.startFreshChat({
      title: 'VibeBoard Ref: VB-7 / VB-7.T2\nExtra line ignored in title',
      model: 'flash',
      tags: ['vibeboard'],
      prompt: 'VibeBoard Ref: VB-7 / VB-7.T2\nImplement conversation_service.ts',
    });

    expect(result).toEqual({
      ok: true,
      conversation: {
        id: 'conv-123',
        metadata: { projectId: 'proj-abc' },
        annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T2' },
        state: { runState: 'RUN_STATE_RUNNING' },
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:45678/product.v1.ConversationService/CreateConversation');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': 'csrf-secret-token',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      projectId: 'proj-abc',
      title: 'VibeBoard Ref: VB-7 / VB-7.T2',
      model: 'flash',
      tags: ['vibeboard'],
      prompt: [{ text: 'VibeBoard Ref: VB-7 / VB-7.T2\nImplement conversation_service.ts' }],
    });
  });

  it('calls UpdateConversation to rename the current chat using ANTIGRAVITY_CONVERSATION_ID', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'conv-current',
          annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T2' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new ConversationServiceClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-current',
      },
      fetch: fetchMock,
    });

    const result = await client.renameConversation({
      title: 'VibeBoard Ref: VB-7 / VB-7.T2\nignored second line',
    });

    expect(result).toEqual({
      ok: true,
      conversation: {
        id: 'conv-current',
        annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T2' },
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:45678/product.v1.ConversationService/UpdateConversation');
    expect(JSON.parse(String(init?.body))).toEqual({
      conversationId: 'conv-current',
      annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T2' },
    });
  });

  it('reports CONVERSATION_ID_MISSING when renaming without conversationId or ANTIGRAVITY_CONVERSATION_ID', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = new ConversationServiceClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
      },
      fetch: fetchMock,
    });

    const result = await client.renameConversation({ title: 'New Title' });
    expect(result).toMatchObject({
      ok: false,
      code: 'CONVERSATION_ID_MISSING',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to ListConversations (preferring RUN_STATE_RUNNING) when allowLatestFallback is true', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/ListConversations')) {
        return new Response(
          JSON.stringify({
            conversations: [
              { id: 'conv-idle', state: { runState: 'RUN_STATE_IDLE' } },
              { id: 'conv-running', state: { runState: 'RUN_STATE_RUNNING' } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.endsWith('/UpdateConversation')) {
        const body = JSON.parse(String(init?.body)) as { conversationId: string; annotations: { title: string } };
        return new Response(
          JSON.stringify({
            conversation: {
              id: body.conversationId,
              annotations: body.annotations,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const client = new ConversationServiceClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
        ANTIGRAVITY_PROJECT_ID: 'proj-1',
      },
      fetch: fetchMock,
    });

    const result = await client.renameConversation({
      title: 'VibeBoard Ref: VB-9 / VB-9.T5',
      allowLatestFallback: true,
    });
    expect(result).toMatchObject({
      ok: true,
      conversation: {
        id: 'conv-running',
        annotations: { title: 'VibeBoard Ref: VB-9 / VB-9.T5' },
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports LS_UNAVAILABLE on network error or timeout, and HTTP_ERROR on non-2xx responses', async () => {
    const networkFail = vi.fn<typeof globalThis.fetch>().mockRejectedValue(
      new TypeError('connect ECONNREFUSED'),
    );

    const offlineClient = new ConversationServiceClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
      },
      fetch: networkFail,
    });

    await expect(offlineClient.createConversation({ title: 'Test' })).rejects.toBeInstanceOf(
      ConversationServiceError,
    );
    await expect(
      offlineClient.startFreshChat({ title: 'Test' }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'LS_UNAVAILABLE',
    });

    const httpFail = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ message: 'permission denied' }), { status: 403 }),
    );
    const httpClient = new ConversationServiceClient({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
      },
      fetch: httpFail,
    });

    await expect(
      httpClient.renameConversation({ title: 'Test' }),
    ).resolves.toMatchObject({
      ok: false,
      code: 'HTTP_ERROR',
      status: 403,
      message: 'permission denied',
    });
  });
});

describe('ConversationServiceClient.getConversation', () => {
  const env = {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
  };

  it('calls GetConversation with an explicit conversationId and parses wrapped responses', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          conversation: { id: 'conv-42', annotations: { title: 'Existing chat' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new ConversationServiceClient({ env, fetch: fetchMock });
    const conversation = await client.getConversation('conv-42');

    expect(conversation).toEqual({
      id: 'conv-42',
      annotations: { title: 'Existing chat' },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:45678/product.v1.ConversationService/GetConversation');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': 'csrf-secret-token',
    });
    expect(JSON.parse(String(init?.body))).toEqual({ conversationId: 'conv-42' });
  });

  it('parses direct Conversation payloads and defaults to ANTIGRAVITY_CONVERSATION_ID', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ id: 'conv-env', state: { runState: 'RUN_STATE_RUNNING' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new ConversationServiceClient({
      env: { ...env, ANTIGRAVITY_CONVERSATION_ID: 'conv-env' },
      fetch: fetchMock,
    });

    const conversation = await client.getConversation();
    expect(conversation).toEqual({
      id: 'conv-env',
      state: { runState: 'RUN_STATE_RUNNING' },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ conversationId: 'conv-env' });
  });

  it('wraps successful reads through getConversationResult', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ conversation: { id: 'conv-42' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new ConversationServiceClient({ env, fetch: fetchMock });
    await expect(client.getConversationResult('conv-42')).resolves.toEqual({
      ok: true,
      conversation: { id: 'conv-42' },
    });
  });

  it('surfaces LS_UNAVAILABLE with the missing env vars on getConversationResult', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = new ConversationServiceClient({ env: {}, fetch: fetchMock });

    await expect(client.getConversation('conv-1')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'LS_UNAVAILABLE',
    });

    await expect(client.getConversationResult('conv-1')).resolves.toMatchObject({
      ok: false,
      code: 'LS_UNAVAILABLE',
      missing: ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports CONVERSATION_ID_MISSING when no conversationId and no env var are present', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = new ConversationServiceClient({ env, fetch: fetchMock });

    await expect(client.getConversation('')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'CONVERSATION_ID_MISSING',
    });
    await expect(client.getConversationResult('   ')).resolves.toMatchObject({
      ok: false,
      code: 'CONVERSATION_ID_MISSING',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps network failures and timeouts to LS_UNAVAILABLE', async () => {
    const networkFail = vi.fn<typeof globalThis.fetch>().mockRejectedValue(
      new TypeError('connect ECONNREFUSED'),
    );
    const offlineClient = new ConversationServiceClient({ env, fetch: networkFail });

    await expect(offlineClient.getConversation('conv-1')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'LS_UNAVAILABLE',
    });
    await expect(offlineClient.getConversationResult('conv-1')).resolves.toMatchObject({
      ok: false,
      code: 'LS_UNAVAILABLE',
    });

    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    const timeoutFetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(abortError);
    const timeoutClient = new ConversationServiceClient({ env, fetch: timeoutFetch });

    await expect(timeoutClient.getConversation('conv-1')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'LS_UNAVAILABLE',
    });
  });

  it('reports INVALID_RESPONSE when the payload is missing conversation.id', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ conversation: { annotations: { title: 'no id' } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = new ConversationServiceClient({ env, fetch: fetchMock });

    await expect(client.getConversation('conv-1')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'INVALID_RESPONSE',
    });
    await expect(client.getConversationResult('conv-1')).resolves.toMatchObject({
      ok: false,
      code: 'INVALID_RESPONSE',
    });
  });

  it('maps HTTP 404 and HTTP 500 responses to HTTP_ERROR on getConversation and getConversationResult', async () => {
    const notFoundFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ message: 'conversation not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const notFoundClient = new ConversationServiceClient({ env, fetch: notFoundFetch });

    await expect(notFoundClient.getConversation('conv-missing')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'HTTP_ERROR',
      status: 404,
      message: 'conversation not found',
    });
    await expect(notFoundClient.getConversationResult('conv-missing')).resolves.toEqual({
      ok: false,
      code: 'HTTP_ERROR',
      status: 404,
      message: 'conversation not found',
    });

    const serverErrorFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ message: 'internal error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const serverErrorClient = new ConversationServiceClient({ env, fetch: serverErrorFetch });

    await expect(serverErrorClient.getConversationResult('conv-err')).resolves.toEqual({
      ok: false,
      code: 'HTTP_ERROR',
      status: 500,
      message: 'internal error',
    });
  });

  it('does not fall back to ANTIGRAVITY_CONVERSATION_ID when an explicit empty conversationId is passed', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = new ConversationServiceClient({
      env: { ...env, ANTIGRAVITY_CONVERSATION_ID: 'conv-env' },
      fetch: fetchMock,
    });

    await expect(client.getConversation('')).rejects.toMatchObject({
      name: 'ConversationServiceError',
      code: 'CONVERSATION_ID_MISSING',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ConversationServiceClient orchestrator model fallback', () => {
  const env = {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret-token',
    ANTIGRAVITY_PROJECT_ID: 'proj-abc',
  };

  const okConversation = (id = 'conv-neon') =>
    new Response(JSON.stringify({ conversation: { id } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const modelRejection = () =>
    new Response(
      JSON.stringify({ code: 'invalid_argument', message: `unknown model: ${DEFAULT_ORCHESTRATOR_MODEL}` }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );

  it('accepts DEFAULT_ORCHESTRATOR_MODEL on the first call without fallback metadata', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(okConversation());
    const client = new ConversationServiceClient({ env, fetch: fetchMock });

    const result = await client.startFreshChat({
      title: 'VibeBoard Ref: VB-31 / VB-31.T1',
      model: DEFAULT_ORCHESTRATOR_MODEL,
    });

    expect(result).toEqual({ ok: true, conversation: { id: 'conv-neon' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      projectId: 'proj-abc',
      title: 'VibeBoard Ref: VB-31 / VB-31.T1',
      model: DEFAULT_ORCHESTRATOR_MODEL,
    });
  });

  it('retries once with the pro tier when LS rejects the Neon High model', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      if (!String(url).endsWith('/CreateConversation')) {
        throw new Error(`Unexpected URL: ${String(url)}`);
      }
      return body.model === FALLBACK_ORCHESTRATOR_MODEL ? okConversation('conv-pro') : modelRejection();
    });

    const client = new ConversationServiceClient({ env, fetch: fetchMock });

    const result = await client.startFreshChat({
      title: 'VibeBoard Ref: VB-31 / VB-31.T1',
      model: DEFAULT_ORCHESTRATOR_MODEL,
      tags: ['vibeboard'],
    });

    expect(result).toEqual({
      ok: true,
      conversation: { id: 'conv-pro' },
      resolvedModel: 'pro',
      modelFallbackUsed: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).model).toBe(DEFAULT_ORCHESTRATOR_MODEL);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      projectId: 'proj-abc',
      title: 'VibeBoard Ref: VB-31 / VB-31.T1',
      model: FALLBACK_ORCHESTRATOR_MODEL,
      tags: ['vibeboard'],
    });
  });

  it('applies the same fallback when called through createConversation', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      return body.model === FALLBACK_ORCHESTRATOR_MODEL ? okConversation('conv-pro') : modelRejection();
    });

    const client = new ConversationServiceClient({ env, fetch: fetchMock });
    const conversation = await client.createConversation({
      title: 'VibeBoard Ref: VB-31 / VB-31.T1',
      model: DEFAULT_ORCHESTRATOR_MODEL,
    });

    expect(conversation).toEqual({ id: 'conv-pro' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry on LS_UNAVAILABLE, HTTP 403, or HTTP 500', async () => {
    const networkFail = vi.fn<typeof globalThis.fetch>().mockRejectedValue(
      new TypeError('connect ECONNREFUSED'),
    );
    await expect(
      new ConversationServiceClient({ env, fetch: networkFail }).startFreshChat({
        title: 'VibeBoard Ref: VB-31 / VB-31.T1',
        model: DEFAULT_ORCHESTRATOR_MODEL,
      }),
    ).resolves.toMatchObject({ ok: false, code: 'LS_UNAVAILABLE' });
    expect(networkFail).toHaveBeenCalledTimes(1);

    for (const status of [403, 500]) {
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(JSON.stringify({ message: 'unsupported model access denied' }), { status }),
      );
      const client = new ConversationServiceClient({ env, fetch: fetchMock });

      await expect(
        client.startFreshChat({
          title: 'VibeBoard Ref: VB-31 / VB-31.T1',
          model: DEFAULT_ORCHESTRATOR_MODEL,
        }),
      ).resolves.toMatchObject({ ok: false, code: 'HTTP_ERROR', status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('does not retry when the 400 mentions projectId or another non-model field', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ code: 'invalid_argument', message: 'invalid projectId: proj-abc' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const client = new ConversationServiceClient({ env, fetch: fetchMock });

    await expect(
      client.startFreshChat({
        title: 'VibeBoard Ref: VB-31 / VB-31.T1',
        model: DEFAULT_ORCHESTRATOR_MODEL,
      }),
    ).resolves.toMatchObject({ ok: false, code: 'HTTP_ERROR', status: 400, message: 'invalid projectId: proj-abc' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry standard tiers unless fallbackModel is provided explicitly', async () => {
    for (const tier of ['flash', 'pro']) {
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(modelRejection());
      const client = new ConversationServiceClient({ env, fetch: fetchMock });

      await expect(
        client.startFreshChat({ title: 'VibeBoard Ref: VB-31 / VB-31.T1', model: tier }),
      ).resolves.toMatchObject({ ok: false, code: 'HTTP_ERROR', status: 400 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    const explicitFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      return body.model === FALLBACK_ORCHESTRATOR_MODEL ? okConversation('conv-fallback') : modelRejection();
    });
    const explicitClient = new ConversationServiceClient({ env, fetch: explicitFetch });

    await expect(
      explicitClient.startFreshChat({
        title: 'VibeBoard Ref: VB-31 / VB-31.T1',
        model: 'flash',
        fallbackModel: FALLBACK_ORCHESTRATOR_MODEL,
      }),
    ).resolves.toEqual({
      ok: true,
      conversation: { id: 'conv-fallback' },
      resolvedModel: 'pro',
      modelFallbackUsed: true,
    });
    expect(explicitFetch).toHaveBeenCalledTimes(2);
  });

  it('classifies model rejection errors without retrying unrelated failures', () => {
    expect(
      isModelRejectionError(
        new ConversationServiceError('HTTP_ERROR', 'unknown model', { status: 400 }),
      ),
    ).toBe(true);
    expect(
      isModelRejectionError(
        new ConversationServiceError('HTTP_ERROR', 'bad request', {
          status: 400,
          details: { code: 'invalid_argument', message: 'bad request' },
        }),
      ),
    ).toBe(true);
    expect(
      isModelRejectionError(
        new ConversationServiceError('HTTP_ERROR', 'invalid projectId', {
          status: 400,
          details: { code: 'invalid_argument', message: 'invalid projectId' },
        }),
      ),
    ).toBe(false);
    expect(
      isModelRejectionError(
        new ConversationServiceError('HTTP_ERROR', 'unsupported model', {
          status: 400,
          details: { code: 'permission_denied' },
        }),
      ),
    ).toBe(false);
    expect(
      isModelRejectionError(
        new ConversationServiceError('HTTP_ERROR', 'unknown model', { status: 404 }),
      ),
    ).toBe(true);
    expect(
      isModelRejectionError(
        new ConversationServiceError('HTTP_ERROR', 'unknown model', { status: 500 }),
      ),
    ).toBe(false);
    expect(
      isModelRejectionError(new ConversationServiceError('LS_UNAVAILABLE', 'unknown model')),
    ).toBe(false);
    expect(
      isModelRejectionError(new ConversationServiceError('HTTP_ERROR', 'nope', { status: 401 })),
    ).toBe(false);
    expect(
      isModelRejectionError(new ConversationServiceError('INVALID_INPUT', 'unknown model')),
    ).toBe(false);
    expect(isModelRejectionError(new Error('unknown model'))).toBe(false);
  });

  it('retries once with the pro tier on HTTP 404 and HTTP 422 model rejections while preserving the payload', async () => {
    const rejections = [
      { status: 404, body: { code: 'not_found', message: 'unknown model' } },
      { status: 422, body: { message: 'unsupported model tier' } },
    ];

    for (const rejection of rejections) {
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
        if (!String(url).endsWith('/CreateConversation')) {
          throw new Error(`Unexpected URL: ${String(url)}`);
        }
        const body = JSON.parse(String(init?.body)) as { model?: string };
        if (body.model === FALLBACK_ORCHESTRATOR_MODEL) {
          return okConversation('conv-pro');
        }
        return new Response(JSON.stringify(rejection.body), {
          status: rejection.status,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const client = new ConversationServiceClient({ env, fetch: fetchMock });
      const result = await client.startFreshChat({
        title: 'VibeBoard Ref: VB-31 / VB-31.T4',
        prompt: 'VibeBoard Ref: VB-31 / VB-31.T4\nImplement tests',
        model: DEFAULT_ORCHESTRATOR_MODEL,
        tags: ['vibeboard', 'runner'],
      });

      expect(result).toEqual({
        ok: true,
        conversation: { id: 'conv-pro' },
        resolvedModel: 'pro',
        modelFallbackUsed: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
        projectId: 'proj-abc',
        title: 'VibeBoard Ref: VB-31 / VB-31.T4',
        model: DEFAULT_ORCHESTRATOR_MODEL,
        tags: ['vibeboard', 'runner'],
        prompt: [{ text: 'VibeBoard Ref: VB-31 / VB-31.T4\nImplement tests' }],
      });
      expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
        projectId: 'proj-abc',
        title: 'VibeBoard Ref: VB-31 / VB-31.T4',
        model: FALLBACK_ORCHESTRATOR_MODEL,
        tags: ['vibeboard', 'runner'],
        prompt: [{ text: 'VibeBoard Ref: VB-31 / VB-31.T4\nImplement tests' }],
      });
    }
  });

  it('falls back to pro for custom non-standard model ids without an explicit fallbackModel', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      return body.model === FALLBACK_ORCHESTRATOR_MODEL ? okConversation('conv-pro') : modelRejection();
    });

    const client = new ConversationServiceClient({ env, fetch: fetchMock });
    const result = await client.startFreshChat({
      title: 'VibeBoard Ref: VB-31 / VB-31.T4',
      model: 'custom-neon-high',
    });

    expect(result).toEqual({
      ok: true,
      conversation: { id: 'conv-pro' },
      resolvedModel: 'pro',
      modelFallbackUsed: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).model).toBe('custom-neon-high');
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).model).toBe(FALLBACK_ORCHESTRATOR_MODEL);
  });

  it('stops after the single fallback retry when the pro tier also fails', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model?: string };
      if (body.model === FALLBACK_ORCHESTRATOR_MODEL) {
        return new Response(JSON.stringify({ message: 'backend error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 'invalid_argument', message: 'unknown model' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const client = new ConversationServiceClient({ env, fetch: fetchMock });
    await expect(
      client.startFreshChat({
        title: 'VibeBoard Ref: VB-31 / VB-31.T4',
        model: DEFAULT_ORCHESTRATOR_MODEL,
      }),
    ).resolves.toEqual({
      ok: false,
      code: 'HTTP_ERROR',
      status: 500,
      message: 'backend error',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('opts out of automatic fallback when fallbackModel is an explicit empty string', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(modelRejection());
    const client = new ConversationServiceClient({ env, fetch: fetchMock });

    await expect(
      client.startFreshChat({
        title: 'VibeBoard Ref: VB-31 / VB-31.T4',
        model: DEFAULT_ORCHESTRATOR_MODEL,
        fallbackModel: '',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'HTTP_ERROR', status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
