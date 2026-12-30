import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeGitTreeFingerprint,
  detectTestTampering,
  executeVerifyCommand,
} from '../src/verify_runner.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, windowsHide: true });
}

describe('verify_runner', () => {
  let repoPath: string;

  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'vb-verify-'));
    await git(repoPath, ['init', '-b', 'main']);
    await git(repoPath, ['config', 'user.email', 'test@vibeboard.local']);
    await git(repoPath, ['config', 'user.name', 'VibeBoard Test']);
    await fs.writeFile(
      path.join(repoPath, 'math.test.ts'),
      'import { expect, it } from "vitest";\nit("adds", () => {\n  expect(1 + 1).toBe(2);\n  expect(2 + 2).toBe(4);\n});\n',
    );
    await git(repoPath, ['add', '.']);
    await git(repoPath, ['commit', '--no-verify', '-m', 'init']);
  });

  afterEach(async () => {
    await fs.rm(repoPath, { recursive: true, force: true });
  });

  it('executes commands with bounded output capture and fingerprints git tree', async () => {
    const res = await executeVerifyCommand({
      repoPath,
      command: 'node -e "console.log(\'VERIFY_OK\')"',
    });
    expect(res.passed).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.outputTail).toContain('VERIFY_OK');

    const fp1 = await computeGitTreeFingerprint(repoPath);
    expect(fp1.gitHead).toBeTruthy();
    expect(fp1.diffHash).toBeTruthy();

    await fs.writeFile(path.join(repoPath, 'extra.txt'), 'dirty');
    const fp2 = await computeGitTreeFingerprint(repoPath);
    expect(fp2.diffHash).not.toBe(fp1.diffHash);
  });

  it('flags introduced .skip and dropped assertions in test files', async () => {
    const clean = await detectTestTampering(repoPath);
    expect(clean.suspicious).toBe(false);

    await fs.writeFile(
      path.join(repoPath, 'math.test.ts'),
      'import { expect, it } from "vitest";\nit.skip("adds", () => {\n  expect(1 + 1).toBe(2);\n});\n',
    );
    const tampered = await detectTestTampering(repoPath);
    expect(tampered.suspicious).toBe(true);
    expect(tampered.warnings.some((w) => w.includes('skip'))).toBe(true);
    expect(tampered.warnings.some((w) => w.includes('assertion count dropped'))).toBe(true);
  });
});
