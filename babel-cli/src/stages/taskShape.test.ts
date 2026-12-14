import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractBlankDefaultLiteral,
  getRequestedTargetContract,
  normalizeRequestedFileTargetsForBoundedContract,
} from './taskShape.js';

test('read-only references never become mandatory file-write postconditions',()=>{
  for(const task of [
    'Inspect calc.js and explain the exported functions, their validation rules, and relevant edge cases. Do not modify any files or run mutating commands.',
    'Inspect calc.js and its tests. Plan how to support an optional inclusive upper-bound flag in clamp while preserving current behavior. Do not modify files.',
    'Explain how to update calc.js.',
    'Inspect calc.js and report its exported functions.',
    'Read calc.js and summarize it.',
    'List the exports in calc.js.',
  ])assert.deepEqual(getRequestedTargetContract(task).requestedTargets,[],task);
  assert.deepEqual(getRequestedTargetContract('Update calc.js. Do not modify existing tests.').requestedTargets,['calc.js']);
  assert.deepEqual(getRequestedTargetContract('Create output.txt.').requestedTargets,['output.txt']);
  assert.deepEqual(getRequestedTargetContract('Inspect calc.js, then update calc.js with validation.').requestedTargets,['calc.js']);
});

test('bounded target normalization separates read inputs from write outputs', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Read PROJECT_CONTEXT.md and create a new file named babel-autonomous-smoke.txt containing one sentence.',
    ),
    ['babel-autonomous-smoke.txt'],
  );
});

test('bounded target normalization preserves explicit update targets', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Read README.md, then update docs/guide.md with the corrected setup step.',
    ),
    ['docs/guide.md'],
  );
});

test('protected paths mentioned in a prohibition do not become required write targets', () => {
  for (const task of [
    'Fix the calculation in math.js without changing its existing interface or format.js. Verify it with tests.',
    'Fix the calculation in math.js without changing its existing interface or format.js, and verify it with tests.',
    'Fix the calculation in math.js. Do not edit format.js.',
    'Fix math.js using format.js as a reference without changing format.js, and verify it with tests.',
    'Fix math.js. Use format.js as the reference. Do not edit format.js. Verify it with tests.',
  ]) {
    const contract = getRequestedTargetContract(task);
    assert.equal(contract.readOnly, false, task);
    assert.deepEqual(contract.requestedTargets, ['math.js'], task);
    assert.deepEqual(contract.contentTargets, ['math.js'], task);
  }
  assert.deepEqual(
    getRequestedTargetContract('Fix math.js and keep its tests. Do not edit math.js.').requestedTargets,
    ['math.js'],
  );
  assert.deepEqual(
    getRequestedTargetContract('Fix the calculation using format.js as a reference without changing format.js, and verify it with tests.').requestedTargets,
    [],
  );
});

test('bounded target normalization treats health check script as a write target', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Create config/healthcheck.sh with a simple POSIX shell deployment health check script for ops and CI/CD smoke checks that prints OK when APP_URL is reachable. Also create WRITE_REPORT.md summarizing what was created.',
    ),
    ['config/healthcheck.sh', 'WRITE_REPORT.md'],
  );
});

test('bounded target normalization keeps coordinated update targets after "and"', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Update existing src/toggleWidget.js and src/toggleWidget.css so renderToggle(label, enabled) returns an accessible button string. Also update WRITE_REPORT.md.',
    ),
    ['src/toggleWidget.js', 'src/toggleWidget.css', 'WRITE_REPORT.md'],
  );
});

test('blank default extraction does not treat unrelated quoted return text as the blank default', () => {
  assert.equal(
    extractBlankDefaultLiteral(
      'Return "First Last" when either name exists, and fall back to email when both names are blank.',
    ),
    null,
  );
});

test('bounded target normalization ignores dotted member references', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Add app/src/main/java/com/example/live/BillMapper.kt with BillMapper.displayAmount(cents: Long), then update WRITE_REPORT.md.',
    ),
    ['app/src/main/java/com/example/live/BillMapper.kt', 'WRITE_REPORT.md'],
  );
});

test('bounded target normalization keeps compressed benchmark output over input text file', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'I have a decompressor in decomp.c. I also have a file data.txt that has text. Write me data.comp that is compressed such that running cat data.comp | decomp gives exactly data.txt.',
    ),
    ['data.comp'],
  );
});

test('bounded target normalization includes extensionless named executables and final artifacts', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Your final output should be a binary executable called "cli_tool" that can be run from the command line and the "weights.json" which the cli_tool uses to load the model weights and a file called "prediction.txt" only contains the predicted digit.',
    ),
    ['weights.json', 'prediction.txt', 'cli_tool'],
  );
});

test('bounded target normalization does not leak later invocation inputs into final output targets', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      [
        'Your final output should be a binary executable called "cli_tool" that can be run from the command line and the "weights.json" which the cli_tool uses to load the model weights and a file called "prediction.txt" only contains the predicted digit.',
        '',
        'Implement a command line tool that can be used to run inference on an MNIST model. The tool should be called with "./cli_tool weights.json image.png". The output of the tool should only be the predicted digit (0-9).',
      ].join('\n'),
    ),
    ['weights.json', 'prediction.txt', 'cli_tool'],
  );
});

test('bounded target normalization excludes explicit do-not-modify files', () => {
  assert.deepEqual(
    normalizeRequestedFileTargetsForBoundedContract(
      'Create git-status.txt containing the exact string "dirty tree ok". Do not modify src/dirty.txt.',
    ),
    ['git-status.txt'],
  );
});
