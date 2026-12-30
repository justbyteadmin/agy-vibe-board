import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.vite']);
const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
]);

const FORBIDDEN_FILE_PATTERNS = [
  { label: 'Local .env file', test: (rel) => /(^|\/)\.env(\.|$)/i.test(rel) && !/(^|\/)\.env\.example$/i.test(rel) },
  { label: 'Local config.json file', test: (rel) => /(^|\/)config\.json$/i.test(rel) },
  { label: 'Local override file', test: (rel) => /\.local\.(json|md)$/i.test(rel) },
];

const CONTENT_RULES = [
  // Secrets
  { category: 'secret', label: 'OpenAI/DeepSeek-style API key', regex: /\bsk-[A-Za-z0-9]{20,}/g },
  { category: 'secret', label: 'GitHub classic token', regex: /\bghp_[A-Za-z0-9]{10,}/g },
  { category: 'secret', label: 'GitHub fine-grained token', regex: /\bgithub_pat_[A-Za-z0-9_]{10,}/g },
  { category: 'secret', label: 'Google API key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { category: 'secret', label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { category: 'secret', label: 'Discord webhook URL', regex: /discord\.com\/api\/webhooks/gi },
  { category: 'secret', label: 'Private key block', regex: /BEGIN [A-Z ]*PRIVATE KEY/g },

  // Legacy Cloudflare leaks
  { category: 'cloudflare', label: 'workers.dev URL', regex: /workers\.dev/gi },
  { category: 'cloudflare', label: 'cloudflareaccess.com domain', regex: /cloudflareaccess\.com/gi },
  { category: 'cloudflare', label: 'D1 database_id', regex: /\bdatabase_id\b/gi },
  { category: 'cloudflare', label: 'CF_ACCESS_AUD', regex: /\bCF_ACCESS_AUD\b/g },

  // Personal identifiers & private paths
  { category: 'personal', label: 'Personal username (jaspe)', regex: /jaspe/gi },
  { category: 'personal', label: 'Personal email domain (justbyte.dev)', regex: /justbyte\.dev/gi },
  { category: 'personal', label: 'Gmail address', regex: /gmail\.com/gi },
  { category: 'personal', label: 'Personal Drive folder (Content Creator)', regex: /Content Creator/gi },
  { category: 'personal', label: 'Private repo (alma-mater-wars)', regex: /alma-mater-wars/gi },
  { category: 'personal', label: 'Private repo (alma-study-guide)', regex: /alma-study-guide/gi },
  { category: 'personal', label: 'Private project (Alma Prep)', regex: /Alma Prep/gi },
  { category: 'personal', label: 'Private repo (ops-registry)', regex: /ops-registry/gi },

  // Private custom executor plugins
  { category: 'executor', label: 'Private executor (polystrata)', regex: /polystrata/gi },
  { category: 'executor', label: 'Private executor (routerplus)', regex: /routerplus/gi },
  { category: 'executor', label: 'Private executor (tokenharbor)', regex: /tokenharbor/gi },
  { category: 'executor', label: 'Private executor (deepseek_execute)', regex: /deepseek_execute/gi },
  { category: 'executor', label: 'Private executor (deepseek_status)', regex: /deepseek_status/gi },
  { category: 'executor', label: 'Private executor (uxui_executor)', regex: /uxui_executor/gi },
  { category: 'executor', label: 'Private model alias (Gemini Helium)', regex: /Gemini Helium/gi },
];

async function walk(dir, root, results = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(full, root, results);
    } else if (entry.isFile()) {
      results.push({ full, rel });
    }
  }
  return results;
}

async function main() {
  const targetDir = path.resolve(process.argv[2] ?? process.cwd());
  const targetStat = await stat(targetDir);
  if (!targetStat.isDirectory()) {
    throw new Error(`Target is not a directory: ${targetDir}`);
  }

  const files = await walk(targetDir, targetDir);
  const findings = [];

  for (const { full, rel } of files) {
    for (const rule of FORBIDDEN_FILE_PATTERNS) {
      if (rule.test(rel)) {
        findings.push({ rel, line: 0, category: 'file', label: rule.label, snippet: rel });
      }
    }

    if (rel === 'scripts/audit_public_mirror.mjs') continue;
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;

    let content;
    try {
      content = await readFile(full, 'utf8');
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    for (const rule of CONTENT_RULES) {
      rule.regex.lastIndex = 0;
      if (!rule.regex.test(content)) continue;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        rule.regex.lastIndex = 0;
        if (rule.regex.test(line)) {
          findings.push({
            rel,
            line: i + 1,
            category: rule.category,
            label: rule.label,
            snippet: line.trim().slice(0, 120),
          });
        }
      }
    }
  }

  if (findings.length === 0) {
    console.log(`[audit_public_mirror] PASS — 0 findings across ${files.length} files in ${targetDir}`);
    return;
  }

  console.error(`[audit_public_mirror] FAIL — ${findings.length} finding(s) in ${targetDir}:`);
  for (const f of findings) {
    const loc = f.line > 0 ? `${f.rel}:${f.line}` : f.rel;
    console.error(`  - [${f.category}] ${loc} (${f.label}): ${f.snippet}`);
  }
  process.exitCode = 1;
}

main().catch((err) => {
  console.error('[audit_public_mirror] Error:', err);
  process.exitCode = 1;
});
