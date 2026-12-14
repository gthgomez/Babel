/** Operator-owned project trust for CLI invocations; never a grant of task effects. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { resolveRuntimeWorkspaceTrustRoot } from './runtimePaths.js'
import { canonicalizeContained } from '../bridge/workspaceBound.js'
import { resolveHostGit, assertHostGitCurrent } from '../authority/hostGit.mjs'
import { getSafeEnv } from '../utils/safeEnv.js'
import { parseCommandArgv } from '../utils/commandArgv.js'

export interface WorkspaceIdentity {
  root: string
  id: string
}

export interface WorkspaceTrustStatus {
  identity: WorkspaceIdentity
  trusted: boolean
  revision: string | null
}

interface TrustRecord {
  schemaVersion: 1
  root: string
  identity: string
  revision: string
  trusted: boolean
}

interface TrustScope {
  env: NodeJS.ProcessEnv
  accepted: Map<string, WorkspaceTrustStatus>
  declined: Set<string>
  pending: Map<string, Promise<void>>
  confirm: (identity: WorkspaceIdentity) => Promise<boolean>
  executionGrant?: WorkspaceExecutionGrant
}

const scope = new AsyncLocalStorage<TrustScope>()
/** Supplied by an admitted runtime task, never by model tool arguments. */
export interface WorkspaceExecutionOwner {
  readonly taskId: string
  readonly root: string
  readonly isCurrent: () => boolean
}

/** An opaque, invocation-local conjunction of task admission and physical trust. */
export interface WorkspaceExecutionGrant {
  readonly taskId: string
  readonly root: string
  readonly trustRevision: string
}

export class WorkspaceExecutionChangedError extends Error {
  constructor() {
    super('WORKSPACE_EXECUTION_CHANGED: Task ownership, physical workspace or trust changed before execution.')
    this.name = 'WorkspaceExecutionChangedError'
  }
}

const executionGrants = new WeakMap<WorkspaceExecutionGrant, {
  scope: TrustScope
  identity: WorkspaceIdentity
  isCurrent: () => boolean
  argv: readonly string[]
}>()
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const pathKey = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path

function directoryIdentity(path: string): { path: string; device: string; inode: string; createdNs: string } {
  const canonical = realpathSync.native(path)
  const info = lstatSync(canonical, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Workspace identity is unavailable.')
  return { path: canonical, device: String(info.dev), inode: String(info.ino), createdNs: String(info.birthtimeNs) }
}

function checkedText(path: string, maxBytes: number): string {
  const before = lstatSync(path)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes) throw new Error('Unsafe workspace trust input.')
  const fd = openSync(path, 'r')
  try {
    const opened = fstatSync(fd)
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error('Workspace trust input changed.')
    const bytes = readFileSync(fd)
    const after = fstatSync(fd)
    const current = lstatSync(path)
    if (bytes.length !== before.size || bytes.length > maxBytes || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) {
      throw new Error('Workspace trust input changed.')
    }
    return bytes.toString('utf8')
  } finally { closeSync(fd) }
}

