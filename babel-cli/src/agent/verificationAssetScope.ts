import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { creationOwnershipFromTrustedEvidence, getTrustedFileCreationEvidence } from '../sandbox.js'
import { withOwnedFileReplacement } from '../ownedFileReplacement.js'
import { physicalWorkspacePath, resolveSandboxProjectPath } from '../utils/projectPath.js'
import { canCreateVerificationAsset, isVerificationAssetPath } from './verificationTask.js'

type Creation = { device: string; inode: string; expectedContent: string }

/** The accepted verification scope permits its own new assets, never existing
 * project files. Host-attested creations only prove which files fit that scope. */
export class VerificationAssetScope {
  private readonly creations = new Map<string, Creation>()
  private readonly physicalRoot: string
  private readonly rootIdentity: { device: string; inode: string }

  constructor(readonly root: string, private readonly isCurrent: () => boolean) {
    this.physicalRoot = realpathSync.native(root)
    const identity = lstatSync(this.physicalRoot, { bigint: true })
    if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error('Verification requires a physical workspace directory.')
    this.rootIdentity = { device: identity.dev.toString(), inode: identity.ino.toString() }
  }

  /** A retained accepted task may carry custody into a new owner. The old
   * scope remains bound to its retired owner, including detached callbacks. */
  continueWith(isCurrent: () => boolean): VerificationAssetScope {
    const next = new VerificationAssetScope(this.root, isCurrent)
    if (next.physicalRoot !== this.physicalRoot || next.rootIdentity.device !== this.rootIdentity.device ||
        next.rootIdentity.inode !== this.rootIdentity.inode) throw new Error('VERIFICATION_WORKSPACE_CHANGED: The retained task workspace was replaced.')
    for (const [path, creation] of this.creations) next.creations.set(path, { ...creation })
    return next
  }

  private ownsCurrentRoot(): boolean {
    if (!this.isCurrent()) return false
    try {
      const root = lstatSync(this.physicalRoot, { bigint: true })
      return root.isDirectory() && !root.isSymbolicLink() && realpathSync.native(this.root) === this.physicalRoot &&
        root.dev.toString() === this.rootIdentity.device && root.ino.toString() === this.rootIdentity.inode
    } catch { return false }
  }

  private target(path: string): string | undefined {
    if (!this.ownsCurrentRoot() || !isVerificationAssetPath(path)) return
    try {
      const absolute = resolveSandboxProjectPath(this.root, path, true)
      if (physicalWorkspacePath(this.root, absolute) !== resolve(this.physicalRoot, path)) return
      return absolute
    } catch { return }
  }

  canWrite(path: string): boolean {
    const target = this.target(path)
    if (!target) return false
    const expected = this.creations.get(target)
    if (!expected) return canCreateVerificationAsset(this.root, path)
    let fd: number | undefined
    try {
      const before = lstatSync(target, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.dev.toString() !== expected.device || before.ino.toString() !== expected.inode) return false
      fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const opened = fstatSync(fd, { bigint: true })
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) return false
      const content = readFileSync(fd, 'utf8')
      const after = fstatSync(fd, { bigint: true })
      return this.ownsCurrentRoot() && content === expected.expectedContent && opened.size === after.size &&
        opened.mtimeNs === after.mtimeNs && opened.ctimeNs === after.ctimeNs && after.nlink === 1n
    } catch { return false }
    finally { if (fd !== undefined) closeSync(fd) }
  }

  matchesCreation(path: string, content: string | undefined): boolean {
    const target = this.target(path)
    return content !== undefined && !!target && this.creations.get(target)?.expectedContent === content && this.canWrite(path)
  }

  hasCurrentCreation(): boolean {
    return [...this.creations].some(([path, { expectedContent }]) => this.matchesCreation(relative(this.root, path), expectedContent))
  }

  async execute<T>(path: string, content: string, runDir: string, write: () => Promise<T>): Promise<T> {
    const target = this.target(path)
    if (!target || !this.canWrite(path)) throw new Error('VERIFICATION_ASSET_CHANGED: This file is not a current task-owned verification asset.')
    const ownership = this.creations.get(target)
    if (!ownership) return write()
    return withOwnedFileReplacement({ projectRoot: this.root, targetPath: target,
      intendedContent: content, ownership, runDir, isCurrent: () => this.ownsCurrentRoot() }, write)
  }

  /** Called only after the existing governed transaction confirmed the write. */
  record(path: string, content: string, results: readonly { exit_code: number }[], committed: boolean): void {
    const target = this.target(path)
    if (!target) return
    if (!committed) {
      if (!this.canWrite(path)) this.creations.delete(target)
      return
    }
    for (const result of results) {
      if (result.exit_code !== 0) continue
      const ownership = creationOwnershipFromTrustedEvidence(getTrustedFileCreationEvidence(result), target, content)
      if (ownership) {
        this.creations.set(target, ownership)
        if (!this.canWrite(path)) this.creations.delete(target)
        return
      }
    }
  }
}
