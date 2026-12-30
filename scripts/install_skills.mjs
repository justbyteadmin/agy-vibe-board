import { cp, mkdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SKILLS_SRC = path.join(REPO_ROOT, 'skills');

const SKILLS = ['grill-me', 'handoff'];

function resolveSkillsTarget() {
  const override = process.env.ANTIGRAVITY_SKILLS_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.gemini', 'config', 'skills');
}

async function main() {
  const targetDir = resolveSkillsTarget();
  await mkdir(targetDir, { recursive: true });

  for (const skill of SKILLS) {
    const src = path.join(SKILLS_SRC, skill);
    const dest = path.join(targetDir, skill);
    await stat(path.join(src, 'SKILL.md'));
    await rm(dest, { recursive: true, force: true });
    await cp(src, dest, { recursive: true });
    console.log(`[vibeboard] Installed skill ${skill} -> ${dest}`);
  }

  console.log(`[vibeboard] Synced companion skills to ${targetDir}`);
}

main().catch((err) => {
  console.error('[vibeboard] Skill install failed:', err);
  process.exitCode = 1;
});
