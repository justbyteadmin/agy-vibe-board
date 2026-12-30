import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  ActiveRunSchema,
  VerifyReceiptSchema,
  type ActiveRun,
  type HoldoutSpec,
  type Ticket,
  type TicketLog,
  type VerifyReceipt,
  type VerifyReceiptScope,
} from '@vibeboard/shared';
import {
  VaultFsError,
  backupFileBeforeWrite,
  isConflictCopyName,
  readFileWithRetry,
  writeFileDirectWithRetry,
} from './fs_safe.js';
import {
  ATTACHMENTS_DIR,
  PROJECT_NOTE_FILENAME,
  SCENARIOS_DIR,
  SPRINTS_DIR,
  TICKETS_DIR,
  holdoutNoteFilename,
  parseHoldoutNote,
  parseProjectNote,
  parseSprintNote,
  parseTicketNote,
  serializeHoldoutNote,
  ticketNoteFilename,
  type CustomSection,
  type ProjectNoteData,
  type SprintNoteData,
} from './markdown.js';

export interface TicketEntry {
  ticket: Ticket;
  logs: TicketLog[];
  customSections: CustomSection[];
  /** Monotonic per-ticket task counter so deleted task keys are never reused. */
  nextTaskNumber?: number;
}

export interface ProjectHandle {
  dir: string;
  state: ProjectNoteData;
}

export interface ProjectBundle {
  dir: string;
  state: ProjectNoteData;
  sprints: SprintNoteData[];
  tickets: TicketEntry[];
}

export const ACTIVE_RUN_FILENAME = '_active_run.json';

/**
 * Backoff used when a note read looks like a mid-write truncation caused by a
 * concurrent writer on a synced (Google Drive) vault folder.
 */
const READ_RETRY_DELAYS_MS: readonly number[] = [15, 40, 100];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function projectNotePath(projectDir: string): string {
  return path.join(projectDir, PROJECT_NOTE_FILENAME);
}

export function activeRunPath(projectDir: string): string {
  return path.join(projectDir, ACTIVE_RUN_FILENAME);
}

export function ticketsDir(projectDir: string): string {
  return path.join(projectDir, TICKETS_DIR);
}

export function sprintsDir(projectDir: string): string {
  return path.join(projectDir, SPRINTS_DIR);
}

export function scenariosDir(projectDir: string): string {
  return path.join(projectDir, SCENARIOS_DIR);
}

export function attachmentsDir(projectDir: string): string {
  return path.join(projectDir, ATTACHMENTS_DIR);
}

export function ticketNotePath(projectDir: string, ticketKey: string): string {
  return path.join(ticketsDir(projectDir), ticketNoteFilename(ticketKey));
}

export function holdoutNotePath(projectDir: string, ticketKey: string): string {
  return path.join(scenariosDir(projectDir), holdoutNoteFilename(ticketKey));
}

export function sprintNotePath(projectDir: string, sprintId: string): string {
  return path.join(sprintsDir(projectDir), sprintId + '.md');
}

async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFileWithRetry(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    if (
      err instanceof VaultFsError &&
      (err.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    ) {
      return null;
    }
    throw err;
  }
}

/**
 * Reads `_project.md`, tolerating a transient mid-write truncation caused by a
 * concurrent writer (e.g. `getBoard()` polling while another call persists).
 */
export async function readProjectState(projectDir: string): Promise<ProjectNoteData | null> {
  const notePath = projectNotePath(projectDir);
  const raw = await readTextOrNull(notePath);
  if (raw === null) return null;

  const parsed = parseProjectNote(raw);
  if (parsed) return parsed;

  for (const delay of READ_RETRY_DELAYS_MS) {
    await sleep(delay);
    const nextRaw = await readTextOrNull(notePath);
    if (nextRaw === null) return null;
    const nextParsed = parseProjectNote(nextRaw);
    if (nextParsed) return nextParsed;
  }

  return null;
}

type ActiveRunParseResult =
  | { kind: 'ok'; value: ActiveRun }
  | { kind: 'retryable' }
  | { kind: 'invalid' };

function parseActiveRunText(raw: string): ActiveRunParseResult {
  if (raw.trim().length === 0) return { kind: 'retryable' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return err instanceof SyntaxError ? { kind: 'retryable' } : { kind: 'invalid' };
  }

  const validated = ActiveRunSchema.safeParse(parsed);
  if (!validated.success) return { kind: 'invalid' };
  return { kind: 'ok', value: validated.data };
}

/**
 * Reads `_active_run.json`, retrying transient truncations and degrading to
 * `null` for corrupt content so board polling never crashes.
 */
