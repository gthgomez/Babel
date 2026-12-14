// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/** Explicit operator setup for an owned synthetic execution fixture.
 * Callers provide a disposable HOME and state directory. Inspection and denial
 * controls must not call this helper. Use the installed public command so the
 * fixture exercises the same physical-root trust record as a real user.
 */
export function trustSyntheticWorkspace(bin, project, env) {
  for (const [name, value] of Object.entries({ bin, project, HOME: env.HOME, BABEL_STATE_DIR: env.BABEL_STATE_DIR })) {
    assert.ok(typeof value === 'string' && isAbsolute(value), `Synthetic trust setup requires an absolute ${name}`)
  }
  // Windows' native resolver expands a short-name alias to the same path the CLI records.
  const projectRoot = realpathSync.native(project)
  const result = spawnSync(process.execPath, [
    bin, 'trust', '--project-root', project, '--yes', '--json',
  ], { cwd: projectRoot, env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, 'The installed CLI must grant synthetic workspace trust')
  const status = JSON.parse(result.stdout)
  assert.equal(status.trusted, true, 'The installed CLI must confirm workspace trust')
  assert.equal(status.identity.root, projectRoot, 'Trust must bind the exact physical fixture root')
  return { projectRoot, trusted: status.trusted }
}