/** Observe directory and Git metadata without executing any code from the project. */
export function inspectWorkspaceIdentity(root: string): WorkspaceIdentity {
  const directory = directoryIdentity(resolve(root))
  let current = directory.path
  let repository: unknown = null
  for (let depth = 0; depth < 128; depth += 1) {
    const marker = join(current, '.git')
    let info
    try { info = lstatSync(marker) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Workspace repository identity is unavailable.')
    }
    if (info) {
      if (info.isSymbolicLink()) throw new Error('Workspace repository identity is ambiguous.')
      let gitDirectory = marker
      if (info.isFile()) {
        const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(checkedText(marker, 4096))
        if (!match) throw new Error('Workspace repository identity is ambiguous.')
        gitDirectory = resolve(current, match[1]!)
      } else if (!info.isDirectory()) throw new Error('Workspace repository identity is ambiguous.')
      const git = directoryIdentity(gitDirectory)
      const commonFile = join(git.path, 'commondir')
      let common = git
      if (existsSync(commonFile)) {
        const name = checkedText(commonFile, 4096).trimEnd()
        if (!name || /[\r\n\0]/.test(name)) throw new Error('Workspace repository identity is ambiguous.')
        common = directoryIdentity(resolve(git.path, name))
      }
      // Git configuration can redirect the working tree without replacing
      // .git. Ask a pinned host Git for metadata, with hooks, optional helpers,
      // user configuration and lazy fetching disabled. No project code runs.
      const env = Object.fromEntries(Object.entries(getSafeEnv()).filter(([name]) => !/^GIT_/i.test(name)))
      const executable = resolveHostGit(directory.path, env)
      assertHostGitCurrent(executable)
      const result = spawnSync(executable.path, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], {
        cwd: directory.path, encoding: 'utf8', timeout: 3000, maxBuffer: 16384, windowsHide: true,
        env: { ...env, LC_ALL: 'C', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
      })
      const paths = result.stdout?.trimEnd().split(/\r?\n/) ?? []
      if (result.error || result.status !== 0 || paths.length !== 3 || paths.some(path => !isAbsolute(path))) throw new Error('Workspace repository identity could not be verified.')
      const observed = { root: directoryIdentity(paths[0]!), git: directoryIdentity(paths[1]!), common: directoryIdentity(paths[2]!) }
      if (!within(observed.root.path, directory.path) || digest(observed.git) !== digest(git) || digest(observed.common) !== digest(common)) throw new Error('Workspace Git configuration changed the physical project binding.')
      repository = observed
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
    if (depth === 127) throw new Error('Workspace repository identity exceeds inspection limits.')
  }
  return { root: directory.path, id: digest({ root: directory.path, directory, repository }) }
}

function within(parent: string, child: string): boolean {
  const rel = relative(pathKey(parent), pathKey(child))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function recordPath(identity: WorkspaceIdentity, env: NodeJS.ProcessEnv, create = false): string {
  const state = resolveRuntimeWorkspaceTrustRoot(env)
  // A missing state directory can still have an aliased parent inside the project.
  const physicalState = canonicalizeContained(state)
  if (within(identity.root, physicalState)) throw new Error('Workspace trust must be stored outside the project. Select a project directory rather than your user-state directory.')
  if (create) {
    mkdirSync(physicalState, { recursive: true, mode: 0o700 })
    if (realpathSync.native(state) !== physicalState) throw new Error('Unsafe workspace trust storage.')
  }
  const directory = join(physicalState, 'workspace-trust')
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (existsSync(directory)) {
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || pathKey(realpathSync.native(directory)) !== pathKey(directory)) throw new Error('Unsafe workspace trust storage.')
  }
  return join(directory, `${digest(pathKey(identity.root))}.json`)
}

function readRecord(path: string): TrustRecord | null {
  let text: string
  try { text = checkedText(path, 8192) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const value = JSON.parse(text) as Partial<TrustRecord>
  if (value.schemaVersion !== 1 || typeof value.root !== 'string' || !isAbsolute(value.root) ||
      typeof value.identity !== 'string' || !/^[a-f0-9]{64}$/.test(value.identity) ||
      typeof value.revision !== 'string' || !/^[a-f0-9-]{36}$/.test(value.revision) || typeof value.trusted !== 'boolean') {
    throw new Error('Invalid workspace trust record. Revoke this project trust before granting it again.')
  }
  return value as TrustRecord
}

/** Inspect current trust without creating files or requesting permission. */
export function inspectWorkspaceTrust(root: string, env: NodeJS.ProcessEnv = process.env): WorkspaceTrustStatus {
  const identity = inspectWorkspaceIdentity(root)
  const record = readRecord(recordPath(identity, env))
  return { identity, trusted: record?.root === identity.root && record.identity === identity.id && record.trusted,
    revision: record?.revision ?? null }
}

function writeRecord(identity: WorkspaceIdentity, trusted: boolean, env: NodeJS.ProcessEnv, expected?: WorkspaceTrustStatus): WorkspaceTrustStatus {
  const path = recordPath(identity, env, true)
  const lock = `${path}.lock`
  const fd = openSync(lock, 'wx', 0o600)
  const temporary = `${path}.${randomUUID()}.next`
  try {
    const currentIdentity = inspectWorkspaceIdentity(identity.root)
    if (currentIdentity.id !== identity.id) throw new Error('Workspace identity changed while confirming trust.')
    if (expected) {
      const current = readRecord(path)
      if ((current?.revision ?? null) !== expected.revision || expected.identity.id !== identity.id) throw new Error('Workspace trust changed while confirming. Inspect this project again.')
    }
    const record: TrustRecord = { schemaVersion: 1, root: identity.root, identity: identity.id, trusted, revision: randomUUID() }
    const output = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(output, JSON.stringify(record)); fsyncSync(output) } finally { closeSync(output) }
    renameSync(temporary, path)
    return { identity, trusted, revision: record.revision }
  } finally {
    closeSync(fd)
    try { unlinkSync(temporary) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    unlinkSync(lock)
  }
}

/** Grant only the exact physical identity the operator just inspected. */
export function grantWorkspaceTrust(expected: WorkspaceTrustStatus, env: NodeJS.ProcessEnv = process.env): WorkspaceTrustStatus {
  return writeRecord(expected.identity, true, env, expected)
}

/** Revoke the selected physical root, including an invalid or absent previous grant. */
export function revokeWorkspaceTrust(root: string, env: NodeJS.ProcessEnv = process.env): WorkspaceTrustStatus {
  return writeRecord(inspectWorkspaceIdentity(root), false, env)
}

/** Compensate one observed grant without revoking a later decision or a replacement workspace. */
export function revokeWorkspaceTrustIfCurrent(expected: WorkspaceTrustStatus, env: NodeJS.ProcessEnv = process.env): WorkspaceTrustStatus {
  if (!expected?.trusted || !expected.revision) throw new Error('An exact workspace trust grant receipt is required for compensation.')
  return writeRecord(expected.identity, false, env, expected)
}

function trustRequired(root: string): Error {
  return new Error(`WORKSPACE_TRUST_REQUIRED: Code execution requires trust for ${root}. Inspect this project, then run babel-harness trust --project-root ${JSON.stringify(root)} --yes. To revoke it, use the same command with --revoke.`)
}

/** Ask once before first code execution; closed stdin never implies consent. */
export async function confirmWorkspaceTrust(identity: WorkspaceIdentity): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false
  const { InputCoordinator, withExclusiveTerminalSurface } = await import('../ui/inputCoordinator.js')
  const { ConfirmDialog } = await import('../ui/dialog.js')
  return InputCoordinator.getInstance().withLock('jit', () => withExclusiveTerminalSurface('workspace-trust', () => ConfirmDialog.show({
    title: 'Trust project code execution?',
    message: `${identity.root}\nRoutine project commands may run on this computer. Task limits and consequential-action approvals still apply.`,
    confirmLabel: 'Trust project', rejectLabel: 'Keep inspecting', danger: true,
  })))
}

/**
 * Scope a product CLI invocation. Programmatic executor embeddings remain the
 * host caller's responsibility; this scope is never inferred from environment.
 */
export function withWorkspaceTrust<T>(run: () => T, options: {
  env?: NodeJS.ProcessEnv
  confirm?: (identity: WorkspaceIdentity) => Promise<boolean>
} = {}): T {
  return scope.run({ env: { ...(options.env ?? process.env) }, accepted: new Map(), declined: new Set(), pending: new Map(),
    confirm: options.confirm ?? confirmWorkspaceTrust }, run)
}

function currentStatus(active: TrustScope, root: string): WorkspaceTrustStatus {
  const status = inspectWorkspaceTrust(root, active.env)
  const accepted = active.accepted.get(pathKey(resolve(root)))
  const desktopRevision = active.env['BABEL_DESKTOP_IPC'] === '1' ? active.env['BABEL_DESKTOP_WORKSPACE_TRUST_REVISION'] : undefined
  if ((desktopRevision !== undefined && (!status.trusted || status.revision !== desktopRevision)) ||
      (accepted && (status.identity.id !== accepted.identity.id || status.revision !== accepted.revision || !status.trusted))) {
    throw new Error('WORKSPACE_TRUST_CHANGED: Project identity or trust changed. Execution stopped; inspect the project before starting a new invocation.')
  }
  return status
}

/** Async command admission can obtain one root-bound operator decision. */
export async function authorizeWorkspaceExecution(root: string): Promise<void> {
  const active = scope.getStore()
  if (!active) return
  const key = pathKey(resolve(root))
  const pending = active.pending.get(key)
  if (pending) return pending
  const work = (async (): Promise<void> => {
    let status = currentStatus(active, root)
    if (!status.trusted) {
      if (active.declined.has(key)) throw trustRequired(status.identity.root)
      if (!(await active.confirm(status.identity))) { active.declined.add(key); throw trustRequired(status.identity.root) }
      status = grantWorkspaceTrust(status, active.env)
    }
    active.accepted.set(key, status)
    assertWorkspaceExecutionTrust(root)
  })()
  active.pending.set(key, work)
  try { await work } finally { active.pending.delete(key) }
}

/**
 * Capture the existing once-per-workspace trust decision for an admitted task.
 * No active product invocation means no grant; an environment/profile value or
 * a structurally similar object cannot create one. Callers keep task ceilings.
 */
export async function captureWorkspaceExecutionGrant(owner: WorkspaceExecutionOwner, command: string): Promise<WorkspaceExecutionGrant | null> {
  const active = scope.getStore()
  if (!active || !owner.taskId.trim() || !owner.isCurrent()) return null
  // Bind exactly one argv before trust can yield. This parser is also used by
  // the native dispatcher; quoted code is data, unquoted operators stay denied.
  const argv = parseCommandArgv(command, process.platform, { rejectUnquotedOperators: true })
  await authorizeWorkspaceExecution(owner.root)
  if (scope.getStore() !== active || !owner.isCurrent()) throw new WorkspaceExecutionChangedError()
  const status = currentStatus(active, owner.root)
  if (!status.trusted || !status.revision) throw trustRequired(owner.root)
  const grant = Object.freeze({ taskId: owner.taskId, root: status.identity.root, trustRevision: status.revision })
  executionGrants.set(grant, { scope: active, identity: status.identity, isCurrent: owner.isCurrent, argv })
  return grant
}

/** Check opaque ownership, the current task, persisted revocation and physical root. */
export function isWorkspaceExecutionGrantCurrent(grant: WorkspaceExecutionGrant, root: string, command?: string | readonly string[]): boolean {
  const active = scope.getStore()
  const issued = executionGrants.get(grant)
  if (!active || !issued || active.accepted !== issued.scope.accepted) return false
  try {
    if (!issued.isCurrent()) return false
    if (command !== undefined) {
      const argv = typeof command === 'string'
        ? parseCommandArgv(command, process.platform, { rejectUnquotedOperators: true }) : command
      if (argv.length !== issued.argv.length || argv.some((arg, index) => arg !== issued.argv[index])) return false
    }
    const status = currentStatus(active, root)
    return status.trusted && status.revision === grant.trustRevision &&
      status.identity.id === issued.identity.id && pathKey(status.identity.root) === pathKey(grant.root)
  } catch { return false }
}

/** Native validators may admit literal code arguments only for this exact granted invocation. */
export function hasWorkspaceExecutionGrant(root: string, command: string): boolean {
  const grant = scope.getStore()?.executionGrant
  return grant !== undefined && isWorkspaceExecutionGrantCurrent(grant, root, command)
}

/** Keep the witness through this invocation, then retire it for inherited async descendants. */
export function withWorkspaceExecutionGrant<T>(grant: WorkspaceExecutionGrant, run: () => T): T {
  const active = scope.getStore()
  if (!active || !isWorkspaceExecutionGrantCurrent(grant, grant.root)) {
    throw new WorkspaceExecutionChangedError()
  }
  const retire = (): void => { executionGrants.delete(grant) }
  try {
    const result = scope.run({ ...active, executionGrant: grant }, run)
    if (result !== null && (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as { then?: unknown }).then === 'function') {
      return Promise.resolve(result).finally(retire) as T
    }
    retire()
    return result
  } catch (error) {
    retire()
    throw error
  }
}

/** Recheck persisted revocation and physical identity immediately before every spawn. */
export function assertWorkspaceExecutionTrust(root: string, argv?: readonly string[]): void {
  const active = scope.getStore()
  if (!active) return
  if (active.executionGrant && !isWorkspaceExecutionGrantCurrent(active.executionGrant, root, argv)) {
    throw new WorkspaceExecutionChangedError()
  }
  const status = currentStatus(active, root)
  if (!status.trusted) throw trustRequired(status.identity.root)
  active.accepted.set(pathKey(resolve(root)), status)
}
