import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { load } = createRequire(new URL('../babel-cli/package.json', import.meta.url))('js-yaml');
export const parseWorkflow = text => load(text);

// A closed grammar for the straight-line commands used by the reviewed jobs.
// Script data, functions, branches, substitutions and unknown shell constructs
// cannot establish coverage; extending the grammar requires a reviewed test.
function directlyRuns(script, command) {
  const lines = String(script ?? '').split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#'));
  const supported = [
    /^npm run test:consumer-artifact -- --archive "\$env:CONSUMER_ARCHIVE" --manifest \.\.\/artifacts\/consumer-candidate\/manifest\.json --expected-sha256 "\$env:CONSUMER_DIGEST" --expected-source "\$env:CONSUMER_SOURCE"$/,
    /^npm run [a-z0-9:-]+(?: -- --test-timeout=[0-9]+)?(?: 2>&1 \| Tee-Object(?: -FilePath)? [a-zA-Z0-9_./-]+)?$/,
    /^xvfb-run -a -s "[^"]+" npm run test$/,
    /^node scripts\/[a-zA-Z0-9_.-]+\.mjs [a-z0-9-]+$/,
    /^pwsh -NoProfile -ExecutionPolicy Bypass -File tools\/check-harness-architecture\.ps1$/,
    /^New-Item -ItemType Directory -Force (?:\.\.\/)?artifacts\/[a-z0-9-]+ \| Out-Null$/,
    /^exit \$LASTEXITCODE$/,
  ];
  if (!lines.length || lines.some(line => !supported.some(pattern => pattern.test(line)))) return false;
  const exit = lines.indexOf('exit $LASTEXITCODE');
  if (exit >= 0 && exit !== lines.length - 1) return false;
  const target = command === 'check-harness-architecture.ps1'
    ? lines.indexOf('pwsh -NoProfile -ExecutionPolicy Bypass -File tools/check-harness-architecture.ps1')
    : lines.findIndex(line => line === command || line.startsWith(command + ' '));
  const xvfbWrapped =
    command === 'npm run test' &&
    lines.length === 1 &&
    /^xvfb-run -a -s "[^"]+" npm run test$/.test(lines[0]);
  const runIndex = target >= 0 ? target : xvfbWrapped ? 0 : -1;
  // GitHub's built-in shells retain the final native exit status. A later
  // command would overwrite it and cannot prove the required suite is gated.
  return runIndex >= 0 && lines.slice(runIndex + 1).every(line => line === 'exit $LASTEXITCODE');
}

// Deliberately support explicit hosted labels and the reviewed OS matrix only.
// Unknown conditions or matrix exclusions do not establish required coverage.
export function commandCoverage(workflow, command) {
  const gate = workflow.jobs?.['babel-ci'];
  assert.equal(gate?.name, 'Babel CI');
  assert.ok(['always()', '$' + '{{ always() }}'].includes(gate.if));
  assert.equal(gate['continue-on-error'], undefined);
  assert.ok(Array.isArray(gate.needs) && gate.needs.includes('harness'));
  const harness = workflow.jobs.harness;
  assert.equal(harness.if, undefined);
  assert.equal(harness['continue-on-error'], undefined);
  assert.equal(harness['runs-on'], '${{ matrix.os }}');
  const matrix = harness.strategy?.matrix;
  assert.deepEqual(matrix?.os, ['ubuntu-latest', 'windows-latest']);
  assert.equal(matrix.include, undefined);
  assert.equal(matrix.exclude, undefined);
  const result = {};
  for (const os of matrix.os) {
    const applies = harness.steps.some(step => {
      const shell = step.shell ?? harness.defaults?.run?.shell ?? workflow.defaults?.run?.shell
        ?? (os === 'windows-latest' ? 'pwsh' : 'bash');
      return (shell === 'pwsh' || shell === 'bash') &&
        step.if === undefined && step['continue-on-error'] === undefined && directlyRuns(step.run, command);
    });
    assert.ok(applies, `Babel CI: ${command} has no unconditional ${os} execution dependency`);
    result[os] = ['harness'];
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [path, ...commands] = process.argv.slice(2);
  assert.ok(path && commands.length, 'Usage: ci-workflow-coverage.mjs workflow.yml command [...]');
  const workflow = parseWorkflow(readFileSync(path === '-' ? 0 : path, 'utf8'));
  console.log(JSON.stringify(Object.fromEntries(commands.map(command => [command, commandCoverage(workflow, command)]))));
}
