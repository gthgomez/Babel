import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import {
  accessSync, closeSync, constants, fchmodSync, fsyncSync, fstatSync, linkSync,
  lstatSync, openSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync,
  type BigIntStats,
} from 'node:fs'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { acquireEffectDirectoryAnchors, type EffectDirectoryAnchors } from './executor/effectDirectoryAnchors.js'
import { captureEffectParentIdentity, resolveOwnedEffectPath, type EffectParentIdentity } from './executor/effectPathIdentity.js'
import type { TrustedFileCreationEvidence } from './sandboxFileWrites.js'

export interface OwnedFileReplacementBinding {
  readonly projectRoot: string
  readonly targetPath: string
  readonly intendedContent: string
  readonly ownership: { readonly device: string; readonly inode: string; readonly expectedContent: string }
  readonly runDir: string
  readonly isCurrent: () => boolean
}

interface ReplacementScope {
  readonly operation: 'replace' | 'remove' | 'create';
  readonly binding: OwnedFileReplacementBinding
  readonly physicalRoot: string
  readonly rootIdentity: BigIntStats
  readonly targetParent: EffectParentIdentity
  readonly captureParent: EffectParentIdentity
  readonly capturePath: string
  readonly anchors: EffectDirectoryAnchors
  readonly targetAnchor: string
  readonly captureAnchor: string
  active: boolean
  consumed: boolean
  captured: boolean
}

const replacements = new AsyncLocalStorage<ReplacementScope>()

export class OwnedFileReplacementError extends Error {
  readonly retainedCaptures: readonly string[]
  readonly retainedArtifacts: readonly string[]
  constructor(message: string, captures: readonly string[], stagedPath?: string) {
    super(message + (captures.length ? ` Original capture retained at ${captures.join(', ')}; inspect it before recovery.` : '') +
      (stagedPath ? ` Private replacement bytes retained at ${stagedPath}.` : ''))
    this.name = 'OwnedFileReplacementError'
    this.retainedCaptures = Object.freeze([...captures])
    this.retainedArtifacts = Object.freeze([...captures, ...(stagedPath ? [stagedPath] : [])])
  }
}

type FaultPhase = 'before_capture' | 'after_capture' | 'before_write' | 'after_write' | 'before_publish' | 'after_publish'
type FaultContext = { targetPath: string; capturePath: string; fd?: number }
let testFault: ((phase: FaultPhase, context: FaultContext) => void) | undefined

/** Boundary fault injection; production callers never obtain this through a tool schema. */
export function __testOnlySetOwnedFileReplacementFault(
  hook: ((phase: FaultPhase, context: FaultContext) => void) | null,
): void {
  testFault = hook ?? undefined
}

function fail(message: string): never {
  throw new Error(`OWNED_FILE_REPLACEMENT: ${message}`)
}

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function writeFully(fd: number, bytes: Buffer): void {
  let offset = 0
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, offset)
    if (count === 0) fail('Replacement write made no progress.')
    offset += count
  }
}

/** A killed process must leave a discoverable original-to-capture mapping.
 * This is recovery evidence only; it never authorizes automatic replay. */
function persistCaptureMapping(scope: ReplacementScope): void {
  const metadata = {
    schemaVersion: 1, state: 'prepared', operation: scope.operation, originalPath: scope.binding.targetPath,
    physicalProject: { path: scope.physicalRoot, device: String(scope.rootIdentity.dev), inode: String(scope.rootIdentity.ino) },
    expectedFile: { device: scope.binding.ownership.device, inode: scope.binding.ownership.inode,
      sha256: createHash('sha256').update(scope.binding.ownership.expectedContent, 'utf8').digest('hex') },
    ...(scope.operation !== 'remove'
      ? { intendedSha256: createHash('sha256').update(scope.binding.intendedContent, 'utf8').digest('hex'),
          replacementPath: join(dirname(scope.capturePath), 'replacement') }
      : { intendedAbsent: true }),
    capturePath: scope.capturePath,
    ...(scope.operation === 'create' ? { expectedAbsent: true } : {}),
  }
  const metadataPath = scope.anchors.path(join(dirname(scope.capturePath), 'replacement.json'))
  const fd = openSync(metadataPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    writeFully(fd, Buffer.from(JSON.stringify(metadata) + '\n', 'utf8'))
    fsyncSync(fd)
  } finally { closeSync(fd) }
  if (process.platform !== 'win32') {
    const directory = openSync(dirname(scope.captureAnchor), constants.O_RDONLY)
    try { fsyncSync(directory) } finally { closeSync(directory) }
  }
}

