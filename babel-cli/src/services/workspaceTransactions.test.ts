import { test, describe } from "node:test";
import assert from "node:assert";
import { WorkspaceTransactionManager } from "./workspaceTransactions.js";
import { FileWriteMutex, findNearMissContext } from "./editReliability.js";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { tmpdir } from 'node:os';
import { captureEffectFileIdentity } from '../executor/effectPathIdentity.js';
import { __testOnlySetOwnedFileReplacementFault } from '../ownedFileReplacement.js';

async function existingUndoFixture(t: import('node:test').TestContext, commit = true) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'babel-witnessed-undo-'));
  const file = path.join(root, 'existing.txt');
  const runDir = path.join(root, 'evidence');
  fs.mkdirSync(runDir);
  fs.writeFileSync(file, 'before\n');
  const tx = await WorkspaceTransactionManager.beginBatch([file], { sessionId: crypto.randomUUID() });
  fs.writeFileSync(file, 'after\n');
  if (commit) await WorkspaceTransactionManager.commitBatch(tx, { expectedPostImages: { [file]: 'after\n' } });
  t.after(() => {
    __testOnlySetOwnedFileReplacementFault(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file, runDir, tx };
}

test('witnessed existing-file Undo restores exactly and exposes its retained postimage capture', async t => {
  const f = await existingUndoFixture(t);
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir });
  assert.equal(result.verification, true);
  assert.deepEqual(result.restoredPaths, [f.file]);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'before\n');
  assert.equal(result.retainedCaptures?.length, 1);
  assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), 'after\n');
  assert.deepEqual(f.tx.retainedUndoCaptures?.[f.file], result.retainedCaptures);
});

test('existing-file Undo preserves concurrent bytes and same-byte replacement inodes', async t => {
  for (const replacement of [false, true]) {
    const f = await existingUndoFixture(t);
    if (replacement) fs.renameSync(f.file, path.join(f.root, 'held-postimage.txt'));
    fs.writeFileSync(f.file, replacement ? 'after\n' : 'external\n');
    const actual = fs.readFileSync(f.file, 'utf8');
    const identity = captureEffectFileIdentity(f.file);
    const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir });
    assert.equal(result.verification, false);
    assert.deepEqual(result.restoredPaths, []);
    assert.ok(result.conflicts.length > 0);
    assert.equal(fs.readFileSync(f.file, 'utf8'), actual);
    assert.deepEqual(captureEffectFileIdentity(f.file), identity);
  }
});

test('existing-file Undo never follows a replacement symlink into outside user data', async t => {
  const f = await existingUndoFixture(t);
  const outside = path.join(f.root, 'outside-user.txt');
  fs.writeFileSync(outside, 'outside user bytes\n');
  fs.renameSync(f.file, path.join(f.root, 'held-postimage.txt'));
  try { fs.symlinkSync(outside, f.file); }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Windows symlink creation unavailable');
    throw error;
  }
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir });
  assert.equal(result.verification, false);
  assert.deepEqual(result.restoredPaths, []);
  assert.equal(fs.lstatSync(f.file).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside user bytes\n');
});

test('unwitnessed partial writes and reconstructed receipts cannot grant existing-file Undo authority', async t => {
  const partial = await existingUndoFixture(t, false);
  const denied = await WorkspaceTransactionManager.undoLastMutationBatch(partial.tx, { runDir: partial.runDir });
  assert.equal(denied.verification, false);
  assert.match(denied.conflicts.join('\n'), /host-witnessed postimage/);
  assert.equal(fs.readFileSync(partial.file, 'utf8'), 'after\n');
  const f = await existingUndoFixture(t);
  const copied = JSON.parse(JSON.stringify(f.tx));
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(copied, { runDir: f.runDir });
  assert.equal(result.verification, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'after\n');
  assert.equal((await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir })).verification, true);
});

test('existing-file Undo preserves a new entry appearing precisely at capture', async t => {
  const f = await existingUndoFixture(t);
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase !== 'before_capture') return;
    fs.renameSync(f.file, path.join(f.root, 'held-postimage.txt'));
    fs.writeFileSync(f.file, 'external at capture\n');
  });
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir });
  assert.equal(result.verification, false);
  assert.deepEqual(result.restoredPaths, []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'external at capture\n');
  assert.equal(fs.readFileSync(path.join(f.root, 'held-postimage.txt'), 'utf8'), 'after\n');
  assert.equal(result.retainedCaptures?.length, 1);
  assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), 'external at capture\n');
});

