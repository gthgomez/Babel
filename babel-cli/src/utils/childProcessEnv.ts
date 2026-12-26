import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Run an independent grader with an empty user profile and explicit process environment. */
// A nested node --test inheriting NODE_TEST_CONTEXT can exit successfully
// without running its assertions. Do not pass credentials, runtime preload
// flags or the user's npm, Git and provider configuration to fixture code.
export function runIndependentVerifier(command: string, args: readonly string[],
    options: Omit<SpawnSyncOptionsWithStringEncoding, 'env'>): SpawnSyncReturns<string> {
  const home = mkdtempSync(join(tmpdir(), 'babel-grader-'))
  try {
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', npm_config_update_notifier: 'false' }
    for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TMP', 'TEMP', 'TMPDIR', 'LANG']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    return spawnSync(command, args, { ...options, env })
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 4 })
  }
}
