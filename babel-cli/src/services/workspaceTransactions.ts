import * as crypto from 'crypto';
import { isUtf8 } from 'node:buffer';
import { promises as fsPromises, constants, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FileWriteMutex, type FileLockContext } from './editReliability.js';
import { getOwnedFileReplacementTarget, getOwnedFileReplacementCapturePaths,
  replaceOwnedFileIfScoped, withOwnedFileReplacement, captureOwnedFileForRemoval,
  restoreOwnedFileToWitnessedAbsence, OwnedFileReplacementError } from '../ownedFileReplacement.js';
import { captureEffectParentIdentity, resolveOwnedEffectPath, type EffectParentIdentity } from '../executor/effectPathIdentity.js';
import { acquireEffectDirectoryAnchors } from '../executor/effectDirectoryAnchors.js';

export interface MutationBatchTransaction {
  batchId: string;
  sessionId?: string;
  preImages: Record<string, string | null>; // content or null if didn't exist
  postImages: Record<string, string | null>;
  preBatchHash: Record<string, string>;
  postBatchHash: Record<string, string>;
  preRevisionHash: string;
  postRevisionHash?: string;
  changedBytes: number;
  status: 'open' | 'committed' | 'rolled_back' | 'conflicted';
  /** Host-attested creations that may be removed during compensation. */
  createdFileOwnership?: Record<string, CreatedFileOwnership>;
  /** Owned replacement captures require explicit reconciliation, never generic truncating Undo. */
  retainedEvidenceReconciliationPaths?: string[];
  /** Recovery copies retained by an explicitly requested, physically witnessed Undo. */
  retainedUndoCaptures?: Record<string, string[]>;
  /**
   * True when observed post-images matched caller-supplied expected post-images.
   * Undefined when no expectation was supplied; commitBatch alone never proves
   * the requested write happened — it only records observed bytes.
   */
  verified?: boolean;
}

export interface CreatedFileOwnership {
  device: string;
  inode: string;
  expectedContent: string;
}

export interface MutationBatchReceipt {
  batchId: string;
  sessionId?: string;
  startingRevision: string;
  endingRevision?: string;
  affectedFiles: string[];
  preImageHashes: Record<string, string>;
  postImageHashes: Record<string, string>;
  changedBytes: number;
  status: MutationBatchTransaction['status'];
}

interface StableFileImage { content: string; device: string; inode: string; mode: number }
interface ExistingRollbackWitness {
  parent: EffectParentIdentity;
  initial: StableFileImage | null;
  /** Undefined means no confirmed postimage exists; null is witnessed absence. */
  post?: StableFileImage | null;
}
// Bytes copied into a receipt or reconstructed transaction cannot grant Undo
// authority. Only this process's stable physical observations can do so.
const rollbackWitnesses = new WeakMap<MutationBatchTransaction, Map<string, ExistingRollbackWitness>>();

function sameFileStat(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mode === right.mode && left.nlink === right.nlink &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function withAnchoredTransactionPath<T>(
  path: string, parent: EffectParentIdentity, missingParent: T,
  run: (anchoredPath: () => string) => Promise<T>,
): Promise<T> {
  let target: string;
  try { target = resolveOwnedEffectPath(path, parent); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !parent.relativeParent?.length) throw error;
    resolveOwnedEffectPath(join(parent.canonicalPath, 'entry'), { ...parent, relativeParent: [] });
    return missingParent;
  }
  const directory = dirname(target);
  const expectedParent = await fsPromises.lstat(directory, { bigint: true });
  if (!expectedParent.isDirectory() || expectedParent.isSymbolicLink() ||
      (!parent.relativeParent?.length && (String(expectedParent.dev) !== parent.device || String(expectedParent.ino) !== parent.inode))) {
    throw new Error('transaction parent identity changed before anchoring');
  }
  resolveOwnedEffectPath(path, parent);
  const anchors = await acquireEffectDirectoryAnchors([directory]);
  try {
    const anchoredPath = (): string => {
      resolveOwnedEffectPath(path, parent);
      return anchors.path(target);
    };
    const pinnedParent = await fsPromises.stat(dirname(anchoredPath()), { bigint: true });
    if (!pinnedParent.isDirectory() || pinnedParent.dev !== expectedParent.dev || pinnedParent.ino !== expectedParent.ino) {
      throw new Error('transaction parent identity changed while anchoring');
    }
    const result = await run(anchoredPath);
    anchoredPath();
    return result;
  } finally { await anchors.release(); }
}

