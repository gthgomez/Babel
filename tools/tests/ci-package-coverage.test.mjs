import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const require = createRequire(new URL('babel-cli/package.json', root));
const { load } = require('js-yaml');
const workflow = load(readFileSync(new URL('.github/workflows/typecheck.yml', root), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('babel-cli/package.json', root), 'utf8'));
const components = pkg.scripts.test.split(/\s*&&\s*/).map(command => {
  const match = /^npm run ([a-z0-9:-]+)$/.exec(command);
  assert.ok(match, `Unrecognized canonical package component: ${command}`);
  return match[1];
});

test('canonical components have real package-owned entrypoints', () => {
  for (const component of components) {
    assert.equal(typeof pkg.scripts[component], 'string', `Missing script ${component}`);
    if (component === 'test:unit') continue; // Exhaustive globs are checked by unit-sharding regressions.
    const entrypoints = [...pkg.scripts[component].matchAll(/\b(?:scripts|src)\/[\w./-]+\.(?:ts|mjs|js)\b/g)];
    assert.ok(entrypoints.length > 0, `No reviewed entrypoint for ${component}`);
    for (const [path] of entrypoints) assert.ok(existsSync(new URL('babel-cli/' + path, root)), `Missing entrypoint for ${component}`);
  }
});

test('every canonical package component runs on Linux; all portable components also run on Windows', () => {
  const job = workflow.jobs['package-components'];
  assert.ok(job, 'Missing hosted package component coverage');
  const matrix = job.strategy.matrix;
  assert.deepEqual(matrix.os, ['ubuntu-latest', 'windows-latest']);
  assert.equal(job.strategy['fail-fast'], false);
  const portable = job.steps.find(step => step.id === 'package_component');
  assert.match(portable.run, /package\.scripts\.test/);
  assert.match(portable.run, /npm run \$suite/);
  assert.deepEqual(workflow.jobs['unit-shards'].strategy.matrix.os, matrix.os);
  assert.equal(workflow.jobs['docker-smoke']['runs-on'], 'ubuntu-latest');
  assert.ok(components.includes('test:unit') && components.includes('test:smoke-fixtures'));
});

test('portable execution runs every selected component and retains any failing subprocess status', t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-ci-components-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const packageRoot = join(base, 'package');
  mkdirSync(packageRoot);
  mkdirSync(join(base, 'artifacts', 'ci-package'), { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ scripts: { test: 'npm run test:unit && npm run test:future-one && npm run test:smoke-fixtures && npm run test:future-two' } }));
  const script = workflow.jobs['package-components'].steps.find(step => step.id === 'package_component').run;
  // A controlled executable stand-in records selection without running the heavy suites.
  const npm = `function npm { param($verb, $suite)\nif ($verb -ne 'run') { throw 'Unexpected invocation' }\nWrite-Output "selected:$suite"\n$global:LASTEXITCODE = if ($suite -eq $env:BABEL_CI_PROBE_FAILURE) { 7 } else { 0 }\n}\n`;
  for (const failed of ['', 'test:future-one']) {
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', npm + script], {
      cwd: packageRoot, env: { ...process.env, BABEL_CI_PROBE_FAILURE: failed }, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, failed ? 7 : 0, result.stderr);
    const selected = [...result.stdout.matchAll(/selected:([a-z0-9:-]+)/g)].map(match => match[1]);
    assert.deepEqual(selected, ['test:future-one', 'test:future-two']);
    const results = JSON.parse(readFileSync(join(base, 'artifacts', 'ci-package', 'results.json'), 'utf8').replace(/^\uFEFF/, ''));
    assert.deepEqual(results.map(result => result.suite), ['test:future-one', 'test:future-two']);
    assert.deepEqual(results.map(result => result.exitCode), failed ? [7, 0] : [0, 0]);
  }
});

test('both protected platform checks depend on package and architecture coverage', () => {
  for (const name of ['linux-validation', 'windows-portability']) {
    const job = workflow.jobs[name];
    for (const dependency of ['security', 'public-content-policy', 'package-components', 'architecture-regressions']) {
      assert.ok(job.needs.includes(dependency), `${name} must gate ${dependency}`);
    }
    assert.equal(job['continue-on-error'], undefined);
    assert.equal(job.if, 'always()', 'Required jobs must run and explicitly reject failed/skipped dependencies');
    const guard = job.steps[0];
    assert.equal(guard.env.NEEDS_JSON, '${{ toJSON(needs) }}');
    assert.equal(guard.name, 'Require every coverage dependency to succeed');
  }
});

