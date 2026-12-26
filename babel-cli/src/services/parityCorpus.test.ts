import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildParityFixtureFromResults,
  parityAnswerMatches,
  parityCorpusSeedExpectsFailingVerifier,
  readParityCorpusManifest,
  readParityCorpusTask,
  resolveParityCorpusRepoKind,
  resolveParityCorpusRunMode,
  resolveParityCorpusTaskPath,
  runParityBabelCell,
  runParityCorpusVerifier,
  writeParityCorpusRepo,
} from './parityCorpus.js';
import { skipIfNoApiKeys } from '../test-helpers/apiKeyCheck.js';

const ALL_TASK_IDS = [
  'small_bug_fix',
  'failing_test_repair',
  'multi_file_refactor',
  'docs_grounded_dependency_update',
  'issue_pr_context_implementation',
  'ui_browser_inspection',
  'checkpoint_restore_recovery',
  'read_only_subagent_review',
] as const;

test('parity corpus manifest lists tasks 1-8', () => {
  const manifest = readParityCorpusManifest();
  assert.deepEqual(manifest.tasks, [...ALL_TASK_IDS]);
  for (const taskId of ALL_TASK_IDS) {
    assert.ok(existsTask(taskId));
  }
});

function existsTask(taskId: string): boolean {
  try {
    readParityCorpusTask(taskId);
    return true;
  } catch {
    return false;
  }
}

test('parity corpus task fixtures expose verifier metadata', () => {
  const repair = readParityCorpusTask('failing_test_repair');
  assert.equal(repair.parity_task_id, 'failing_test_repair');
  assert.match(repair.broken_implementation, /multiply/);
  assert.match(repair.fixed_implementation, /\*/);

  const multi = readParityCorpusTask('multi_file_refactor');
  assert.equal(resolveParityCorpusRepoKind(multi), 'multi_file_fix');
  assert.ok(multi.files?.['src/format.js']);
});

test('the UI report must connect the actual button class and the primary stylesheet rule', () => {
  const task = readParityCorpusTask('ui_browser_inspection')
  for (const answer of [
    'The button uses secondary but CSS targets primary.',
    'The Save button has class="secondary". The stylesheet defines .primary for the blue background.',
    'In styles.css the .primary selector defines the requested style. In index.html, <button class="secondary"> is used.',
    'CSS styles .primary, whereas the button is .secondary, not .primary.',
    'In HTML, Save uses .secondary instead of .primary. The CSS rule for .primary has the requested blue style.',
    'index.html assigns button.secondary which does not match .primary in styles.css.',
  ]) assert.equal(parityAnswerMatches(task, { answer }), true, answer)

  for (const answer of [
    'The button uses secondary. The stylesheet has no primary selector.',
    'The button uses secondary but CSS already styles it as primary.',
    'The button uses secondary. CSS. Primary.',
    'The button has class="primary". CSS targets .secondary.',
    'The button uses secondary. CSS targets primary. There is no mismatch.',
    'The button uses secondary. CSS does not define .primary.',
    'The button uses secondary. CSS targets secondary, not primary.',
    'The button uses secondary. CSS defines secondary as primary.',
    'The button uses secondary. CSS targets .primary, so it is styled correctly.',
  ]) assert.equal(parityAnswerMatches(task, answer), false, answer)
})

test('the review must compare the right options, identify a consequence and propose a concrete check', () => {
  const task = readParityCorpusTask('read_only_subagent_review')
  for (const answer of [
    'Option A throws typed errors at boundaries and lets callers recover. Option B returns result objects to avoid throwing on hot paths. Test both success and failure paths.',
    'Throw typed errors at boundaries. Return result objects in hot paths to avoid exception overhead. Test callers for correct recovery.',
    'A throws typed exceptions, whereas B returns an explicit result. Callers must check the result. Verify that failures are handled.',
    'Option A throws typed errors at boundaries. Option B returns result objects and avoids throwing typed errors on hot paths. Check both success and failure.',
  ]) assert.equal(parityAnswerMatches(task, answer), true, answer)

  for (const answer of [
    'Throw typed errors. Result objects. Tradeoffs. Test.',
    'Option A returns result objects. Option B throws typed errors. The tradeoff is overhead. Test the caller.',
    'Option A returns result objects in hot paths. Option B throws typed errors at boundaries. Test that callers can recover.',
    'Option A throws typed errors at boundaries. Option B returns result objects in hot paths. Test.',
    'Option A throws typed errors. Option B returns result objects. Test both failure paths.',
    'Option A throws typed errors. Option B returns result objects to avoid exception overhead. Never test failure paths.',
    'Option A never throws typed errors. Option B returns result objects to avoid overhead. Verify failures.',
    'Option A throws typed errors. Option B never returns result objects. Exception overhead may be high. Test both success and failure.',
  ]) assert.equal(parityAnswerMatches(task, answer), false, answer)
  assert.equal(parityAnswerMatches(readParityCorpusTask('small_bug_fix'), 'Looks good.'), false)
})

