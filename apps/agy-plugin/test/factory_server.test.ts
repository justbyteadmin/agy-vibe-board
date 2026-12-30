import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createVibeBoardMcpServer } from '../src/server.js';
import { VibeBoardClient } from '../src/vibeboard_client.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, windowsHide: true });
}

describe('Software Factory MCP server end-to-end', () => {
  let root: string;
  let vaultPath: string;
  let stateDir: string;
  let repoPath: string;
  let client: Client;
  let close: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-factory-srv-'));
    vaultPath = path.join(root, 'vault');
    stateDir = path.join(root, 'state');
    repoPath = path.join(root, 'repo');
    await fs.mkdir(vaultPath, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });

    await git(repoPath, ['init', '-b', 'main']);
    await git(repoPath, ['config', 'user.email', 'factory@vibeboard.local']);
    await git(repoPath, ['config', 'user.name', 'VibeBoard Factory']);
    await fs.writeFile(path.join(repoPath, 'README.md'), 'init\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '--no-verify', '-m', 'init']);

    const vbClient = new VibeBoardClient({ vaultPath, stateDir });
    const server = createVibeBoardMcpServer({
      client: vbClient,
      env: { ...process.env, VIBEBOARD_VAULT_PATH: vaultPath },
    });
    client = new Client({ name: 'factory-test', version: '0.1.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    close = async () => {
      await Promise.all([client.close(), server.close()]);
    };
  });

  afterEach(async () => {
    if (close) await close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('enforces strict factory flow from handoff -> branch -> verify -> holdout -> merge -> changelog', async () => {
    // 1. Create project linked to temp git repo.
    const created = await client.callTool({
      name: 'app_create_project',
      arguments: { name: 'Factory E2E', keyPrefix: 'FE', repoPath },
    });
    expect(created.isError).toBeFalsy();
    const projectId = (created.structuredContent as { project: { id: string } }).project.id;

    // 2. Switch to strict policy + branch isolation.
    const settingsRes = await client.callTool({
      name: 'app_update_factory_settings',
      arguments: {
        projectId,
        factoryPolicy: 'strict',
        gitIsolationMode: 'branch',
        baseBranch: 'main',
      },
    });
    expect(settingsRes.isError).toBeFalsy();
    expect(settingsRes.structuredContent).toMatchObject({
      ok: true,
      project: { factoryPolicy: 'strict', gitIsolationMode: 'branch', baseBranch: 'main' },
    });

    // 3. Import handoff with Scenarios, Twins, Holdout, Holdout Verify.
    const imported = await client.callTool({
      name: 'import_handoff',
      arguments: {
        projectId,
        markdown: [
          'Ticket 1: Add billing webhook',
          'Type: Feature',
          'Priority: High',
          'Scenarios:',
          '- Valid webhook returns 200',
          'Twins:',
          '- Local webhook signer stub',
          'Holdout:',
          '- SECRET_REPLAY_CHECK rejects duplicate event ID',
          'Holdout Verify: node -e "process.exit(0)"',
          'Tasks:',
          '- [ ] Implement handler',
          'Verify: node -e "process.exit(0)"',
        ].join('\n'),
      },
    });
    expect(imported.isError).toBeFalsy();
    const ticketKey = (
      imported.structuredContent as { tickets: Array<{ ticketKey: string }> }
    ).tickets[0]!.ticketKey;
    const taskKey = `${ticketKey}.T1`;

    // 4. Executor get_ticket_spec withholds holdout text; verifier includeHoldouts reveals it.
    const execSpec = await client.callTool({
      name: 'get_ticket_spec',
      arguments: { ticketKey },
    });
    expect(execSpec.isError).toBeFalsy();
    const execText = (execSpec.content as Array<{ text: string }>)[0]!.text;
    expect(execText).not.toContain('SECRET_REPLAY_CHECK');
    expect(execText).toContain('Holdout Gate: 1 hidden scenario(s)');

    const verifierSpec = await client.callTool({
      name: 'get_ticket_spec',
      arguments: { ticketKey, includeHoldouts: true },
    });
    const verifierText = (verifierSpec.content as Array<{ text: string }>)[0]!.text;
    expect(verifierText).toContain('SECRET_REPLAY_CHECK');

    // 5. Prepare isolated branch.
    const branchRes = await client.callTool({
      name: 'prepare_ticket_branch',
      arguments: { projectId, ticketKey },
    });
    expect(branchRes.isError).toBeFalsy();
    expect(branchRes.structuredContent).toMatchObject({
      ok: true,
      mode: 'branch',
      branch: `vb/${ticketKey.toLowerCase()}`,
    });

    // 6. Strict update_task fails without receipt; app_update_task bypasses for humans.
    const validDelta = [
      'Changed: webhook.ts',
      'Contracts: None',
      'Verified: node exit 0 PASS',
      'Next/Caveats: None',
    ].join('\n');
    const blockedTask = await client.callTool({
      name: 'update_task',
      arguments: { taskKey, isDone: true, handoffDelta: validDelta },
    });
    expect(blockedTask.isError).toBe(true);
    expect((blockedTask.content as Array<{ text: string }>)[0]!.text).toContain(
      'VERIFY_RECEIPT_REQUIRED',
    );

    const uiBypass = await client.callTool({
      name: 'app_update_task',
      arguments: { taskKey, isDone: true },
    });
    expect(uiBypass.isError).toBeFalsy();
    await client.callTool({ name: 'app_update_task', arguments: { taskKey, isDone: false } });

    // 7. Run verify receipt & complete task.
    const verifyRes = await client.callTool({
      name: 'run_verify',
      arguments: { ticketKey, taskKey, scope: 'task' },
    });
    expect(verifyRes.isError).toBeFalsy();
    expect(verifyRes.structuredContent).toMatchObject({ ok: true, passed: true, exitCode: 0 });
    const receiptId = (verifyRes.structuredContent as { receiptId: string }).receiptId;

    const doneTask = await client.callTool({
      name: 'update_task',
      arguments: { taskKey, isDone: true, handoffDelta: validDelta, verifyReceiptId: receiptId },
    });
    expect(doneTask.isError).toBeFalsy();

    // 8. Transition to done blocked by holdout gate; merge blocked in strict until done.
    const blockedDone = await client.callTool({
      name: 'update_task',
      arguments: { ticketKey, status: 'done' },
    });
    expect(blockedDone.isError).toBe(true);
    expect((blockedDone.content as Array<{ text: string }>)[0]!.text).toContain(
      'HOLDOUT_GATE_REQUIRED',
    );

    const blockedMerge = await client.callTool({
      name: 'merge_ticket_branch',
      arguments: { projectId, ticketKey },
    });
    expect(blockedMerge.isError).toBe(true);
    expect((blockedMerge.structuredContent as { code: string }).code).toBe('MERGE_GATE_BLOCKED');

    // 9. Run holdout verify, record passing result, finish ticket, merge branch.
    const holdoutVerify = await client.callTool({
      name: 'run_verify',
      arguments: { ticketKey, scope: 'holdout' },
    });
    expect(holdoutVerify.isError).toBeFalsy();
    expect(holdoutVerify.structuredContent).toMatchObject({
      passed: true,
      holdoutScenarios: ['SECRET_REPLAY_CHECK rejects duplicate event ID'],
    });

    const recorded = await client.callTool({
      name: 'record_holdout_result',
      arguments: {
        ticketKey,
        status: 'passed',
        summary: 'Duplicate event ID rejected cleanly',
        satisfactionScore: 98,
      },
    });
    expect(recorded.isError).toBeFalsy();

    const doneTicket = await client.callTool({
      name: 'update_task',
      arguments: { ticketKey, status: 'done' },
    });
    expect(doneTicket.isError).toBeFalsy();

    const merged = await client.callTool({
      name: 'merge_ticket_branch',
      arguments: { projectId, ticketKey },
    });
    expect(merged.isError).toBeFalsy();
    expect(merged.structuredContent).toMatchObject({ ok: true, baseBranch: 'main' });

    // 10. Scorecard & auto-compiled Sprint Changelog on complete_sprint.
    const scorecardRes = await client.callTool({
      name: 'get_sprint_scorecard',
      arguments: { projectId, includeChangelogPreview: true },
    });
    expect(scorecardRes.isError).toBeFalsy();
    expect(scorecardRes.structuredContent).toMatchObject({
      scorecard: { completedTickets: 1, firstPassVerifyPct: 100, holdoutPassPct: 100 },
    });

    const completed = await client.callTool({
      name: 'complete_sprint',
      arguments: { projectId },
    });
    expect(completed.isError).toBeFalsy();
    const completedPayload = completed.structuredContent as { changelog: string };
    expect(completedPayload.changelog).toContain(`### ${ticketKey}: Add billing webhook`);
    expect(completedPayload.changelog).toContain('Holdout: PASSED (98%)');
  });
});