test('clean dependency preflight gates full workloads without gating security checks', () => {
  const preflight = workflow.jobs['dependency-preflight'];
  assert.ok(preflight);
  assert.deepEqual(preflight.needs, ['detect-scope']);
  assert.equal(preflight.if, "needs.detect-scope.outputs.full == 'true'");
  assert.equal(preflight['continue-on-error'], undefined);
  assert.ok(preflight.steps.some(step => step.with?.['node-version'] === '22.19.0'));
  assert.ok(preflight.steps.some(step => step.run === 'npm ci --ignore-scripts' && step['working-directory'] === 'babel-cli'));
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'dependency-preflight' || !job.needs?.includes('detect-scope')) continue;
    if (name === 'fast-validation' || name === 'draft-feedback') continue;
    if (name === 'consumer-artifact') {
      assert.ok(job.needs.includes('consumer-candidate'), 'The producer must pass preflight and its install canary');
      assert.ok(workflow.jobs['consumer-candidate'].needs.includes('dependency-preflight'));
      continue;
    }
    assert.ok(job.needs.includes('dependency-preflight'), `${name} must wait for clean install`);
  }
  for (const name of ['security', 'public-content-policy', 'policy-integrity', 'public-pr-metadata-tests']) {
    assert.ok(!workflow.jobs[name].needs?.includes('dependency-preflight'), `${name} must run even if install fails`);
  }
});

test('protected guards reject failed preflight even when every expensive job skips', () => {
  for (const name of ['linux-validation', 'windows-portability']) {
    const job = workflow.jobs[name];
    for (const result of ['failure', 'cancelled', 'skipped', null]) {
      const dependencies = Object.fromEntries(job.needs.map(dependency => [dependency, { result: 'skipped' }]));
      for (const dependency of ['detect-scope', 'fast-validation', 'security', 'public-content-policy', 'policy-integrity', 'public-pr-metadata-tests']) {
        dependencies[dependency] = { result: 'success' };
      }
      dependencies['dependency-preflight'] = { result };
      const observed = spawnSync('pwsh', ['-NoProfile', '-Command', job.steps[0].run], {
        env: { ...process.env, NEEDS_JSON: JSON.stringify(dependencies), MERGE_LANE: 'full' }, encoding: 'utf8', timeout: 15000,
      });
      assert.ifError(observed.error);
      assert.notEqual(observed.status, 0, `${name}: preflight ${result} cannot accept skipped coverage`);
    }
  }
});

test('real protected-job dependency guards reject failure, cancellation, skipped and missing results', () => {
  for (const name of ['linux-validation', 'windows-portability']) {
    const guard = workflow.jobs[name].steps[0];
    assert.equal(guard.name, 'Require every coverage dependency to succeed');
    for (const result of ['success', 'failure', 'cancelled', 'skipped', null]) {
      const dependencies = Object.fromEntries(workflow.jobs[name].needs.map(dependency => [dependency, { result: 'success' }]));
      dependencies['package-components'].result = result;
      const processResult = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
        env: { ...process.env, NEEDS_JSON: JSON.stringify(dependencies) }, encoding: 'utf8', timeout: 15000,
      });
      assert.ifError(processResult.error);
      assert.equal(processResult.status === 0, result === 'success', `${name}: ${result}: ${processResult.stderr}`);
    }
    const empty = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
      env: { ...process.env, NEEDS_JSON: '{}' }, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(empty.error);
    assert.notEqual(empty.status, 0, `${name}: missing dependencies must fail`);
  }
});

test('fast-lane guards accept skipped heavy jobs and still reject skipped policy checks', () => {
  // Explicit contract: every always-required/policy dependency must be green.
  // A fast lane may skip heavy qualification jobs, never these.
  const alwaysRequired = [
    'detect-scope',
    'fast-validation',
    'security',
    'public-content-policy',
    'public-release-validation',
    'policy-integrity',
    'public-pr-metadata-tests',
  ];
  for (const name of ['linux-validation', 'windows-portability']) {
    const guard = workflow.jobs[name].steps[0];
    const needs = workflow.jobs[name].needs;
    assert.ok(needs.includes('detect-scope') && needs.includes('fast-validation'), name);
    const dependencies = Object.fromEntries(needs.map(dependency => [dependency, { result: 'skipped' }]));
    for (const required of alwaysRequired) {
      if (dependencies[required]) dependencies[required] = { result: 'success' };
    }
    const fast = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
      env: { ...process.env, NEEDS_JSON: JSON.stringify(dependencies), MERGE_LANE: 'fast', INSTALLER_OPTIONAL: 'false' },
      encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(fast.error);
    assert.equal(fast.status, 0, `${name} fast lane: ${fast.stderr}`);
    for (const required of alwaysRequired.filter(item => dependencies[item])) {
      dependencies[required] = { result: 'skipped' };
      const skippedPolicy = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
        env: { ...process.env, NEEDS_JSON: JSON.stringify(dependencies), MERGE_LANE: 'fast' },
        encoding: 'utf8', timeout: 15000,
      });
      assert.ifError(skippedPolicy.error);
      assert.notEqual(skippedPolicy.status, 0, `${name}: fast lane must reject skipped ${required}`);
      dependencies[required] = { result: 'success' };
    }
  }
});

