import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { hostWindowsSystem32Directory, isResolvedCommandCurrent, resolveCommandExecutable, type ResolvedCommandExecutable } from './authority/commandResolver.js'
import type { PreparedShellInvocation } from './sandboxContainerLifecycle.js'

/** Restricts an ordinary test_run after admission. No request argument can enable or remove it. */
export interface HostCheck {
  root: string
  command: string
  id: string
  files: ReadonlyMap<string, string>
  current: () => boolean
}

const scope = new AsyncLocalStorage<HostCheck>()

/** Bind only this executor invocation to the host's closed input set. */
export function withHostCheck<T>(check: HostCheck | undefined, dispatch: () => T): T {
  return check ? scope.run(check, dispatch) : dispatch()
}

/** Read the additional restrictions at the native launch boundary. */
export function activeHostCheck(): HostCheck | undefined {
  return scope.getStore()
}

// PATHEXT can spell the same installed file as node.EXE. Never accept a
// different Node just because a case-insensitive path comparison succeeded.
function isCurrentNode(node: ResolvedCommandExecutable | null): node is ResolvedCommandExecutable {
  if (!node?.trusted) return false
  if (node.path === process.execPath) return true
  return process.platform === 'win32' && !!node.identity && relative(node.path, process.execPath) === '' &&
    isResolvedCommandCurrent({ ...node, path: process.execPath })
}

/** Explain an unavailable toolchain before attempting dispatch. Launch still
 * resolves the actual child environment and rechecks the pinned identities. */
export function hasHostCheckToolchain(root: string, command: string): boolean {
  const options = { cwd: root, env: process.env, controlledRoots: [root] }
  const node = resolveCommandExecutable('node', options)
  if (!isCurrentNode(node)) return false
  if (!command.startsWith('npm ')) return true
  const npm = resolveCommandExecutable('npm', options)
  return !!npm?.trusted && npm.path.endsWith('/npm/bin/npm-cli.js')
}

/**
 * Never re-open mutable project scripts after the last authorization check.
 * Only previously validated ESM files with static relative imports can run in
 * this projection. No package installation, credentials, user npm config, or
 * executable lookup in repository-controlled directories.
 */
export function stageHostCheck(
  check: HostCheck, prepared: PreparedShellInvocation, id: string | undefined,
): { invocation: PreparedShellInvocation; remove: () => void } | undefined {
  if (check.id !== id || prepared.canonicalHostCwd !== check.root || prepared.ownedContainerName ||
      prepared.commandArgv?.join(' ') !== check.command || !prepared.nativeHostExecutable ||
      !prepared.validateExecutable?.() || !check.current()) return
  const node = resolveCommandExecutable('node', { cwd: check.root, env: prepared.env, controlledRoots: [check.root] })
  if (!isCurrentNode(node)) return
  const npm = check.command.startsWith('npm ')
  if (npm) {
    if (process.platform === 'win32' || !prepared.nativeHostExecutable.endsWith('/npm/bin/npm-cli.js')) return
  } else if (!check.command.startsWith('node --test ') ||
      (prepared.nativeHostExecutable !== node.path && prepared.nativeHostExecutable !== process.execPath) ||
      prepared.commandArgv.some(arg => !arg || /\s/.test(arg))) return
  const parent = realpathSync.native(tmpdir())
  // The owned Windows supervisor passes an exact environment block, unlike
  // libuv which fills in SystemRoot. Node needs the system directory at startup.
  const system32 = hostWindowsSystem32Directory()
  if (process.platform === 'win32' && (!system32 || !isAbsolute(system32))) return
  const fromRoot = relative(check.root, parent)
  if (parent.includes(delimiter) || dirname(node.path).includes(delimiter) ||
      !(isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep))) return
  const stage = mkdtempSync(join(parent, 'babel-node-check-'))
  const remove = () => rmSync(stage, { recursive: true, force: true })
  try {
    const cwd = join(stage, 'project')
    for (const [name, contents] of check.files) {
      const file = join(cwd, name)
      if (relative(cwd, file).split(sep).join('/') !== name || name.startsWith('..')) throw new Error('Invalid host check path')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, contents, { flag: 'wx', mode: 0o400 })
    }
    // npm prepends ancestor node_modules/.bin paths even to an empty PATH.
    if (npm) {
      mkdirSync(join(cwd, 'node_modules/.bin'), { recursive: true })
      symlinkSync(node.path, join(cwd, 'node_modules/.bin/node'))
    }
    const invocation = {
      ...prepared, cwd, canonicalHostCwd: cwd,
      // A direct Node check needs neither cmd.exe nor a package-manager shim.
      ...(!npm ? { executable: node.path, args: prepared.commandArgv.slice(1) } : {}),
      env: {
        PATH: dirname(node.path), HOME: stage, TMPDIR: stage,
        ...(process.platform === 'win32' && system32
          ? { SystemRoot: dirname(system32), TMP: stage, TEMP: stage, USERPROFILE: stage } : {}),
        npm_config_userconfig: join(stage, 'user.npmrc'), npm_config_globalconfig: join(stage, 'global.npmrc'),
        npm_config_ignore_scripts: 'true', npm_config_workspaces: 'false', NODE_OPTIONS: '--max-old-space-size=192',
        npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_script_shell: '/bin/sh',
      },
      validateExecutable: () => prepared.validateExecutable!() && isResolvedCommandCurrent(node) && check.current(),
    }
    return { invocation, remove }
  } catch (error) {
    remove()
    throw error
  }
}