export async function readActiveRunFile(projectDir: string): Promise<ActiveRun | null> {
  const filePath = activeRunPath(projectDir);
  const raw = await readTextOrNull(filePath);
  if (raw === null) return null;

  const first = parseActiveRunText(raw);
  if (first.kind === 'ok') return first.value;
  if (first.kind === 'invalid') return null;

  for (const delay of READ_RETRY_DELAYS_MS) {
    await sleep(delay);
    const nextRaw = await readTextOrNull(filePath);
    if (nextRaw === null) return null;
    const next = parseActiveRunText(nextRaw);
    if (next.kind === 'ok') return next.value;
    if (next.kind === 'invalid') return null;
  }

  return null;
}

/**
 * Persists `_active_run.json` after validating the payload and backing up the
 * previous revision into the external backup store.
 */
export async function writeActiveRunFile(
  vaultPath: string,
  backupsDir: string,
  projectDir: string,
  run: ActiveRun,
): Promise<ActiveRun> {
  const validated = ActiveRunSchema.parse(run);
  const json = JSON.stringify(validated, null, 2) + '\n';
  await writeVaultNote(vaultPath, backupsDir, activeRunPath(projectDir), json);
  return validated;
}

/**
 * Removes `_active_run.json` after backing it up externally. Returns false when
 * there was nothing to remove.
 */
export async function removeActiveRunFile(
  vaultPath: string,
  backupsDir: string,
  projectDir: string,
): Promise<boolean> {
  const filePath = activeRunPath(projectDir);
  const backup = await backupFileBeforeWrite(vaultPath, filePath, backupsDir);
  if (backup === null) return false;
  await fs.rm(filePath, { force: true });
  return true;
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (isConflictCopyName(entry.name)) continue;
    files.push(entry.name);
  }
  files.sort();
  return files;
}

export async function readSprintNotes(projectDir: string): Promise<SprintNoteData[]> {
  const dir = sprintsDir(projectDir);
  const files = await listMarkdownFiles(dir);
  const sprints: SprintNoteData[] = [];
  for (const file of files) {
    const raw = await readTextOrNull(path.join(dir, file));
    if (raw === null) continue;
    const parsed = parseSprintNote(raw);
    if (parsed) sprints.push(parsed);
  }
  sprints.sort((a, b) =>
    a.orderIndex === b.orderIndex ? a.createdAt.localeCompare(b.createdAt) : a.orderIndex - b.orderIndex,
  );
  return sprints;
}

export async function readTicketEntries(projectDir: string): Promise<TicketEntry[]> {
  const dir = ticketsDir(projectDir);
  const files = await listMarkdownFiles(dir);
  const entries: TicketEntry[] = [];
  for (const file of files) {
    const raw = await readTextOrNull(path.join(dir, file));
    if (raw === null) continue;
    const parsed = parseTicketNote(raw);
    if (!parsed) continue;
    entries.push({
      ticket: parsed.ticket,
      logs: parsed.logs,
      customSections: parsed.customSections,
      ...(parsed.nextTaskNumber !== undefined ? { nextTaskNumber: parsed.nextTaskNumber } : {}),
    });
  }
  entries.sort((a, b) =>
    a.ticket.position === b.ticket.position
      ? a.ticket.createdAt.localeCompare(b.ticket.createdAt)
      : a.ticket.position - b.ticket.position,
  );
  return entries;
}

export async function readProjectBundle(projectDir: string): Promise<ProjectBundle> {
  const state = await readProjectState(projectDir);
  if (!state) {
    throw new Error('Missing or invalid project note: ' + projectNotePath(projectDir));
  }
  const [sprints, tickets] = await Promise.all([
    readSprintNotes(projectDir),
    readTicketEntries(projectDir),
  ]);
  return { dir: projectDir, state, sprints, tickets };
}

/**
 * Discovers project folders in the vault by locating `_project.md` notes. Scans
 * at most two levels deep so large Obsidian vaults stay cheap to index.
 */
export async function listProjectHandles(vaultPath: string): Promise<ProjectHandle[]> {
  const root = path.resolve(vaultPath);
  const handles: ProjectHandle[] = [];
  const seen = new Set<string>();

  const consider = async (dir: string): Promise<void> => {
    const key = dir.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const state = await readProjectState(dir);
    if (state) handles.push({ dir, state });
  };

  await consider(root);

  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    const child = path.join(root, entry.name);
    await consider(child);

    let grandChildren: import('node:fs').Dirent[] = [];
    try {
      grandChildren = await fs.readdir(child, { withFileTypes: true });
    } catch {
      grandChildren = [];
    }
    for (const grand of grandChildren) {
      if (!grand.isDirectory() || grand.name.startsWith('.')) continue;
      await consider(path.join(child, grand.name));
    }
  }

  handles.sort((a, b) => a.state.createdAt.localeCompare(b.state.createdAt));
  return handles;
}

