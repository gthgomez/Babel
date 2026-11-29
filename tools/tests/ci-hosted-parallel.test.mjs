import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const { load } = createRequire(new URL('babel-cli/package.json', root))('js-yaml');
const workflow = load(readFileSync(new URL('.github/workflows/typecheck.yml', root), 'utf8'));
// Immutable pre-optimization coverage floor. Updating it requires deliberate review.
const original = spawnSync('git', ['-c', 'core.fsmonitor=false', 'show', '260e94bfa7672b98cf5dcac5f12c5b227944aa07:.github/workflows/typecheck.yml'], {
  cwd: fileURLToPath(root), encoding: 'utf8', timeout: 15000,
});
assert.ifError(original.error);
assert.equal(original.status, 0, original.stderr);
const baseline = load(original.stdout);
const cliPackage = JSON.parse(readFileSync(new URL('babel-cli/package.json', root), 'utf8'));

function assertCombinedQualification(candidate, manifest, os) {
  const job = candidate.jobs['platform-core'];
  assert.ok(job.strategy.matrix.os.includes(os));
  assert.ok(candidate.jobs[os === 'ubuntu-latest' ? 'linux-validation' : 'windows-portability'].needs.includes('platform-core'));
  const step = job.steps.find(step => step.run === 'npm run qualify:build');
  assert.ok(step);
  assert.equal(step.if, undefined);
  assert.equal(step['continue-on-error'], undefined);
  assert.equal(step['working-directory'], 'babel-cli');
  assert.equal(manifest.scripts['qualify:build'], 'npm run build && npm run typecheck:scripts');
  assert.equal(manifest.scripts.build, 'npm run clean:dist && node node_modules/typescript/bin/tsc && node scripts/copy_playbooks.mjs && node scripts/write_build_info.mjs');
  assert.equal(manifest.scripts['typecheck:scripts'], 'tsc -p tsconfig.scripts.json --noEmit');
}

test('combined qualification preserves emitting compiler and scripts checks with failure propagation', () => {
  assertCombinedQualification(workflow, cliPackage, 'ubuntu-latest');
  const missing = structuredClone(cliPackage);
  missing.scripts['qualify:build'] = 'npm run build';
  assert.throws(() => assertCombinedQualification(workflow, missing, 'ubuntu-latest'));
  const skipped = structuredClone(workflow);
  skipped.jobs['platform-core'].steps.find(step => step.run === 'npm run qualify:build').if = 'false';
  assert.throws(() => assertCombinedQualification(skipped, cliPackage, 'ubuntu-latest'));
});

test('platform-core reports compiler failures before long merge-control fixtures', () => {
  const names = workflow.jobs['platform-core'].steps.map(step => step.name);
  const install = names.indexOf('Install dependencies');
  const qualify = names.indexOf('Build and typecheck CLI and scripts once');
  assert.ok(install >= 0 && qualify > install, 'qualify:build must follow dependency installation');
  for (const longStep of [
    'Test merge control and Git readiness',
    'Run required review control-plane PowerShell contract',
    'Run required review control-plane TypeScript contract',
  ]) {
    const index = names.indexOf(longStep);
    if (index >= 0) assert.ok(qualify < index, `${longStep} must stay after combined qualification`);
  }
  assert.equal(
    workflow.jobs['platform-core'].steps.filter(step => step.run === 'npm run qualify:build').length,
    1,
    'platform-core must not duplicate qualify:build',
  );
});

test('architecture-regressions TAP selects merge-control script timing wrapper tests', () => {
  const step = workflow.jobs['architecture-regressions'].steps.find(item => item.run?.includes('node --test --test-reporter=tap'))
  assert.ok(step)
  assert.match(step.run, /tools\/tests\/ci-record-script-timing\.test\.mjs/)
})

