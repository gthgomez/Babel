import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { summarizeRequiredTap } from '../../babel-cli/scripts/summarize_required_tap.mjs';
import { updateUnitDurations } from '../../babel-cli/scripts/update_ci_unit_durations.mjs';
import {
  discoverDirectHostPythonBin,
  HOST_PYTHON_UNIT_PATHS,
  probeUnitShardHostPython,
} from '../../babel-cli/scripts/ci_unit_host_python_probe.mjs';

const implementation = new URL('../../babel-cli/scripts/run_ci_unit_shard.mjs', import.meta.url);
const prefix = 'tsx --no-warnings=ExperimentalWarning --import ./src/testinfra/register-no-ambient-inference.mjs --test ';
async function api() {
  assert.ok(existsSync(implementation), 'Missing exhaustive canonical unit sharding');
  return import(implementation);
}
function fixture(t, paths, patterns = ['src/*.test.ts', 'src/agent/**/*.test.ts']) {
  const root = mkdtempSync(join(tmpdir(), 'babel-ci-shard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '// controlled discovery fixture\n');
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:unit': prefix + patterns.join(' ') } }));
  return root;
}

test('shards are disjoint and exhaust exactly the canonical direct and recursive patterns', async t => {
  const { prepareUnitShard } = await api();
  const expected = ['src/a.test.ts', 'src/b.test.ts', 'src/agent/c.test.ts', 'src/agent/nested/d.test.ts'].sort();
  const root = fixture(t, [...expected, 'src/ignored.ts', 'src/other/unused.test.ts']);
  const shards = Array.from({ length: 4 }, (_, index) => prepareUnitShard(root, index, 4));
  assert.deepEqual(shards[0].inventory, expected);
  const union = shards.flatMap(shard => shard.selected).sort();
  assert.deepEqual(union, expected);
  assert.equal(new Set(union).size, union.length);
  assert.ok(shards.every(shard => shard.selected.length === 1));
});

test('overlapping canonical globs never execute a file twice', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/agent/a.test.ts', 'src/agent/b.test.ts'], ['src/**/*.test.ts', 'src/agent/*.test.ts']);
  const shard = prepareUnitShard(root, 0, 1);
  assert.deepEqual(shard.selected, ['src/agent/a.test.ts', 'src/agent/b.test.ts']);
});

test('a zero-byte discovered test fails before launching a synthetic file-only result', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  writeFileSync(join(root, 'src/a.test.ts'), '');
  assert.throws(() => prepareUnitShard(root, 0, 1), /empty test file/);
});

test('canonical no-ambient inference loader and runner options survive sharding', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  const shard = prepareUnitShard(root, 0, 1);
  assert.deepEqual(shard.args, [
    '--no-warnings=ExperimentalWarning', '--import', './src/testinfra/register-no-ambient-inference.mjs',
    '--test-reporter=./scripts/required_tap_reporter.mjs', '--test-concurrency=1', '--test', 'src/a.test.ts',
  ]);
});

test('invalid shard coordinates and empty shards fail closed', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  for (const [index, count] of [[-1, 2], [2, 2], [0, 0], [0.5, 2], [0, 1.5], [0, 2]]) {
    assert.throws(() => prepareUnitShard(root, index, count), /shard/i);
  }
});

test('a missing canonical glob or empty total inventory fails instead of certifying incomplete coverage', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts', 'src/missing/*.test.ts']);
  assert.throws(() => prepareUnitShard(root, 0, 1), /matched no test files/);
  const empty = fixture(t, [], ['src/*.test.ts']);
  assert.throws(() => prepareUnitShard(empty, 0, 1), /matched no test files/);
});

test('unexpected runner and shell expressions fail rather than change the canonical selection', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  for (const script of ['node --test src/*.test.ts', prefix + 'src/*.test.ts && echo bypass', prefix + '"src/*.test.ts"', prefix + '../outside.test.ts']) {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:unit': script } }));
    assert.throws(() => prepareUnitShard(root, 0, 1), /canonical|pattern|command/i);
  }
});

test('unit shards delegate exact required-suite inventories without losing coverage', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts', 'src/b.test.ts', 'src/agent/c.test.ts', 'src/agent/d.test.ts'], ['src/*.test.ts', 'src/agent/*.test.ts']);
  const raw = prefix + 'src/a.test.ts src/agent/c.test.ts';
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: {
    'test:unit': prefix + 'src/*.test.ts src/agent/*.test.ts',
    'test:chat-truth:raw': raw,
    'test:harness-runtime:raw': raw,
  } }));
  const shards = Array.from({ length: 2 }, (_, index) => prepareUnitShard(root, index, 2));
  assert.deepEqual(shards[0].inventory, ['src/a.test.ts', 'src/agent/c.test.ts', 'src/agent/d.test.ts', 'src/b.test.ts']);
  assert.deepEqual(shards[0].delegated.map(entry => entry.path), ['src/a.test.ts', 'src/agent/c.test.ts']);
  assert.deepEqual(shards[0].delegated.map(entry => entry.suites), [['chat-truth', 'harness-runtime'], ['chat-truth', 'harness-runtime']]);
  assert.deepEqual(shards[0].shardInventory, ['src/agent/d.test.ts', 'src/b.test.ts']);
  assert.deepEqual(shards.flatMap(shard => shard.selected).sort(), ['src/agent/d.test.ts', 'src/b.test.ts']);
  assert.equal(shards[0].scheduling.shardInventoryCount + shards[0].delegated.length, shards[0].inventory.length);
})

test('stale duration hints only affect weights, never selection or coverage', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts', 'src/b.test.ts'], ['src/*.test.ts']);
  const path = 'src/a.test.ts';
  const sha256 = source => createHash('sha256').update(source).digest('hex');
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(join(root, 'config/ci-unit-durations.json'), JSON.stringify({ schemaVersion: 1, platforms: { win32: {
    [path]: { sha256: sha256(readFileSync(join(root, path))), durationMs: 9000 },
  } } }));
  const measured = prepareUnitShard(root, 0, 1, { platform: 'win32' });
  assert.equal(measured.scheduling.measuredShardFiles, 1);
  assert.equal(measured.scheduling.estimatedMs, 10000);
  assert.deepEqual(measured.selected, measured.shardInventory);
  writeFileSync(join(root, path), '// changed source identity\n');
  const stale = prepareUnitShard(root, 0, 1, { platform: 'win32' });
  assert.equal(stale.scheduling.measuredShardFiles, 0);
  assert.equal(stale.scheduling.hintCoverage, 0);
  assert.deepEqual(stale.selected, stale.shardInventory, 'a stale hint must never remove selected work');
})

test('a required suite cannot silently delegate no canonical unit file', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: {
    'test:unit': prefix + 'src/*.test.ts',
    'test:chat-truth:raw': prefix + 'src/nested/elsewhere.test.ts',
  } }));
  mkdirSync(join(root, 'src/nested'), { recursive: true });
  writeFileSync(join(root, 'src/nested/elsewhere.test.ts'), '// outside canonical unit inventory\n');
  assert.throws(() => prepareUnitShard(root, 0, 1), /delegates no canonical unit files/);
})

test('delegated required suites retain the unit no-ambient bootstrap', async () => {
  const { DELEGATED_UNIT_SUITES } = await api();
  const pkg = JSON.parse(readFileSync(new URL('../../babel-cli/package.json', import.meta.url), 'utf8'));
  const loader = './src/testinfra/register-no-ambient-inference.mjs';
  for (const script of ['test:unit', ...DELEGATED_UNIT_SUITES.map(suite => `test:${suite}:raw`)]) {
    const tokens = pkg.scripts[script].trim().split(/\s+/);
    const imports = tokens.flatMap((token, index) => token === '--import' ? [tokens[index + 1]] : []);
    assert.deepEqual(imports, [loader], `${script} must declare the same bootstrap import`);
  }
});

test('a delegated suite that drops the unit bootstrap fails instead of silently changing conditions', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: {
    'test:unit': prefix + 'src/*.test.ts',
    'test:chat-truth:raw': 'tsx --no-warnings=ExperimentalWarning --test src/a.test.ts',
  } }));
  assert.throws(() => prepareUnitShard(root, 0, 1), /must retain the unit no-ambient bootstrap/);
})

test('real host shard inventory is a deterministic exhaustive partition after delegation', async t => {
  const { prepareUnitShard } = await api();
  const packageRoot = fileURLToPath(new URL('../../babel-cli/', import.meta.url));
  for (const platform of ['linux', 'win32']) {
    const shards = Array.from({ length: 4 }, (_, index) => prepareUnitShard(packageRoot, index, 4, { platform }));
    assert.deepEqual(shards.map(shard => shard.selected.length).reduce((sum, count) => sum + count, 0), shards[0].shardInventory.length);
    assert.deepEqual(shards.flatMap(shard => shard.selected).sort(), [...shards[0].shardInventory].sort());
    assert.equal(new Set(shards.flatMap(shard => shard.selected)).size, shards[0].shardInventory.length);
    assert.ok(shards[0].delegated.length > 0, 'required suites must cover part of the canonical inventory');
    assert.ok(shards[0].scheduling.estimatedImbalanceRatio < 1.01, 'balanced estimates must stay within one percent');
    assert.equal(shards[0].scheduling.hintCoverage, shards[0].scheduling.measuredShardFiles / shards[0].scheduling.shardInventoryCount);
    assert.equal(shards[0].scheduling.shardInventoryCount + shards[0].delegated.length, shards[0].inventory.length);
    assert.deepEqual(shards[0].selected, prepareUnitShard(packageRoot, 0, 4, { platform }).selected);
  }
})

test('inventory and selected manifests are stable and differ when the canonical inventory grows', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  const before = prepareUnitShard(root, 0, 1);
  assert.match(before.inventoryHash, /^[a-f0-9]{64}$/);
  assert.equal(before.inventoryHash, prepareUnitShard(root, 0, 1).inventoryHash);
  assert.equal(before.inventoryHash, before.selectionHash);
  writeFileSync(join(root, 'src/b.test.ts'), '// new canonical fixture\n');
  assert.notEqual(before.inventoryHash, prepareUnitShard(root, 0, 1).inventoryHash);
});

test('duration hints survive LF and CRLF checkout differences on the observed platform', async t => {
  const { prepareUnitShard } = await api();
  const root = fixture(t, ['src/a.test.ts'], ['src/*.test.ts']);
  const path = 'src/a.test.ts';
  const source = Buffer.from('// controlled discovery fixture\n');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const artifact = bytes => ({
    complete: true,
    platform: 'win32',
    files: [{ path, sha256: hash(bytes) }],
    timings: [{ path, sha256: hash(bytes), durationMs: 4500 }],
  });
  const timingPath = join(root, 'config/ci-unit-durations.json');
  mkdirSync(dirname(timingPath), { recursive: true });

  writeFileSync(join(root, path), source);
  writeFileSync(timingPath, JSON.stringify(updateUnitDurations(null, [artifact(source)])));
  assert.equal(prepareUnitShard(root, 0, 1, { platform: 'win32' }).scheduling.measuredFiles, 1);

  const windowsSource = Buffer.from(source.toString().replaceAll('\n', '\r\n'));
  writeFileSync(join(root, path), windowsSource);
  const windowsCheckout = prepareUnitShard(root, 0, 1, { platform: 'win32' });
  assert.equal(windowsCheckout.scheduling.measuredFiles, 1);
  assert.equal(windowsCheckout.scheduling.estimatedMs, 4500);

  const refreshed = updateUnitDurations(JSON.parse(readFileSync(timingPath, 'utf8')), [artifact(windowsSource)]);
  writeFileSync(timingPath, JSON.stringify(refreshed));
  writeFileSync(join(root, path), source);
  const linuxCheckout = prepareUnitShard(root, 0, 1, { platform: 'win32' });
  assert.equal(linuxCheckout.scheduling.measuredFiles, 1);
  assert.equal(linuxCheckout.scheduling.estimatedMs, 4500);
  assert.equal(prepareUnitShard(root, 0, 1, { platform: 'linux' }).scheduling.measuredFiles, 0);

  writeFileSync(join(root, path), Buffer.from(windowsSource.toString().replace('controlled', 'meaningful')));
  const changed = prepareUnitShard(root, 0, 1, { platform: 'win32' });
  assert.equal(changed.scheduling.measuredFiles, 0, 'a meaningful source edit must invalidate the timing hint');
  assert.deepEqual(changed.selected, [path]);
});

function runnableFixture(t, fails = false) {
  const base = mkdtempSync(join(tmpdir(), 'babel-ci-unit-capture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'cli');
  for (const dir of ['scripts', 'src/testinfra', 'node_modules/tsx/dist']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { 'test:unit': prefix + 'src/*.test.ts' } }));
  // Relocate only the CLI entrypoint. The shared capture helper keeps its real
  // module location so Windows uses the existing native containment owner.
  const capture = new URL('../../babel-cli/scripts/run_logged_tap_child.mjs', import.meta.url).href;
  writeFileSync(join(root, 'scripts/run_ci_unit_shard.mjs'), readFileSync(implementation, 'utf8').replace("'./run_logged_tap_child.mjs'", JSON.stringify(capture)));
  writeFileSync(join(root, 'scripts/ci_unit_host_python_probe.mjs'), readFileSync(new URL('../../babel-cli/scripts/ci_unit_host_python_probe.mjs', import.meta.url)));
  writeFileSync(join(root, 'scripts/required_tap_reporter.mjs'), readFileSync(new URL('../../babel-cli/scripts/required_tap_reporter.mjs', import.meta.url)));
  writeFileSync(join(root, 'src/testinfra/register-no-ambient-inference.mjs'), '');
  writeFileSync(join(root, 'src/actual.test.ts'), `import test from 'node:test'; import { existsSync } from 'node:fs'; test('positive control', () => {}); test('actual disposable test', () => { if (existsSync('artifacts/ci-unit/full.tap')) throw Error('growing TAP must stay outside source capture'); ${fails ? "throw Error('intentional fixture failure')" : ''} });\n`);
  // This fixture needs no TypeScript transpilation. Forward the unchanged
  // canonical argv to Node's real test runner instead of emitting canned TAP.
  writeFileSync(join(root, 'node_modules/tsx/dist/cli.mjs'), `import { spawnSync } from 'node:child_process'; console.error('launcher diagnostic'); const result = spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' }); process.exitCode = result.status ?? 1;\n`);
  return root;
}

for (const fails of [false, true]) test(`standalone shard retains raw TAP, stderr and truthful ${fails ? 'failure' : 'success'} evidence`, t => {
  const root = runnableFixture(t, fails);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const result = spawnSync(process.execPath, ['scripts/run_ci_unit_shard.mjs', '--shard-index', '0', '--shard-count', '1'], {
    cwd: root, env, encoding: 'utf8', timeout: 30000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, fails ? 1 : 0, result.stderr);
  const artifacts = join(root, 'artifacts/ci-unit');
  assert.ok(existsSync(join(artifacts, 'full.tap')), 'standalone run must retain TAP without CI Tee-Object');
  const tap = readFileSync(join(artifacts, 'full.tap'), 'utf8');
  assert.ok(result.stdout.includes(tap), 'progress remains streamed to the caller');
  assert.ok(!tap.includes('launcher diagnostic'), 'stderr must not corrupt raw TAP');
  assert.match(readFileSync(join(artifacts, 'full.tap.stderr.log'), 'utf8'), /launcher diagnostic/);
  const summary = summarizeRequiredTap('unit', artifacts);
  assert.equal(summary.status, fails ? 'failed' : 'complete');
  assert.equal(summary.testCount, 2);
  assert.equal(summary.failed, fails ? 1 : 0);
  assert.equal(summary.selectedFileCount, 1);
  assert.deepEqual(summary.errors, []);
});

test('a failed launch replaces prior TAP and removes stale execution evidence', t => {
  const root = runnableFixture(t);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const run = () => spawnSync(process.execPath, ['scripts/run_ci_unit_shard.mjs', '--shard-index', '0', '--shard-count', '1'], {
    cwd: root, env, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(run().status, 0);
  const artifacts = join(root, 'artifacts/ci-unit');
  assert.equal(summarizeRequiredTap('unit', artifacts).status, 'complete');
  writeFileSync(join(root, 'node_modules/tsx/dist/cli.mjs'), "console.error('deliberate launch failure'); process.exitCode = 7;\n");
  const result = run();
  assert.ifError(result.error);
  assert.equal(result.status, 7, result.stderr);
  assert.equal(readFileSync(join(artifacts, 'full.tap'), 'utf8'), '');
  assert.equal(existsSync(join(artifacts, 'execution.json')), false);
  assert.equal(existsSync(join(artifacts, 'results.json')), false);
  assert.match(readFileSync(join(artifacts, 'full.tap.stderr.log'), 'utf8'), /deliberate launch failure/);
  assert.notEqual(summarizeRequiredTap('unit', artifacts).status, 'complete');
});

test('host-python probe is a no-op when shard selection has no governed integration tests', () => {
  const { env, record } = probeUnitShardHostPython(['src/other.test.ts']);
  assert.deepEqual(env, {});
  assert.equal(record.required, false);
});

test('host-python probe preserves explicit BABEL_WORKSPACE_PYTHON without override', (t) => {
  const bin = discoverDirectHostPythonBin({
    ...process.env,
    BABEL_WORKSPACE_PYTHON: undefined,
    BABEL_PYTHON: undefined,
  });
  if (!bin) {
    t.skip('no direct host Python on this runner (py launcher alone is insufficient for BABEL_WORKSPACE_PYTHON)');
  }
  const { env, record } = probeUnitShardHostPython(HOST_PYTHON_UNIT_PATHS, {
    ...process.env,
    BABEL_WORKSPACE_PYTHON: bin,
    BABEL_PYTHON: undefined,
  });
  assert.deepEqual(env, {});
  assert.equal(record.configuredInterpreter, bin);
  assert.equal(record.configuredWorks, true);
  assert.equal(record.resolved, `env:${bin}`);
});

test('host-python probe does not auto-discover when explicit binding is broken', () => {
  const { env, record } = probeUnitShardHostPython(HOST_PYTHON_UNIT_PATHS, {
    ...process.env,
    BABEL_WORKSPACE_PYTHON: '/nonexistent/babel/python-should-not-auto-fallback',
    BABEL_PYTHON: undefined,
  });
  assert.deepEqual(env, {});
  assert.equal(record.configuredWorks, false);
  assert.equal(record.resolved, null);
  assert.match(record.coordinatorAction ?? '', /Configured BABEL_WORKSPACE_PYTHON/);
  assert.ok(!('BABEL_WORKSPACE_PYTHON' in env));
});

test('listing a shard does not launch tests or fabricate execution evidence', t => {
  const root = runnableFixture(t);
  const result = spawnSync(process.execPath, ['scripts/run_ci_unit_shard.mjs', '--shard-index', '0', '--shard-count', '1', '--list'], {
    cwd: root, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(root, 'artifacts/ci-unit/selection.json')));
  assert.equal(existsSync(join(root, 'artifacts/ci-unit/full.tap')), false);
  assert.equal(existsSync(join(root, 'artifacts/ci-unit/execution.json')), false);
  assert.equal(result.stderr, '');
});