/**
 * Writes a vault note directly (never via a `.tmp` file inside the vault) after
 * copying the previous revision into the external backup store.
 */
export async function writeVaultNote(
  vaultPath: string,
  backupsDir: string,
  filePath: string,
  content: string,
): Promise<void> {
  await backupFileBeforeWrite(vaultPath, filePath, backupsDir);
  await writeFileDirectWithRetry(filePath, content);
}

export async function removeVaultFile(filePath: string): Promise<void> {
  await fs.rm(filePath, { force: true });
}

/**
 * Deletes a vault note after copying the revision being removed into the
 * external backup store, so destructive operations stay recoverable.
 */
export async function removeVaultNote(
  vaultPath: string,
  backupsDir: string,
  filePath: string,
): Promise<void> {
  await backupFileBeforeWrite(vaultPath, filePath, backupsDir);
  await fs.rm(filePath, { force: true });
}

/* ----------------------------- holdout notes ------------------------------ */

export async function readHoldoutNote(projectDir: string, ticketKey: string): Promise<HoldoutSpec | null> {
  const raw = await readTextOrNull(holdoutNotePath(projectDir, ticketKey));
  if (raw === null) return null;
  return parseHoldoutNote(raw);
}

export async function readAllHoldoutNotes(projectDir: string): Promise<Map<string, HoldoutSpec>> {
  const dir = scenariosDir(projectDir);
  const files = await listMarkdownFiles(dir);
  const map = new Map<string, HoldoutSpec>();
  for (const file of files) {
    const raw = await readTextOrNull(path.join(dir, file));
    if (raw === null) continue;
    const parsed = parseHoldoutNote(raw);
    if (parsed) map.set(parsed.ticketKey.toUpperCase(), parsed);
  }
  return map;
}

export async function writeHoldoutNote(
  vaultPath: string,
  backupsDir: string,
  projectDir: string,
  spec: HoldoutSpec,
): Promise<HoldoutSpec> {
  const dir = scenariosDir(projectDir);
  await fs.mkdir(dir, { recursive: true });
  const content = serializeHoldoutNote(spec);
  await writeVaultNote(vaultPath, backupsDir, holdoutNotePath(projectDir, spec.ticketKey), content);
  return spec;
}

export async function removeHoldoutNote(
  vaultPath: string,
  backupsDir: string,
  projectDir: string,
  ticketKey: string,
): Promise<void> {
  await removeVaultNote(vaultPath, backupsDir, holdoutNotePath(projectDir, ticketKey));
}

/* --------------------------- external receipts ---------------------------- */

const MAX_STORED_RECEIPTS = 500;

export function receiptsFilePath(backupsDir: string): string {
  return path.join(path.dirname(backupsDir), 'receipts.json');
}

export async function readVerifyReceipts(backupsDir: string): Promise<VerifyReceipt[]> {
  const filePath = receiptsFilePath(backupsDir);
  const raw = await readTextOrNull(filePath);
  if (raw === null || raw.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: VerifyReceipt[] = [];
    for (const item of parsed) {
      const check = VerifyReceiptSchema.safeParse(item);
      if (check.success) results.push(check.data);
    }
    return results;
  } catch {
    return [];
  }
}

export async function appendVerifyReceipt(
  backupsDir: string,
  receipt: VerifyReceipt,
): Promise<VerifyReceipt> {
  const validated = VerifyReceiptSchema.parse(receipt);
  const existing = await readVerifyReceipts(backupsDir);
  const next = [...existing, validated].slice(-MAX_STORED_RECEIPTS);
  const filePath = receiptsFilePath(backupsDir);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileDirectWithRetry(filePath, JSON.stringify(next, null, 2) + '\n');
  return validated;
}

export interface FindReceiptFilter {
  projectId: string;
  ticketKey: string;
  taskKey?: string;
  scope?: VerifyReceiptScope;
  passedOnly?: boolean;
  receiptId?: string;
}

export async function findLatestVerifyReceipt(
  backupsDir: string,
  filter: FindReceiptFilter,
): Promise<VerifyReceipt | null> {
  const all = await readVerifyReceipts(backupsDir);
  const upperTicket = filter.ticketKey.toUpperCase();
  const upperTask = filter.taskKey?.toUpperCase();
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const r = all[i]!;
    if (filter.receiptId && r.receiptId !== filter.receiptId) continue;
    if (r.projectId !== filter.projectId) continue;
    if (r.ticketKey.toUpperCase() !== upperTicket) continue;
    if (filter.scope && r.scope !== filter.scope) continue;
    if (upperTask && r.taskKey && r.taskKey.toUpperCase() !== upperTask) continue;
    if (filter.passedOnly && !r.passed) continue;
    return r;
  }
  return null;
}