test('merge-control Windows step records whole-script timing sidecar without masking failures', () => {
  const step = workflow.jobs['platform-core'].steps.find(item => item.name === 'Test merge control and Git readiness')
  assert.ok(step)
  assert.equal(step.if, 'matrix.os == \'windows-latest\'')
  assert.equal(step.env?.BABEL_CI_CANDIDATE_HEAD, '${{ github.event.pull_request.head.sha || github.sha }}')
  assert.match(step.run, /BABEL_CI_CHECKOUT_HEAD/)
  assert.match(step.run, /merge-control-script-timing\.jsonl/)
  assert.match(step.run, /ci-record-script-timing\.ps1/)
  assert.match(step.run, /InvokeJson/)
  for (const script of [
    'tools/tests/test-agent-pr-gate.ps1',
    'tools/tests/test-agent-git-readiness.ps1',
    'tools/tests/test-trusted-control-plane-integration.ps1',
  ]) {
    assert.match(step.run, new RegExp(script.replaceAll('/', '\\/')))
    assert.match(step.run, new RegExp(`-Script ${script.replaceAll('/', '\\/')} -InvokeJson`))
  }
  assert.equal((step.run.match(/if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/g) ?? []).length, 4)
  const upload = workflow.jobs['platform-core'].steps.find(item => item.name === 'Upload candidate identity')
  assert.equal(upload.if, 'always()')
  assert.match(upload.with.path, /artifacts\/ci-validation/)
})