test('existing-file Undo keeps late old-inode writer bytes in its retained capture', async t => {
  const f = await existingUndoFixture(t);
  const writer = fs.openSync(f.file, 'r+');
  try {
    __testOnlySetOwnedFileReplacementFault(phase => {
      if (phase !== 'before_write') return;
      fs.writeSync(writer, Buffer.from('late writer\n'), 0, 12, 0);
      fs.ftruncateSync(writer, 12);
    });
    const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir });
    assert.equal(result.verification, true);
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'before\n');
    assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), 'late writer\n');
  } finally { fs.closeSync(writer); }
});

test('a changed parent and a newly occupied absent postimage cannot receive Undo writes', async t => {
  const f = await existingUndoFixture(t);
  const oldRoot = f.root + '-held';
  fs.renameSync(f.root, oldRoot);
  t.after(() => fs.rmSync(oldRoot, { recursive: true, force: true }));
  fs.mkdirSync(f.root);
  fs.writeFileSync(f.file, 'new directory user bytes\n');
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: path.join(oldRoot, 'evidence') });
  assert.equal(result.verification, false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'new directory user bytes\n');
  assert.equal(fs.readFileSync(path.join(oldRoot, 'existing.txt'), 'utf8'), 'after\n');

  const missing = await existingUndoFixture(t, false);
  fs.unlinkSync(missing.file);
  await WorkspaceTransactionManager.commitBatch(missing.tx);
  fs.writeFileSync(missing.file, 'newly occupied\n');
  const collision = await WorkspaceTransactionManager.undoLastMutationBatch(missing.tx, { runDir: missing.runDir });
  assert.equal(collision.verification, false);
  assert.equal(fs.readFileSync(missing.file, 'utf8'), 'newly occupied\n');
});

test('witnessed-absence Undo publishes only complete private bytes and preserves a concurrent public entry', async t => {
  const f = await existingUndoFixture(t, false);
  fs.unlinkSync(f.file);
  await WorkspaceTransactionManager.commitBatch(f.tx, { expectedPostImages: { [f.file]: null } });
  let injected = false;
  __testOnlySetOwnedFileReplacementFault((phase, context) => {
    if (phase !== 'before_write' || context.targetPath !== f.file) return;
    injected = true;
    assert.equal(fs.existsSync(f.file), false);
    fs.writeFileSync(f.file, 'concurrent user bytes\n');
  });
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx, { runDir: f.runDir });
  assert.equal(injected, true);
  assert.equal(result.verification, false);
  assert.deepEqual(result.restoredPaths, []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'concurrent user bytes\n');
  assert.equal(result.retainedCaptures?.length, 1);
  assert.equal(path.basename(result.retainedCaptures![0]!), 'replacement');
  assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), 'before\n');
  assert.match(result.conflicts.join('\n'), /Private replacement bytes retained/);
});

