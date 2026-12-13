import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGitCommand, runGitCommandBytes } from './gitExec.js';

const options = { timeoutMs: 5000 };
function blobFixture(t: TestContext, bytes: Buffer): { root: string; hash: string } {
  const root = mkdtempSync(join(tmpdir(), 'babel-git-bytes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(runGitCommand(['init', '-q'], root, options).status, 0);
  writeFileSync(join(root, 'input.bin'), bytes);
  const hash = runGitCommand(['hash-object', '-w', 'input.bin'], root, options);
  assert.equal(hash.status, 0, hash.stderr);
  return { root, hash: hash.stdout.trim() };
}

test('raw Git transport preserves invalid UTF-8 bytes while text callers retain decoding', t => {
  const { root, hash } = blobFixture(t, Buffer.from([0x61, 0xff, 0x00]));
  const args = ['cat-file', 'blob', hash];
  const raw = runGitCommandBytes(args, root, options);
  assert.equal(raw.status, 0);
  assert.deepEqual(raw.stdout, Buffer.from([0x61, 0xff, 0x00]));
  const text = runGitCommand(args, root, options);
  assert.equal(text.status, 0);
  assert.equal(text.stdout, 'a\ufffd\0');
});

test('raw Git transport preserves process failure and bounded output admission', t => {
  const { root, hash } = blobFixture(t, Buffer.alloc(32768));
  const failed = runGitCommandBytes(['cat-file', 'blob', 'missing-object'], root, options);
  assert.equal(failed.status, 128);
  const oversized = runGitCommandBytes(
    ['cat-file', 'blob', hash],
    root,
    { ...options, maxBuffer: 1024 },
  );
  assert.equal(oversized.status, null, 'overflow is an incomplete process result, not success');
  assert.match(oversized.stderr.toString('utf8'), /ENOBUFS|maxBuffer|buffer/i);
  const alias = runGitCommandBytes(['--version'], root, { env: { ...process.env, BABEL_GIT_PATH: process.execPath } });
  assert.equal(alias.status, null, 'a Node executable cannot stand in for inspection Git');
});
