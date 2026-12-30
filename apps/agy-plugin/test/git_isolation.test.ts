import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getCurrentBranch,
  mergeTicketIsolation,
  prepareTicketIsolation,
} from '../src/git_isolation.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  const nextArgs =
    args[0] === 'commit' && !args.includes('--no-verify')
      ? ['commit', '--no-verify', ...args.slice(1)]
      : args;
  await execFileAsync('git', nextArgs, { cwd, windowsHide: true });
}

describe('git_isolation', () => {
  let root: string;
  let repoPath: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-gitiso-'));
    repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    await git(repoPath, ['init', '-b', 'main']);
    await git(repoPath, ['config', 'user.email', 'test@vibeboard.local']);
    await git(repoPath, ['config', 'user.name', 'VibeBoard Test']);
    await fs.writeFile(path.join(repoPath, 'README.md'), 'line 1\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '-m', 'init']);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('creates an isolated branch and merges cleanly back to main', async () => {
    const prep = await prepareTicketIsolation({
      repoPath,
      projectSlug: 'demo',
      ticketKey: 'VB-12',
      mode: 'branch',
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    expect(prep.branch).toBe('vb/vb-12');
    expect(await getCurrentBranch(repoPath)).toBe('vb/vb-12');

    await fs.writeFile(path.join(repoPath, 'feature.txt'), 'hello\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '-m', 'feat: add feature']);

    const merged = await mergeTicketIsolation({
      repoPath,
      branch: prep.branch,
      baseBranch: prep.baseBranch,
    });
    expect(merged.ok).toBe(true);
    expect(await getCurrentBranch(repoPath)).toBe('main');
    const content = await fs.readFile(path.join(repoPath, 'feature.txt'), 'utf8');
    expect(content).toBe('hello\n');
  });

  it('aborts cleanly and reports MERGE_CONFLICT on conflicting edits', async () => {
    const prep = await prepareTicketIsolation({
      repoPath,
      projectSlug: 'demo',
      ticketKey: 'VB-13',
      mode: 'branch',
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;

    await fs.writeFile(path.join(repoPath, 'README.md'), 'branch change\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '-m', 'branch edit']);

    await git(repoPath, ['checkout', 'main']);
    await fs.writeFile(path.join(repoPath, 'README.md'), 'main change\n');
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '-m', 'main edit']);

    const merged = await mergeTicketIsolation({
      repoPath,
      branch: prep.branch,
      baseBranch: 'main',
    });
    expect(merged.ok).toBe(false);
    if (!merged.ok) {
      expect(merged.code).toBe('MERGE_CONFLICT');
      expect(merged.conflicts).toContain('README.md');
    }
    expect(await getCurrentBranch(repoPath)).toBe('main');
    const mainContent = await fs.readFile(path.join(repoPath, 'README.md'), 'utf8');
    expect(mainContent).toBe('main change\n');
  });

  it('supports worktree isolation and cleans up worktree on merge', async () => {
    const prep = await prepareTicketIsolation({
      repoPath,
      projectSlug: 'demo',
      ticketKey: 'VB-14',
      mode: 'worktree',
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok || !prep.worktreePath) return;

    await fs.writeFile(path.join(prep.worktreePath, 'wt.txt'), 'from worktree\n');
    await git(prep.worktreePath, ['add', '.']);
    await git(prep.worktreePath, ['commit', '-m', 'worktree commit']);

    const merged = await mergeTicketIsolation({
      repoPath,
      branch: prep.branch,
      baseBranch: prep.baseBranch,
      worktreePath: prep.worktreePath,
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.worktreeRemoved).toBe(true);
    }
    const wtContent = await fs.readFile(path.join(repoPath, 'wt.txt'), 'utf8');
    expect(wtContent).toBe('from worktree\n');
  });
});
