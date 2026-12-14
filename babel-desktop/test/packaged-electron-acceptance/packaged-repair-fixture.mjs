// License: Apache-2.0
// Independent oracle for the same small arithmetic repair used by installed_mechanics.mjs.
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

export const BUGGY_PARSER = 'export const add = (a, b) => a - b\n';
export const FIXED_PARSER = 'export const add = (a, b) => a + b\n';
// Each behavior in the request must have a matching, inspectable assertion.
// The installed CLI also exercises the broader investigation as an unverified patch.
export const REPAIR_TASK = 'Fix parser.mjs so add(1,2) returns 3, add(7,4) returns 11, ' +
  'add(-2,5) returns 3 and add(0,9) returns 9.\nRequirements:\n- `npm test` passes.';
const TEST_SOURCE = "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from './parser.mjs'\n" +
  "test('add(1,2)', () => assert.equal(add(1,2),3))\n" +
  "test('add(7,4)', () => assert.equal(add(7,4),11))\n" +
  "test('add(-2,5)', () => assert.equal(add(-2,5),3))\n" +
  "test('add(0,9)', () => assert.equal(add(0,9),9))\n";

// Read only the isolated profile. Never use a path supplied by a renderer or a model.
export async function assertRepairEvidence(project, sessionsRoot, delivery) {
  assert.equal(delivery?.behavior_verified, true);
  assert.equal(delivery.ready_for_review, true);
  assert.match(delivery.revision, /^[0-9a-f]{64}$/);
  const matches = [];
  for (const entry of await readdir(sessionsRoot, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const session = join(sessionsRoot, entry.name);
    if (!(await readdir(session)).includes('session-events.jsonl')) continue;
    const log = await readFile(join(session, 'session-events.jsonl'), 'utf8');
    const events = log.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const decision = events.findLast(event => event.kind === 'completion_decision');
    if (decision?.delivery?.revision === delivery.revision) matches.push({events, decision, session});
  }
  assert.equal(matches.length, 1, 'the displayed revision needs one matching completion decision');
  const [{events, decision, session}] = matches;
  const contract = JSON.parse(await readFile(join(session, 'task-contract.json'), 'utf8'));
  assert.equal(contract.user_request, REPAIR_TASK);
  assert.equal(decision.allowed, true);
  assert.equal(decision.final_outcome, 'VERIFIED_COMPLETE');
  assert.equal(decision.delivery.behavior_verified, true);
  const claims = decision.acceptance_evidence.filter(item => item.required);
  assert.equal(claims.length, 5);
  assert.equal(new Set(claims.map(item => item.requirement_id)).size, 5);
  const attempt = events.findLast(e => e.kind === 'verifier_attempt' && e.turn_id === decision.turn_id);
  assert.ok(attempt?.authoritative && attempt.seq < decision.seq && attempt.exit_code === 0);
  assert.equal(attempt.receipt.command, 'npm test');
  assert.equal(attempt.receipt.stale, false);
  assert.equal(attempt.receipt.executionContext.contractHash, contract.contract_hash);
  assert.equal(attempt.receipt.executionContext.taskId, contract.task_id);
  const required = contract.acceptance.filter(item => item.required);
  assert.equal(required.length, claims.length);
  for (const requirement of required) {
    const claim = claims.find(item => item.requirement_id === requirement.id);
    assert.equal(claim?.status, 'satisfied');
    assert.equal(claim.description, requirement.description);
    assert.deepEqual(claim.evidence_refs, ['criterion:' + requirement.id]);
    const check = requirement.verification;
    assert.equal(check.verifier_id, attempt.receipt.verifier_id);
    assert.deepEqual([check.executable_id, ...check.argv], attempt.receipt.argv);
  }
  const cases = attempt.point_execution.cases;
  assert.equal(new Set(cases.map(item => item.target)).size, 4);
  const observed = cases.map(({point, case: testCase, target}) => {
    assert.equal(testCase.testPath, 'verify.mjs');
    assert.equal(point.modulePath, 'parser.mjs');
    assert.equal(point.symbol, 'add');
    const call = 'add(' + point.args.join(',') + ')';
    assert.equal(testCase.test, call);
    assert.ok(required.some(item => item.verification.target === target &&
      item.description.includes(call + ' returns ' + point.expected)));
    return [...point.args, point.expected];
  });
  assert.deepEqual(observed, [[1, 2, 3], [7, 4, 11], [-2, 5, 3], [0, 9, 9]]);
  const closure = attempt.receipt.inputClosure;
  assert.equal(closure.mode, 'bound');
  const files = ['README.md', 'package.json', 'parser.mjs', 'verify.mjs'];
  assert.deepEqual([...closure.paths].sort(), files);
  for (const path of files) {
    const digest = createHash('sha256').update(await readFile(join(project, path))).digest('hex');
    assert.equal(closure.digests[path], digest, 'stale verification input ' + path);
  }
  return {cases: observed, inputs: files, revision: delivery.revision};
}

function fixtureEnvironment(project) {
  const home = join(dirname(project), 'repair-fixture-home');
  const env = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return {...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, TEMP: home, TMP: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'absent-gitconfig'), GIT_TERMINAL_PROMPT: '0'};
}

