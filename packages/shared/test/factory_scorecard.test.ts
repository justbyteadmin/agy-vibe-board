import { describe, expect, it } from 'vitest';
import {
  compileSprintChangelogMarkdown,
  computeSprintScorecard,
  formatHydratedTaskPrompt,
  parseHandoffMarkdown,
  resolveEffectiveGitIsolationMode,
  validateHandoffDelta,
  type Sprint,
  type Ticket,
} from '../src/index.js';

const NOW = '2026-12-30T00:00:00.000Z';

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 'tkt-1',
    projectId: 'proj-1',
    sprintId: 'sprint-1',
    ticketKey: 'VB-1',
    title: 'Sample ticket',
    type: 'feature',
    priority: 'medium',
    status: 'done',
    position: 0,
    claimedBy: null,
    source: 'mcp',
    blockedBy: [],
    externalBlockers: [],
    blocks: [],
    isBlocker: false,
    isBlocked: false,
    files: [],
    contracts: [],
    scenarios: [],
    twins: [],
    hasHoldouts: false,
    tasks: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('validateHandoffDelta', () => {
  it('accepts valid 4-line handoffDelta with Next/Caveats or Deviations alias', () => {
    const valid = [
      'Changed: src/a.ts, src/b.ts',
      'Contracts: Added foo()',
      'Verified: npm test PASS',
      'Next/Caveats: None',
    ].join('\n');
    const res1 = validateHandoffDelta(valid);
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.fields.changed).toBe('src/a.ts, src/b.ts');
      expect(res1.fields.nextOrCaveats).toBe('None');
    }

    const withDeviations = [
      'Changed: src/a.ts',
      'Contracts: None',
      'Verified: vitest PASS',
      'Deviations: Reused existing helper',
    ].join('\n');
    expect(validateHandoffDelta(withDeviations).ok).toBe(true);
  });

  it('rejects empty or incomplete handoffDelta with missingFields list', () => {
    const missing = validateHandoffDelta('Changed: src/a.ts\nVerified: PASS');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.missingFields).toEqual(['Contracts', 'Next/Caveats']);
    }
    expect(validateHandoffDelta('').ok).toBe(false);
  });
});

describe('handoff parser factory fields & holdout separation', () => {
  it('parses Scenarios, Twins, Holdout, and Holdout Verify fields', () => {
    const md = [
      'Ticket 1: Add checkout flow',
      'Type: Feature',
      'Priority: High',
      'Scenarios:',
      '- User can submit cart with valid card',
      '- Empty cart shows inline error',
      'Twins:',
      '- Local Stripe fake on port 4242',
      'Holdout:',
      '- Concurrent double-submit charges only once',
      '- Expired token refreshes transparently',
      'Holdout Verify: npm run test:e2e:checkout',
      'Tasks:',
      '- [ ] Implement submit handler',
    ].join('\n');

    const [ticket] = parseHandoffMarkdown(md, { keyPrefix: 'VB' });
    expect(ticket?.scenarios).toEqual([
      'User can submit cart with valid card',
      'Empty cart shows inline error',
    ]);
    expect(ticket?.twins).toEqual(['Local Stripe fake on port 4242']);
    expect(ticket?.holdoutScenarios).toEqual([
      'Concurrent double-submit charges only once',
      'Expired token refreshes transparently',
    ]);
    expect(ticket?.holdoutVerify).toBe('npm run test:e2e:checkout');
  });

  it('withholds holdout text for executor audience and reveals it for verifier audience', () => {
    const ticket = makeTicket({
      scenarios: ['Visible scenario A'],
      twins: ['Local SQLite stub'],
      hasHoldouts: true,
    });

    const executorPrompt = formatHydratedTaskPrompt(ticket, null, undefined, undefined, undefined, {
      holdoutSummary: { count: 2, hasVerify: true },
    });
    expect(executorPrompt).toContain('Scenarios: Visible scenario A');
    expect(executorPrompt).toContain('Twins: Local SQLite stub');
    expect(executorPrompt).toContain('Holdout Gate: 2 hidden scenario(s)');
    expect(executorPrompt).not.toContain('SECRET_HOLDOUT_TEXT');

    const verifierPrompt = formatHydratedTaskPrompt(ticket, null, undefined, undefined, undefined, {
      holdoutSpec: {
        ticketKey: 'VB-1',
        scenarios: ['SECRET_HOLDOUT_TEXT'],
        verifyCommand: 'npm run verify:holdout',
        requireSatisfactionJudge: true,
      },
    });
    expect(verifierPrompt).toContain('Holdout Verification (Verifier Audience Only):');
    expect(verifierPrompt).toContain('SECRET_HOLDOUT_TEXT');
    expect(verifierPrompt).toContain('Holdout Verify: npm run verify:holdout');
    expect(verifierPrompt).toContain('Require Satisfaction Judge: yes');
  });
});

