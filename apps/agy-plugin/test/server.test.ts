import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveConfig } from '../src/config.js';
import {
  DEFAULT_ORCHESTRATOR_MODEL,
  FALLBACK_ORCHESTRATOR_MODEL,
} from '../src/conversation_service.js';
import {
  APP_MIME_TYPE,
  APP_RESOURCE_URI,
  createVibeBoardMcpServer,
  loadAppHtml,
} from '../src/server.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vibeboard-agy-server-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeVault(): Promise<string> {
  return makeTempDir('vibeboard-vault-');
}

async function connectTestClient(options: Parameters<typeof createVibeBoardMcpServer>[0] = {}) {
  const server = createVibeBoardMcpServer(options);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function firstText(result: { content?: Array<{ type: string; text?: string }> }): string {
  return result.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text ?? '';
}

describe('VibeBoard MCP server (server.ts) — local Obsidian vault', () => {
  it('registers ui://vibeboard/app.html resource and supports VIBEBOARD_APP_HTML override', async () => {
    const dir = await makeTempDir();
    const overrideHtmlPath = path.join(dir, 'custom-app.html');
    await writeFile(overrideHtmlPath, '<!doctype html><html><body>Dev Override</body></html>', 'utf8');

    const loadedOverride = await loadAppHtml({
      env: { VIBEBOARD_APP_HTML: overrideHtmlPath },
    });
    expect(loadedOverride.source).toBe(overrideHtmlPath);
    expect(loadedOverride.html).toContain('Dev Override');

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_APP_HTML: overrideHtmlPath },
    });

    try {
      const capabilities = client.getServerCapabilities();
      expect(capabilities?.resources).toBeDefined();

      const resources = await client.listResources();
      expect(resources.resources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            uri: APP_RESOURCE_URI,
            mimeType: APP_MIME_TYPE,
            _meta: { ui: { prefersBorder: false } },
          }),
        ]),
      );

      const readResult = await client.readResource({ uri: APP_RESOURCE_URI });
      expect(readResult.contents[0]).toMatchObject({
        uri: APP_RESOURCE_URI,
        mimeType: APP_MIME_TYPE,
        text: '<!doctype html><html><body>Dev Override</body></html>',
      });
    } finally {
      await close();
    }
  });

  it('registers open_vibeboard, 12 app-only tools, and 17 model-visible tools', async () => {
    const dir = await makeTempDir();
    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: {},
    });

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      const openTool = byName.get('open_vibeboard');
      expect(openTool).toBeDefined();
      expect(openTool?._meta).toEqual({
        ui: { resourceUri: APP_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'VibeBoard' },
            { type: 'global', title: 'VibeBoard' },
          ],
        },
      });

      const appOnlyTools = [
        'app_get_config',
        'app_save_config',
        'app_test_connection',
        'app_create_project',
        'app_start_fresh_chat',
        'app_rename_conversation',
        'app_delete_sprint',
        'app_link_project_workspace',
        'app_start_run',
        'app_stop_run',
        'app_resume_run',
        'app_dismiss_run',
      ];
      expect(appOnlyTools).toHaveLength(12);
      for (const name of appOnlyTools) {
        const tool = byName.get(name);
        expect(tool, `missing app-only tool ${name}`).toBeDefined();
        expect(tool?._meta).toEqual({ ui: { visibility: ['app'] } });
      }

      const vaultTools = [
        'list_projects',
        'get_board',
        'list_tasks',
        'get_ticket_spec',
        'update_task',
        'add_task',
        'delete_task',
        'delete_ticket',
        'flag_blocker',
        'unflag_blocker',
        'complete_sprint',
        'rename_sprint',
        'rename_project',
        'import_handoff',
        'get_run_state',
        'update_run_state',
        'rollover_run_chat',
      ];
      expect(vaultTools).toHaveLength(17);
      for (const name of vaultTools) {
        const tool = byName.get(name);
        expect(tool, `missing vault tool ${name}`).toBeDefined();
        // Model-visible tools must never be marked app-only.
        expect(tool?._meta).toBeUndefined();
      }

      const completeSprintProps = byName.get('complete_sprint')?.inputSchema.properties ?? {};
      expect(Object.keys(completeSprintProps).sort()).toEqual(['projectId', 'sprintId']);

      const renameSprintProps = byName.get('rename_sprint')?.inputSchema.properties ?? {};
      expect(Object.keys(renameSprintProps).sort()).toEqual(['name', 'projectId', 'sprintId']);

      const renameProjectProps = byName.get('rename_project')?.inputSchema.properties ?? {};
      expect(Object.keys(renameProjectProps).sort()).toEqual(['name', 'projectId']);

      // No workerUrl / apiKey parameters survive anywhere in the tool surface.
      const serializedTools = JSON.stringify(tools);
      expect(serializedTools).not.toContain('workerUrl');
      expect(serializedTools).not.toContain('apiKey');
    } finally {
      await close();
    }
  });

  it('open_vibeboard returns configured=false when no vault path is set', async () => {
    const dir = await makeTempDir();
    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: {},
    });

    try {
      const result = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        configured: false,
        config: { vaultPath: '', source: 'none' },
        vaultHealth: null,
        projects: [],
        selectedProjectId: null,
        board: null,
      });
      expect(firstText(result)).toContain('VIBEBOARD_VAULT_PATH');
    } finally {
      await close();
    }
  });

  it('open_vibeboard loads local projects + board via VIBEBOARD_VAULT_PATH with zero network calls', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();
    const fetchSpy = vi.fn(() => {
      throw new Error('fetch must never be called by the local vault server');
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      // Vault starts empty: configured but no projects.
      const emptyOpen = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(emptyOpen.isError).toBeFalsy();
      expect(emptyOpen.structuredContent).toMatchObject({
        configured: true,
        config: { vaultPath, source: 'env' },
        projects: [],
        selectedProjectId: null,
        board: null,
        connectionError: null,
      });
      expect(emptyOpen.structuredContent).toMatchObject({
        vaultHealth: { ok: true, exists: true, readable: true, conflictCount: 0, conflicts: [] },
      });

      // Create a project locally through the app-only tool.
      const created = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'VibeBoard Studio', keyPrefix: 'VB' },
      });
      expect(created.isError).toBeFalsy();
      const createdPayload = created.structuredContent as {
        created: boolean;
        project: { id: string; name: string; keyPrefix: string };
      };
      expect(createdPayload.created).toBe(true);
      expect(createdPayload.project).toMatchObject({ name: 'VibeBoard Studio', keyPrefix: 'VB' });

      const open = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(open.isError).toBeFalsy();
      expect(open.structuredContent).toMatchObject({
        configured: true,
        explicitProjectRequested: false,
        selectedProjectId: createdPayload.project.id,
        projects: [expect.objectContaining({ name: 'VibeBoard Studio', keyPrefix: 'VB' })],
        board: { project: expect.objectContaining({ name: 'VibeBoard Studio' }), tickets: [] },
        connectionError: null,
      });
      expect(typeof (open.structuredContent as Record<string, unknown>).openId).toBe('string');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      await close();
    }
  });

  it('open_vibeboard surfaces Google Drive conflict copies in vaultHealth', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();
    await mkdir(path.join(vaultPath, 'demo', 'Tickets'), { recursive: true });
    await writeFile(path.join(vaultPath, 'demo', 'Tickets', 'VB-12 (1).md'), '# conflict copy', 'utf8');

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const result = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(result.isError).toBeFalsy();
      const vaultHealth = (result.structuredContent as { vaultHealth: { conflictCount: number; conflicts: string[] } })
        .vaultHealth;
      expect(vaultHealth.conflictCount).toBe(1);
      expect(vaultHealth.conflicts[0]).toContain('VB-12 (1).md');
    } finally {
      await close();
    }
  });

  it('open_vibeboard reports VAULT_UNAVAILABLE for a missing vault folder without crashing', async () => {
    const dir = await makeTempDir();
    const parent = await makeTempDir('vibeboard-parent-');
    const missing = path.join(parent, 'does-not-exist');

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: missing },
    });

    try {
      const result = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        configured: true,
        projects: [],
        selectedProjectId: null,
        board: null,
        connectionError: { code: 'VAULT_UNAVAILABLE' },
      });
      expect(
        (result.structuredContent as { vaultHealth: { exists: boolean } }).vaultHealth.exists,
      ).toBe(false);
    } finally {
      await close();
    }
  });

  it('app_save_config persists vaultPath, app_get_config reports vaultHealth, app_test_connection validates', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: {},
    });

    try {
      const saveResult = await client.callTool({
        name: 'app_save_config',
        arguments: { vaultPath: `  ${vaultPath}  ` },
      });
      expect(saveResult.isError).toBeFalsy();
      expect(saveResult.structuredContent).toMatchObject({
        saved: true,
        config: { vaultPath, source: 'file' },
      });

      const getResult = await client.callTool({ name: 'app_get_config', arguments: {} });
      expect(getResult.isError).toBeFalsy();
      expect(getResult.structuredContent).toMatchObject({
        config: { vaultPath, source: 'file' },
        vaultHealth: { ok: true, exists: true, readable: true, conflictCount: 0 },
      });

      const testResult = await client.callTool({ name: 'app_test_connection', arguments: {} });
      expect(testResult.structuredContent).toMatchObject({
        ok: true,
        vaultPath,
        projectCount: 0,
        toolCount: 14,
      });

      // Missing vault reports ok: false with a health payload.
      const missingPath = path.join(vaultPath, 'nope', 'nope');
      const failedTest = await client.callTool({
        name: 'app_test_connection',
        arguments: { vaultPath: missingPath },
      });
      expect(failedTest.structuredContent).toMatchObject({
        ok: false,
        code: 'VAULT_UNAVAILABLE',
      });

      // createIfMissing creates the folder and succeeds.
      const created = await client.callTool({
        name: 'app_test_connection',
        arguments: { vaultPath: missingPath, createIfMissing: true },
      });
      expect(created.structuredContent).toMatchObject({ ok: true, vaultPath: missingPath });
    } finally {
      await close();
    }
  });

  it('app_create_project creates a project folder in the vault and rejects duplicates', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const created = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Alpha App', keyPrefix: 'AL', description: 'First project' },
      });
      expect(created.isError).toBeFalsy();
      expect(created.structuredContent).toMatchObject({
        created: true,
        project: expect.objectContaining({ name: 'Alpha App', keyPrefix: 'AL', slug: 'alpha-app' }),
      });

      const duplicate = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Alpha App' },
      });
      expect(duplicate.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it('app_delete_sprint deletes an empty sprint locally and surfaces SPRINT_NOT_EMPTY errors', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const project = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Sprint Tests', keyPrefix: 'ST' },
      });
      const projectId = (project.structuredContent as { project: { id: string } }).project.id;

      const notFound = await client.callTool({
        name: 'app_delete_sprint',
        arguments: { projectId, sprintId: 'sprint_missing' },
      });
      expect(notFound.isError).toBe(true);
      expect(notFound.structuredContent).toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await close();
    }
  });

  it('open_vibeboard remembers lastProjectId, falls back if deleted, and persists explicit projectId', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const alpha = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Alpha App', keyPrefix: 'AL' },
      });
      const beta = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Beta App', keyPrefix: 'BE' },
      });
      const alphaId = (alpha.structuredContent as { project: { id: string } }).project.id;
      const betaId = (beta.structuredContent as { project: { id: string } }).project.id;

      // 1. Save lastProjectId via app_save_config and reopen with {}
      const saveRes = await client.callTool({
        name: 'app_save_config',
        arguments: { lastProjectId: betaId },
      });
      expect(saveRes.isError).toBeFalsy();
      expect(saveRes.structuredContent).toMatchObject({
        saved: true,
        config: { lastProjectId: betaId },
      });

      const firstOpen = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(firstOpen.isError).toBeFalsy();
      expect(firstOpen.structuredContent).toMatchObject({
        selectedProjectId: betaId,
        explicitProjectRequested: false,
        board: { project: expect.objectContaining({ id: betaId }) },
      });
      const firstOpenId = (firstOpen.structuredContent as Record<string, unknown>).openId;
      expect(typeof firstOpenId).toBe('string');

      // 2. Explicit projectId persists lastProjectId for subsequent open_vibeboard({})
      const explicitOpen = await client.callTool({
        name: 'open_vibeboard',
        arguments: { projectId: 'AL' },
      });
      expect(explicitOpen.structuredContent).toMatchObject({
        selectedProjectId: alphaId,
        explicitProjectRequested: true,
        config: { lastProjectId: alphaId },
        board: { project: expect.objectContaining({ id: alphaId }) },
      });
      const explicitOpenId = (explicitOpen.structuredContent as Record<string, unknown>).openId;
      expect(explicitOpenId).not.toBe(firstOpenId);

      const reopenAfterExplicit = await client.callTool({ name: 'open_vibeboard', arguments: {} });
      expect(reopenAfterExplicit.structuredContent).toMatchObject({
        selectedProjectId: alphaId,
        explicitProjectRequested: false,
      });
    } finally {
      await close();
    }
  });

  it('app_start_fresh_chat and app_rename_conversation delegate to ConversationServiceClient', async () => {
    const dir = await makeTempDir();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/CreateConversation')) {
        return new Response(
          JSON.stringify({
            conversation: {
              id: 'conv-new-1',
              annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T3' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (urlStr.endsWith('/UpdateConversation')) {
        const body = JSON.parse(String(init?.body)) as {
          conversationId: string;
          annotations: { title: string };
        };
        return new Response(
          JSON.stringify({
            conversation: { id: body.conversationId, annotations: body.annotations },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'proj-1',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-current',
      },
      conversationServiceOptions: { fetch: fetchMock },
    });

    try {
      const startResult = await client.callTool({
        name: 'app_start_fresh_chat',
        arguments: { title: 'VibeBoard Ref: VB-7 / VB-7.T3\nIgnored line 2', model: 'flash' },
      });
      expect(startResult.isError).toBeFalsy();
      expect(JSON.stringify(startResult)).not.toContain('csrf-secret');
      expect(startResult.structuredContent).toMatchObject({
        ok: true,
        conversation: { id: 'conv-new-1' },
      });

      const renameResult = await client.callTool({
        name: 'app_rename_conversation',
        arguments: { title: 'VibeBoard Ref: VB-7 / VB-7.T3' },
      });
      expect(renameResult.isError).toBeFalsy();
      expect(renameResult.structuredContent).toMatchObject({
        ok: true,
        conversation: { id: 'conv-current', annotations: { title: 'VibeBoard Ref: VB-7 / VB-7.T3' } },
      });
    } finally {
      await close();
    }
  });

  it('update_task proxy preserves cascade arrays and UPSTREAM_BLOCKED error payloads from the local vault', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const project = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Cascade Tests', keyPrefix: 'CT' },
      });
      const projectId = (project.structuredContent as { project: { id: string } }).project.id;

      // Import a handoff with two tickets where CT-2 is blocked by CT-1.
      const handoff = [
        '## CT-1: Upstream ticket',
        '',
        'Tasks:',
        '- [ ] CT-1.T1: Do the upstream thing',
        '',
        '---',
        '',
        '## CT-2: Downstream ticket',
        '',
        'Tasks:',
        '- [ ] CT-2.T1: Do the downstream thing',
      ].join('\n');

      const imported = await client.callTool({
        name: 'import_handoff',
        arguments: { projectId, markdown: handoff, targetStatus: 'ready' },
      });
      expect(imported.isError).toBeFalsy();

      // Flag the blocker dependency.
      const flagged = await client.callTool({
        name: 'flag_blocker',
        arguments: { ticketKey: 'CT-2', blockedByTicketKey: 'CT-1' },
      });
      expect(flagged.isError).toBeFalsy();

      // Completing the downstream task while blocked must be an UPSTREAM_BLOCKED error.
      const blockedRes = await client.callTool({
        name: 'update_task',
        arguments: { taskKey: 'CT-2.T1', isDone: true },
      });
      expect(blockedRes.isError).toBe(true);
      const blockedPayload = blockedRes.structuredContent as { code: string };
      expect(blockedPayload.code).toBe('UPSTREAM_BLOCKED');

      // Completing the upstream ticket succeeds and reports the unblocked cascade.
      const completeRes = await client.callTool({
        name: 'update_task',
        arguments: { ticketKey: 'CT-1', status: 'done' },
      });
      expect(completeRes.isError).toBeFalsy();
      expect(completeRes.structuredContent).toMatchObject({ updated: true });
    } finally {
      await close();
    }
  });

  it('get_board proxy exposes optional ifVersion/includeLogs', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const { tools } = await client.listTools();
      const getBoard = tools.find((tool) => tool.name === 'get_board');
      expect(getBoard).toBeDefined();
      const schema = getBoard?.inputSchema as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
        'ifVersion',
        'includeLogs',
        'projectId',
      ]);
      expect(schema.required).toEqual(['projectId']);

      const project = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Board Versioning', keyPrefix: 'BV' },
      });
      const projectId = (project.structuredContent as { project: { id: string } }).project.id;

      const snapshot = await client.callTool({
        name: 'get_board',
        arguments: { projectId },
      });
      expect(snapshot.isError).toBeFalsy();
      const version = (snapshot.structuredContent as { version: number }).version;

      // Same version -> { unchanged: true, version }
      const unchanged = await client.callTool({
        name: 'get_board',
        arguments: { projectId, ifVersion: version },
      });
      expect(unchanged.structuredContent).toEqual({ unchanged: true, version });
    } finally {
      await close();
    }
  });

  it('app_save_config({ lastProjectId }) preserves the file-backed vaultPath across concurrent calls', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();
    await saveConfig({ vaultPath, lastProjectId: 'proj-active' }, { pluginDataDir: dir });

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: {},
    });

    try {
      const alpha = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Active Board', keyPrefix: 'ACT' },
      });
      const beta = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Empty Board', keyPrefix: 'EMP' },
      });
      const alphaId = (alpha.structuredContent as { project: { id: string } }).project.id;
      const betaId = (beta.structuredContent as { project: { id: string } }).project.id;

      for (const targetProject of [betaId, alphaId, betaId]) {
        const [saveRes, boardRes] = await Promise.all([
          client.callTool({ name: 'app_save_config', arguments: { lastProjectId: targetProject } }),
          client.callTool({ name: 'get_board', arguments: { projectId: targetProject } }),
        ]);
        expect(saveRes.isError).toBeFalsy();
        expect(boardRes.isError).toBeFalsy();
        expect(boardRes.structuredContent).toMatchObject({
          project: expect.objectContaining({ id: targetProject }),
        });

        const cfgRes = await client.callTool({ name: 'app_get_config', arguments: {} });
        expect(cfgRes.isError).toBeFalsy();
        expect(cfgRes.structuredContent).toMatchObject({
          config: { vaultPath, lastProjectId: targetProject },
        });
      }
    } finally {
      await close();
    }
  });

  it('delete_ticket and delete_task proxies are registered and surface structured results and CONFIRM_KEY_MISMATCH errors', async () => {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();

    const { client, close } = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath },
    });

    try {
      const { tools } = await client.listTools();
      const deleteTicketTool = tools.find((tool) => tool.name === 'delete_ticket');
      const deleteTaskTool = tools.find((tool) => tool.name === 'delete_task');
      expect(deleteTicketTool).toBeDefined();
      expect(deleteTaskTool).toBeDefined();

      const deleteTicketProps = deleteTicketTool?.inputSchema.properties ?? {};
      expect(Object.keys(deleteTicketProps).sort()).toEqual(['confirmTicketKey', 'ticketKey']);
      const deleteTaskProps = deleteTaskTool?.inputSchema.properties ?? {};
      expect(Object.keys(deleteTaskProps).sort()).toEqual(['taskKey', 'ticketKey']);

      const project = await client.callTool({
        name: 'app_create_project',
        arguments: { name: 'Delete Tests', keyPrefix: 'DT' },
      });
      const projectId = (project.structuredContent as { project: { id: string } }).project.id;

      const handoff = [
        '## DT-1: Upstream ticket',
        '',
        'Tasks:',
        '- [ ] DT-1.T1: Upstream task',
        '',
        '---',
        '',
        '## DT-2: Downstream ticket',
        'Blocked by: Ticket 1',
        '',
        'Tasks:',
        '- [ ] DT-2.T1: Downstream task',
      ].join('\n');
      const imported = await client.callTool({
        name: 'import_handoff',
        arguments: { projectId, markdown: handoff },
      });
      expect(imported.isError).toBeFalsy();

      // Guarded ticket requires confirmTicketKey.
      const guarded = await client.callTool({
        name: 'delete_ticket',
        arguments: { ticketKey: 'DT-1' },
      });
      expect(guarded.isError).toBe(true);
      expect(guarded.structuredContent).toMatchObject({ code: 'CONFIRM_KEY_MISMATCH' });

      const confirmed = await client.callTool({
        name: 'delete_ticket',
        arguments: { ticketKey: 'DT-1', confirmTicketKey: 'DT-1' },
      });
      expect(confirmed.isError).toBeFalsy();
      expect(confirmed.structuredContent).toMatchObject({
        deleted: true,
        ticketKey: 'DT-1',
        deletedTaskCount: 1,
      });
      expect(confirmed.structuredContent).toMatchObject({
        cleanedBlockerRefs: expect.arrayContaining(['DT-2']),
        unblockedTickets: expect.arrayContaining(['DT-2']),
      });

      const taskDeleted = await client.callTool({
        name: 'delete_task',
        arguments: { taskKey: 'DT-2.T1' },
      });
      expect(taskDeleted.isError).toBeFalsy();
      expect(taskDeleted.structuredContent).toMatchObject({
        deleted: true,
        ticketKey: 'DT-2',
        taskKey: 'DT-2.T1',
        remainingTaskCount: 0,
      });

      const missing = await client.callTool({
        name: 'delete_task',
        arguments: { taskKey: 'DT-9.T1' },
      });
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await close();
    }
  });
});