test('qualify:build negative control fails on deliberate compile error before later platform-core work', () => {
  const babelCli = fileURLToPath(new URL('../../babel-cli', import.meta.url));
  const stamp = join(babelCli, 'src', '__ci_compile_negative_control.ts');
  writeFileSync(stamp, 'export const __ciCompileNegativeControl: number = "deliberate"\n');
  try {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = spawnSync(npm, ['run', 'qualify:build'], {
      cwd: babelCli,
      encoding: 'utf8',
      timeout: 180000,
      ...(process.platform === 'win32' ? { shell: true } : {}),
    });
    assert.notEqual(result.status, 0, `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    assert.match(`${result.stdout ?? ''}\n${result.stderr ?? ''}`, /error TS/i);
  } finally {
    rmSync(stamp, { force: true });
  }
});

test('the final combined stack enforces all real architecture budgets on Linux and Windows', () => {
  const job = workflow.jobs['architecture-regressions'];
  assert.deepEqual(job.strategy.matrix.os, ['ubuntu-latest', 'windows-latest']);
  const budget = job.steps.find(step => step.name === 'Enforce full combined architecture budget');
  assert.ok(budget, 'Full architecture enforcement must begin with the final owner split');
  assert.equal(budget.run, 'pwsh -NoProfile -File tools/check-architectural-budget.ps1');
  assert.equal(budget.if, undefined);
  assert.equal(budget['continue-on-error'], undefined);
});

test('required stable platform names are explicit fail-closed aggregates', () => {
  for (const name of ['linux-validation', 'windows-portability']) {
    const job = workflow.jobs[name];
    assert.equal(job.name, name);
    assert.equal(job.if, 'always()');
    assert.equal(job.steps.length, 1, 'Aggregate must not serialize the full workloads');
    for (const dependency of ['security', 'public-content-policy', 'architecture-regressions', 'package-components', 'unit-shards', 'docker-smoke', 'platform-core', 'harness-runtime', 'chat-truth']) {
      assert.ok(job.needs.includes(dependency), `${name} must gate ${dependency}`);
    }
    assert.ok(job.needs.includes(name === 'linux-validation' ? 'remote-ui-browser' : 'windows-policy'));
  }
});

test('hosted workloads wait only for lane classification and install preflight, not for each other', () => {
  assert.deepEqual(workflow.jobs['dependency-preflight'].needs, ['detect-scope']);
  for (const name of ['architecture-regressions', 'package-components', 'unit-shards', 'docker-smoke', 'platform-core', 'harness-runtime', 'chat-truth', 'remote-ui-browser', 'windows-policy']) {
    const job = workflow.jobs[name];
    assert.ok(job, `Missing ${name}`);
    assert.deepEqual(job.needs, ['detect-scope', 'dependency-preflight'], `${name} must not serialize behind another workload`);
    assert.equal(job['continue-on-error'], undefined);
    assert.ok(['ubuntu-latest', 'windows-latest', '${{ matrix.os }}'].includes(job['runs-on']));
    assert.equal(job.permissions, undefined, 'Job must inherit contents:read');
  }
});

test('every pre-optimization Linux and Windows command remains covered on its original platform', () => {
  for (const [name, os] of [['linux-validation', 'ubuntu-latest'], ['windows-portability', 'windows-latest']]) {
    const expected = baseline.jobs[name].steps.filter(step => step.run).map(step => JSON.stringify([step.name, step.run, step['working-directory'] ?? '', step.shell ?? '']));
    const actual = [];
    for (const job of Object.values(workflow.jobs)) {
      const platforms = job.strategy?.matrix?.os ?? [job['runs-on']];
      if (!platforms.includes(os)) continue;
      for (const step of job.steps ?? []) {
        const condition = String(step.if ?? '');
        const namedPlatforms = ['ubuntu-latest', 'windows-latest'].filter(platform => condition.includes(platform));
        if (namedPlatforms.length === 1 && namedPlatforms[0] !== os) continue;
        if (step.run) actual.push(JSON.stringify([step.name, step.run, step['working-directory'] ?? '', step.shell ?? '']));
      }
    }
    for (const signature of expected) {
      const [stepName, run] = JSON.parse(signature);
      if ((stepName === 'Typecheck CLI' && run === 'npm run typecheck') ||
          (stepName === 'Build CLI' && run === 'npm run build')) {
        assertCombinedQualification(workflow, cliPackage, os);
        continue;
      }
      // These suites still run under pwsh in babel-cli and still publish
      // artifacts/<suite>/full.tap. The live Tee-Object target is outside that
      // project so a growing log cannot change repository capture mid-run.
      const relocated = signature.match(/npm run test:(harness-runtime|chat-truth)[^"]*artifacts\/\1\/full\.tap/);
      if (relocated) {
        const suite = relocated[1];
        const stepName = suite === 'harness-runtime'
          ? 'Run required harness runtime suite'
          : 'Run required Chat truth suite';
        const step = workflow.jobs[suite].steps.find(candidate => candidate.name === stepName);
        assert.ok(step, `${name}: ${stepName} missing`);
        assert.equal(step['working-directory'], 'babel-cli');
        assert.equal(step.shell, 'pwsh');
        assert.match(step.run, new RegExp(`New-Item -ItemType Directory -Force \\.\\./artifacts/${suite} \\| Out-Null`));
        assert.match(step.run, new RegExp(`npm run test:${suite}[^\\n]*Tee-Object -FilePath \\.\\./artifacts/${suite}/full\\.tap`));
        assert.match(step.run, /exit \$LASTEXITCODE/);
        continue;
      }
      if (stepName === 'Test merge control and Git readiness') {
        const step = workflow.jobs['platform-core'].steps.find(candidate => candidate.name === stepName);
        assert.ok(step, `${name}: merge control step missing`);
        assert.match(step.run, /ci-record-script-timing\.ps1/);
        assert.match(step.run, /merge-control-script-timing\.jsonl/);
        for (const script of [
          'tools/tests/test-agent-pr-gate.ps1',
          'tools/tests/test-agent-git-readiness.ps1',
          'tools/tests/test-trusted-control-plane-integration.ps1',
        ]) {
          assert.match(step.run, new RegExp(script.replaceAll('/', '\\/')));
          assert.match(step.run, new RegExp(`-Script ${script.replaceAll('/', '\\/')} -InvokeJson`));
        }
        continue;
      }
      assert.ok(actual.includes(signature), `${name}: missing original command ${signature}`);
    }
  }
});

function assertRequiredReviewUnion(candidate) {
  const job = candidate.jobs['platform-core'];
  assert.ok(candidate.jobs['linux-validation'].needs.includes('platform-core'));
  assert.ok(job.strategy.matrix.os.includes('ubuntu-latest'));
  for (const original of baseline.jobs['review-control-plane-contract'].steps.filter(s => s.run?.includes('--test ') || s.run?.includes('foreach ($test'))) {
    const expected = [...original.run.matchAll(/(?:tools\/tests\/[a-z0-9-]+\.ps1|src\/services\/[a-zA-Z0-9]+\.test\.ts)/g)].map(m => m[0]);
    assert.ok(expected.length >= 3);
    const provider = job.steps.find(step => expected.every(path => step.run?.includes(path)));
    assert.ok(provider, 'Required Ubuntu path lost review contract files');
    assert.equal(provider.if, "matrix.os == 'ubuntu-latest'");
    assert.equal(provider['continue-on-error'], undefined);
    if (original.run.includes('foreach')) assert.match(provider.run, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
    else assert.equal(provider.run.replace(/\s+/g, ' ').trim(), original.run.replace(/\s+/g, ' ').trim());
  }
}
test('standalone review contract can be removed only with the complete required Ubuntu union', () => {
  assertRequiredReviewUnion(workflow);
  const missing = structuredClone(workflow);
  missing.jobs['platform-core'].steps.find(s => s.run?.includes('reviewControlPlaneParity.test.ts')).run = 'echo omitted';
  assert.throws(() => assertRequiredReviewUnion(missing));
});
test('security, public policy, review contracts, dual-OS manifest and metadata retain coverage', () => {
  for (const name of ['public-content-policy', 'policy-integrity']) {
    assert.deepEqual(workflow.jobs[name], baseline.jobs[name], `Protected coverage changed: ${name}`);
  }
  const security = structuredClone(baseline.jobs.security);
  security.steps = security.steps.filter(step => step.name !== 'Run local public scrub');
  assert.deepEqual(workflow.jobs.security, security, 'Only the duplicate scrub step may change');
  const wrapper = readFileSync(new URL('tools/run-public-secret-scan.ps1', root), 'utf8');
  assert.match(wrapper, /if \(\$Strict\)\s*\{\s*\$scrubArgs \+= '-Strict'/);
  assert.match(wrapper, /& \$shellPath -NoProfile -ExecutionPolicy Bypass -File \$scrubScriptPath @scrubArgs\s*\$scrubExitCode = \$LASTEXITCODE\s*if \(\$scrubExitCode -ne 0\)\s*\{[^}]*exit 1/s);
  assertRequiredReviewUnion(workflow);
  const metadata = structuredClone(workflow.jobs['public-pr-metadata-tests']);
  assert.equal(metadata.if, undefined);
  assert.equal(metadata.steps[1].if, "github.event_name == 'pull_request'");
  assert.ok(metadata.steps[2].run.includes('not applicable'));
  delete metadata.steps[1].if;
  metadata.steps.pop();
  metadata.if = "github.event_name == 'pull_request'";
  assert.deepEqual(metadata, baseline.jobs['public-pr-metadata-tests']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  // A readiness change selects either development or merge qualification.
  assert.deepEqual(workflow.on, {
    pull_request: {
      types: ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft'],
    },
    push: { branches: ['main'] },
  });
  assert.deepEqual(workflow.concurrency, baseline.concurrency);
});

test('hosted unit shards retain exhaustive selection with four Linux and five Windows shards', () => {
  const job = workflow.jobs['unit-shards'];
  assert.ok(job);
  assert.deepEqual(job.strategy.matrix.os, ['ubuntu-latest', 'windows-latest']);
  assert.deepEqual(job.strategy.matrix.shard, [0, 1, 2, 3]);
  assert.deepEqual(job.strategy.matrix.include, [{ os: 'windows-latest', shard: 4 }]);
  assert.equal(job.strategy['fail-fast'], false);
  const run = job.steps.find(step => step.id === 'unit_shard');
  const prepare = job.steps.find(step => step.name === 'Prepare selected journey oracle prerequisites');
  for (const step of [prepare, run]) {
    assert.ok(step.run.includes('--shard-index ${{ matrix.shard }} --shard-count ${{ matrix.os == \'windows-latest\' && 5 || 4 }}'));
  }
  // The live TAP must stay outside babel-cli while tests capture that project.
  assert.match(run.run, /Tee-Object -FilePath \.\.\/artifacts\/ci-unit\/full\.tap/);
  assert.match(run.run, /exit \$LASTEXITCODE/);
  const upload = job.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.if, 'always()');
  assert.ok(upload.with.path.includes('babel-cli/artifacts/ci-unit'));
});

test('runtime and chat preserve required selection, raw TAP and fail-closed summaries on both operating systems', () => {
  for (const name of ['harness-runtime', 'chat-truth']) {
    const job = workflow.jobs[name];
    assert.ok(job);
    assert.deepEqual(job.strategy.matrix.os, ['ubuntu-latest', 'windows-latest']);
    const commands = job.steps.map(step => step.run ?? '').join('\n');
    assert.ok(commands.includes(`capture_required_tap_selection.mjs ${name}`));
    assert.ok(commands.includes(`summarize_required_tap.mjs ${name}`));
    assert.ok(commands.includes(`../artifacts/${name}/full.tap`));
    assert.ok(commands.includes(`artifacts/${name}/full.tap`));
    assert.ok(commands.includes(`npm run test:${name}`));
  }
});

function assertImmutableConsumerGraph(candidate) {
  const jobs = candidate.jobs;
  const producer = jobs['consumer-candidate'];
  assert.ok(producer);
  const exactSource = '${{ github.event.pull_request.head.sha || github.sha }}';
  assert.equal(producer.steps[0].with.ref, exactSource);
  assert.equal(producer.steps[0].with['persist-credentials'], false);
  assert.equal(producer.outputs.sha256, '${{ steps.pack.outputs.sha256 }}');
  assert.equal(producer.outputs.source, '${{ steps.pack.outputs.source_sha }}');
  const pack = producer.steps.find(s => s.id === 'pack');
  assert.equal(pack.run, 'npm run package:release');
  assert.equal(pack.env.CANDIDATE_HEAD, exactSource);
  assert.equal(pack.if, undefined);
  const expectedMatrix = {os:['ubuntu-latest','windows-latest','macos-latest'], node:['22.19.0','24.13.1','24']};
  for (const name of ['consumer-build-toolchains','consumer-artifact']) {
    const job = jobs[name];
    assert.deepEqual(job.strategy.matrix, name === 'consumer-artifact'
      ? '${{ fromJSON(needs.detect-scope.outputs.consumer_matrix) }}' : expectedMatrix, name);
    assert.equal(job.strategy['fail-fast'], false);
    assert.equal(job.if, name === 'consumer-build-toolchains'
      ? "needs.detect-scope.outputs.compatibility == 'true'" : "needs.detect-scope.outputs.full == 'true'");
    assert.equal(job['continue-on-error'], undefined);
    assert.equal(job.steps[0].with.ref, exactSource);
    for (const gate of ['linux-validation','windows-portability']) assert.ok(jobs[gate].needs.includes(name));
  }
  const build = jobs['consumer-build-toolchains'].steps.find(s => s.run === 'npm run build');
  assert.ok(build); assert.equal(build.if, undefined); assert.equal(build['continue-on-error'], undefined);
  const consumer = jobs['consumer-artifact'];
  assert.deepEqual(consumer.needs, ['detect-scope', 'consumer-candidate']);
  const canary = producer.steps.findIndex(step => step.run?.includes('--install-only'));
  const upload = producer.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(producer.steps.indexOf(pack) < canary && canary < upload);
  assert.equal(producer.steps[canary].if, undefined);
  assert.equal(producer.steps[canary]['continue-on-error'], undefined);
  assert.equal(producer.steps[canary].env.CONSUMER_DIGEST, '${{ steps.pack.outputs.sha256 }}');
  assert.equal(producer.steps[canary].env.CONSUMER_SOURCE, '${{ steps.pack.outputs.source_sha }}');
  const download = consumer.steps.find(s => s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.name, 'consumer-candidate');
  assert.equal(download.if, undefined);
  const verify = consumer.steps.find(s => s.name === 'Verify consumer artifact');
  assert.equal(verify.env.CONSUMER_DIGEST, '${{ needs.consumer-candidate.outputs.sha256 }}');
  assert.equal(verify.env.CONSUMER_SOURCE, '${{ needs.consumer-candidate.outputs.source }}');
  assert.match(verify.run, /--expected-sha256 "\$env:CONSUMER_DIGEST" --expected-source "\$env:CONSUMER_SOURCE"/);
  assert.equal(verify.if, undefined); assert.equal(verify['continue-on-error'], undefined);
  assert.ok(!consumer.steps.some(s => /npm (?:ci|run build|pack)/.test(s.run ?? '')), 'Consumers must use the frozen archive without rebuilding');
}

test('all nine retained build and consumer rows bind the same independent archive and source outputs', () => {
  assertImmutableConsumerGraph(workflow);
  for (const mutate of [
    w => { w.jobs['consumer-artifact'].strategy.matrix = {os: ['ubuntu-latest'], node: ['24.13.1']}; },
    w => { w.jobs['consumer-build-toolchains'].strategy.matrix.os.pop(); },
    w => { w.jobs['consumer-artifact'].steps.find(s => s.name === 'Verify consumer artifact').env.CONSUMER_DIGEST = 'archive supplied digest'; },
    w => { w.jobs['consumer-artifact'].steps.find(s => s.name === 'Verify consumer artifact').env.CONSUMER_SOURCE = '${{ github.sha }}'; },
    w => { w.jobs['consumer-artifact'].steps.push({run:'npm run build'}); },
    w => { w.jobs['consumer-candidate'].steps.find(s => s.id === 'pack').if = 'false'; },
    w => { w.jobs['consumer-candidate'].steps.find(s => s.run?.includes('--install-only')).if = 'false'; },
    w => { w.jobs['windows-portability'].needs = w.jobs['windows-portability'].needs.filter(n => n !== 'consumer-build-toolchains'); },
  ]) {
    const changed = structuredClone(workflow); mutate(changed);
    assert.throws(() => assertImmutableConsumerGraph(changed));
  }
});

test('heavy jobs wait for the merge lane and the installer is not on every pull request', () => {
  const slow = ['native-rg','desktop-tests','architecture-regressions','package-components','platform-core','harness-runtime','chat-truth','remote-ui-browser','windows-policy','docker-smoke','unit-shards','consumer-candidate','consumer-build-toolchains'];
  for (const name of slow) {
    assert.deepEqual(workflow.jobs[name].needs, ['detect-scope', 'dependency-preflight'], name);
    assert.equal(workflow.jobs[name].if, name === 'consumer-build-toolchains'
      ? "needs.detect-scope.outputs.compatibility == 'true'" : "needs.detect-scope.outputs.full == 'true'", name);
  }
  assert.deepEqual(workflow.jobs['installer-lifecycle'].needs, ['detect-scope', 'dependency-preflight']);
  assert.equal(workflow.jobs['installer-lifecycle'].if, "github.event_name == 'push' || needs.detect-scope.outputs.installer == 'true'");
  for (const always of ['security','public-content-policy','policy-integrity','public-pr-metadata-tests','fast-validation']) {
    assert.equal(workflow.jobs[always].if, undefined, always);
  }
  assert.equal(workflow.jobs['detect-scope'].outputs.full, '${{ steps.scope.outputs.full }}');
  assert.equal(workflow.jobs['detect-scope'].outputs.installer, '${{ steps.scope.outputs.installer }}');
});