test('installer skip is allowed on a full pull request and rejected on main', () => {
  const guard = workflow.jobs['windows-portability'].steps[0];
  const dependencies = Object.fromEntries(workflow.jobs['windows-portability'].needs.map(dependency => [dependency, { result: 'success' }]));
  dependencies['installer-lifecycle'].result = 'skipped';
  const optional = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
    env: { ...process.env, NEEDS_JSON: JSON.stringify(dependencies), MERGE_LANE: 'full', INSTALLER_OPTIONAL: 'true' },
    encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(optional.error);
  assert.equal(optional.status, 0, optional.stderr);
  const required = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
    env: { ...process.env, NEEDS_JSON: JSON.stringify(dependencies), MERGE_LANE: 'full', INSTALLER_OPTIONAL: 'false' },
    encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(required.error);
  assert.notEqual(required.status, 0, 'main must reject a skipped installer');
});

test('Docker image is immutable and scoped to the Ubuntu smoke step with no host fallback', () => {
  const job = workflow.jobs['docker-smoke'];
  assert.ok(job, 'Missing isolated hosted smoke job');
  const smoke = job.steps.find(step => step.id === 'docker_smoke');
  assert.ok(smoke);
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.equal(smoke.if, undefined, 'Dedicated smoke job always executes its smoke step');
  const immutableNodeImage = /^(?:public\.ecr\.aws\/docker\/library\/|docker\.io\/library\/)?node@sha256:[a-f0-9]{64}$/;
  const dynamicImageRef = '${{ steps.docker_prepare.outputs.image_ref }}';
  assert.ok(
    immutableNodeImage.test(smoke.env.BABEL_BENCHMARK_DOCKER_IMAGE) ||
      smoke.env.BABEL_BENCHMARK_DOCKER_IMAGE === dynamicImageRef,
    'Smoke step must pin an immutable digest or bind to the prepare-step digest output',
  );
  assert.equal(job.env?.BABEL_BENCHMARK_DOCKER_IMAGE, undefined);
  assert.equal(workflow.env?.BABEL_BENCHMARK_DOCKER_IMAGE, undefined);
  for (const step of job.steps.filter(step => step !== smoke)) {
    assert.equal(step.env?.BABEL_BENCHMARK_DOCKER_IMAGE, undefined);
  }
  const prepare = job.steps.find(step => step.id === 'docker_prepare');
  assert.match(prepare.run, /docker info/);
  assert.match(prepare.run, /NODE_DIGEST=sha256:[a-f0-9]{64}/);
  assert.match(prepare.run, /public\.ecr\.aws\/docker\/library/);
  assert.match(prepare.run, /docker\.io\/library/);
  assert.match(prepare.run, /image_ref=\$\{IMAGE_REF\}/);
  assert.match(prepare.run, /echo "uid=\$\(id -u\)" >> "\$GITHUB_OUTPUT"/);
  assert.match(prepare.run, /echo "gid=\$\(id -g\)" >> "\$GITHUB_OUTPUT"/);
  assert.equal(smoke.env.BABEL_BENCHMARK_DOCKER_EXTRA_ARGS,
    '--user ${{ steps.docker_prepare.outputs.uid }}:${{ steps.docker_prepare.outputs.gid }}');
  for (const other of Object.values(workflow.jobs)) {
    assert.equal(other.env?.BABEL_BENCHMARK_DOCKER_EXTRA_ARGS, undefined);
    for (const step of other.steps ?? []) {
      if (step !== smoke) assert.equal(step.env?.BABEL_BENCHMARK_DOCKER_EXTRA_ARGS, undefined);
    }
  }
  const text = readFileSync(new URL('.github/workflows/typecheck.yml', root), 'utf8');
  assert.doesNotMatch(text, /BABEL_ALLOW_HOST_FALLBACK\s*[:=]\s*['"]?1/);
  assert.doesNotMatch(text, /BABEL_DOCKER_DISABLE\s*[:=]\s*['"]?true/);
});

test('scanner and real budget checker regressions run on both standard platforms', () => {
  const job = workflow.jobs['architecture-regressions'];
  assert.ok(job, 'Missing scanner regression coverage');
  assert.deepEqual(job.strategy.matrix.os, ['ubuntu-latest', 'windows-latest']);
  const commands = job.steps.map(step => step.run ?? '').join('\n');
  for (const path of ['tools/tests/architectural-boundaries.test.mjs', 'tools/tests/architectural-budget.test.mjs', 'tools/tests/test-architectural-budget-allowlist.ps1', 'tools/tests/ci-package-coverage.test.mjs', 'tools/tests/package-scripts-and-tests.test.mjs']) {
    assert.ok(commands.includes(path), `Missing ${path}`);
  }
});

test('coverage jobs retain exact head and checkout identity and raw execution logs', () => {
  for (const name of ['package-components', 'architecture-regressions']) {
    const job = workflow.jobs[name];
    assert.ok(job, `Missing ${name}`);
    const identity = job.steps.find(step => step.name === 'Record candidate identity');
    assert.match(identity.run, /github\.event\.pull_request\.head\.sha/);
    assert.match(identity.run, /git rev-parse HEAD/);
    assert.match(identity.run, /merge-base --is-ancestor/);
    const upload = job.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert.equal(upload.if, 'always()');
    assert.equal(upload.with['if-no-files-found'], 'error');
  }
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.ok(workflow.on.pull_request !== undefined || Object.hasOwn(workflow.on, 'pull_request'));
  assert.equal(workflow.on.pull_request_target, undefined);
});