test('transaction snapshot reads stay in the admitted directory when a parent is replaced before lstat', async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'babel-transaction-read-parent-'));
  const parent = path.join(root, 'admitted');
  const held = path.join(root, 'held');
  const target = path.join(parent, 'snapshot.txt');
  fs.mkdirSync(parent);
  fs.writeFileSync(target, 'admitted workspace bytes\n');
  const originalLstat = fs.promises.lstat;
  const originalOpen = fs.promises.open;
  let injected = false;
  let nativeGuardRefused = false;
  let readCount = 0;
  fs.promises.lstat = (async (...args: Parameters<typeof fs.promises.lstat>) => {
    if (!injected && path.basename(String(args[0])) === 'snapshot.txt') {
      injected = true;
      try { fs.renameSync(parent, held); }
      catch (error) {
        if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) nativeGuardRefused = true;
        else throw error;
      }
      if (!nativeGuardRefused) {
        fs.mkdirSync(parent);
        fs.writeFileSync(target, 'synthetic external private bytes\n');
      }
    }
    return originalLstat(...args);
  }) as typeof fs.promises.lstat;
  fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
    const handle = await originalOpen(...args);
    if (path.basename(String(args[0])) === 'snapshot.txt') {
      const originalReadFile = handle.readFile.bind(handle);
      handle.readFile = ((...readArgs: Parameters<typeof handle.readFile>) => {
        readCount += 1;
        return originalReadFile(...readArgs);
      }) as typeof handle.readFile;
    }
    return handle;
  }) as typeof fs.promises.open;
  try {
    const observation = WorkspaceTransactionManager.beginBatch([target]);
    if (process.platform === 'win32') {
      try {
        const tx = await observation;
        assert.equal(nativeGuardRefused, true);
        assert.equal(tx.preImages[target], 'admitted workspace bytes\n');
      } catch (error) {
        assert.equal(nativeGuardRefused, false);
        assert.match(String(error), /parent|identity/i);
        assert.equal(readCount, 0);
      }
    } else {
      await assert.rejects(observation, /parent|identity/i);
      assert.equal(readCount, 0);
    }
    assert.equal(injected, true);
    assert.equal(fs.readFileSync(target, 'utf8'), nativeGuardRefused ? 'admitted workspace bytes\n' : 'synthetic external private bytes\n');
  } finally {
    fs.promises.lstat = originalLstat;
    fs.promises.open = originalOpen;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a conflicted existing-file batch remains available for an explicit retry after the conflict is resolved', async t => {
  const f = await existingUndoFixture(t);
  fs.writeFileSync(f.file, 'concurrent edit\n');
  assert.equal((await WorkspaceTransactionManager.undoLastMutationBatch(f.tx.sessionId!, { runDir: f.runDir })).verification, false);
  fs.writeFileSync(f.file, 'after\n');
  const retried = await WorkspaceTransactionManager.undoLastMutationBatch(f.tx.sessionId!, { runDir: f.runDir });
  assert.equal(retried.verification, true);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'before\n');
});

test('final batch verification reports an earlier restored file changed during a later restoration', async t => {
  const f = await existingUndoFixture(t);
  const second = path.join(f.root, 'second.txt');
  fs.writeFileSync(second, 'second before\n');
  const tx = await WorkspaceTransactionManager.beginBatch([f.file, second]);
  fs.writeFileSync(f.file, 'first changed\n');
  fs.writeFileSync(second, 'second changed\n');
  await WorkspaceTransactionManager.commitBatch(tx);
  __testOnlySetOwnedFileReplacementFault((phase, context) => {
    if (phase === 'before_write' && context.targetPath === second) fs.writeFileSync(f.file, 'late external edit\n');
  });
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: f.runDir });
  assert.equal(result.verification, false);
  assert.match(result.conflicts.join('\n'), /final Undo verification failed/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'late external edit\n');
  assert.equal(fs.readFileSync(second, 'utf8'), 'second before\n');
});

test('final absence verification rejects a removed file parent replaced during a later restoration', async t => {
  const f = await existingUndoFixture(t);
  const parent = path.join(f.root, 'created-parent');
  const held = path.join(f.root, 'held-created-parent');
  fs.mkdirSync(parent);
  const created = path.join(parent, 'created.txt');
  const tx = await WorkspaceTransactionManager.beginBatch([created, f.file]);
  fs.writeFileSync(created, 'owned creation\n');
  WorkspaceTransactionManager.recordCreatedFileOwnership(tx, created, {
    ...captureEffectFileIdentity(created), expectedContent: 'owned creation\n',
  });
  fs.writeFileSync(f.file, 'changed after batch\n');
  await WorkspaceTransactionManager.commitBatch(tx);
  let injected = false;
  __testOnlySetOwnedFileReplacementFault((phase, context) => {
    if (phase !== 'before_write' || context.targetPath !== f.file) return;
    injected = true;
    assert.equal(fs.existsSync(created), false);
    fs.renameSync(parent, held);
    fs.mkdirSync(parent);
  });
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: f.runDir });
  assert.equal(injected, true);
  assert.equal(result.verification, false);
  assert.match(result.conflicts.join('\n'), /final Undo verification failed.*PARENT_IDENTITY_CHANGED/);
  assert.equal(fs.existsSync(created), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'after\n');
  assert.ok(result.retainedCaptures?.some(capture => fs.readFileSync(capture, 'utf8') === 'owned creation\n'));
});

