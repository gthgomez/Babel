/**
 * Baseline-red demanded verifier witness.
 *
 * "Fix the failing test. Run npm test before completing." states no literal
 * expected value; the demanded verifier itself defines the acceptance
 * condition. Certify that goal only when the *frozen* demanded verifier was
 * demonstrably red on the baseline tree and green on the candidate revision,
 * with frozen inputs intact. A weak verifier that is already green on the
 * baseline never earns this witness.
 *
 * The baseline probe runs in a bounded disposable snapshot of the baseline
 * tree, never in the live workspace: it cannot consume the task's execution
 * allowance or leave side effects before the model starts.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Canonical } from '../acceptance/canonical.js'
import { stripNestedTestContext } from '../utils/childProcessEnv.js'

export const BASELINE_RED_VERIFIER_TARGET_PREFIX = 'babel:baseline-red-verifier:v1:'

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'runs', 'artifacts',
  'runtime', 'vendor', '.next', '.turbo', '.cache',
])
const MAX_FILES = 400
const MAX_FILE_BYTES = 2_000_000

function removeSnapshot(snapshot: string): void {
  try {
    rmSync(snapshot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // Best-effort cleanup: Windows can briefly retain a handle after a child
    // shell exits. Admission and verifier results must not fail on cleanup.
  }
}

function copyBaselineSnapshot(projectRoot: string): string | null {
  let snapshot: string
  try { snapshot = mkdtempSync(join(tmpdir(), 'babel-baseline-verify-')) } catch { return null }
  try {
    let count = 0
    const pending: string[] = ['']
    while (pending.length > 0 && count < MAX_FILES) {
      const relative = pending.pop()!
      const source = relative ? join(projectRoot, relative) : projectRoot
      let entries
      try { entries = readdirSync(source, { withFileTypes: true }) } catch { removeSnapshot(snapshot); return null }
      for (const entry of entries) {
        if (entry.name === 'node_modules' && !relative) {
          try { symlinkSync(join(projectRoot, 'node_modules'), join(snapshot, 'node_modules'), 'dir') } catch { /* optional */ }
          continue
        }
        if (entry.isSymbolicLink()) continue
        const child = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) pending.push(child)
          continue
        }
        if (!entry.isFile() || count >= MAX_FILES) continue
        try {
          if (statSync(join(source, entry.name)).size > MAX_FILE_BYTES) continue
          mkdirSync(join(snapshot, child, '..'), { recursive: true })
          copyFileSync(join(source, entry.name), join(snapshot, child))
          count += 1
        } catch { /* fail closed on unreadable file */ }
      }
    }
    if (count === 0) { removeSnapshot(snapshot); return null }
    return snapshot
  } catch {
    removeSnapshot(snapshot)
    return null
  }
}

/** Probe the explicitly demanded verifier once on an isolated baseline snapshot. */
export function observeBaselineRedVerifier(
  projectRoot: string,
  command: string,
): { target: string; exitCode: number | null; digest: string } | null {
  const snapshot = copyBaselineSnapshot(projectRoot)
  if (!snapshot) return null
  try {
    const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh'
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
    const result = spawnSync(shell, args, {
      cwd: snapshot,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 512_000,
      env: stripNestedTestContext(),
    })
    if (result.error || result.status === 0 || result.status === null) return null
    const digest = createHash('sha256')
      .update(result.stdout ?? '')
      .update('\0')
      .update(result.stderr ?? '')
      .digest('hex')
    const target = BASELINE_RED_VERIFIER_TARGET_PREFIX + sha256Canonical({ command, digest })
    return { target, exitCode: result.status, digest }
  } finally {
    try {
      rmSync(snapshot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // A just-exited shell descendant may still hold a handle on Windows.
      // Cleanup must never turn an otherwise valid admission into a failure.
    }
  }
}
