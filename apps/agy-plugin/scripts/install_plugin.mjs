import { execSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PLUGIN_DIR, '..', '..');

const MAX_APP_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB MCP App resource limit

/** Workspace packages the installed plugin bundles directly into node_modules. */
const BUNDLED_WORKSPACE_PACKAGES = [
  { name: '@vibeboard/shared', dir: path.join(REPO_ROOT, 'packages', 'shared') },
  { name: '@vibeboard/vault-store', dir: path.join(REPO_ROOT, 'packages', 'vault-store') },
];

function resolveInstallTarget() {
  const override = process.env.VIBEBOARD_PLUGIN_INSTALL_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'vibeboard');
}

function run(cmd) {
  console.log(`[vibeboard] $ ${cmd}`);
  execSync(cmd, { cwd: REPO_ROOT, stdio: 'inherit' });
}

async function main() {
  console.log('[vibeboard] Building @vibeboard/shared, @vibeboard/vault-store, and @vibeboard/agy-plugin...');
  run('npm run build --workspace=@vibeboard/shared');
  run('npm run build --workspace=@vibeboard/vault-store');
  run('npm run build --workspace=@vibeboard/agy-plugin');

  const appHtmlPath = path.join(PLUGIN_DIR, 'assets', 'app.html');
  const appStats = await stat(appHtmlPath);
  if (appStats.size === 0) {
    throw new Error(`Built UI bundle is empty: ${appHtmlPath}`);
  }
  if (appStats.size > MAX_APP_HTML_BYTES) {
    throw new Error(
      `Built UI bundle (${appStats.size} bytes) exceeds 10 MiB MCP App limit (${MAX_APP_HTML_BYTES} bytes).`,
    );
  }
  console.log(`[vibeboard] UI bundle size: ${(appStats.size / 1024).toFixed(1)} KiB (< 10 MiB)`);

  const targetDir = resolveInstallTarget();
  await mkdir(targetDir, { recursive: true });

  const copyPairs = [
    ['plugin.json', 'plugin.json'],
    ['mcp_config.json', 'mcp_config.json'],
    ['dist', 'dist'],
    ['assets', 'assets'],
    ['rules', 'rules'],
  ];

  for (const [srcRel, destRel] of copyPairs) {
    const src = path.join(PLUGIN_DIR, srcRel);
    const dest = path.join(targetDir, destRel);
    await rm(dest, { recursive: true, force: true });
    await cp(src, dest, { recursive: true });
  }

  // Copy @vibeboard/{shared,vault-store} directly into the installed plugin's
  // node_modules so ~/.gemini/config/plugins/vibeboard is 100% self-contained
  // and does not depend on npm workspace symlinks.
  for (const pkg of BUNDLED_WORKSPACE_PACKAGES) {
    const pkgJsonPath = path.join(pkg.dir, 'package.json');
    const distPath = path.join(pkg.dir, 'dist');
    try {
      await stat(distPath);
    } catch {
      throw new Error(`Missing built dist for ${pkg.name}: ${distPath}. Run its build first.`);
    }

    const destRoot = path.join(targetDir, 'node_modules', ...pkg.name.split('/'));
    await rm(destRoot, { recursive: true, force: true });
    await mkdir(destRoot, { recursive: true });
    await cp(pkgJsonPath, path.join(destRoot, 'package.json'));
    await cp(distPath, path.join(destRoot, 'dist'), { recursive: true });
    console.log(`[vibeboard] Bundled ${pkg.name} -> ${destRoot}`);
  }

  // Write a standalone runtime package.json (server dependencies only) and install if needed
  const pkgRaw = await readFile(path.join(PLUGIN_DIR, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgRaw);
  const runtimePkg = {
    name: pkg.name,
    version: pkg.version,
    private: true,
    type: 'module',
    main: './dist/server.js',
    // NOTE: @vibeboard/shared and @vibeboard/vault-store are intentionally NOT
    // listed here: they are copied directly into node_modules below so the
    // installed plugin never needs the npm registry or workspace symlinks.
    dependencies: {
      '@modelcontextprotocol/sdk': pkg.dependencies['@modelcontextprotocol/sdk'],
      zod: pkg.dependencies.zod,
    },
  };
  await writeFile(
    path.join(targetDir, 'package.json'),
    `${JSON.stringify(runtimePkg, null, 2)}\n`,
    'utf8',
  );

  let needsNpmInstall = false;
  try {
    await stat(path.join(targetDir, 'node_modules', '@modelcontextprotocol', 'sdk'));
    await stat(path.join(targetDir, 'node_modules', 'zod'));
  } catch {
    needsNpmInstall = true;
  }

  if (needsNpmInstall) {
    console.log(`[vibeboard] Installing runtime dependencies in ${targetDir}...`);
    execSync('npm install --omit=dev --no-audit --no-fund --no-package-lock', {
      cwd: targetDir,
      stdio: 'inherit',
    });
    // npm install may prune the workspace packages we copied in; re-copy them.
    for (const pkg of BUNDLED_WORKSPACE_PACKAGES) {
      const destRoot = path.join(targetDir, 'node_modules', ...pkg.name.split('/'));
      await rm(destRoot, { recursive: true, force: true });
      await mkdir(destRoot, { recursive: true });
      await cp(path.join(pkg.dir, 'package.json'), path.join(destRoot, 'package.json'));
      await cp(path.join(pkg.dir, 'dist'), path.join(destRoot, 'dist'), { recursive: true });
    }
  }

  console.log(`[vibeboard] Synced plugin artifacts to ${targetDir}`);
}

main().catch((err) => {
  console.error('[vibeboard] Plugin install failed:', err);
  process.exitCode = 1;
});
