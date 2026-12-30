import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ObsidianVaultStore, VaultStoreError } from '../src/store.js';

describe('Software Factory vault persistence & mechanical gates', () => {
  let root: string;
  let vaultPath: string;
  let stateDir: string;
  let store: ObsidianVaultStore;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-factory-'));
    vaultPath = path.join(root, 'vault');
    stateDir = path.join(root, 'state');
    store = new ObsidianVaultStore({ vaultPath, stateDir });
    await store.ensureInitialized();
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('splits Holdout/Holdout Verify into Scenarios/<KEY>.md and withholds from getTicketSpec by default', async () => {
    const project = await store.createProject({ name: 'Factory App', keyPrefix: 'FA' });
    const md = [
      'Ticket 1: Implement auth refresh',
      'Type: Feature',
      'Priority: High',
      'Scenarios:',
      '- Expired access token refreshes once',
      'Twins:',
      '- Local JWKS server',
      'Holdout:',
      '- Revoked refresh token forces sign-out',
      'Holdout Verify: npm run test:e2e:auth',
      'Tasks:',
      '- [ ] Implement refresh interceptor',
      'Verify: npm test -- auth.test.ts',
    ].join('\n');

    const imported = await store.importHandoff({ projectId: project.id, markdown: md });
    const ticket = imported.results[0]!.ticket;
    expect(ticket.scenarios).toEqual(['Expired access token refreshes once']);
    expect(ticket.twins).toEqual(['Local JWKS server']);
    expect(ticket.hasHoldouts).toBe(true);

    const holdoutFile = path.join(vaultPath, project.slug, 'Scenarios', `${ticket.ticketKey}.md`);
    const rawHoldout = await fs.readFile(holdoutFile, 'utf8');
    expect(rawHoldout).toContain('Revoked refresh token forces sign-out');

    // Default executor audience: holdouts withheld.
    const execSpec = await store.getTicketSpec({ ticketKey: ticket.ticketKey });
    expect(execSpec.prompt).not.toContain('Revoked refresh token forces sign-out');
    expect(execSpec.prompt).toContain('Holdout Gate: 1 hidden scenario(s)');
    expect(execSpec.structuredContent.hasHoldouts).toBe(true);
    expect(execSpec.structuredContent.holdoutSpec).toBeUndefined();

    // Verifier audience: full holdout revealed.
    const verifierSpec = await store.getTicketSpec({
      ticketKey: ticket.ticketKey,
      includeHoldouts: true,
    });
    expect(verifierSpec.prompt).toContain('Revoked refresh token forces sign-out');
    expect(verifierSpec.prompt).toContain('Holdout Verify: npm run test:e2e:auth');
    expect(verifierSpec.structuredContent.holdoutSpec).toBeDefined();

    // Board snapshot shows hasHoldouts indicator without leaking text.
    const board = await store.getBoard({ projectId: project.id });
    if ('unchanged' in board) throw new Error('expected full board');
    const boardTicket = board.tickets.find((t) => t.ticketKey === ticket.ticketKey);
    expect(boardTicket?.hasHoldouts).toBe(true);
    expect(JSON.stringify(boardTicket)).not.toContain('Revoked refresh token forces sign-out');
  });

  it('enforces STOP_REQUESTED kill-switch for agents while allowing UI actions', async () => {
    const project = await store.createProject({ name: 'Killswitch App', keyPrefix: 'KS' });
    const imported = await store.importHandoff({
      projectId: project.id,
      targetStatus: 'ready',
      markdown: 'Ticket 1: Test task\nTasks:\n- [ ] Do work',
    });
    const ticket = imported.results[0]!.ticket;

    const run = await store.startRun({
      projectId: project.id,
      scope: 'ticket',
      ticketKey: ticket.ticketKey,
    });
    await store.updateRunState({
      projectId: project.id,
      runId: run.activeRun.runId,
      stopRequested: true,
    });

    await expect(
      store.updateTask({ ticketKey: ticket.ticketKey, claim: true, status: 'in_progress' }, 'agent'),
    ).rejects.toMatchObject({ code: 'STOP_REQUESTED' });

    const uiResult = await store.updateTask(
      { ticketKey: ticket.ticketKey, status: 'in_progress' },
      'ui',
    );
    expect(uiResult.status).toBe('in_progress');
  });

  it('warns in standard policy and blocks in strict policy on missing handoffDelta, receipt, and holdout', async () => {
    const project = await store.createProject({ name: 'Policy App', keyPrefix: 'PA' });
    const imported = await store.importHandoff({
      projectId: project.id,
      markdown: [
        'Ticket 1: Policy check',
        'Holdout:',
        '- Must pass hidden check',
        'Tasks:',
        '- [ ] Implement unit',
        'Verify: npm test',
      ].join('\n'),
    });
    const ticket = imported.results[0]!.ticket;
    const taskKey = ticket.tasks[0]!.taskKey;

    // Standard mode: non-blocking warnings.
    const stdRes = await store.updateTask({ taskKey, isDone: true, handoffDelta: 'incomplete' }, 'agent');
    expect(stdRes.isDone).toBe(true);
    expect(stdRes.warnings?.length).toBeGreaterThanOrEqual(2);

    // Switch to strict policy and reset task.
    await store.updateProjectFactorySettings({ projectId: project.id, factoryPolicy: 'strict' });
    await store.updateTask({ taskKey, isDone: false }, 'ui');

    // Missing 4-line handoffDelta -> blocked.
    await expect(
      store.updateTask({ taskKey, isDone: true, handoffDelta: 'only one line' }, 'agent'),
    ).rejects.toThrow(VaultStoreError);

    const validDelta = [
      'Changed: src/x.ts',
      'Contracts: None',
      'Verified: npm test PASS',
      'Next/Caveats: None',
    ].join('\n');

    // Valid delta, missing receipt -> VERIFY_RECEIPT_REQUIRED.
    await expect(
      store.updateTask({ taskKey, isDone: true, handoffDelta: validDelta }, 'agent'),
    ).rejects.toMatchObject({ code: 'VERIFY_RECEIPT_REQUIRED' });

    // Record passing receipt -> task completes.
    const receipt = await store.recordVerifyReceipt({
      projectId: project.id,
      ticketKey: ticket.ticketKey,
      taskKey,
      scope: 'task',
      command: 'npm test',
      exitCode: 0,
      passed: true,
      outputTail: 'PASS',
    });
    const doneTask = await store.updateTask(
      { taskKey, isDone: true, handoffDelta: validDelta, verifyReceiptId: receipt.receiptId },
      'agent',
    );
    expect(doneTask.isDone).toBe(true);

    // Transition to done without passing holdout -> HOLDOUT_GATE_REQUIRED.
    await expect(
      store.updateTask({ ticketKey: ticket.ticketKey, status: 'done' }, 'agent'),
    ).rejects.toMatchObject({ code: 'HOLDOUT_GATE_REQUIRED' });

    // Record passing holdout result -> done succeeds!
    await store.recordHoldoutResult({
      ticketKey: ticket.ticketKey,
      status: 'passed',
      summary: 'Hidden check verified',
      satisfactionScore: 100,
    });
    const doneTicket = await store.updateTask({ ticketKey: ticket.ticketKey, status: 'done' }, 'agent');
    expect(doneTicket.status).toBe('done');

    // Complete sprint -> compiles Sprint Changelog + Scorecard.
    const completed = await store.completeSprint({ projectId: project.id });
    expect(completed.scorecard.completedTickets).toBe(1);
    expect(completed.scorecard.firstPassVerifyPct).toBe(100);
    expect(completed.scorecard.holdoutPassPct).toBe(100);
    expect(completed.changelog).toContain(`### ${ticket.ticketKey}: Policy check`);
    expect(completed.completedSprint.changelog).toContain('Holdout: PASSED (100%)');
  });
});
