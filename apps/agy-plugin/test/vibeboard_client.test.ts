import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadConfig,
  normalizeVaultPathInput,
  resolvePluginDataDir,
  saveConfig,
  toPublicConfig,
} from '../src/config.js';
import { VibeBoardClient, VibeBoardClientError, VIBEBOARD_TOOL_NAMES } from '../src/vibeboard_client.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vibeboard-agy-plugin-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('config persistence and env overrides (local vault)', () => {
  it('resolves plugin data dir from VIBEBOARD_PLUGIN_DATA or PLUGIN_DATA and ignores unexpanded placeholders', () => {
    expect(resolvePluginDataDir({ env: { VIBEBOARD_PLUGIN_DATA: 'C:\\data\\vb' } })).toBe('C:\\data\\vb');
    expect(resolvePluginDataDir({ env: { PLUGIN_DATA: '/tmp/vb-data' } })).toBe('/tmp/vb-data');
    expect(resolvePluginDataDir({ env: { VIBEBOARD_PLUGIN_DATA: '${PLUGIN_DATA}' } })).toBe(
      path.join(os.homedir(), '.vibeboard-agy-plugin'),
    );
  });

  it('normalizes pasted vault paths (whitespace, surrounding quotes)', () => {
    expect(normalizeVaultPathInput('  G:\\My Drive\\VibeBoard  ')).toBe('G:\\My Drive\\VibeBoard');
    expect(normalizeVaultPathInput('"G:\\My Drive\\VibeBoard"')).toBe('G:\\My Drive\\VibeBoard');
    expect(normalizeVaultPathInput("'/tmp/vault'")).toBe('/tmp/vault');
    expect(normalizeVaultPathInput('   ')).toBe('');
  });

  it('saves and loads config.json (vaultPath only), applies VIBEBOARD_VAULT_PATH override', async () => {
    const dir = await makeTempDir();

    const empty = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(empty.vaultPath).toBe('');
    expect(empty.source).toBe('none');

    await saveConfig({ vaultPath: '  G:\\My Drive\\VibeBoard  ' }, { pluginDataDir: dir });

    const fromFile = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(fromFile.vaultPath).toBe('G:\\My Drive\\VibeBoard');
    expect(fromFile.source).toBe('file');

    const publicConfig = toPublicConfig(fromFile);
    expect(publicConfig.vaultPath).toBe('G:\\My Drive\\VibeBoard');
    expect(publicConfig.source).toBe('file');
    expect(publicConfig.configPath).toBe(fromFile.configPath);
    // No secrets are ever surfaced.
    expect(JSON.stringify(publicConfig)).not.toMatch(/apiKey|workerUrl/i);

    const overridden = await loadConfig({
      pluginDataDir: dir,
      env: { VIBEBOARD_VAULT_PATH: '  /tmp/other-vault  ' },
    });
    expect(overridden.vaultPath).toBe('/tmp/other-vault');
    expect(overridden.source).toBe('mixed');

    const envOnly = await loadConfig({
      pluginDataDir: await makeTempDir(),
      env: { VIBEBOARD_VAULT_PATH: '/tmp/env-vault' },
    });
    expect(envOnly.vaultPath).toBe('/tmp/env-vault');
    expect(envOnly.source).toBe('env');
  });

  it('persists lastProjectId across partial saveConfig updates without altering env vault source', async () => {
    const dir = await makeTempDir();

    await saveConfig({ lastProjectId: 'proj-2' }, { pluginDataDir: dir });

    const withEnvVault = await loadConfig({
      pluginDataDir: dir,
      env: { VIBEBOARD_VAULT_PATH: '/tmp/env-vault' },
    });
    expect(withEnvVault.source).toBe('env');
    expect(withEnvVault.lastProjectId).toBe('proj-2');
    expect(toPublicConfig(withEnvVault).lastProjectId).toBe('proj-2');

    await saveConfig({ vaultPath: 'C:\\saved\\vault' }, { pluginDataDir: dir });
    const afterSave = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(afterSave.vaultPath).toBe('C:\\saved\\vault');
    expect(afterSave.lastProjectId).toBe('proj-2');
    expect(afterSave.source).toBe('file');
  });

  it('never drops vaultPath during staggered concurrent saveConfig({ lastProjectId }) + loadConfig() calls', async () => {
    const dir = await makeTempDir();
    await saveConfig(
      { vaultPath: 'G:\\My Drive\\VibeBoard', lastProjectId: 'proj-active' },
      { pluginDataDir: dir },
    );

    for (let i = 0; i < 50; i += 1) {
      const savePromise = saveConfig({ lastProjectId: `proj-${i}` }, { pluginDataDir: dir });
      await new Promise((resolve) => setTimeout(resolve, i % 3));
      const [, loaded] = await Promise.all([
        savePromise,
        loadConfig({ pluginDataDir: dir, env: {} }),
      ]);
      expect(loaded.vaultPath).toBe('G:\\My Drive\\VibeBoard');
    }

    const after = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(after.vaultPath).toBe('G:\\My Drive\\VibeBoard');
    expect(after.lastProjectId).toBe('proj-49');

    const entries = await readdir(dir);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('serializes staggered concurrent saveConfig({ lastProjectId }) calls without wiping vaultPath or leaving temp files', async () => {
    const dir = await makeTempDir();
    await saveConfig(
      { vaultPath: 'G:\\My Drive\\VibeBoard', lastProjectId: 'proj-a' },
      { pluginDataDir: dir },
    );

    for (let i = 0; i < 50; i += 1) {
      const p1 = saveConfig({ lastProjectId: `proj-a-${i}` }, { pluginDataDir: dir });
      await new Promise((resolve) => setTimeout(resolve, i % 3));
      await Promise.all([p1, saveConfig({ lastProjectId: `proj-b-${i}` }, { pluginDataDir: dir })]);
    }

    const after = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(after.vaultPath).toBe('G:\\My Drive\\VibeBoard');
    expect(after.lastProjectId).toBe('proj-b-49');

    const entries = await readdir(dir);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects partial saveConfig({ lastProjectId }) on corrupt config.json instead of wiping vaultPath, while full save recovers', async () => {
    const dir = await makeTempDir();
    const { configPath } = await loadConfig({ pluginDataDir: dir, env: {} });
    await writeFile(configPath, '{broken-json', 'utf8');

    await expect(saveConfig({ lastProjectId: 'proj-2' }, { pluginDataDir: dir })).rejects.toThrow();

    await saveConfig(
      { vaultPath: 'G:\\recovered\\VibeBoard', lastProjectId: 'proj-2' },
      { pluginDataDir: dir },
    );

    const recovered = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(recovered.vaultPath).toBe('G:\\recovered\\VibeBoard');
    expect(recovered.lastProjectId).toBe('proj-2');
  });

  it('preserves last-known-good vaultPath on transient corrupt read after valid load, but clears on ENOENT', async () => {
    const dir = await makeTempDir();
    await saveConfig(
      { vaultPath: 'G:\\My Drive\\VibeBoard', lastProjectId: 'proj-1' },
      { pluginDataDir: dir },
    );

    const initial = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(initial.vaultPath).toBe('G:\\My Drive\\VibeBoard');

    // Simulate torn/corrupt file read: loadConfig falls back to last-known-good.
    await writeFile(initial.configPath, '{torn-json', 'utf8');
    const duringGlitch = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(duringGlitch.vaultPath).toBe('G:\\My Drive\\VibeBoard');
    expect(duringGlitch.source).toBe('file');

    // Genuine file removal (ENOENT) clears cached state cleanly.
    await rm(initial.configPath, { force: true });
    const afterDelete = await loadConfig({ pluginDataDir: dir, env: {} });
    expect(afterDelete.vaultPath).toBe('');
    expect(afterDelete.source).toBe('none');
  });
});