function assertCurrent(scope: ReplacementScope): void {
  if (!scope.active || !scope.binding.isCurrent()) fail('Task ownership expired before the replacement settled.')
  const root = lstatSync(scope.physicalRoot, { bigint: true })
  if (!root.isDirectory() || root.isSymbolicLink() || !sameIdentity(root, scope.rootIdentity) ||
      realpathSync(scope.binding.projectRoot) !== scope.physicalRoot) fail('Physical project root changed.')
  resolveOwnedEffectPath(scope.binding.targetPath, scope.targetParent)
  resolveOwnedEffectPath(scope.capturePath, scope.captureParent)
}

/** Read only an already identified regular inode, never a replacement or symlink. */
function readExpectedFile(
  path: string, ownership: OwnedFileReplacementBinding['ownership'],
): BigIntStats {
  const named = lstatSync(path, { bigint: true })
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n ||
      String(named.dev) !== ownership.device || String(named.ino) !== ownership.inode) {
    fail('File identity no longer matches the task-created file.')
  }
  const expected = Buffer.from(ownership.expectedContent, 'utf8')
  if (named.size !== BigInt(expected.length)) fail('File bytes changed since the task wrote them.')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!sameIdentity(opened, named) || !opened.isFile() || opened.nlink !== 1n ||
        opened.size !== named.size || opened.mode !== named.mode ||
        opened.mtimeNs !== named.mtimeNs || opened.ctimeNs !== named.ctimeNs) {
      fail('File identity changed while opening the owned file.')
    }
    const bytes = Buffer.alloc(expected.length)
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (count === 0) fail('File bytes changed while reading the owned file.')
      offset += count
    }
    const after = fstatSync(fd, { bigint: true })
    const stillNamed = lstatSync(path, { bigint: true })
    if (!sameIdentity(after, opened) || !sameIdentity(stillNamed, opened) || !stillNamed.isFile() ||
        after.nlink !== 1n || after.size !== opened.size || after.mode !== opened.mode ||
        after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || !bytes.equals(expected)) {
      fail('File bytes or identity changed since the task wrote them.')
    }
    return after
  } finally { closeSync(fd) }
}

/** Retained originals must be disclosed by the caller; they are never silently removed. */
export function getOwnedFileReplacementCapturePaths(): readonly string[] {
  const scope = replacements.getStore()
  return scope?.captured ? [scope.capturePath] : []
}

/** Rollback protection remains applicable after cancellation; this grants no write authority. */
export function getOwnedFileReplacementTarget(): string | undefined {
  return replacements.getStore()?.binding.targetPath
}

/** Bind host-attested creation ownership to one exact write and its active task. */
export async function withOwnedFileReplacement<T>(
  binding: OwnedFileReplacementBinding, run: () => Promise<T>,
): Promise<T> {
  return withOwnedFileScope(binding, 'replace', run)
}

/** Explicit Undo of a host-attested creation retains its inode rather than unlinking it. */
export async function captureOwnedFileForRemoval(
  binding: Omit<OwnedFileReplacementBinding, 'intendedContent'>, validateTarget: () => void,
): Promise<{ capturePaths: readonly string[] }> {
  return withOwnedFileScope({ ...binding, intendedContent: '' }, 'remove', async () => {
    if (!mutateOwnedFileIfScoped(binding.targetPath, '', validateTarget, () => {}, 'remove')) fail('Owned removal scope unavailable.')
    return { capturePaths: getOwnedFileReplacementCapturePaths() }
  })
}

/** The caller must own a witnessed absent postimage; publication itself stays exclusive. */
export async function restoreOwnedFileToWitnessedAbsence(
  binding: OwnedFileReplacementBinding, mode: number, validateTarget: () => void,
): Promise<TrustedFileCreationEvidence> {
  return withOwnedFileScope(binding, 'create', async () => {
    let created: TrustedFileCreationEvidence | undefined
    if (!mutateOwnedFileIfScoped(binding.targetPath, binding.intendedContent, validateTarget,
      evidence => { created = evidence }, 'create', mode) || !created) fail('Exclusive restoration did not settle.')
    return created
  })
}