async function stableFileImage(
  path: string, parent: EffectParentIdentity, expected?: { device: string; inode: string },
): Promise<StableFileImage | null> {
  return withAnchoredTransactionPath<StableFileImage | null>(path, parent, null, async target => {
  let named: BigIntStats;
  try { named = await fsPromises.lstat(target(), { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n ||
      (expected && (String(named.dev) !== expected.device || String(named.ino) !== expected.inode))) {
    throw new Error('transaction file identity is not an owned regular entry');
  }
  const fd = await fsPromises.open(target(), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await fd.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameFileStat(opened, named)) throw new Error('transaction file changed while opening');
    // Recheck the admitted namespace before reading. The opened file also
    // belongs to the pinned directory, so a later swap cannot redirect bytes.
    target();
    const bytes = await fd.readFile();
    const after = await fd.stat({ bigint: true });
    const stillNamed = await fsPromises.lstat(target(), { bigint: true });
    if (!sameFileStat(opened, after) || !sameFileStat(opened, stillNamed) || !isUtf8(bytes)) {
      throw new Error('transaction file changed while reading or is not losslessly representable as text');
    }
    return { content: bytes.toString('utf8'), device: String(after.dev), inode: String(after.ino), mode: Number(after.mode & 0o777n) };
  } finally { await fd.close(); }
  });
}

async function restoreWitnessedAbsence(path: string, witness: ExistingRollbackWitness, runDir: string): Promise<StableFileImage> {
  if (!witness.initial || witness.post !== null || witness.parent.relativeParent?.length) throw new Error('absent postimage is not witnessed');
  const target = resolveOwnedEffectPath(path, witness.parent);
  const initial = witness.initial;
  const created = await restoreOwnedFileToWitnessedAbsence({ projectRoot: witness.parent.canonicalPath,
    targetPath: target, intendedContent: initial.content, runDir,
    ownership: { device: initial.device, inode: initial.inode, expectedContent: initial.content },
    isCurrent: () => witness.post === null,
  }, initial.mode, () => { resolveOwnedEffectPath(path, witness.parent); });
  const result = await stableFileImage(path, witness.parent, created);
  if (!result || result.content !== initial.content) throw new Error('restored bytes changed before settlement');
  return result;
}

async function witnessedAbsence(path: string, parent: EffectParentIdentity): Promise<boolean> {
  return withAnchoredTransactionPath(path, parent, true, async target => {
    try { await fsPromises.lstat(target()); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
  });
}

export class WorkspaceTransactionManager {
  private static latestBySession = new Map<string, MutationBatchTransaction>();

  static async beginBatch(
    paths: string[],
    options: { sessionId?: string; lockContext?: FileLockContext | undefined } = {},
  ): Promise<MutationBatchTransaction> {
    const preImages: Record<string, string | null> = {};
    const preBatchHash: Record<string, string> = {};
    const witnesses = new Map<string, ExistingRollbackWitness>();

    for (const p of paths) {
      await FileWriteMutex.runExclusive(
        p,
        async () => {
          const parent = captureEffectParentIdentity(p);
          const image = await stableFileImage(p, parent);
          witnesses.set(p, { parent, initial: image });
          preImages[p] = image?.content ?? null;
          preBatchHash[p] = image ? this.hashString(image.content) : this.missingPathDigest();
        },
        { lockContext: options.lockContext },
      );
    }

    const tx: MutationBatchTransaction = {
      batchId: crypto.randomUUID(),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      preImages,
      postImages: {},
      preBatchHash,
      postBatchHash: {},
      preRevisionHash: this.revisionHash(preBatchHash),
      changedBytes: 0,
      status: 'open',
    };
    const ownedReplacement = getOwnedFileReplacementTarget();
    if (ownedReplacement) {
      const retainedPaths = paths.filter(path => resolve(path) === ownedReplacement);
      if (retainedPaths.length) tx.retainedEvidenceReconciliationPaths = retainedPaths;
    }
    rollbackWitnesses.set(tx, witnesses);
    return tx;
  }

  static async commitBatch(
    tx: MutationBatchTransaction,
    options: {
      lockContext?: FileLockContext | undefined;
      /**
       * Expected post-image content per path. When supplied, commitBatch
       * verifies the observed bytes actually match the requested post-image
       * and records the result in `tx.verified` (status becomes 'conflicted'
       * on mismatch). A path expected to still not exist is expressed as null.
       */
      expectedPostImages?: Record<string, string | null>;
    } = {},
  ): Promise<MutationBatchTransaction> {
    for (const p of Object.keys(tx.preImages)) {
      await FileWriteMutex.runExclusive(
        p,
        async () => {
          const witness = rollbackWitnesses.get(tx)?.get(p);
          const parent = witness?.parent ?? captureEffectParentIdentity(p);
          const image = await stableFileImage(p, parent);
          tx.postImages[p] = image?.content ?? null;
          tx.postBatchHash[p] = image ? this.hashString(image.content) : this.missingPathDigest();
          if (witness) {
            delete witness.post;
            const expected = options.expectedPostImages;
            const matchesExpected = expected === undefined ||
              (Object.hasOwn(expected, p) && expected[p] === (image?.content ?? null));
            if (matchesExpected && witness.initial && (image === null ||
                (image.device === witness.initial.device && image.inode === witness.initial.inode))) {
              witness.post = image;
            }
          }
        },
        { lockContext: options.lockContext },
      );
    }
    tx.changedBytes = Object.keys(tx.preImages).reduce(
      (total, path) => total + this.changedBytes(tx.preImages[path] ?? null, tx.postImages[path] ?? null),
      0,
    );
    tx.postRevisionHash = this.revisionHash(tx.postBatchHash);
    if (options.expectedPostImages) {
      const expected = options.expectedPostImages;
      const expectedPaths = Object.keys(expected).sort();
      const observedPaths = Object.keys(tx.postBatchHash).sort();
      tx.verified =
        expectedPaths.length === observedPaths.length &&
        expectedPaths.every((p) => {
          const expectedHash =
            expected[p] === null ? this.missingPathDigest() : this.hashString(expected[p]!);
          return tx.postBatchHash[p] === expectedHash;
        });
      tx.status = tx.verified ? 'committed' : 'conflicted';
    } else {
      tx.status = 'committed';
    }
    if (tx.sessionId) this.latestBySession.set(tx.sessionId, tx);
    return tx;
  }

  static recordCreatedFileOwnership(
    tx: MutationBatchTransaction,
    path: string,
    ownership: CreatedFileOwnership,
  ): void {
    if (!(path in tx.preImages) || tx.preImages[path] !== null) {
      throw new Error('created-file ownership requires an absent transaction pre-image');
    }
    if (!ownership.device || !ownership.inode) {
      throw new Error('created-file ownership requires a supported device and inode identity');
    }
    tx.createdFileOwnership ??= {};
    tx.createdFileOwnership[path] = { ...ownership };
  }

  static async undoLastMutationBatch(
    txOrSessionId: MutationBatchTransaction | string,
    options: { lockContext?: FileLockContext | undefined; runDir?: string | undefined } = {},
  ): Promise<{ restoredPaths: string[]; verification: boolean; conflicts: string[]; retainedCaptures?: string[] }> {
    const tx = typeof txOrSessionId === 'string' ? this.latestBySession.get(txOrSessionId) : txOrSessionId;
    if (!tx) return { restoredPaths: [], verification: false, conflicts: [] };
    const restoredPaths: string[] = [];
    const conflicts: string[] = [];
    const retainedCaptures: string[] = [];
    const restoredIdentities = new Map<string, { device: string; inode: string }>();
    const confirmedAbsences = new Set<string>();
    let recoveryRoot = options.runDir;
    let verification = true;

    for (const p of Object.keys(tx.preImages)) {
      await FileWriteMutex.runExclusive(
        p,
        async () => {
          if (tx.retainedEvidenceReconciliationPaths?.includes(p)) {
            conflicts.push(`${p}: owned replacement requires retained-evidence reconciliation; current entry and captured original were preserved`);
            verification = false;
            return;
          }
          const preImage = tx.preImages[p];
          let restoredIdentity: { device: string; inode: string } | undefined;
          if (preImage === null || preImage === undefined) {
            const ownership = tx.createdFileOwnership?.[p];
            if (!ownership) {
              try {
                const witness = rollbackWitnesses.get(tx)?.get(p);
                if (!witness || !await witnessedAbsence(p, witness.parent)) {
                  conflicts.push(`${p}: no trusted creation identity; current entry was preserved`);
                  verification = false;
                } else confirmedAbsences.add(p);
              } catch (error: any) {
                conflicts.push(`${p}: could not inspect absent pre-image path: ${error.message}`);
                verification = false;
              }
              return;
            }
            const witness = rollbackWitnesses.get(tx)?.get(p);
            if (!witness || witness.initial !== null || witness.parent.relativeParent?.length) {
              conflicts.push(`${p}: no host-witnessed creation parent; current entry was preserved`);
              verification = false;
              return;
            }
            let captures: readonly string[] = [];
            try {
              const target = resolveOwnedEffectPath(p, witness.parent);
              const present = !await witnessedAbsence(p, witness.parent);
              if (present) {
                recoveryRoot ??= await fsPromises.mkdtemp(join(tmpdir(), 'babel-rollback-evidence-'));
                const removed = await captureOwnedFileForRemoval({ projectRoot: witness.parent.canonicalPath,
                  targetPath: target, ownership, runDir: recoveryRoot,
                  isCurrent: () => rollbackWitnesses.get(tx)?.get(p) === witness && tx.preImages[p] === null && tx.createdFileOwnership?.[p] === ownership,
                }, () => { resolveOwnedEffectPath(p, witness.parent); });
                captures = removed.capturePaths;
              }
              restoredPaths.push(p);
            } catch (error) {
              if (error instanceof OwnedFileReplacementError) captures = error.retainedArtifacts;
              conflicts.push(`${p}: ${error instanceof Error ? error.message : String(error)}; current entry was preserved`);
              verification = false;
              return;
            } finally {
              if (captures.length) {
                retainedCaptures.push(...captures);
                tx.retainedUndoCaptures ??= {};
                tx.retainedUndoCaptures[p] = [...(tx.retainedUndoCaptures[p] ?? []), ...captures];
              }
            }
          } else {
            const witness = rollbackWitnesses.get(tx)?.get(p);
            if (!witness?.initial || witness.post === undefined || witness.initial.content !== preImage ||
                this.hashString(preImage) !== tx.preBatchHash[p] ||
                (witness.post === null ? this.missingPathDigest() : this.hashString(witness.post.content)) !== tx.postBatchHash[p]) {
              conflicts.push(`${p}: no current host-witnessed postimage; current entry was preserved`);
              verification = false;
              return;
            }
            let captures: readonly string[] = [];
            try {
              const target = resolveOwnedEffectPath(p, witness.parent);
              recoveryRoot ??= await fsPromises.mkdtemp(join(tmpdir(), 'babel-rollback-evidence-'));
              if (witness.post === null) restoredIdentity = await restoreWitnessedAbsence(p, witness, recoveryRoot);
              else {
                recoveryRoot ??= await fsPromises.mkdtemp(join(tmpdir(), 'babel-rollback-evidence-'));
                const ownership = { device: witness.post.device, inode: witness.post.inode, expectedContent: witness.post.content };
                await withOwnedFileReplacement({ projectRoot: witness.parent.canonicalPath, targetPath: target,
                  intendedContent: preImage, ownership, runDir: recoveryRoot,
                  isCurrent: () => rollbackWitnesses.get(tx)?.get(p) === witness && tx.preImages[p] === preImage,
                }, async () => {
                  try {
                    if (!replaceOwnedFileIfScoped(target, preImage,
                      () => { resolveOwnedEffectPath(p, witness.parent); }, evidence => { restoredIdentity = evidence; })) throw new Error('owned rollback scope unavailable');
                  } finally { captures = getOwnedFileReplacementCapturePaths(); }
                });
              }
              if (restoredIdentity) restoredIdentities.set(p, restoredIdentity);
              restoredPaths.push(p);
            } catch (error) {
              if (error instanceof OwnedFileReplacementError) captures = error.retainedArtifacts;
              conflicts.push(`${p}: ${error instanceof Error ? error.message : String(error)}; current entry was preserved`);
              verification = false;
              return;
            } finally {
              if (captures.length) {
                retainedCaptures.push(...captures);
                tx.retainedUndoCaptures ??= {};
                tx.retainedUndoCaptures[p] = [...(tx.retainedUndoCaptures[p] ?? []), ...captures];
              }
            }
          }

          try {
            if (preImage === null || preImage === undefined) {
              const witness = rollbackWitnesses.get(tx)?.get(p);
              if (!witness || !await witnessedAbsence(p, witness.parent)) verification = false;
            } else {
              const witness = rollbackWitnesses.get(tx)?.get(p);
              if (!witness || !restoredIdentity) throw new Error('restored file identity is unavailable');
              const image = await stableFileImage(p, witness.parent, restoredIdentity);
              if (!image || this.hashString(image.content) !== tx.preBatchHash[p]) verification = false;
            }
          } catch (error) {
            verification = false;
            conflicts.push(`${p}: Undo settlement could not be verified: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        { lockContext: options.lockContext },
      );
    }

    // Later restoration steps must not hide a concurrent edit to an earlier
    // target. Recheck the completed batch without performing another write.
    for (const p of new Set([...restoredPaths, ...confirmedAbsences])) {
      await FileWriteMutex.runExclusive(p, async () => {
        try {
          const expected = tx.preImages[p];
          if (expected === null || expected === undefined) {
            const witness = rollbackWitnesses.get(tx)?.get(p);
            if (!witness || !await witnessedAbsence(p, witness.parent)) throw new Error('a new entry appeared after removal');
            return;
          }
          const witness = rollbackWitnesses.get(tx)?.get(p);
          const identity = restoredIdentities.get(p);
          if (!witness || !identity) throw new Error('restored identity is unavailable');
          const image = await stableFileImage(p, witness.parent, identity);
          if (!image || image.content !== expected) throw new Error('restored bytes changed before batch verification');
        } catch (error) {
          verification = false;
          conflicts.push(`${p}: final Undo verification failed: ${error instanceof Error ? error.message : String(error)}; current entry was preserved`);
        }
      }, { lockContext: options.lockContext });
    }
    tx.status = verification ? 'rolled_back' : 'conflicted';
    if (tx.sessionId) {
      if (!verification) this.latestBySession.set(tx.sessionId, tx);
      else this.latestBySession.delete(tx.sessionId);
    }
    return { restoredPaths, verification, conflicts, ...(retainedCaptures.length ? { retainedCaptures } : {}) };
  }

  private static hashString(content: string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
  }

  /**
   * Digest recorded for a path that does NOT exist. Deliberately distinct
   * from hashString(''): an absent file and an existing empty file are
   * different workspace states, and collapsing them let a requested
   * empty-file creation "succeed" without any file landing.
   */
  static missingPathDigest(): string {
    return crypto
      .createHash('sha256')
      .update('babel://workspace-transactions/missing-path/v1')
      .digest('hex');
  }

  private static revisionHash(hashes: Record<string, string>): string {
    return this.hashString(Object.keys(hashes).sort().map((path) => `${path}:${hashes[path]}`).join('|'));
  }

  private static changedBytes(before: string | null, after: string | null): number {
    const left = Buffer.byteLength(before ?? '', 'utf8');
    const right = Buffer.byteLength(after ?? '', 'utf8');
    const common = Math.min(left, right);
    if (before === after) return 0;
    if (before === null || after === null) return Math.max(left, right);
    let changed = Math.abs(left - right);
    const maxCommon = Math.min(before.length, after.length);
    for (let index = 0; index < maxCommon; index += 1) {
      if (before.charCodeAt(index) !== after.charCodeAt(index)) changed += 1;
    }
    return changed + Math.max(0, common - maxCommon);
  }
}
