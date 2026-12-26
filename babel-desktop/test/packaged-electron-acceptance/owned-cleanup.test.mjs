// License: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {EventEmitter, once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cleanupOwnedFixture, closeOwnedWindowsApp} from './owned-cleanup.mjs';

test('cleanup settles the task and kills its owned tree before releasing provider and profile', async () => {
  const order = [];
  const result = await cleanupOwnedFixture({
    settleTurn: async () => { order.push('settle'); },
    terminateTree: async () => { order.push('terminate'); return true; },
    releaseProvider: async () => { order.push('release'); },
    retainProvider: () => { order.push('retain'); },
    removeProfile: async () => { order.push('remove'); },
    profileAbsent: async () => true,
  });
  assert.deepEqual(order, ['settle', 'terminate', 'release', 'remove']);
  assert.equal(result.state, 'terminated');
  assert.deepEqual(result.profileCleanup, {state: 'removed', attempts: 1});
});

test('transient Windows profile removal errors retry and verify the owned profile is absent', async () => {
  let present = true;
  let attempts = 0;
  const result = await cleanupOwnedFixture({
    settleTurn: async () => {},
    terminateTree: async () => true,
    releaseProvider: async () => {},
    retainProvider: () => assert.fail('terminated tree must not retain provider'),
    removeProfile: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('private path must not escape');
        error.code = 'EPERM';
        throw error;
      }
      present = false;
    },
    profileAbsent: async () => !present,
  });

  assert.equal(attempts, 2);
  assert.equal(result.state, 'terminated');
  assert.deepEqual(result.profileCleanup, {state: 'removed', attempts: 2});
  assert.deepEqual(result.errors, []);
  assert.ok(!JSON.stringify(result).includes('private path'));
});

test('persistent transient profile removal errors stop after the bounded retry count with a sanitized code', async () => {
  let attempts = 0;
  const result = await cleanupOwnedFixture({
    settleTurn: async () => {},
    terminateTree: async () => true,
    releaseProvider: async () => {},
    retainProvider: () => assert.fail('terminated tree must not retain provider'),
    removeProfile: async () => {
      attempts += 1;
      const error = new Error('C:\\private\\profile');
      error.code = 'EPERM';
      throw error;
    },
    profileAbsent: async () => false,
  });

  assert.equal(attempts, 4);
  assert.equal(result.state, 'terminated');
  assert.deepEqual(result.errors, ['profile']);
  assert.deepEqual(result.profileCleanup, {state: 'failed', code: 'EPERM', attempts: 4});
  assert.ok(!JSON.stringify(result).includes('C:\\private\\profile'));
});

test('permanent profile removal errors are reported once without retrying', async () => {
  let attempts = 0;
  const result = await cleanupOwnedFixture({
    settleTurn: async () => {},
    terminateTree: async () => true,
    releaseProvider: async () => {},
    retainProvider: () => assert.fail('terminated tree must not retain provider'),
    removeProfile: async () => {
      attempts += 1;
      const error = new Error('private detail');
      error.code = 'EACCES';
      throw error;
    },
    profileAbsent: async () => false,
  });

  assert.equal(attempts, 1);
  assert.deepEqual(result.errors, ['profile']);
  assert.deepEqual(result.profileCleanup, {state: 'failed', code: 'OTHER', attempts: 1});
  assert.ok(!JSON.stringify(result).includes('private detail'));
});

test('a successful remove call is not accepted while the owned profile remains present', async () => {
  const result = await cleanupOwnedFixture({
    settleTurn: async () => {},
    terminateTree: async () => true,
    releaseProvider: async () => {},
    retainProvider: () => assert.fail('terminated tree must not retain provider'),
    removeProfile: async () => {},
    profileAbsent: async () => false,
  });

  assert.equal(result.state, 'terminated');
  assert.deepEqual(result.errors, ['profile']);
  assert.deepEqual(result.profileCleanup, {state: 'failed', code: 'OTHER', attempts: 1});
});

test('unconfirmed tree termination retains the provider and profile', async () => {
  const order = [];
  const result = await cleanupOwnedFixture({
    settleTurn: async () => { order.push('settle'); throw new Error('timeout'); },
    terminateTree: async () => { order.push('terminate'); return false; },
    releaseProvider: async () => { order.push('release'); },
    retainProvider: () => { order.push('retain'); },
    removeProfile: async () => { order.push('remove'); },
    profileAbsent: async () => { order.push('verify-absent'); return false; },
  });
  assert.deepEqual(order, ['settle', 'terminate', 'retain']);
  assert.equal(result.state, 'unresolved');
  assert.equal(result.turnSettled, false);
  assert.equal(result.profileCleanup, undefined);
});