describe('resolveEffectiveGitIsolationMode', () => {
  it('defaults to branch when repoPath is set and none when unset', () => {
    expect(resolveEffectiveGitIsolationMode({})).toBe('none');
    expect(resolveEffectiveGitIsolationMode({ repoPath: 'd:/repo' })).toBe('branch');
    expect(resolveEffectiveGitIsolationMode({ repoPath: 'd:/repo', gitIsolationMode: 'worktree' })).toBe('worktree');
    expect(resolveEffectiveGitIsolationMode({ repoPath: 'd:/repo', gitIsolationMode: 'none' })).toBe('none');
  });
});

describe('factory scorecard and changelog compilation', () => {
  it('computes sprint scorecard percentages and compiles readable markdown changelog', () => {
    const sprint: Sprint = {
      id: 'sprint-1',
      projectId: 'proj-1',
      name: 'SPRINT 1',
      status: 'active',
      orderIndex: 1,
      telemetry: {
        tasksCompleted: 3,
        firstPassVerifyCount: 3,
        verifyRetryCount: 1,
        holdoutPassCount: 1,
        holdoutFailCount: 0,
        totalRollovers: 2,
        parkCountsByKind: { verify_failed: 1 },
      },
      createdAt: NOW,
      updatedAt: NOW,
    };

    const tickets: Ticket[] = [
      makeTicket({
        ticketKey: 'VB-1',
        title: 'First ticket',
        status: 'done',
        tasks: [
          {
            id: 't1',
            ticketId: 'tkt-1',
            taskKey: 'VB-1.T1',
            orderIndex: 0,
            title: 'Build core',
            isDone: true,
            blockedBy: [],
            handoffDelta: 'Changed: a.ts\nContracts: None\nVerified: npm test PASS\nNext/Caveats: None',
          },
        ],
      }),
      makeTicket({
        id: 'tkt-2',
        ticketKey: 'VB-2',
        title: 'Pending ticket',
        status: 'in_progress',
        tasks: [
          {
            id: 't2',
            ticketId: 'tkt-2',
            taskKey: 'VB-2.T1',
            orderIndex: 0,
            title: 'WIP',
            isDone: false,
            blockedBy: [],
          },
        ],
      }),
    ];

    const scorecard = computeSprintScorecard(tickets, sprint);
    expect(scorecard.completedTickets).toBe(1);
    expect(scorecard.totalTickets).toBe(2);
    expect(scorecard.firstPassVerifyPct).toBe(75);
    expect(scorecard.holdoutPassPct).toBe(100);
    expect(scorecard.rolloversPerTicket).toBe(2);
    expect(scorecard.topParkKind).toBe('verify_failed');

    const holdouts = new Map([
      [
        'VB-1',
        {
          ticketKey: 'VB-1',
          scenarios: ['Check edge case'],
          requireSatisfactionJudge: true,
          lastResult: {
            status: 'passed' as const,
            checkedAt: NOW,
            summary: 'All passed',
            satisfactionScore: 95,
          },
        },
      ],
    ]);

    const changelog = compileSprintChangelogMarkdown({
      sprint,
      tickets,
      holdoutsByTicketKey: holdouts,
      scorecard,
    });
    expect(changelog).toContain('**Factory Scorecard:**');
    expect(changelog).toContain('First-Pass Verify: 75%');
    expect(changelog).toContain('Holdout Pass: 100%');
    expect(changelog).toContain('### VB-1: First ticket · Holdout: PASSED (95%)');
    expect(changelog).toContain('**VB-1.T1**: Changed: a.ts');
    expect(changelog).not.toContain('### VB-2:');
  });
});
