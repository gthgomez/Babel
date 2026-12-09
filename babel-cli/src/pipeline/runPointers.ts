import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hasFinalEvidence } from '../evidence/runEvidence.js';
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

function scopedPointerName(project: string): string {
  // '~' is outside the legacy sanitized alphabet. A digest preserves names
  // that only differ by punctuation or case on case-insensitive filesystems.
  const key = /^[a-z0-9_-]{1,200}$/.test(project)
    ? project
    : `~${createHash('sha256').update(project).digest('hex')}`;
  return `.latest.${key}.json`;
}

/** Read the newest eligible pointer, including earlier filename formats. */
export function findLatestRunPointer(
  runsDir: string,
  project?: string,
): { pointer: LatestRunPointer; activityMs: number } | null {
  const names = new Set<string>();
  if (project) {
    names.add(scopedPointerName(project));
    names.add(`.latest.${project.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    // Older Ask versions used the literal project as a filename.
    if (!/[/\\:*?"<>|\x00-\x1f]/.test(project)) names.add(`.latest.${project}.json`);
  }
  names.add('.latest.json');
  let latest: { pointer: LatestRunPointer; activityMs: number } | null = null;
  for (const name of names) {
    const path = join(runsDir, name);
    try {
      const pointer = JSON.parse(readFileSync(path, 'utf-8')) as LatestRunPointer | null;
      if (typeof pointer?.run_dir !== 'string' || !pointer.run_dir || !existsSync(pointer.run_dir)) continue;
      if (project && pointer.project !== project) continue;
      const timestamp = typeof pointer.created_at === 'string' ? Date.parse(pointer.created_at) : NaN;
      const activityMs = Number.isFinite(timestamp) ? timestamp : statSync(path).mtimeMs;
      if (!latest || activityMs > latest.activityMs) latest = { pointer, activityMs };
    } catch { /* Missing or unreadable pointers do not establish a run. */ }
  }
  return latest;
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
    writeFileSync(join(runsDir, '.latest.json'), serialized, 'utf-8');
    if (project) writeFileSync(join(runsDir, scopedPointerName(project)), serialized, 'utf-8');
  } catch (err) {
    logDetail(
      `[LATEST_RUN_WARNING] Failed to write latest pointers: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
