import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resetDockerAvailabilityCache, setDockerAvailableForTest } from '../config/benchmarkContainer.js';
import { resolveIsolationBrokerFlags } from './chatEngineIsolationFlags.js';

const keys = ['BABEL_EXECUTION_PROFILE', 'BABEL_REQUIRE_CLEAN_TREE', 'BABEL_DIRTY_TREE', 'BABEL_DOCKER_DISABLE', 'BABEL_ALLOW_HOST_FALLBACK', 'BABEL_BENCHMARK_DOCKER_IMAGE', 'BABEL_BENCHMARK_DOCKER_EXTRA_ARGS', 'BABEL_BENCHMARK_MODE', 'BABEL_GIT_PATH'] as const;

function withGitProbe(t: TestContext, overrides: Record<string, string>, run: (probe: {
  flags: () => ReturnType<typeof resolveIsolationBrokerFlags>;
  calls: () => number;
  clean: () => void;
  output: (stdout: string) => void;
}) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'babel-isolation-flags-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let calls = 0;
  let dirtyOutput = ' M tracked.txt\n';
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { BABEL_EXECUTION_PROFILE: 'dev_local', BABEL_DOCKER_DISABLE: 'true' }, overrides);
  t.mock.method(childProcess, 'spawnSync', (command: string, args: readonly string[]) => {
    assert.match(basename(command), /^git(?:\.exe)?$/i);
    assert.deepEqual(args.slice(-2), ['status', '--porcelain']);
    calls++;
    const stdout = Buffer.from(dirtyOutput);
    const stderr = Buffer.alloc(0);
    return { pid: 1, output: [null, stdout, stderr], stdout, stderr, status: 0, signal: null };
  });
  syncBuiltinESMExports();
  try {
    run({
      flags: () => resolveIsolationBrokerFlags(root),
      calls: () => calls,
      clean: () => { dirtyOutput = ''; },
      output: (stdout: string) => { dirtyOutput = stdout; },
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    resetDockerAvailabilityCache();
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
}

test('host profile without clean-tree enforcement does not spawn an unused Git status', t => {
  withGitProbe(t, {}, probe => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(probe.flags(), { isolationRequired: false, isolationAvailable: false, hostFallbackAllowed: true, dirtyTree: false });
    }
    assert.equal(probe.calls(), 0);
  });
});

test('explicit clean-tree enforcement still observes changed working-tree state on every check', t => {
  withGitProbe(t, { BABEL_REQUIRE_CLEAN_TREE: '1' }, probe => {
    assert.equal(probe.flags().dirtyTree, true);
    probe.clean();
    assert.equal(probe.flags().dirtyTree, false);
    assert.equal(probe.calls(), 2);
  });
});

test('an isolation-requiring host escalation still checks the working tree', t => {
  withGitProbe(t, { BABEL_EXECUTION_PROFILE: 'safe_repo' }, probe => {
    const flags = probe.flags();
    assert.equal(flags.isolationRequired, true);
    assert.equal(flags.hostFallbackAllowed, true);
    assert.equal(flags.dirtyTree, true);
    assert.equal(probe.calls(), 1);
  });
});

test('a Docker isolation profile still checks the working tree', t => {
  withGitProbe(t, { BABEL_EXECUTION_PROFILE: 'safe_repo', BABEL_DOCKER_DISABLE: 'false', BABEL_BENCHMARK_DOCKER_IMAGE: 'fixture/image:test' }, probe => {
    setDockerAvailableForTest(true);
    assert.deepEqual(probe.flags(), { isolationRequired: true, isolationAvailable: true, hostFallbackAllowed: false, dirtyTree: true });
    assert.equal(probe.calls(), 1);
  });
});

test('Babel project-local state never counts as a dirty user tree', t => {
  withGitProbe(t, { BABEL_REQUIRE_CLEAN_TREE: '1' }, probe => {
    probe.output('?? .babel/\n');
    assert.equal(probe.flags().dirtyTree, false);
    probe.output('?? .babel/\n M src/app.ts\n');
    assert.equal(probe.flags().dirtyTree, true);
  });
});

test('explicit dirty-tree overrides preserve their existing precedence', t => {
  withGitProbe(t, {}, probe => {
    process.env.BABEL_DIRTY_TREE = '1';
    assert.equal(probe.flags().dirtyTree, true);
    process.env.BABEL_EXECUTION_PROFILE = 'safe_repo';
    process.env.BABEL_REQUIRE_CLEAN_TREE = '1';
    process.env.BABEL_DIRTY_TREE = '0';
    assert.equal(probe.flags().dirtyTree, false);
    assert.equal(probe.calls(), 0);
  });
});