test('creation rollback retains the old inode so a late descriptor writer never loses its bytes', async t => {
  const f = await existingUndoFixture(t);
  const created = path.join(f.root, 'created.txt');
  const tx = await WorkspaceTransactionManager.beginBatch([created]);
  fs.writeFileSync(created, 'created bytes\n');
  WorkspaceTransactionManager.recordCreatedFileOwnership(tx, created, {
    ...captureEffectFileIdentity(created), expectedContent: 'created bytes\n',
  });
  const writer = fs.openSync(created, 'r+');
  try {
    const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: f.runDir });
    assert.equal(result.verification, true);
    assert.equal(fs.existsSync(created), false);
    assert.equal(result.retainedCaptures?.length, 1);
    fs.writeSync(writer, Buffer.from('late writer\n'), 0, 12, 0);
    fs.ftruncateSync(writer, 12);
    assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), 'late writer\n');
  } finally { fs.closeSync(writer); }
});

test('creation rollback preserves both a new target and the captured original', async t => {
  const f = await existingUndoFixture(t);
  const created = path.join(f.root, 'created.txt');
  const tx = await WorkspaceTransactionManager.beginBatch([created]);
  fs.writeFileSync(created, 'created bytes\n');
  WorkspaceTransactionManager.recordCreatedFileOwnership(tx, created, {
    ...captureEffectFileIdentity(created), expectedContent: 'created bytes\n',
  });
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase === 'after_capture') fs.writeFileSync(created, 'external new entry\n');
  });
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: f.runDir });
  assert.equal(result.verification, false);
  assert.deepEqual(result.restoredPaths, []);
  assert.equal(fs.readFileSync(created, 'utf8'), 'external new entry\n');
  assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), 'created bytes\n');
});

test('creation rollback refuses an unexpected captured symlink before reading its target', async t => {
  const f = await existingUndoFixture(t);
  const created = path.join(f.root, 'created.txt');
  const outside = path.join(f.root, 'outside-private.txt');
  const attack = path.join(f.root, 'replacement-link');
  fs.writeFileSync(outside, 'synthetic private bytes\n');
  try { fs.symlinkSync(outside, attack); }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Windows symlink creation unavailable');
    throw error;
  }
  const tx = await WorkspaceTransactionManager.beginBatch([created]);
  fs.writeFileSync(created, 'created bytes\n');
  WorkspaceTransactionManager.recordCreatedFileOwnership(tx, created, {
    ...captureEffectFileIdentity(created), expectedContent: 'created bytes\n',
  });
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase !== 'before_capture') return;
    fs.renameSync(created, path.join(f.root, 'held-created.txt'));
    fs.renameSync(attack, created);
  });
  const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: f.runDir });
  assert.equal(result.verification, false);
  assert.match(result.conflicts.join('\n'), /identity/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'synthetic private bytes\n');
  assert.equal(fs.readFileSync(path.join(f.root, 'held-created.txt'), 'utf8'), 'created bytes\n');
  assert.equal(fs.lstatSync(result.retainedCaptures![0]!).isSymbolicLink(), true);
});