async function withOwnedFileScope<T>(
  binding: OwnedFileReplacementBinding, operation: ReplacementScope['operation'], run: () => Promise<T>,
): Promise<T> {
  if (![binding.projectRoot, binding.targetPath, binding.runDir].every(isAbsolute)) {
    fail('Project root, target and run directory must be explicit absolute paths.')
  }
  if (!binding.isCurrent()) fail('Task ownership expired before replacement admission.')
  const admitted: OwnedFileReplacementBinding = Object.freeze({
    ...binding, projectRoot: resolve(binding.projectRoot), targetPath: resolve(binding.targetPath),
    runDir: resolve(binding.runDir), ownership: Object.freeze({ ...binding.ownership }),
  })
  const physicalRoot = realpathSync(admitted.projectRoot)
  const rootIdentity = lstatSync(physicalRoot, { bigint: true })
  if (!rootIdentity.isDirectory() || rootIdentity.isSymbolicLink()) fail('Project root is not a physical directory.')
  const targetParent = captureEffectParentIdentity(admitted.targetPath)
  if (targetParent.relativeParent?.length) fail('The owned file parent must already exist.')
  const ownedTarget = resolveOwnedEffectPath(admitted.targetPath, targetParent)
  const targetRelative = relative(physicalRoot, ownedTarget)
  if (!targetRelative || targetRelative === '..' || targetRelative.startsWith('..' + sep) || isAbsolute(targetRelative)) {
    fail('The owned file is outside the admitted physical project.')
  }
  await mkdir(admitted.runDir, { recursive: true, mode: 0o700 })
  const evidenceRoot = realpathSync(admitted.runDir)
  const evidenceParent = captureEffectParentIdentity(join(admitted.runDir, 'entry'))
  const evidenceStat = lstatSync(evidenceRoot, { bigint: true })
  if (String(evidenceStat.dev) !== targetParent.device) {
    fail('Run evidence is on another volume. Set BABEL_RUNS_DIR to private storage on the project volume, or supply a same-volume runDir before retrying; the target was not changed.')
  }
  const captureDirectory = await mkdtemp(join(evidenceRoot, 'owned-file-replacement-'))
  const capturePath = join(captureDirectory, 'original')
  let anchors: EffectDirectoryAnchors | undefined
  let scope: ReplacementScope | undefined
  try {
    resolveOwnedEffectPath(join(admitted.runDir, 'entry'), evidenceParent)
    const captureParent = captureEffectParentIdentity(capturePath)
    anchors = await acquireEffectDirectoryAnchors([dirname(ownedTarget), captureDirectory])
    scope = {
      binding: admitted, operation, physicalRoot, rootIdentity, targetParent, captureParent, capturePath, anchors,
      targetAnchor: anchors.path(ownedTarget), captureAnchor: anchors.path(capturePath),
      active: true, consumed: false, captured: false,
    }
    assertCurrent(scope)
    return await replacements.run(scope, run)
  } finally {
    if (scope) scope.active = false
    await anchors?.release()
    if (!scope?.captured) {
      try { rmdirSync(captureDirectory) } catch { /* Never remove a nonempty or changed capture directory. */ }
    }
  }
}

/**
 * Called only at the synchronous filesystem boundary. Return false solely when
 * no host-owned scope exists. A scoped mismatch must never fall back to truncation.
 */
export function replaceOwnedFileIfScoped(
  targetPath: string, content: string, validateTarget: () => void,
  onCreated: (evidence: TrustedFileCreationEvidence) => void,
): boolean {
  return mutateOwnedFileIfScoped(targetPath, content, validateTarget, onCreated, 'replace')
}