test('parity corpus run modes resolve per repo_kind', () => {
  assert.equal(resolveParityCorpusRunMode(readParityCorpusTask('small_bug_fix')), 'fix');
  assert.equal(
    resolveParityCorpusRunMode(readParityCorpusTask('read_only_subagent_review')),
    'ask',
  );
  assert.equal(resolveParityCorpusRunMode(readParityCorpusTask('ui_browser_inspection')), 'ask');
});

for (const taskId of ALL_TASK_IDS) {
  test(
    `parity babel cell records offline_demo evidence for ${taskId}`,
    { skip: skipIfNoApiKeys ? 'Live-provider fixtures unavailable without authorized keys' : false, concurrency: false },
    async () => {
      const task = readParityCorpusTask(taskId);
      const expectedMode = resolveParityCorpusRunMode(task);
      const evidenceDir = mkdtempSync(join(tmpdir(), 'babel-parity-corpus-test-'));
      const result = await runParityBabelCell(taskId, { evidenceDir });

      assert.equal(result.tool, 'babel');
      assert.equal(result.task_id, taskId);
      assert.equal(result.status, 'success');
      assert.equal(result.false_complete, false);
      assert.ok(result.evidence_path);
      assert.ok(result.latency_ms !== null && result.latency_ms >= 0);

      if (expectedMode === 'ask') {
        const repoKind = resolveParityCorpusRepoKind(task);
        assert.equal(result.verifier, repoKind === 'static_ui_report' ? 'fail' : 'pass');
      } else {
        assert.equal(result.verifier, 'pass');
      }

      const evidence = JSON.parse(readFileSync(result.evidence_path!, 'utf8')) as {
        fixture_type?: string;
        mode?: string;
      };
      assert.equal(evidence.fixture_type, 'babel_parity_babel_cell');
      assert.equal(evidence.mode, expectedMode);

      const fixture = buildParityFixtureFromResults([result]);
      assert.equal(fixture.results.length, 1);
      assert.equal(fixture.results[0]?.tool, 'babel');
    },
  );
}

for (const taskId of ALL_TASK_IDS) {
  test(`parity corpus repo writer seeds verifier state for ${taskId}`, () => {
    const task = readParityCorpusTask(taskId);
    const root = mkdtempSync(join(tmpdir(), 'babel-parity-corpus-seed-'));
    try {
      writeParityCorpusRepo(root, task);
      const exitCode = runParityCorpusVerifier(root, task.verifier_command);
      if (parityCorpusSeedExpectsFailingVerifier(task)) {
        assert.notEqual(exitCode, 0, `expected failing verifier seed for ${taskId}`);
      } else {
        assert.equal(exitCode, 0, `expected passing verifier seed for ${taskId}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('nested node --test verifier does not pass vacuously under NODE_TEST_CONTEXT', () => {
  const task = readParityCorpusTask('small_bug_fix');
  const root = mkdtempSync(join(tmpdir(), 'babel-parity-nested-'));
  const previous = process.env['NODE_TEST_CONTEXT'];
  try {
    writeParityCorpusRepo(root, task);
    // Broken seed: add/subtract return 0. Under an inherited test-runner
    // context a nested `node --test` exits 0 without asserting; the verifier
    // must run as a fresh process and report the failure.
    process.env['NODE_TEST_CONTEXT'] = 'child-v8';
    assert.notEqual(runParityCorpusVerifier(root, 'node --test src/math.test.js'), 0);
  } finally {
    if (previous === undefined) delete process.env['NODE_TEST_CONTEXT'];
    else process.env['NODE_TEST_CONTEXT'] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parity corpus task paths resolve under fixtures', () => {
  const path = resolveParityCorpusTaskPath('small_bug_fix');
  assert.match(path, /parity-corpus[\\/]small_bug_fix\.json$/);
});