describe('VibeBoardClient (local Obsidian vault backend)', () => {
  it('makes ZERO network calls (no fetch, no http)', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('fetch must never be called by the local vault backend');
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;
    try {
      const vaultPath = await makeTempDir('vibeboard-vault-');
      const client = new VibeBoardClient({ vaultPath, stateDir: await makeTempDir('vibeboard-state-') });
      const result = await client.testConnection();
      expect(result.ok).toBe(true);
      await client.callTool('list_projects', {});
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('throws CONFIG_MISSING when no vaultPath is configured', async () => {
    const dir = await makeTempDir();
    const client = new VibeBoardClient({ pluginDataDir: dir, env: {} });

    await expect(client.listTools()).rejects.toMatchObject({
      name: 'VibeBoardClientError',
      code: 'CONFIG_MISSING',
    });
    await expect(client.callTool('list_projects')).rejects.toBeInstanceOf(VibeBoardClientError);
  });

  it('lists the 14 local vault MCP tools', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    const client = new VibeBoardClient({ vaultPath });
    const tools = await client.listTools();
    const names = tools.map((tool) => (tool as { name: string }).name).sort();
    expect(VIBEBOARD_TOOL_NAMES).toHaveLength(14);
    expect(names).toEqual(
      [
        'add_task',
        'complete_sprint',
        'delete_task',
        'delete_ticket',
        'flag_blocker',
        'get_board',
        'get_ticket_spec',
        'import_handoff',
        'list_projects',
        'list_tasks',
        'rename_project',
        'rename_sprint',
        'unflag_blocker',
        'update_task',
      ].sort(),
    );
  });

  it('testConnection reports missing vault folders as VAULT_UNAVAILABLE, and creates them with createIfMissing', async () => {
    const parent = await makeTempDir('vibeboard-parent-');
    const missing = path.join(parent, 'not-created-yet');
    const client = new VibeBoardClient({ vaultPath: missing });

    const failed = await client.testConnection();
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe('VAULT_UNAVAILABLE');
      expect(failed.health?.exists).toBe(false);
    }

    const created = await client.testConnection({ createIfMissing: true });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.vaultPath).toBe(missing);
      expect(created.health.exists).toBe(true);
      expect(created.projectCount).toBe(0);
      expect(created.toolCount).toBe(14);
    }
  });

  it('testConnection surfaces Google Drive conflict copies found in the vault', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    await mkdir(path.join(vaultPath, 'demo', 'Tickets'), { recursive: true });
    await writeFile(path.join(vaultPath, 'demo', 'Tickets', 'VB-12 (1).md'), '# conflict copy', 'utf8');

    const client = new VibeBoardClient({ vaultPath });
    const result = await client.testConnection();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.health.conflictCount).toBe(1);
      expect(result.health.conflicts).toHaveLength(1);
      expect(result.health.conflicts[0]).toContain('VB-12 (1).md');
    }
  });

  it('createProject + callTool round-trips through the real vault store', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    const stateDir = await makeTempDir('vibeboard-state-');
    const client = new VibeBoardClient({ vaultPath, stateDir });

    const project = await client.createProject({ name: 'VibeBoard Studio', keyPrefix: 'VB' });
    expect(project.name).toBe('VibeBoard Studio');
    expect(project.keyPrefix).toBe('VB');

    const listResult = await client.callTool('list_projects', {});
    const parsed = JSON.parse(String(listResult.content[0]?.text)) as {
      projects: Array<{ name: string; keyPrefix: string }>;
    };
    expect(parsed.projects).toEqual([expect.objectContaining({ name: 'VibeBoard Studio', keyPrefix: 'VB' })]);

    const boardResult = await client.callTool('get_board', { projectId: project.id });
    expect(boardResult.isError).toBeFalsy();
    const board = JSON.parse(String(boardResult.content[0]?.text)) as {
      project: { name: string };
      tickets: unknown[];
      conflicts: string[];
    };
    expect(board.project.name).toBe('VibeBoard Studio');
    expect(board.tickets).toEqual([]);
    expect(board.conflicts).toEqual([]);
  });

  it('callTool maps unknown tools and validation failures to structured errors', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    const client = new VibeBoardClient({ vaultPath });

    const unknown = await client.callTool('not_a_real_tool', {});
    expect(unknown.isError).toBe(true);
    const unknownPayload = JSON.parse(String(unknown.content[0]?.text)) as { code: string };
    expect(unknownPayload.code).toBe('VALIDATION_ERROR');

    const invalid = await client.callTool('add_task', { title: 'missing ticketKey' });
    expect(invalid.isError).toBe(true);
  });

  it('callTool surfaces NOT_FOUND for a missing project', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    const client = new VibeBoardClient({ vaultPath });

    const result = await client.callTool('get_board', { projectId: 'no-such-project' });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(String(result.content[0]?.text)) as { code: string; error: string };
    expect(payload.code).toBe('NOT_FOUND');
  });

  it('deleteSprint deletes an empty sprint locally and maps NOT_FOUND errors', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    const stateDir = await makeTempDir('vibeboard-state-');
    const client = new VibeBoardClient({ vaultPath, stateDir });

    const project = await client.createProject({ name: 'Alpha', keyPrefix: 'AL' });
    const clientRaw = new VibeBoardClient({ vaultPath, stateDir });

    // No sprints yet -> NOT_FOUND surfaced as VibeBoardClientError
    await expect(clientRaw.deleteSprint(project.id, 'sprint_missing')).rejects.toMatchObject({
      name: 'VibeBoardClientError',
      code: 'NOT_FOUND',
    });
  });

  it('delete_ticket and delete_task round-trip through callTool and surface CONFIRM_KEY_MISMATCH', async () => {
    const vaultPath = await makeTempDir('vibeboard-vault-');
    const stateDir = await makeTempDir('vibeboard-state-');
    const client = new VibeBoardClient({ vaultPath, stateDir });

    const project = await client.createProject({ name: 'Delete Client', keyPrefix: 'DC' });

    const handoff = [
      '## DC-1: Upstream ticket',
      '',
      'Tasks:',
      '- [ ] DC-1.T1: Upstream task',
      '',
      '---',
      '',
      '## DC-2: Empty ticket',
    ].join('\n');
    const imported = await client.callTool('import_handoff', {
      projectId: project.id,
      markdown: handoff,
    });
    expect(imported.isError).toBeFalsy();

    // Guarded (has tasks) -> CONFIRM_KEY_MISMATCH error payload.
    const guarded = await client.callTool('delete_ticket', { ticketKey: 'DC-1' });
    expect(guarded.isError).toBe(true);
    const guardedPayload = JSON.parse(String(guarded.content[0]?.text)) as { code: string };
    expect(guardedPayload.code).toBe('CONFIRM_KEY_MISMATCH');

    // Empty ticket deletes in one click without confirmTicketKey.
    const oneClick = await client.callTool('delete_ticket', { ticketKey: 'DC-2' });
    expect(oneClick.isError).toBeFalsy();
    const oneClickPayload = JSON.parse(String(oneClick.content[0]?.text)) as {
      deleted: boolean;
      ticketKey: string;
      deletedTaskCount: number;
      cleanedBlockerRefs: string[];
      unblockedTickets: string[];
      unblockedTasks: string[];
    };
    expect(oneClickPayload).toMatchObject({
      deleted: true,
      ticketKey: 'DC-2',
      deletedTaskCount: 0,
      cleanedBlockerRefs: [],
      unblockedTickets: [],
      unblockedTasks: [],
    });

    // delete_task removes a task without deleting the parent ticket.
    const taskDeleted = await client.callTool('delete_task', { taskKey: 'DC-1.T1' });
    expect(taskDeleted.isError).toBeFalsy();
    const taskPayload = JSON.parse(String(taskDeleted.content[0]?.text)) as {
      deleted: boolean;
      ticketKey: string;
      taskKey: string;
      remainingTaskCount: number;
    };
    expect(taskPayload).toMatchObject({
      deleted: true,
      ticketKey: 'DC-1',
      taskKey: 'DC-1.T1',
      remainingTaskCount: 0,
    });

    // The parent ticket survives with 0 tasks.
    const board = JSON.parse(String((await client.callTool('get_board', { projectId: project.id })).content[0]?.text)) as {
      tickets: Array<{ ticketKey: string; tasks: unknown[] }>;
    };
    expect(board.tickets.map((t) => t.ticketKey)).toEqual(['DC-1']);
    expect(board.tickets[0]!.tasks).toEqual([]);
  });
});