function mutateOwnedFileIfScoped(
  targetPath: string, content: string, validateTarget: () => void,
  onCreated: (evidence: TrustedFileCreationEvidence) => void, operation: ReplacementScope['operation'],
  creationMode?: number,
): boolean {
  const scope = replacements.getStore()
  if (!scope) return false
  if (!isAbsolute(targetPath) || resolve(targetPath) !== scope.binding.targetPath ||
      content !== scope.binding.intendedContent || scope.consumed || operation !== scope.operation) fail('Write does not match its single-use owned replacement scope.')
  scope.consumed = true
  let capturedIdentity: BigIntStats | undefined
  let destination: number | undefined
  let stagedPath: string | undefined
  try {
    assertCurrent(scope)
    validateTarget()
    assertCurrent(scope)
    let publicationMode: number
    if (operation === 'create') {
      if (creationMode === undefined) fail('Restoration permissions are unavailable.')
      try { lstatSync(scope.targetAnchor); fail('The witnessed absent target is now occupied; it was preserved.') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      publicationMode = creationMode & 0o777
      persistCaptureMapping(scope)
    } else {
      const original = readExpectedFile(scope.targetAnchor, scope.binding.ownership)
      accessSync(scope.targetAnchor, constants.W_OK)
      publicationMode = Number(original.mode & 0o777n)
      persistCaptureMapping(scope)
      testFault?.('before_capture', { targetPath, capturePath: scope.capturePath })
      assertCurrent(scope)
      renameSync(scope.targetAnchor, scope.captureAnchor)
      scope.captured = true
      capturedIdentity = lstatSync(scope.captureAnchor, { bigint: true })
      testFault?.('after_capture', { targetPath, capturePath: scope.capturePath })
      assertCurrent(scope)
      const captured = readExpectedFile(scope.captureAnchor, scope.binding.ownership)
      if (captured.mode !== original.mode) fail('File permissions changed during capture.')
    }
    validateTarget()
    assertCurrent(scope)
    if (operation === 'remove') {
      try {
        lstatSync(scope.targetAnchor)
        fail('A new entry appeared at the removal target; it was preserved.')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      return true
    }
    const replacementPath = join(dirname(scope.capturePath), 'replacement')
    const replacementAnchor = scope.anchors.path(replacementPath)
    destination = openSync(replacementAnchor,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
    stagedPath = replacementPath
    const created = fstatSync(destination, { bigint: true })
    testFault?.('before_write', { targetPath, capturePath: scope.capturePath, fd: destination })
    assertCurrent(scope)
    const bytes = Buffer.from(content, 'utf8')
    writeFully(destination, bytes)
    fchmodSync(destination, publicationMode)
    fsyncSync(destination)
    testFault?.('after_write', { targetPath, capturePath: scope.capturePath, fd: destination })
    assertCurrent(scope)
    validateTarget()
    const ownership = { device: String(created.dev), inode: String(created.ino), expectedContent: content }
    readExpectedFile(replacementAnchor, ownership)
    testFault?.('before_publish', { targetPath, capturePath: scope.capturePath, fd: destination })
    assertCurrent(scope)
    validateTarget()
    // Complete bytes are private until this exclusive name publication. A user
    // entry created during preparation wins; no public file is ever truncated.
    linkSync(replacementAnchor, scope.targetAnchor)
    testFault?.('after_publish', { targetPath, capturePath: scope.capturePath, fd: destination })
    assertCurrent(scope)
    const published = lstatSync(scope.targetAnchor, { bigint: true })
    const staged = lstatSync(replacementAnchor, { bigint: true })
    if (!published.isFile() || !staged.isFile() || !sameIdentity(created, published) ||
        !sameIdentity(created, staged) || fstatSync(destination, { bigint: true }).nlink !== 2n) {
      fail('Replacement identity changed at exclusive publication.')
    }
    // This is only the verified link to the fresh private staging inode, never
    // the captured original or a public target. Keep it on any ambiguity.
    unlinkSync(replacementAnchor)
    stagedPath = undefined
    readExpectedFile(scope.targetAnchor, ownership)
    const settled = fstatSync(destination, { bigint: true })
    if (!sameIdentity(created, settled) || settled.nlink !== 1n) fail('Replacement inode changed before settlement.')
    onCreated({ path: targetPath, device: ownership.device, inode: ownership.inode })
    return true
  } catch (error) {
    // A conflicting entry at the original name always wins. A retained capture
    // may be linked back exclusively, but neither entry is removed or replaced.
    if (scope.captured && capturedIdentity) {
      try {
        const now = lstatSync(scope.captureAnchor, { bigint: true })
        if (sameIdentity(now, capturedIdentity)) linkSync(scope.captureAnchor, scope.targetAnchor)
      } catch { /* Both entries remain recoverable when exclusive restoration loses. */ }
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new OwnedFileReplacementError(message, scope.captured ? [scope.capturePath] : [], stagedPath)
  } finally {
    if (destination !== undefined) closeSync(destination)
  }
}