function command(project, executable, args) {
  const result = spawnSync(executable, args, {cwd: project, env: fixtureEnvironment(project), encoding: 'utf8',
    timeout: 30_000, windowsHide: true});
  if (result.error || result.status === null) throw new Error('repair fixture command could not complete');
  return {status: result.status, output: result.stdout};
}

function git(project, args) {
  const home = join(dirname(project), 'repair-fixture-home');
  const result = command(project, 'git', ['-c', `core.hooksPath=${home}`, '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgSign=false', ...args]);
  if (result.status !== 0) throw new Error('repair fixture Git command failed');
  return result.output;
}

function independentTest(project) {
  const result = command(project, process.execPath, ['--test', '--test-reporter=tap', 'verify.mjs']);
  if (!/^# tests 4\r?$/m.test(result.output)) throw new Error('independent test did not report four cases');
  return result;
}

/** Create a disposable Git project with the installed CLI mechanics arithmetic fixture. */
export async function createRepairFixture(project) {
  await mkdir(project, {recursive: true});
  await mkdir(join(dirname(project), 'repair-fixture-home'), {recursive: true});
  await writeFile(join(project, 'README.md'), '# Packaged acceptance fixture\n', 'utf8');
  await writeFile(join(project, 'parser.mjs'), BUGGY_PARSER, 'utf8');
  await writeFile(join(project, 'verify.mjs'), TEST_SOURCE, 'utf8');
  await writeFile(join(project, 'package.json'), JSON.stringify({name: 'installed-mechanics-fixture', private: true,
    scripts: {test: 'node --test --test-reporter=tap verify.mjs'}}) + '\n', 'utf8');
  git(project, ['init', '--quiet']);
  git(project, ['config', 'user.email', 'fixture@example.test']);
  git(project, ['config', 'user.name', 'Fixture']);
  git(project, ['add', '--', 'README.md', 'parser.mjs', 'verify.mjs', 'package.json']);
  git(project, ['commit', '--quiet', '-m', 'fixture baseline']);
}

/** Verify the intentionally failing test and an unchanged, clean fixture. */
export async function assertRepairBaseline(project) {
  const result = independentTest(project);
  if (result.status !== 1 || !/^# fail 4\r?$/m.test(result.output) ||
      await readFile(join(project, 'parser.mjs'), 'utf8') !== BUGGY_PARSER ||
      git(project, ['status', '--porcelain=v1', '-z', '--untracked-files=all']) !== '') {
    throw new Error('repair baseline is not the expected clean failing fixture');
  }
  return {testExit: result.status, tests: 4, failed: 4, clean: true};
}

/** Verify real test execution and the exact one-file Git diff independently of Babel. */
export async function assertRepairComplete(project) {
  const result = independentTest(project);
  if (result.status !== 0 || !/^# pass 4\r?$/m.test(result.output) || !/^# fail 0\r?$/m.test(result.output)) {
    throw new Error('independent test did not pass all four cases');
  }
  const status = git(project, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const diff = git(project, ['diff', '--no-ext-diff', '--numstat', '--', 'parser.mjs']);
  const patch = git(project, ['diff', '--no-ext-diff', '--', 'parser.mjs']);
  if (status !== ' M parser.mjs\0' || !/^1\s+1\s+parser\.mjs\r?\n$/.test(diff) ||
      await readFile(join(project, 'parser.mjs'), 'utf8') !== FIXED_PARSER) {
    throw new Error('repair produced an unexpected scoped diff');
  }
  return {testExit: result.status, tests: 4, passed: 4, diff: {path: 'parser.mjs', additions: 1, deletions: 1}, patch};
}
