import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * VibeBoard runs 100% locally against an Obsidian vault on disk. There is no
 * remote endpoint and no remote credential: the only thing we persist is the
 * vault path.
 */
export interface VibeBoardConfig {
  vaultPath: string;
  lastProjectId?: string;
}

export type ConfigSource = 'env' | 'file' | 'mixed' | 'none';

export interface LoadedVibeBoardConfig extends VibeBoardConfig {
  configPath: string;
  source: ConfigSource;
}

export interface PublicVibeBoardConfig {
  vaultPath: string;
  source: ConfigSource;
  configPath: string;
  lastProjectId?: string;
}

export interface ConfigOptions {
  pluginDataDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Trims whitespace and strips surrounding quotes that users often paste from
 * Windows Explorer's "Copy as path" action.
 */
export function normalizeVaultPathInput(value: string): string {
  let trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function resolvePluginDataDir(options: ConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const fromOption = options.pluginDataDir?.trim();
  if (fromOption) return fromOption;

  const fromEnv = env.VIBEBOARD_PLUGIN_DATA?.trim() || env.PLUGIN_DATA?.trim();
  if (fromEnv && !fromEnv.includes('${PLUGIN_DATA}')) {
    return fromEnv;
  }

  return path.join(os.homedir(), '.vibeboard-agy-plugin');
}

export function getConfigFilePath(options: ConfigOptions = {}): string {
  return path.join(resolvePluginDataDir(options), 'config.json');
}

const READ_RETRY_DELAYS_MS = [15, 30, 60, 120] as const;
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100] as const;
const configWriteQueue = new Map<string, Promise<unknown>>();
const lastKnownFileConfig = new Map<string, Partial<VibeBoardConfig>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeConfigKey(configPath: string): string {
  return path.resolve(configPath).toLowerCase();
}

function isNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

async function waitForPendingWrites(configPath: string): Promise<void> {
  const pending = configWriteQueue.get(normalizeConfigKey(configPath));
  if (pending) {
    await pending.catch(() => undefined);
  }
}

function enqueueConfigWrite<T>(configPath: string, task: () => Promise<T>): Promise<T> {
  const key = normalizeConfigKey(configPath);
  const previous = configWriteQueue.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.catch(() => undefined).finally(() => {
    if (configWriteQueue.get(key) === tracked) {
      configWriteQueue.delete(key);
    }
  });
  configWriteQueue.set(key, tracked);
  return next;
}

async function readConfigFileInternal(
  configPath: string,
  options?: { throwOnCorruptOrBusy?: boolean },
): Promise<Partial<VibeBoardConfig>> {
  const key = normalizeConfigKey(configPath);
  for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const raw = await readFile(configPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (options?.throwOnCorruptOrBusy) {
          throw new SyntaxError('VibeBoard config file must contain a JSON object.');
        }
        const cached = lastKnownFileConfig.get(key);
        return cached ? { ...cached } : {};
      }
      const record = parsed as Record<string, unknown>;
      const lastProjectId =
        typeof record.lastProjectId === 'string' ? record.lastProjectId.trim() : '';
      const result: Partial<VibeBoardConfig> = {
        vaultPath:
          typeof record.vaultPath === 'string' ? normalizeVaultPathInput(record.vaultPath) : '',
        ...(lastProjectId ? { lastProjectId } : {}),
      };
      lastKnownFileConfig.set(key, result);
      return { ...result };
    } catch (error) {
      if (isNotFoundError(error)) {
        lastKnownFileConfig.delete(key);
        return {};
      }
      const retryable = isTransientFsError(error) || error instanceof SyntaxError;
      if (retryable && attempt < READ_RETRY_DELAYS_MS.length) {
        await sleep(READ_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      if (options?.throwOnCorruptOrBusy) {
        throw error;
      }
      const cached = lastKnownFileConfig.get(key);
      return cached ? { ...cached } : {};
    }
  }
  const cached = lastKnownFileConfig.get(key);
  return cached ? { ...cached } : {};
}

async function writeConfigAtomically(configPath: string, serialized: string): Promise<void> {
  await mkdir(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, serialized, {
      encoding: 'utf8',
      mode: 0o600,
    });
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await rename(tmpPath, configPath);
        return;
      } catch (error) {
        if (isTransientFsError(error) && attempt < RENAME_RETRY_DELAYS_MS.length) {
          await sleep(RENAME_RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function loadConfig(options: ConfigOptions = {}): Promise<LoadedVibeBoardConfig> {
  const env = options.env ?? process.env;
  const configPath = getConfigFilePath(options);
  await waitForPendingWrites(configPath);
  const fileConfig = await readConfigFileInternal(configPath);

  const envVaultPath = env.VIBEBOARD_VAULT_PATH
    ? normalizeVaultPathInput(env.VIBEBOARD_VAULT_PATH)
    : '';

  const fileVaultPath = fileConfig.vaultPath ?? '';
  const vaultPath = envVaultPath || fileVaultPath;

  const usedEnv = Boolean(envVaultPath);
  const usedFile = Boolean(!envVaultPath && fileVaultPath);

  let source: ConfigSource = 'none';
  if (usedEnv && fileVaultPath) {
    source = 'mixed';
  } else if (usedEnv) {
    source = 'env';
  } else if (usedFile) {
    source = 'file';
  }

  return {
    vaultPath,
    configPath,
    source,
    ...(fileConfig.lastProjectId ? { lastProjectId: fileConfig.lastProjectId } : {}),
  };
}

export async function saveConfig(
  update: Partial<VibeBoardConfig>,
  options: ConfigOptions = {},
): Promise<VibeBoardConfig> {
  const configPath = getConfigFilePath(options);
  return enqueueConfigWrite(configPath, async () => {
    const isFullVaultWrite = update.vaultPath !== undefined;
    const existing = await readConfigFileInternal(configPath, {
      throwOnCorruptOrBusy: !isFullVaultWrite,
    });

    const nextLastProjectId =
      update.lastProjectId !== undefined
        ? update.lastProjectId.trim()
        : existing.lastProjectId?.trim() ?? '';

    const nextConfig: VibeBoardConfig = {
      vaultPath:
        update.vaultPath !== undefined
          ? normalizeVaultPathInput(update.vaultPath)
          : existing.vaultPath ?? '',
      ...(nextLastProjectId ? { lastProjectId: nextLastProjectId } : {}),
    };

    await writeConfigAtomically(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
    lastKnownFileConfig.set(normalizeConfigKey(configPath), { ...nextConfig });

    return nextConfig;
  });
}

export function toPublicConfig(config: LoadedVibeBoardConfig): PublicVibeBoardConfig {
  return {
    vaultPath: config.vaultPath,
    source: config.source,
    configPath: config.configPath,
    ...(config.lastProjectId ? { lastProjectId: config.lastProjectId } : {}),
  };
}
