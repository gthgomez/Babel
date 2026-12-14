import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

/** Exercise the packaged catalog without a developer's saved model or connection changing routing or price. */
export function isolateChatProfile(t: TestContext): void {
  const root = mkdtempSync(join(tmpdir(), 'babel-chat-profile-'))
  const names = ['BABEL_STATE_DIR', 'BABEL_CONFIG_DIR', 'BABEL_RUNS_DIR', 'BABEL_CACHE_DIR',
    'BABEL_DESKTOP_PROVIDER', 'BABEL_DESKTOP_MODEL_ROUTE', 'BABEL_MODEL_POLICY_PATH', 'BABEL_OFFLINE']
  const previous = names.map(name => [name, process.env[name]] as const)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (const name of names) delete process.env[name]
  process.env['BABEL_STATE_DIR'] = join(root, 'state')
  process.env['BABEL_CONFIG_DIR'] = join(root, 'config')
  process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
  process.env['BABEL_CACHE_DIR'] = join(root, 'cache')
}