/** Builds a ConversationService fetch mock that counts CreateConversation calls. */
function makeConversationFetchMock(options: {
  conversationIdPrefix?: string;
  getConversationRunState?: () => string;
  createHandler?: (
    body: Record<string, unknown>,
    callNumber: number,
  ) => Response | Promise<Response>;
  getConversationHandler?: (conversationId: string) => Response | Promise<Response>;
} = {}) {
  const prefix = options.conversationIdPrefix ?? 'conv-run';
  const state: {
    createCalls: number;
    conversationId: string;
    getCalls: number;
    createBodies: Array<Record<string, unknown>>;
  } = {
    createCalls: 0,
    conversationId: `${prefix}-0`,
    getCalls: 0,
    createBodies: [],
  };

  const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/CreateConversation')) {
      state.createCalls += 1;
      const callNumber = state.createCalls;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      state.createBodies.push(body);
      if (options.createHandler) {
        return options.createHandler(body, callNumber);
      }
      state.conversationId = `${prefix}-${callNumber}`;
      return new Response(
        JSON.stringify({
          conversation: {
            id: state.conversationId,
            annotations: { title: body.title },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (urlStr.endsWith('/GetConversation')) {
      state.getCalls += 1;
      const body = JSON.parse(String(init?.body)) as { conversationId?: string };
      if (options.getConversationHandler) {
        return options.getConversationHandler(body.conversationId ?? '');
      }
      const runState = options.getConversationRunState?.() ?? 'RUN_STATE_RUNNING';
      return new Response(
        JSON.stringify({
          conversation: { id: state.conversationId, state: { runState } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  });

  return { fetchMock, state };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const RUNNER_HANDOFF = [
  '## RN-1: Runner ticket',
  '',
  'Tasks:',
  '- [ ] RN-1.T1: Do the runner thing',
].join('\n');

describe('VibeBoard MCP server (server.ts) — autonomous runner tools', () => {
  async function setupRunnerProject(env: NodeJS.ProcessEnv, fetchMock: typeof globalThis.fetch) {
    const dir = await makeTempDir();
    const vaultPath = await makeVault();
    const connection = await connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath, ...env },
      conversationServiceOptions: { fetch: fetchMock },
    });

    const project = await connection.client.callTool({
      name: 'app_create_project',
      arguments: { name: 'Runner Tests', keyPrefix: 'RN' },
    });
    const projectId = (project.structuredContent as { project: { id: string } }).project.id;

    const imported = await connection.client.callTool({
      name: 'import_handoff',
      arguments: { projectId, markdown: RUNNER_HANDOFF, targetStatus: 'ready' },
    });
    expect(imported.isError).toBeFalsy();

    return { ...connection, projectId, vaultPath, dir };
  }

  /** Spins up an extra client against an existing vault (e.g. a different workspace). */
  async function connectVaultClient(
    dir: string,
    vaultPath: string,
    env: NodeJS.ProcessEnv,
    fetchMock: typeof globalThis.fetch,
  ) {
    return connectTestClient({
      configOptions: { pluginDataDir: dir },
      env: { VIBEBOARD_VAULT_PATH: vaultPath, ...env },
      conversationServiceOptions: { fetch: fetchMock },
    });
  }

  it('app_link_project_workspace binds ANTIGRAVITY_PROJECT_ID and app_start_run guards workspace mismatches', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      // 1. Unlinked project is rejected before any chat is spawned.
      const unlinked = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(unlinked.isError).toBe(true);
      expect(unlinked.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'unlinked',
        requiresConfirmation: true,
        linkedAntigravityProjectId: null,
        currentAntigravityProjectId: 'ag-proj-1',
      });
      expect(state.createCalls).toBe(0);

      // 2. Linking with an explicit foreign project ID produces a project_id_mismatch.
      const foreignLink = await client.callTool({
        name: 'app_link_project_workspace',
        arguments: { projectId, antigravityProjectId: 'ag-proj-other' },
      });
      expect(foreignLink.isError).toBeFalsy();
      expect(foreignLink.structuredContent).toMatchObject({
        ok: true,
        linked: true,
        project: expect.objectContaining({ id: projectId, antigravityProjectId: 'ag-proj-other' }),
      });

      const mismatch = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(mismatch.isError).toBe(true);
      expect(mismatch.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'project_id_mismatch',
        linkedAntigravityProjectId: 'ag-proj-other',
        currentAntigravityProjectId: 'ag-proj-1',
      });
      expect(state.createCalls).toBe(0);

      // 3. Linking without an explicit ID falls back to ANTIGRAVITY_PROJECT_ID + repoPath.
      const linked = await client.callTool({
        name: 'app_link_project_workspace',
        arguments: { projectId, repoPath: 'D:\\Repo\\Alpha' },
      });
      expect(linked.isError).toBeFalsy();
      expect(linked.structuredContent).toMatchObject({
        ok: true,
        linked: true,
        project: expect.objectContaining({
          id: projectId,
          antigravityProjectId: 'ag-proj-1',
          repoPath: 'D:\\Repo\\Alpha',
        }),
      });

      // 4. A different workspace repo path is rejected.
      const repoMismatch = await client.callTool({
        name: 'app_start_run',
        arguments: {
          projectId,
          scope: 'ticket',
          ticketKey: 'RN-1',
          currentRepoPath: 'D:\\Repo\\Beta',
        },
      });
      expect(repoMismatch.isError).toBe(true);
      expect(repoMismatch.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'repo_path_mismatch',
        expectedRepoPath: 'D:\\Repo\\Alpha',
        currentRepoPath: 'D:\\Repo\\Beta',
      });
      expect(state.createCalls).toBe(0);

      // 5. confirmWorkspaceMismatch bypasses the guard and starts the run.
      const confirmed = await client.callTool({
        name: 'app_start_run',
        arguments: {
          projectId,
          scope: 'ticket',
          ticketKey: 'RN-1',
          currentRepoPath: 'D:\\Repo\\Beta',
          confirmWorkspaceMismatch: true,
        },
      });
      expect(confirmed.isError).toBeFalsy();
      expect(confirmed.structuredContent).toMatchObject({
        ok: true,
        runnableTicketKeys: ['RN-1'],
        conversation: { id: 'conv-run-1' },
        activeRun: expect.objectContaining({
          status: 'running',
          scope: 'ticket',
          ticketKey: 'RN-1',
          conversationId: 'conv-run-1',
        }),
      });
      expect(state.createCalls).toBe(1);
      expect(String((confirmed.structuredContent as { prompt: string }).prompt)).toContain(
        'VibeBoard Ref: RN-1',
      );
    } finally {
      await close();
    }
  });

  it('reconciles a crashed run (running -> paused, chat_ended) and bumps boardVersion for get_board({ ifVersion })', async () => {
    let runState = 'RUN_STATE_RUNNING';
    const { fetchMock } = makeConversationFetchMock({
      getConversationRunState: () => runState,
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      const linked = await client.callTool({
        name: 'app_link_project_workspace',
        arguments: { projectId },
      });
      expect(linked.isError).toBeFalsy();

      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();
      expect(started.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'running', conversationId: 'conv-run-1' }),
      });

      // While the chat is still RUN_STATE_RUNNING nothing is reconciled.
      const liveBoard = await client.callTool({
        name: 'get_board',
        arguments: { projectId },
      });
      expect(liveBoard.isError).toBeFalsy();
      const liveVersion = (liveBoard.structuredContent as { version: number }).version;
      expect(liveBoard.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({ status: 'running' }),
      });

      // The chat ends -> get_run_state reconciles running -> paused with chat_ended.
      runState = 'RUN_STATE_IDLE';
      const runStateResult = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runStateResult.isError).toBeFalsy();
      expect(runStateResult.structuredContent).toMatchObject({
        projectId,
        reconciled: true,
        conversationRunState: 'RUN_STATE_IDLE',
        activeRun: expect.objectContaining({
          status: 'paused',
          pausedItems: [
            expect.objectContaining({ ticketKey: 'RN-1', kind: 'chat_ended' }),
          ],
        }),
      });

      // Reconciliation bumped boardVersion, so the stale ifVersion no longer short-circuits.
      const reconciledBoard = await client.callTool({
        name: 'get_board',
        arguments: { projectId, ifVersion: liveVersion },
      });
      expect(reconciledBoard.isError).toBeFalsy();
      expect(reconciledBoard.structuredContent).not.toEqual({
        unchanged: true,
        version: liveVersion,
      });
      expect(reconciledBoard.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({ status: 'paused' }),
      });
      expect((reconciledBoard.structuredContent as { version: number }).version).toBeGreaterThan(
        liveVersion,
      );

      // A second get_run_state is a no-op because the run is no longer running.
      const secondRead = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(secondRead.structuredContent).toMatchObject({
        reconciled: false,
        activeRun: expect.objectContaining({ status: 'paused' }),
      });
    } finally {
      await close();
    }
  });

  it('app_stop_run blocks rollover_run_chat with STOP_REQUESTED, rollover increments and pauses at maxRollovers, and resume/dismiss work', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      const linked = await client.callTool({
        name: 'app_link_project_workspace',
        arguments: { projectId },
      });
      expect(linked.isError).toBeFalsy();

      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1', maxRollovers: 1 },
      });
      expect(started.isError).toBeFalsy();
      expect(started.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({
          status: 'running',
          rolloverCount: 0,
          maxRollovers: 1,
          conversationId: 'conv-run-1',
        }),
      });
      expect(state.createCalls).toBe(1);

      // Rollover succeeds while running and increments rolloverCount.
      const rolled = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(rolled.isError).toBeFalsy();
      expect(rolled.structuredContent).toMatchObject({
        ok: true,
        conversation: { id: 'conv-run-2' },
        activeRun: expect.objectContaining({
          status: 'running',
          rolloverCount: 1,
          conversationId: 'conv-run-2',
        }),
      });
      expect(state.createCalls).toBe(2);

      // At maxRollovers the run is paused instead of rolled over.
      const limited = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(limited.isError).toBe(true);
      expect(limited.structuredContent).toMatchObject({
        ok: false,
        code: 'ROLLOVER_LIMIT_REACHED',
        rolloverCount: 1,
        maxRollovers: 1,
        activeRun: expect.objectContaining({
          status: 'paused',
          pausedItems: [expect.objectContaining({ ticketKey: 'RN-1', kind: 'rollover_limit' })],
        }),
      });
      expect(state.createCalls).toBe(2);

      // app_resume_run clears the transient rollover_limit park and resets the counter.
      const resumed = await client.callTool({
        name: 'app_resume_run',
        arguments: { projectId },
      });
      expect(resumed.isError).toBeFalsy();
      expect(resumed.structuredContent).toMatchObject({
        ok: true,
        conversation: { id: 'conv-run-3' },
        activeRun: expect.objectContaining({
          status: 'running',
          rolloverCount: 0,
          currentTicketKey: 'RN-1',
          pausedItems: [],
        }),
      });
      expect(state.createCalls).toBe(3);

      // app_stop_run records stopRequestedAt without calling GetConversation.
      const stopped = await client.callTool({
        name: 'app_stop_run',
        arguments: { projectId },
      });
      expect(stopped.isError).toBeFalsy();
      expect(stopped.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'running' }),
      });
      expect(
        typeof (stopped.structuredContent as { activeRun: { stopRequestedAt?: string } }).activeRun
          .stopRequestedAt,
      ).toBe('string');

      // A pending stop blocks rollover_run_chat before CreateConversation is called.
      const blockedRollover = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(blockedRollover.isError).toBe(true);
      expect(blockedRollover.structuredContent).toMatchObject({
        ok: false,
        code: 'STOP_REQUESTED',
      });
      expect(state.createCalls).toBe(3);

      // immediate stop transitions straight to stopped.
      const immediate = await client.callTool({
        name: 'app_stop_run',
        arguments: { projectId, immediate: true },
      });
      expect(immediate.isError).toBeFalsy();
      expect(immediate.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'stopped' }),
      });

      // app_dismiss_run removes the stored run.
      const dismissed = await client.callTool({
        name: 'app_dismiss_run',
        arguments: { projectId },
      });
      expect(dismissed.isError).toBeFalsy();
      expect(dismissed.structuredContent).toMatchObject({ ok: true, dismissed: true });

      const afterDismiss = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(afterDismiss.structuredContent).toMatchObject({ activeRun: null });
    } finally {
      await close();
    }
  });

  it('reconciles a vanished chat (HTTP 404) into a paused run with a chat_ended item', async () => {
    let getMode: 'ok' | '404' = 'ok';
    const { fetchMock } = makeConversationFetchMock({
      getConversationHandler: () =>
        getMode === '404'
          ? jsonResponse({ message: 'conversation not found' }, 404)
          : jsonResponse({
              conversation: { id: 'conv-run-1', state: { runState: 'RUN_STATE_RUNNING' } },
            }),
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();

      getMode = '404';
      const runState = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runState.isError).toBeFalsy();
      expect(runState.structuredContent).toMatchObject({
        reconciled: true,
        activeRun: expect.objectContaining({
          status: 'paused',
          pausedItems: [
            expect.objectContaining({
              ticketKey: 'RN-1',
              kind: 'chat_ended',
              reason: expect.stringContaining('404'),
            }),
          ],
        }),
      });
    } finally {
      await close();
    }
  });

  it('reconciles a pending stop request to stopped with no paused items', async () => {
    let runState = 'RUN_STATE_RUNNING';
    const { fetchMock } = makeConversationFetchMock({
      getConversationHandler: () =>
        jsonResponse({
          conversation: { id: 'conv-run-1', state: { runState } },
        }),
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });

      const stopRequested = await client.callTool({
        name: 'app_stop_run',
        arguments: { projectId },
      });
      expect(stopRequested.isError).toBeFalsy();
      expect(stopRequested.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'running' }),
      });

      runState = 'RUN_STATE_IDLE';
      const reconciled = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(reconciled.isError).toBeFalsy();
      expect(reconciled.structuredContent).toMatchObject({
        reconciled: true,
        activeRun: expect.objectContaining({ status: 'stopped', pausedItems: [] }),
      });
    } finally {
      await close();
    }
  });

  it('leaves a running run untouched when GetConversation fails transiently (500, network, LS offline)', async () => {
    let getMode: 'ok' | '500' | 'network' = 'ok';
    const { fetchMock } = makeConversationFetchMock({
      getConversationHandler: () => {
        if (getMode === 'network') {
          throw new TypeError('connect ECONNREFUSED');
        }
        if (getMode === '500') {
          return jsonResponse({ message: 'internal error' }, 500);
        }
        return jsonResponse({
          conversation: { id: 'conv-run-1', state: { runState: 'RUN_STATE_RUNNING' } },
        });
      },
    });
    const { client, close, projectId, vaultPath, dir } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    let offline: Awaited<ReturnType<typeof connectVaultClient>> | undefined;
    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();

      for (const mode of ['500', 'network'] as const) {
        getMode = mode;
        const result = await client.callTool({
          name: 'get_run_state',
          arguments: { projectId },
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          reconciled: false,
          activeRun: expect.objectContaining({ status: 'running', pausedItems: [] }),
        });
      }

      // A client with no Language Server env must not mutate the persisted run either.
      offline = await connectVaultClient(dir, vaultPath, {}, fetchMock);
      const offlineResult = await offline.client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(offlineResult.isError).toBeFalsy();
      expect(offlineResult.structuredContent).toMatchObject({
        reconciled: false,
        activeRun: expect.objectContaining({ status: 'running', pausedItems: [] }),
      });
    } finally {
      if (offline) await offline.close();
      await close();
    }
  });

  it('open_vibeboard reconciles a crashed run before returning the board', async () => {
    let runState = 'RUN_STATE_RUNNING';
    const { fetchMock } = makeConversationFetchMock({
      getConversationHandler: () =>
        jsonResponse({
          conversation: { id: 'conv-run-1', state: { runState } },
        }),
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();

      runState = 'RUN_STATE_IDLE';
      const opened = await client.callTool({
        name: 'open_vibeboard',
        arguments: { projectId },
      });
      expect(opened.isError).toBeFalsy();
      expect(opened.structuredContent).toMatchObject({
        board: expect.objectContaining({
          activeRun: expect.objectContaining({
            status: 'paused',
            pausedItems: [expect.objectContaining({ ticketKey: 'RN-1', kind: 'chat_ended' })],
          }),
        }),
      });
    } finally {
      await close();
    }
  });

  it('falls back to the pro model in app_start_run and rollover_run_chat', async () => {
    const { fetchMock, state } = makeConversationFetchMock({
      createHandler: (body, callNumber) => {
        if (body.model === FALLBACK_ORCHESTRATOR_MODEL) {
          state.conversationId = `conv-pro-${callNumber}`;
          return jsonResponse({
            conversation: {
              id: state.conversationId,
              annotations: { title: body.title },
            },
          });
        }
        return jsonResponse({ code: 'invalid_argument', message: 'unknown model' }, 400);
      },
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });

      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();
      expect(started.structuredContent).toMatchObject({
        ok: true,
        resolvedModel: 'pro',
        modelFallbackUsed: true,
        conversation: { id: 'conv-pro-2' },
        activeRun: expect.objectContaining({ status: 'running', conversationId: 'conv-pro-2' }),
      });
      expect(state.createCalls).toBe(2);
      expect(state.createBodies.map((body) => body.model)).toEqual([
        DEFAULT_ORCHESTRATOR_MODEL,
        FALLBACK_ORCHESTRATOR_MODEL,
      ]);

      const rolled = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(rolled.isError).toBeFalsy();
      expect(rolled.structuredContent).toMatchObject({
        ok: true,
        resolvedModel: 'pro',
        modelFallbackUsed: true,
        activeRun: expect.objectContaining({ rolloverCount: 1, conversationId: 'conv-pro-4' }),
      });
      expect(state.createCalls).toBe(4);
      expect(state.createBodies.map((body) => body.model)).toEqual([
        DEFAULT_ORCHESTRATOR_MODEL,
        FALLBACK_ORCHESTRATOR_MODEL,
        DEFAULT_ORCHESTRATOR_MODEL,
        FALLBACK_ORCHESTRATOR_MODEL,
      ]);
    } finally {
      await close();
    }
  });

  it('rolls back the persisted run when app_start_run cannot spawn a chat', async () => {
    const { fetchMock, state } = makeConversationFetchMock({
      createHandler: () => jsonResponse({ message: 'backend error' }, 500),
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });

      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBe(true);
      expect(started.structuredContent).toMatchObject({ ok: false, code: 'HTTP_ERROR', status: 500 });
      expect(state.createCalls).toBe(1);

      const runState = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runState.structuredContent).toMatchObject({ activeRun: null });
    } finally {
      await close();
    }
  });

  it('preserves rolloverCount and conversationId when rollover_run_chat cannot spawn a chat', async () => {
    let failCreate = false;
    const { fetchMock, state } = makeConversationFetchMock({
      createHandler: (body, callNumber) => {
        if (failCreate) {
          return jsonResponse({ message: 'backend error' }, 500);
        }
        state.conversationId = `conv-run-${callNumber}`;
        return jsonResponse({
          conversation: { id: state.conversationId, annotations: { title: body.title } },
        });
      },
    });
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();
      expect(state.createCalls).toBe(1);

      failCreate = true;
      const rolled = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(rolled.isError).toBe(true);
      expect(rolled.structuredContent).toMatchObject({ ok: false, code: 'HTTP_ERROR', status: 500 });
      expect(state.createCalls).toBe(2);

      const runState = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runState.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({
          status: 'running',
          rolloverCount: 0,
          conversationId: 'conv-run-1',
        }),
      });
    } finally {
      await close();
    }
  });

  it('guards app_start_run and rollover_run_chat when the Language Server env is missing', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId, vaultPath, dir } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    let noLs: Awaited<ReturnType<typeof connectVaultClient>> | undefined;
    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();
      expect(state.createCalls).toBe(1);

      noLs = await connectVaultClient(dir, vaultPath, {}, fetchMock);

      // app_start_run without LS env reports LS_UNAVAILABLE and persists nothing.
      const blockedStart = await noLs.client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(blockedStart.isError).toBe(true);
      expect(blockedStart.structuredContent).toMatchObject({
        ok: false,
        code: 'LS_UNAVAILABLE',
        missing: ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
      });
      expect(state.createCalls).toBe(1);

      // rollover_run_chat from the LS-less client must not spawn or bump rolloverCount.
      const blockedRollover = await noLs.client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(blockedRollover.isError).toBe(true);
      expect(blockedRollover.structuredContent).toMatchObject({ ok: false, code: 'LS_UNAVAILABLE' });
      expect(state.createCalls).toBe(1);

      const runState = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runState.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({ status: 'running', rolloverCount: 0 }),
      });
    } finally {
      if (noLs) await noLs.close();
      await close();
    }
  });

  it('guards rollover_run_chat on runId mismatch and non-running status, and stops paused runs immediately', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    try {
      await client.callTool({ name: 'app_link_project_workspace', arguments: { projectId } });
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();
      expect(state.createCalls).toBe(1);

      // A mismatched runId is rejected before CreateConversation is called.
      const wrongRun = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId, runId: 'run_wrong' },
      });
      expect(wrongRun.isError).toBe(true);
      expect(wrongRun.structuredContent).toMatchObject({ ok: false, code: 'CONFLICT' });
      expect(state.createCalls).toBe(1);

      // Pause the run: rollover is refused with RUN_NOT_RUNNING.
      const paused = await client.callTool({
        name: 'update_run_state',
        arguments: { projectId, status: 'paused' },
      });
      expect(paused.isError).toBeFalsy();
      expect(paused.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'paused' }),
      });

      const notRunning = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(notRunning.isError).toBe(true);
      expect(notRunning.structuredContent).toMatchObject({
        ok: false,
        code: 'RUN_NOT_RUNNING',
        status: 'paused',
      });
      expect(state.createCalls).toBe(1);

      // app_stop_run on a paused run transitions straight to stopped with stopRequestedAt.
      const stopped = await client.callTool({
        name: 'app_stop_run',
        arguments: { projectId },
      });
      expect(stopped.isError).toBeFalsy();
      expect(stopped.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'stopped' }),
      });
      expect(
        typeof (stopped.structuredContent as { activeRun: { stopRequestedAt?: string } }).activeRun
          .stopRequestedAt,
      ).toBe('string');
    } finally {
      await close();
    }
  });

  it('guards rollover_run_chat and app_resume_run on project and workspace mismatches', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId, vaultPath, dir } = await setupRunnerProject(
      {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
        ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
      },
      fetchMock,
    );

    let otherProject: Awaited<ReturnType<typeof connectVaultClient>> | undefined;
    let otherRepo: Awaited<ReturnType<typeof connectVaultClient>> | undefined;
    try {
      // Linking without an explicit id and without ANTIGRAVITY_PROJECT_ID is rejected.
      const noProjectEnv = await connectVaultClient(dir, vaultPath, {}, fetchMock);
      try {
        const unlinkable = await noProjectEnv.client.callTool({
          name: 'app_link_project_workspace',
          arguments: { projectId },
        });
        expect(unlinkable.isError).toBe(true);
        expect(unlinkable.structuredContent).toMatchObject({
          ok: false,
          code: 'LS_UNAVAILABLE',
          missing: ['ANTIGRAVITY_PROJECT_ID'],
        });
      } finally {
        await noProjectEnv.close();
      }

      const linked = await client.callTool({
        name: 'app_link_project_workspace',
        arguments: { projectId, repoPath: 'D:\\Repo\\Alpha' },
      });
      expect(linked.isError).toBeFalsy();
      expect(linked.structuredContent).toMatchObject({
        ok: true,
        linked: true,
        project: expect.objectContaining({
          id: projectId,
          antigravityProjectId: 'ag-proj-1',
          repoPath: 'D:\\Repo\\Alpha',
        }),
      });

      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1' },
      });
      expect(started.isError).toBeFalsy();
      expect(state.createCalls).toBe(1);

      // Client 2: different ANTIGRAVITY_PROJECT_ID -> project_id_mismatch.
      otherProject = await connectVaultClient(
        dir,
        vaultPath,
        {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
          ANTIGRAVITY_PROJECT_ID: 'ag-proj-other',
        },
        fetchMock,
      );

      const projectMismatch = await otherProject.client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(projectMismatch.isError).toBe(true);
      expect(projectMismatch.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'project_id_mismatch',
        requiresConfirmation: true,
      });
      expect(state.createCalls).toBe(1);

      const confirmedRollover = await otherProject.client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId, confirmWorkspaceMismatch: true },
      });
      expect(confirmedRollover.isError).toBeFalsy();
      expect(confirmedRollover.structuredContent).toMatchObject({
        ok: true,
        conversation: { id: 'conv-run-2' },
        activeRun: expect.objectContaining({ status: 'running', rolloverCount: 1 }),
      });
      expect(state.createCalls).toBe(2);

      // Client 3: same project id but a different VIBEBOARD_WORKSPACE_PATH -> repo_path_mismatch.
      otherRepo = await connectVaultClient(
        dir,
        vaultPath,
        {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
          ANTIGRAVITY_PROJECT_ID: 'ag-proj-1',
          VIBEBOARD_WORKSPACE_PATH: 'D:\\Repo\\Beta',
        },
        fetchMock,
      );

      const repoMismatch = await otherRepo.client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(repoMismatch.isError).toBe(true);
      expect(repoMismatch.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'repo_path_mismatch',
        expectedRepoPath: 'D:\\Repo\\Alpha',
        currentRepoPath: 'D:\\Repo\\Beta',
      });
      expect(state.createCalls).toBe(2);

      // Pause the run, then app_resume_run from the foreign project is blocked.
      const paused = await client.callTool({
        name: 'update_run_state',
        arguments: { projectId, status: 'paused' },
      });
      expect(paused.isError).toBeFalsy();

      const resumeBlocked = await otherProject.client.callTool({
        name: 'app_resume_run',
        arguments: { projectId },
      });
      expect(resumeBlocked.isError).toBe(true);
      expect(resumeBlocked.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'project_id_mismatch',
        requiresConfirmation: true,
      });
      expect(state.createCalls).toBe(2);

      const resumeConfirmed = await otherProject.client.callTool({
        name: 'app_resume_run',
        arguments: { projectId, confirmWorkspaceMismatch: true },
      });
      expect(resumeConfirmed.isError).toBeFalsy();
      expect(resumeConfirmed.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({ status: 'running' }),
      });
      expect(state.createCalls).toBe(3);
    } finally {
      if (otherProject) await otherProject.close();
      if (otherRepo) await otherRepo.close();
      await close();
    }
  });

  it('app_start_run with spawnMode host_message works without LS env on an unlinked project and attaches the host conversation', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    // No ANTIGRAVITY_* env at all: the stdio MCP server never sees the LS vars.
    const { client, close, projectId } = await setupRunnerProject({}, fetchMock);

    try {
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1', spawnMode: 'host_message' },
      });
      expect(started.isError).toBeFalsy();
      expect(started.structuredContent).toMatchObject({
        ok: true,
        needsHostSpawn: true,
        spawnMode: 'host_message',
        activeRun: expect.objectContaining({
          status: 'running',
          ticketKey: 'RN-1',
          rolloverCount: 0,
        }),
        title: expect.any(String),
        prompt: expect.stringContaining('RN-1'),
      });
      // The MCP server itself never called CreateConversation.
      expect(state.createCalls).toBe(0);

      // The persisted run survives and the host-returned conversationId can be attached.
      const attached = await client.callTool({
        name: 'update_run_state',
        arguments: { projectId, conversationId: 'conv-host-1' },
      });
      expect(attached.isError).toBeFalsy();
      expect(attached.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({
          status: 'running',
          conversationId: 'conv-host-1',
        }),
      });

      const runState = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runState.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({
          status: 'running',
          conversationId: 'conv-host-1',
        }),
      });
    } finally {
      await close();
    }
  });

  it('app_link_project_workspace accepts repoPath-only binding and app_start_run blocks a mismatched open workspace', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    // No ANTIGRAVITY_* env: the plugin must be able to bind on repoPath alone.
    const { client, close, projectId, dir, vaultPath } = await setupRunnerProject({}, fetchMock);

    let mismatched: Awaited<ReturnType<typeof connectVaultClient>> | undefined;
    let matched: Awaited<ReturnType<typeof connectVaultClient>> | undefined;
    try {
      // 1. repoPath-only link succeeds without ANTIGRAVITY_PROJECT_ID.
      const linked = await client.callTool({
        name: 'app_link_project_workspace',
        arguments: { projectId, repoPath: 'D:\\GitHub\\example-app' },
      });
      expect(linked.isError).toBeFalsy();
      expect(linked.structuredContent).toMatchObject({
        ok: true,
        linked: true,
        project: expect.objectContaining({
          id: projectId,
          repoPath: 'D:\\GitHub\\example-app',
        }),
      });

      // 2. A different open workspace is rejected with repo_path_mismatch.
      mismatched = await connectVaultClient(
        dir,
        vaultPath,
        { VIBEBOARD_WORKSPACE_PATH: 'D:\\GitHub\\other-app' },
        fetchMock,
      );
      const blocked = await mismatched.client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1', spawnMode: 'host_message' },
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.structuredContent).toMatchObject({
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        reason: 'repo_path_mismatch',
        expectedRepoPath: 'D:\\GitHub\\example-app',
        currentRepoPath: 'D:\\GitHub\\other-app',
        requiresConfirmation: true,
      });
      expect(state.createCalls).toBe(0);

      // 3. The matching open workspace starts the run.
      matched = await connectVaultClient(
        dir,
        vaultPath,
        { VIBEBOARD_WORKSPACE_PATH: 'D:\\GitHub\\example-app' },
        fetchMock,
      );
      const started = await matched.client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1', spawnMode: 'host_message' },
      });
      expect(started.isError).toBeFalsy();
      expect(started.structuredContent).toMatchObject({
        ok: true,
        needsHostSpawn: true,
        spawnMode: 'host_message',
        activeRun: expect.objectContaining({ status: 'running', ticketKey: 'RN-1' }),
      });

      // 4. confirmWorkspaceMismatch bypasses the guard.
      const stopped = await matched.client.callTool({
        name: 'update_run_state',
        arguments: { projectId, status: 'stopped' },
      });
      expect(stopped.isError).toBeFalsy();
      const dismissed = await matched.client.callTool({
        name: 'app_dismiss_run',
        arguments: { projectId },
      });
      expect(dismissed.isError).toBeFalsy();

      const confirmed = await mismatched.client.callTool({
        name: 'app_start_run',
        arguments: {
          projectId,
          scope: 'ticket',
          ticketKey: 'RN-1',
          spawnMode: 'host_message',
          confirmWorkspaceMismatch: true,
        },
      });
      expect(confirmed.isError).toBeFalsy();
      expect(confirmed.structuredContent).toMatchObject({
        ok: true,
        needsHostSpawn: true,
        activeRun: expect.objectContaining({ status: 'running' }),
      });
    } finally {
      if (mismatched) await mismatched.close();
      if (matched) await matched.close();
      await close();
    }
  });

  it('app_resume_run with spawnMode host_message clears transient parks and transitions to running without LS env', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId } = await setupRunnerProject({}, fetchMock);

    try {
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: { projectId, scope: 'ticket', ticketKey: 'RN-1', spawnMode: 'host_message' },
      });
      expect(started.isError).toBeFalsy();

      // Park the run with a transient chat_ended item, then pause it.
      const parked = await client.callTool({
        name: 'update_run_state',
        arguments: {
          projectId,
          status: 'paused',
          parkItem: { ticketKey: 'RN-1', kind: 'chat_ended', reason: 'chat ended' },
        },
      });
      expect(parked.isError).toBeFalsy();
      expect(parked.structuredContent).toMatchObject({
        ok: true,
        activeRun: expect.objectContaining({
          status: 'paused',
          pausedItems: [expect.objectContaining({ ticketKey: 'RN-1', kind: 'chat_ended' })],
        }),
      });

      const resumed = await client.callTool({
        name: 'app_resume_run',
        arguments: { projectId, spawnMode: 'host_message' },
      });
      expect(resumed.isError).toBeFalsy();
      expect(resumed.structuredContent).toMatchObject({
        ok: true,
        needsHostSpawn: true,
        spawnMode: 'host_message',
        previousStatus: 'paused',
        activeRun: expect.objectContaining({
          status: 'running',
          currentTicketKey: 'RN-1',
          pausedItems: [],
        }),
        title: expect.any(String),
        prompt: expect.stringContaining('RN-1'),
      });
      expect(state.createCalls).toBe(0);

      // The run is already running before the host spawns the chat (no race on get_run_state).
      const runState = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(runState.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({ status: 'running', pausedItems: [] }),
      });
    } finally {
      await close();
    }
  });

  it('rollover_run_chat prepareOnly enforces guards, never increments rolloverCount, and LS_UNAVAILABLE advertises canPrepareForShellSpawn', async () => {
    const { fetchMock, state } = makeConversationFetchMock();
    const { client, close, projectId } = await setupRunnerProject({}, fetchMock);

    try {
      const started = await client.callTool({
        name: 'app_start_run',
        arguments: {
          projectId,
          scope: 'ticket',
          ticketKey: 'RN-1',
          maxRollovers: 1,
          spawnMode: 'host_message',
        },
      });
      expect(started.isError).toBeFalsy();

      // Without prepareOnly the LS-less server reports LS_UNAVAILABLE and hints the fallback.
      const lsUnavailable = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId },
      });
      expect(lsUnavailable.isError).toBe(true);
      expect(lsUnavailable.structuredContent).toMatchObject({
        ok: false,
        code: 'LS_UNAVAILABLE',
        missing: ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
        canPrepareForShellSpawn: true,
      });
      expect(state.createCalls).toBe(0);

      // prepareOnly returns the hydrated prompt without bumping rolloverCount.
      const prepared = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId, prepareOnly: true },
      });
      expect(prepared.isError).toBeFalsy();
      expect(prepared.structuredContent).toMatchObject({
        ok: true,
        needsShellSpawn: true,
        nextRolloverCount: 1,
        title: expect.any(String),
        prompt: expect.stringContaining('RN-1'),
        tags: expect.arrayContaining(['vibeboard-runner']),
      });
      expect(state.createCalls).toBe(0);

      const afterPrepare = await client.callTool({
        name: 'get_run_state',
        arguments: { projectId },
      });
      expect(afterPrepare.structuredContent).toMatchObject({
        activeRun: expect.objectContaining({ status: 'running', rolloverCount: 0 }),
      });

      // STOP_REQUESTED still wins over prepareOnly.
      const stopRequested = await client.callTool({
        name: 'update_run_state',
        arguments: { projectId, stopRequested: true },
      });
      expect(stopRequested.isError).toBeFalsy();

      const blockedByStop = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId, prepareOnly: true },
      });
      expect(blockedByStop.isError).toBe(true);
      expect(blockedByStop.structuredContent).toMatchObject({
        ok: false,
        code: 'STOP_REQUESTED',
      });

      // Clear the stop request and hit the rollover cap: ROLLOVER_LIMIT_REACHED + pause.
      const cleared = await client.callTool({
        name: 'update_run_state',
        arguments: { projectId, stopRequested: false, rolloverCount: 1 },
      });
      expect(cleared.isError).toBeFalsy();

      const limited = await client.callTool({
        name: 'rollover_run_chat',
        arguments: { projectId, prepareOnly: true },
      });
      expect(limited.isError).toBe(true);
      expect(limited.structuredContent).toMatchObject({
        ok: false,
        code: 'ROLLOVER_LIMIT_REACHED',
        rolloverCount: 1,
        maxRollovers: 1,
        activeRun: expect.objectContaining({
          status: 'paused',
          pausedItems: [expect.objectContaining({ ticketKey: 'RN-1', kind: 'rollover_limit' })],
        }),
      });
      expect(state.createCalls).toBe(0);
    } finally {
      await close();
    }
  });
});
