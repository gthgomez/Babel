import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { hasFinalEvidence } from '../evidence/runEvidence.js';
import { hasPlaceholderProjectPath } from '../taskCompletion.js';
import { checkedFileBytes } from '../utils/checkedFileRead.js';
import { logDetail } from './logging.js';
import { BABEL_RUNS_DIR } from './paths.js';

export interface LatestRunPointerMetadata {
  status?: string;
  targetRoot?: string | null;
  command?: string;
  evidenceComplete?: boolean;
}

export interface LatestRunPointer {
  run_dir: string;
  project: string;
  created_at: string;
  status?: string;
  target_root?: string;
  command?: string;
  evidence_complete?: boolean;
}

const globalPointerName = '.latest-run.json';
const scopeDigest = (project: string) => createHash('sha256').update(project).digest('hex');
const scopedPointerName = (project: string) => `.latest-project-${scopeDigest(project)}.json`;
const normalizePath = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;

const custodyArtifacts = [
  { name: '01_manifest.json', projects: ['target_project'], roots: ['target_project_path'] },
  { name: 'manifest.json', projects: ['project', 'target_project'], roots: ['project_root', 'target_root'] },
  { name: 'request.json', projects: ['project'], roots: ['project_root', 'target_root'] },
  { name: 'contract.json', projects: [], roots: [] },
] as const;

function runBelongsToProject(runDir: string, project: string | undefined, expectedRoot?: string): boolean {
  if (!isAbsolute(runDir) || !lstatSync(runDir).isDirectory()) return false;
  const physical = realpathSync(runDir);
  if (normalizePath(physical) !== normalizePath(join(realpathSync(dirname(runDir)), basename(runDir)))) return false;
  let named = false;
  let recordedRoot: string | undefined;
  for (const artifact of custodyArtifacts) {
    const path = join(physical, artifact.name);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const bytes = checkedFileBytes(path, 2_000_000, () =>
      normalizePath(realpathSync(runDir)) === normalizePath(physical) &&
      normalizePath(realpathSync(path)) === normalizePath(path));
    if (!bytes) return false;
    const data = JSON.parse(bytes.toString('utf8')) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    for (const key of artifact.projects) {
      if (data[key] == null) continue;
      if (project !== undefined) {
        if (data[key] !== project) return false;
        named = true;
      }
    }
    const roots = artifact.roots.map(key => data[key]);
    if (artifact.name === 'contract.json' && data['schema_version'] === 1 && data['mode'] === 'babel-lite-plan') {
      const repo = data['repo'] as { path?: unknown } | undefined;
      // Discovery in older Plan runs could fail after the contract was
      // saved but before the request snapshot recorded the project label.
      if (typeof repo?.path !== 'string') return false;
      roots.push(repo.path);
    }
    for (const root of roots) {
      if (root == null || (artifact.name === '01_manifest.json' && hasPlaceholderProjectPath(root))) continue;
      if (typeof root !== 'string' || !isAbsolute(root)) return false;
      const actual = normalizePath(existsSync(root) ? realpathSync(root) : root);
      if ((recordedRoot && recordedRoot !== actual) || (expectedRoot && expectedRoot !== actual)) return false;
      recordedRoot = actual;
    }
  }
  return expectedRoot !== undefined ? recordedRoot === expectedRoot : named;
}

/** Run-owned evidence, not a pointer label, establishes the selected project scope. */
export function runMatchesProjectScope(runDir: string, project?: string, projectRoot?: string): boolean {
  try {
    return runBelongsToProject(runDir, project,
      projectRoot ? normalizePath(realpathSync(projectRoot)) : undefined);
  } catch { return false; }
}

/** Read the newest eligible pointer, including earlier filename formats. */
export function findLatestRunPointer(
  runsDir: string,
  project?: string,
  projectRoot?: string,
): { pointer: LatestRunPointer; activityMs: number } | null {
  const names = new Set<string>();
  if (project) {
    names.add(scopedPointerName(project));
    names.add(`.latest.~${scopeDigest(project)}.json`);
    names.add(`.latest.${project.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    // Older Ask versions used the literal project as a filename.
    if (!/[/\\:*?"<>|\x00-\x1f]/.test(project)) names.add(`.latest.${project}.json`);
  }
  names.add(globalPointerName);
  names.add('.latest.json');
  let latest: { pointer: LatestRunPointer; activityMs: number } | null = null;
  for (const name of names) {
    const path = join(runsDir, name);
    try {
      const pointer = JSON.parse(readFileSync(path, 'utf-8')) as LatestRunPointer | null;
      if (typeof pointer?.run_dir !== 'string' || !pointer.run_dir || !existsSync(pointer.run_dir)) continue;
      if (project && pointer.project !== project) continue;
      if ((project || projectRoot) && !runMatchesProjectScope(pointer.run_dir, project, projectRoot)) continue;
      if (projectRoot && pointer.target_root !== undefined &&
        normalizePath(realpathSync(pointer.target_root)) !== normalizePath(realpathSync(projectRoot))) continue;
      const timestamp = typeof pointer.created_at === 'string' ? Date.parse(pointer.created_at) : NaN;
      const activityMs = Number.isFinite(timestamp) ? timestamp : statSync(path).mtimeMs;
      if (!latest || activityMs > latest.activityMs) latest = { pointer, activityMs };
    } catch { /* Missing or unreadable pointers do not establish a run. */ }
  }
  return latest;
}

function replacePointer(path: string, contents: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Publish pointers for the finalized evidence owned by the caller. */
export function writeLatestRunPointers(
  runDir: string,
  project: string,
  metadata: LatestRunPointerMetadata = {},
  runsDir = BABEL_RUNS_DIR,
): void {
  if (!hasFinalEvidence(runDir)) {
    logDetail(
      `[LATEST_RUN_WARNING] Skipping latest pointer write for incomplete evidence: ${runDir}`,
    );
    return;
  }
  recordLatestRunPointers(runDir, project, metadata, runsDir);
}

/** Record a retained run. Ask's fast failure path can retain only a failure capsule. */
export function recordLatestRunPointers(
  runDir: string,
  project?: string,
  metadata: LatestRunPointerMetadata = {},
  runsDir = BABEL_RUNS_DIR,
): void {
  const payload = {
    run_dir: runDir,
    project: project ?? 'global',
    created_at: new Date().toISOString(),
    ...(metadata.status ? { status: metadata.status } : {}),
    ...(metadata.targetRoot ? { target_root: metadata.targetRoot } : {}),
    ...(metadata.command ? { command: metadata.command } : {}),
    ...(metadata.evidenceComplete !== undefined
      ? { evidence_complete: metadata.evidenceComplete }
      : {}),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    mkdirSync(runsDir, { recursive: true });
    // Keep legacy names read-only. Their raw and normalized keys can alias
    // another project's only pointer, including the old global fallback.
    if (project) replacePointer(join(runsDir, scopedPointerName(project)), serialized);
    replacePointer(join(runsDir, globalPointerName), serialized);
  } catch (err) {
    logDetail(
      `[LATEST_RUN_WARNING] Failed to write latest pointers: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