function launcherFixture() {
  return Object.assign(new EventEmitter(), {pid: 120, exitCode: null, signalCode: null});
}

test('a hung close can only force the original live launcher tree', async () => {
  const launcher = launcherFixture();
  const calls = [];
  const app = {process: () => launcher, close: async () => { calls.push('close'); throw new Error('closed transport'); }};
  const result = await closeOwnedWindowsApp(app, {
    captureTree: async pid => new Set([pid, 121]),
    forceTree: pid => {
      calls.push(pid);
      launcher.exitCode = 1;
      launcher.emit('close');
      return true;
    },
    gone: pid => { calls.push('check-' + pid); return true; },
  });
  assert.equal(result, true);
  assert.deepEqual(calls, ['close', 120, 'check-120', 'check-121']);
});

test('launcher exit without stdio close or with a surviving worker cannot release the provider', async () => {
  for (const scenario of ['open-pipes', 'worker-alive', 'missing-snapshot', 'exited-before-close']) {
    const launcher = launcherFixture();
    const order = [];
    const app = {process: () => launcher, close: async () => {
      order.push('close');
      launcher.exitCode = 0;
      launcher.emit('exit');
      if (scenario !== 'open-pipes') launcher.emit('close');
    }};
    const result = await cleanupOwnedFixture({
      settleTurn: async () => {},
      terminateTree: () => closeOwnedWindowsApp(app, {
        captureTree: async pid => {
          if (scenario === 'exited-before-close') launcher.exitCode = 1;
          if (scenario === 'missing-snapshot') throw new Error('unavailable');
          return new Set([pid, 121]);
        },
        forceTree: () => { order.push('force'); return false; },
        gone: pid => pid !== 121 || scenario !== 'worker-alive',
        timeout: 10,
      }),
      releaseProvider: async () => { order.push('release'); },
      retainProvider: () => { order.push('retain'); },
      removeProfile: async () => { order.push('remove'); },
      profileAbsent: async () => true,
    });
    assert.equal(result.state, 'unresolved', scenario);
    assert.deepEqual(order, scenario === 'exited-before-close' ? ['retain'] : ['close', 'retain'], scenario);
  }
});

test('a worker holding the profile as cwd outlives its launcher and must exit before removal', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'babel-window-close-'));
  // Use private IPC for readiness and teardown so the worker does not hold the launcher's stdio open.
  const worker = `
    process.once('disconnect', () => setTimeout(() => {
      require('node:fs').writeFileSync('released', 'worker settled');
    }, 250));
    process.send(process.pid);
  `;
  const launcher = spawn(process.execPath, ['-e', `
    const worker = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1]],
      {detached: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
    worker.once('message', pid => process.send(pid));
    process.once('message', () => process.exit(0));
    process.once('disconnect', () => process.exit(1));
  `, worker], {cwd: profile, stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
  try {
    const [workerPid] = await once(launcher, 'message', {signal: AbortSignal.timeout(15_000)});
    const app = {process: () => launcher, close: async () => { launcher.send('quit'); }};
    const closed = await closeOwnedWindowsApp(app, {
      // The installed Windows lane runs the real process snapshot and exit checks.
      ...(process.platform === 'win32' ? {} : {captureTree: async pid => new Set([pid, workerPid])}),
      forceTree: () => assert.fail('clean shutdown should not signal the tree'),
    });
    assert.equal(closed, true);
    assert.equal(await readFile(join(profile, 'released'), 'utf8'), 'worker settled');
  } finally {
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
    await rm(profile, {recursive: true, force: true});
  }
});

test('a persistent Windows profile lock still fails and identifies only the affected area', async () => {
  const profile = 'C:\\private\\temporary-profile';
  const path = profile + '\\acceptance-project\\private-name';
  const result = await cleanupOwnedFixture({
    profile,
    settleTurn: async () => {},
    terminateTree: async () => true,
    releaseProvider: async () => {},
    retainProvider: () => assert.fail('terminated tree must not retain provider'),
    removeProfile: async () => { throw Object.assign(new Error(path), {code: 'EBUSY', path}); },
    profileAbsent: async () => false,
  });
  assert.deepEqual(result.errors, ['profile']);
  assert.deepEqual(result.profileCleanup, {state: 'failed', code: 'EBUSY', area: 'project', attempts: 4});
  assert.ok(!JSON.stringify(result).includes('private'));
});
