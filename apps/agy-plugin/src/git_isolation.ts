import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { GitIsolationMode } from '@vibeboard/shared';

const execFileAsync = promisify(execFile);

export interface PrepareIsolationInput {
  repoPath: string;
  projectSlug: string;
  ticketKey: string;
  mode: GitIsolationMode;
  baseBranch?: string;
}

export type PrepareIsolationResult =
  | {
      ok: true;
      mode: GitIsolationMode;
      branch: string;
      baseBranch: string;
      worktreePath?: string;
      created: boolean;
    }
  | {
      ok: false;
      code: 'DIRTY_TREE' | 'GIT_ERROR';
      message: string;
      dirtyFiles?: string[];
    };

export interface MergeIsolationInput {
  repoPath: string;
  branch: string;
  baseBranch: string;
  worktreePath?: string;
  strategy?: 'merge' | 'ff-only';
}

export type MergeIsolationResult =
  | {
      ok: true;
      mergedBranch: string;
      baseBranch: string;
      worktreeRemoved: boolean;
    }
  | {
      ok: false;
      code: 'DIRTY_TREE' | 'MERGE_CONFLICT' | 'GIT_ERROR';
      message: string;
      conflicts?: string[];
      dirtyFiles?: string[];
    };

export function sanitizeBranchSlug(ticketKey: string): string {
  const slug = ticketKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'ticket';
}

async function execGit(
  cwd: string,
  args: string[],
): Promise<{ ok: true; stdout: string } | { ok: false; message: string; stderr: string }> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const stderr = (e.stderr ?? e.stdout ?? '').toString().trim();
    return { ok: false, message: stderr || e.message || 'git command failed', stderr };
  }
}

export async function getCurrentBranch(repoPath: string): Promise<string | null> {
  const res = await execGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.ok && res.stdout.length > 0 ? res.stdout : null;
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  const res = await execGit(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  return res.ok;
}

async function getDirtyFiles(repoPath: string): Promise<string[]> {
  const res = await execGit(repoPath, ['status', '--porcelain']);
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function resolveBaseBranch(repoPath: string, preferredBase?: string): Promise<string> {
  if (preferredBase && preferredBase.trim().length > 0) {
    return preferredBase.trim();
  }
  const current = await getCurrentBranch(repoPath);
  if (current && current !== 'HEAD' && !current.startsWith('vb/')) {
    return current;
  }
  if (await branchExists(repoPath, 'main')) return 'main';
  if (await branchExists(repoPath, 'master')) return 'master';
  return current ?? 'main';
}

export async function prepareTicketIsolation(
  input: PrepareIsolationInput,
): Promise<PrepareIsolationResult> {
  const baseBranch = await resolveBaseBranch(input.repoPath, input.baseBranch);
  if (input.mode === 'none') {
    const current = (await getCurrentBranch(input.repoPath)) ?? baseBranch;
    return { ok: true, mode: 'none', branch: current, baseBranch, created: false };
  }

  const slug = sanitizeBranchSlug(input.ticketKey);
  const branch = `vb/${slug}`;
  const exists = await branchExists(input.repoPath, branch);

  if (input.mode === 'branch') {
    const current = await getCurrentBranch(input.repoPath);
    if (current === branch) {
      return { ok: true, mode: 'branch', branch, baseBranch, created: false };
    }
    const dirtyFiles = await getDirtyFiles(input.repoPath);
    if (dirtyFiles.length > 0) {
      return {
        ok: false,
        code: 'DIRTY_TREE',
        message: 'Working tree has uncommitted changes; refusing to switch branches.',
        dirtyFiles,
      };
    }
    const checkout = exists
      ? await execGit(input.repoPath, ['checkout', branch])
      : await execGit(input.repoPath, ['checkout', '-b', branch, baseBranch]);
    if (!checkout.ok) {
      return { ok: false, code: 'GIT_ERROR', message: checkout.message };
    }
    return { ok: true, mode: 'branch', branch, baseBranch, created: !exists };
  }

  // Worktree mode
  const worktreeRoot = path.join(path.dirname(input.repoPath), '.vibeboard-worktrees', input.projectSlug);
  const worktreePath = path.join(worktreeRoot, slug);
  try {
    await fs.access(worktreePath);
    return { ok: true, mode: 'worktree', branch, baseBranch, worktreePath, created: false };
  } catch {
    // Worktree path does not exist yet; create it below.
  }

  await fs.mkdir(worktreeRoot, { recursive: true });
  const addArgs = exists
    ? ['worktree', 'add', worktreePath, branch]
    : ['worktree', 'add', '-b', branch, worktreePath, baseBranch];
  const added = await execGit(input.repoPath, addArgs);
  if (!added.ok) {
    return { ok: false, code: 'GIT_ERROR', message: added.message };
  }
  return { ok: true, mode: 'worktree', branch, baseBranch, worktreePath, created: true };
}

export async function mergeTicketIsolation(
  input: MergeIsolationInput,
): Promise<MergeIsolationResult> {
  const dirtyFiles = await getDirtyFiles(input.repoPath);
  if (dirtyFiles.length > 0) {
    return {
      ok: false,
      code: 'DIRTY_TREE',
      message: 'Target repo has uncommitted changes; refusing to merge.',
      dirtyFiles,
    };
  }

  const checkout = await execGit(input.repoPath, ['checkout', input.baseBranch]);
  if (!checkout.ok) {
    return { ok: false, code: 'GIT_ERROR', message: checkout.message };
  }

  const mergeArgs =
    input.strategy === 'ff-only'
      ? ['merge', '--ff-only', input.branch]
      : ['merge', '--no-ff', input.branch, '-m', `Merge ${input.branch} into ${input.baseBranch}`];

  const merged = await execGit(input.repoPath, mergeArgs);
  if (!merged.ok) {
    const conflictOut = await execGit(input.repoPath, ['diff', '--name-only', '--diff-filter=U']);
    const conflicts =
      conflictOut.ok && conflictOut.stdout
        ? conflictOut.stdout.split(/\r?\n/).filter(Boolean)
        : [];
    await execGit(input.repoPath, ['merge', '--abort']);
    return {
      ok: false,
      code: 'MERGE_CONFLICT',
      message: `Merge conflict merging ${input.branch} into ${input.baseBranch}; merge aborted cleanly.`,
      conflicts,
    };
  }

  let worktreeRemoved = false;
  if (input.worktreePath) {
    const removed = await execGit(input.repoPath, ['worktree', 'remove', input.worktreePath]);
    worktreeRemoved = removed.ok;
  }

  return {
    ok: true,
    mergedBranch: input.branch,
    baseBranch: input.baseBranch,
    worktreeRemoved,
  };
}