describe("WorkspaceTransactionManager", () => {
  test("undoLastMutationBatch restores file digests to pre-images", async () => {
    const testDir = fs.mkdtempSync(path.join(process.cwd(), "test-tx-"));
    const file1 = path.join(testDir, "f1.txt");
    const file2 = path.join(testDir, "f2.txt");

    fs.writeFileSync(file1, "initial 1");
    fs.writeFileSync(file2, "initial 2");

    const tx = await WorkspaceTransactionManager.beginBatch([file1, file2]);

    fs.writeFileSync(file1, "changed 1");
    fs.writeFileSync(file2, "changed 2");

    const committedTx = await WorkspaceTransactionManager.commitBatch(tx);

    const result =
      await WorkspaceTransactionManager.undoLastMutationBatch(committedTx, { runDir: path.join(testDir, 'evidence') });
    assert.strictEqual(result.verification, true);

    const f1restored = fs.readFileSync(file1, "utf8");
    const f2restored = fs.readFileSync(file2, "utf8");
    assert.strictEqual(f1restored, "initial 1");
    assert.strictEqual(f2restored, "initial 2");

    fs.rmSync(testDir, { recursive: true, force: true });
  });

  test("partial multi-file failure producing honest receipts", async () => {
    // We simulate partial failure by deleting a file after beginBatch.
    // wait, the prompt says "partial multi-file failure producing honest receipts"
    const testDir = fs.mkdtempSync(path.join(process.cwd(), "test-partial-"));
    const file1 = path.join(testDir, "f1.txt");
    const file2 = path.join(testDir, "f2.txt");

    fs.writeFileSync(file1, "initial 1");
    fs.writeFileSync(file2, "initial 2");

    const tx = await WorkspaceTransactionManager.beginBatch([file1, file2]);

    fs.writeFileSync(file1, "changed 1");
    // file2 is missing
    fs.unlinkSync(file2);

    const committedTx = await WorkspaceTransactionManager.commitBatch(tx);

    assert.strictEqual(committedTx.postImages[file1], "changed 1");
    assert.strictEqual(committedTx.postImages[file2], null); // file deleted!

    // undo
    const undoResult =
      await WorkspaceTransactionManager.undoLastMutationBatch(committedTx, { runDir: path.join(testDir, 'evidence') });
    assert.strictEqual(undoResult.verification, true);

    assert.strictEqual(fs.readFileSync(file2, "utf8"), "initial 2");
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  test("records workspace-derived revision hashes and changed bytes", async () => {
    const root = fs.mkdtempSync(path.join(process.cwd(), "test-tx-bytes-"));
    const file = path.join(root, "tracked.txt");
    try {
      fs.writeFileSync(file, "before");
      const tx = await WorkspaceTransactionManager.beginBatch([file], {
        sessionId: "session-1",
      });
      fs.writeFileSync(file, "after content");
      const committed = await WorkspaceTransactionManager.commitBatch(tx);
      assert.notEqual(committed.preRevisionHash, committed.postRevisionHash);
      assert.ok(committed.changedBytes > 0);
      assert.equal(committed.status, "committed");
      const undone =
        await WorkspaceTransactionManager.undoLastMutationBatch("session-1", { runDir: path.join(root, 'evidence') });
      assert.equal(undone.verification, true);
      assert.equal(fs.readFileSync(file, "utf8"), "before");
      assert.equal(committed.status, "rolled_back");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("findNearMissContext", () => {
  test("returns diagnostic recovery context for near-miss str_replace", () => {
    const content = 'function foo() {\n  return "bar";\n}\n';
    const oldStr = 'function foo() {\n return "bar";\n}'; // different whitespace
    const result = findNearMissContext(content, oldStr);

    assert.ok(result.length > 0);
    assert.strictEqual(result[0]!.startLine, 1);
    assert.strictEqual(result[0]!.endLine, 3);
  });
});

describe("FileWriteMutex", () => {
  test("ensures concurrent writes to the same file execute sequentially", async () => {
    const p = "concurrent-test.txt";
    let sharedState = 0;

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const p1 = FileWriteMutex.runExclusive(p, async () => {
      const v = sharedState;
      await sleep(10);
      sharedState = v + 1;
    });

    const p2 = FileWriteMutex.runExclusive(p, async () => {
      const v = sharedState;
      await sleep(5);
      sharedState = v + 1;
    });

    await Promise.all([p1, p2]);

    assert.strictEqual(sharedState, 2);
  });
});

test('a missing path and an empty file never share a digest', async () => {
  const testDir = fs.mkdtempSync(path.join(process.cwd(), 'test-tx-missing-'));
  const absent = path.join(testDir, 'absent.txt');
  const empty = path.join(testDir, 'empty.txt');
  fs.writeFileSync(empty, '', 'utf8');
  const tx = await WorkspaceTransactionManager.beginBatch([absent, empty]);
  assert.notEqual(tx.preBatchHash[absent], tx.preBatchHash[empty]);
  try {
    const expected = await WorkspaceTransactionManager.commitBatch(tx, {
      expectedPostImages: { [absent]: '', [empty]: '' },
    });
    // Expecting content '' at the ABSENT path must not verify: absent !== empty.
    assert.equal(expected.verified, false);
    assert.equal(expected.status, 'conflicted');
  } finally {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

test('rollback preserves paths that appeared after an absent pre-image without ownership evidence', async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'test-tx-created-outsider-'));
  try {
    for (const [name, content] of [['nonempty', 'concurrent bytes\n'], ['empty', '']] as const) {
      const target = path.join(root, name);
      const tx = await WorkspaceTransactionManager.beginBatch([target]);
      fs.writeFileSync(target, content);
      const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx);
      assert.equal(result.verification, false);
      assert.match(result.conflicts[0] ?? '', /no trusted creation identity/);
      assert.equal(fs.readFileSync(target, 'utf8'), content);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollback removes a confirmed creation only while identity and content match', async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'test-tx-owned-create-'));
  try {
    const target = path.join(root, 'created.txt');
    const expected = 'created by this dispatch\n';
    const tx = await WorkspaceTransactionManager.beginBatch([target]);
    fs.writeFileSync(target, expected);
    WorkspaceTransactionManager.recordCreatedFileOwnership(tx, target, {
      ...captureEffectFileIdentity(target),
      expectedContent: expected,
    });
    const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: path.join(root, 'evidence') });
    assert.equal(result.verification, true);
    assert.equal(fs.existsSync(target), false);
    assert.equal(result.retainedCaptures?.length, 1);
    assert.equal(fs.readFileSync(result.retainedCaptures![0]!, 'utf8'), expected);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollback preserves edited, same-byte replacement, and partial creation contents', async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'test-tx-created-conflict-'));
  try {
    for (const scenario of ['edited', 'same_bytes_replaced', 'partial'] as const) {
      const target = path.join(root, `${scenario}.txt`);
      const expected = 'expected creation bytes\n';
      const tx = await WorkspaceTransactionManager.beginBatch([target]);
      fs.writeFileSync(target, expected);
      const originalIdentity = captureEffectFileIdentity(target);
      WorkspaceTransactionManager.recordCreatedFileOwnership(tx, target, {
        ...originalIdentity,
        expectedContent: expected,
      });
      if (scenario === 'edited') {
        fs.writeFileSync(target, 'edited bytes\n');
      } else if (scenario === 'same_bytes_replaced') {
        const replacement = path.join(root, `${scenario}.replacement`);
        fs.writeFileSync(replacement, expected);
        assert.notEqual(String(fs.statSync(replacement, { bigint: true }).ino), originalIdentity.inode);
        fs.renameSync(replacement, target);
      } else {
        fs.writeFileSync(target, 'partial');
      }
      const content = fs.readFileSync(target, 'utf8');
      const replacementStat = scenario === 'same_bytes_replaced' ? fs.statSync(target) : undefined;
      const result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: path.join(root, 'evidence') });
      assert.equal(result.verification, false, scenario);
      assert.ok(result.conflicts.length > 0, scenario);
      assert.equal(fs.readFileSync(target, 'utf8'), content, scenario);
      if (replacementStat) {
        assert.equal(fs.statSync(target).dev, replacementStat.dev);
        assert.equal(fs.statSync(target).ino, replacementStat.ino);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollback restores a same-byte replacement captured between validation and rename', async () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'test-tx-created-capture-race-'));
  const target = path.join(root, 'created.txt');
  const displaced = path.join(root, 'displaced-owned-file.txt');
  const replacement = path.join(root, 'same-byte-replacement.txt');
  const expected = 'expected creation bytes\n';
  const tx = await WorkspaceTransactionManager.beginBatch([target]);
  try {
    fs.writeFileSync(target, expected);
    const originalIdentity = captureEffectFileIdentity(target);
    WorkspaceTransactionManager.recordCreatedFileOwnership(tx, target, {
      ...originalIdentity,
      expectedContent: expected,
    });
    fs.writeFileSync(replacement, expected);
    const replacementStat = fs.statSync(replacement, { bigint: true });
    assert.notEqual(String(replacementStat.ino), originalIdentity.inode);

    let injected = false;
    __testOnlySetOwnedFileReplacementFault((phase, context) => {
      if (!injected && phase === 'before_capture' && context.targetPath === target) {
        injected = true;
        fs.renameSync(target, displaced);
        fs.renameSync(replacement, target);
      }
    });
    let result;
    try {
      result = await WorkspaceTransactionManager.undoLastMutationBatch(tx, { runDir: path.join(root, 'evidence') });
    } finally {
      __testOnlySetOwnedFileReplacementFault(null);
    }

    assert.equal(injected, true);
    assert.equal(result.verification, false);
    assert.match(result.conflicts[0] ?? '', /identity/);
    assert.equal(fs.readFileSync(target, 'utf8'), expected);
    const displacement = fs.statSync(target, { bigint: true });
    assert.equal(displacement.dev, replacementStat.dev);
    assert.equal(displacement.ino, replacementStat.ino);
    assert.equal(fs.readFileSync(displaced, 'utf8'), expected);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
