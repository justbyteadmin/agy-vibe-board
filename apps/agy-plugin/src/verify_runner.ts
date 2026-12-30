import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitTreeFingerprint {
  gitHead?: string;
  diffHash?: string;
}

export interface TestTamperingReport {
  suspicious: boolean;
  warnings: string[];
}

export interface ExecuteVerifyInput {
  repoPath: string;
  command: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface ExecuteVerifyResult {
  passed: boolean;
  exitCode: number;
  timedOut: boolean;
  outputTail: string;
  durationMs: number;
}

const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$|_test\.dart$|(^|[\\/])(test|tests|__tests__)[\\/]/i;
const SKIP_PATTERN_RE = /\b(?:it|test|describe)\.skip\s*\(|\bx(?:it|describe|test)\s*\(|\bskip\s*:\s*true\b/;
const ASSERTION_RE = /\bexpect\s*\(|\bassert\s*\(|\bassert\.[A-Za-z_]+|\bassertEquals\s*\(/g;

function countAssertions(line: string): number {
  const matches = line.match(ASSERTION_RE);
  return matches ? matches.length : 0;
}

async function runGit(repoPath: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoPath,
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}

export async function computeGitTreeFingerprint(repoPath: string): Promise<GitTreeFingerprint> {
  const [headOut, statusOut, diffStatOut] = await Promise.all([
    runGit(repoPath, ['rev-parse', '--short', 'HEAD']),
    runGit(repoPath, ['status', '--porcelain']),
    runGit(repoPath, ['diff', '--stat']),
  ]);

  const gitHead = headOut?.trim() || undefined;
  if (statusOut === null && diffStatOut === null) {
    return gitHead ? { gitHead } : {};
  }

  const hash = createHash('sha256')
    .update(gitHead ?? '')
    .update('\n---\n')
    .update(statusOut ?? '')
    .update('\n---\n')
    .update(diffStatOut ?? '')
    .digest('hex')
    .slice(0, 16);

  return { ...(gitHead ? { gitHead } : {}), diffHash: hash };
}

export async function detectTestTampering(repoPath: string): Promise<TestTamperingReport> {
  const warnings: string[] = [];
  const statusOut = await runGit(repoPath, ['status', '--porcelain']);
  if (statusOut) {
    for (const rawLine of statusOut.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      const statusCode = rawLine.slice(0, 2);
      const filePath = rawLine.slice(3).trim();
      if (statusCode.includes('D') && TEST_FILE_RE.test(filePath)) {
        warnings.push(`Deleted test file: ${filePath}`);
      }
    }
  }

  const diffOut = await runGit(repoPath, ['diff', '--unified=0']);
  if (diffOut) {
    let currentFile = '';
    let addedAssertions = 0;
    let removedAssertions = 0;
    let skipAddedInFile = false;

    const flushFile = (): void => {
      if (!currentFile || !TEST_FILE_RE.test(currentFile)) return;
      if (skipAddedInFile) {
        warnings.push(`Test skip introduced in ${currentFile}`);
      }
      if (removedAssertions > addedAssertions) {
        warnings.push(
          `Net assertion count dropped in ${currentFile} (-${removedAssertions} / +${addedAssertions})`,
        );
      }
    };

    for (const line of diffOut.split(/\r?\n/)) {
      if (line.startsWith('diff --git ')) {
        flushFile();
        const match = /^diff --git a\/.+ b\/(.+)$/.exec(line);
        currentFile = match?.[1] ?? '';
        addedAssertions = 0;
        removedAssertions = 0;
        skipAddedInFile = false;
        continue;
      }
      if (!currentFile || !TEST_FILE_RE.test(currentFile)) continue;
      if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
      if (line.startsWith('+')) {
        const content = line.slice(1);
        if (SKIP_PATTERN_RE.test(content)) skipAddedInFile = true;
        addedAssertions += countAssertions(content);
      } else if (line.startsWith('-')) {
        const content = line.slice(1);
        removedAssertions += countAssertions(content);
      }
    }
    flushFile();
  }

  return {
    suspicious: warnings.length > 0,
    warnings,
  };
}

export async function executeVerifyCommand(input: ExecuteVerifyInput): Promise<ExecuteVerifyResult> {
  const timeoutMs = input.timeoutMs ?? 120_000;
  const maxOutputBytes = input.maxOutputBytes ?? 4096;
  const startedAt = Date.now();

  return new Promise<ExecuteVerifyResult>((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'powershell.exe' : 'sh';
    const args = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', input.command]
      : ['-c', input.command];

    const child = spawn(cmd, args, {
      cwd: input.repoPath,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let tail: Buffer = Buffer.alloc(0);
    let timedOut = false;
    let settled = false;

    const append = (chunk: Buffer): void => {
      const combined = tail.length === 0 ? chunk : Buffer.concat([tail, chunk]);
      tail =
        combined.length > maxOutputBytes
          ? combined.subarray(combined.length - maxOutputBytes)
          : combined;
    };

    child.stdout?.on('data', (chunk: Buffer) => append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => append(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures on already-exited process.
      }
    }, timeoutMs);

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outputTail = tail.toString('utf8').trim();
      resolve({
        passed: !timedOut && exitCode === 0,
        exitCode: timedOut ? -1 : exitCode,
        timedOut,
        outputTail: timedOut ? `${outputTail}\n[timed out after ${timeoutMs}ms]`.trim() : outputTail,
        durationMs: Date.now() - startedAt,
      });
    };

    child.on('error', (err) => {
      append(Buffer.from(err.message));
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
}
