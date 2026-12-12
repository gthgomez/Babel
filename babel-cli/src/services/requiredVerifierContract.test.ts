import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test';

import {
  buildVerifierContractArtifacts,
  buildVerifierPlan,
  reconcileVerifierPlan,
  summarizeVerifierContract,
} from './requiredVerifierContract.js';
import type { ToolCallLog } from '../schemas/agentContracts.js';

function command(command: string, exitCode: number, step = 1): ToolCallLog {
  return {
    step,
    tool: 'test_run',
    target: command,
    exit_code: exitCode,
    stdout: exitCode === 0 ? 'ok' : 'not ok',
    stderr: exitCode === 0 ? '' : 'AssertionError',
    verified: exitCode === 0,
  };
}

for (const tool of ['file_write', 'shell_exec'] as const) for (const postWrite of [false, true]) {
  test(`Chat verification ${postWrite ? 'accepts' : 'rejects'} a required verifier ${postWrite ? 'after' : 'before'} the final ${tool}`, () => {
    const write: ToolCallLog = { step: 2, tool, target: tool === 'file_write' ? 'math.mjs' : 'node update.mjs', exit_code: 0, stdout: 'written', stderr: '', verified: true }
    const log = postWrite ? [write, command('node --test math.test.mjs', 0, 3)] : [command('node --test math.test.mjs', 0, 1), write]
    const artifacts = buildVerifierContractArtifacts({
      task: 'Update math.mjs. Run node --test math.test.mjs before completing.',
      toolCallLog: log, runDir: 'unused', requirePostMutationVerification: true,
    })
    assert.equal(artifacts.summary.requiredVerifierCount, 1)
    assert.equal(artifacts.summary.verifierCompletionSatisfied, postWrite)
    assert.equal(artifacts.summary.completionBlockingStatus, postWrite ? null : 'REQUIRED_VERIFIER_MISSING')
  })
}

test('legacy verifier reconciliation keeps its default ordering contract', () => {
  const artifacts = buildVerifierContractArtifacts({
    task: 'Run npm test before completing.', runDir: 'unused',
    toolCallLog: [command('npm test', 0), { step: 2, tool: 'file_write', target: 'math.mjs', exit_code: 0, stdout: 'written', stderr: '', verified: true }],
  })
  assert.equal(artifacts.summary.verifierCompletionSatisfied, true)
})

test('Chat records a failing post-mutation required verifier as failure', () => {
  const artifacts = buildVerifierContractArtifacts({
    task: 'Run npm test before completing.', runDir: 'unused', requirePostMutationVerification: true,
    toolCallLog: [{ step: 1, tool: 'file_write', target: 'math.mjs', exit_code: 0, stdout: 'written', stderr: '', verified: true }, command('npm test', 1, 2)],
  })
  assert.equal(artifacts.summary.verifierCompletionSatisfied, false)
  assert.equal(artifacts.summary.completionBlockingStatus, 'REQUIRED_VERIFIER_FAILED')
})

test('a final read-only git observation does not invalidate current Chat verification', () => {
  const artifacts = buildVerifierContractArtifacts({
    task: 'Run npm test before completing.', runDir: 'unused', requirePostMutationVerification: true,
    toolCallLog: [command('npm test', 0), { step: 2, tool: 'shell_exec', target: 'git diff --stat', exit_code: 0, stdout: '', stderr: '', verified: true }],
  })
  assert.equal(artifacts.summary.verifierCompletionSatisfied, true)
})

test('a declared named test script joins its own execution after edits and refuses substitutes or denials', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-named-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const named = 'npm run test:unit'
  const task = 'Requirements:\n- npm test must pass.\n- npm run test:unit must pass.'
  const summarize = (rows: ToolCallLog[]) => buildVerifierContractArtifacts({
    task, runDir: root, requirePostMutationVerification: true,
    toolCallLog: [
      { ...command('math.js', 0), tool: 'file_write' }, command('npm test', 0, 2), ...rows,
    ],
  }).summary
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'node --test unit.cjs' } }))
  const run = (passes: boolean): ToolCallLog => {
    writeFileSync(join(root, 'unit.cjs'), `require('node:test')('unit', () => require('node:assert').ok(${passes}))\n`)
    const env: NodeJS.ProcessEnv = { ...process.env, npm_config_offline: 'true', npm_config_audit: 'false', npm_config_update_notifier: 'false' }
    delete env['NODE_TEST_CONTEXT']
    const result = spawnSync('npm', ['run', 'test:unit'], {
      env, cwd: root, encoding: 'utf8', shell: process.platform === 'win32', timeout: 20_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, passes ? 0 : 1, result.stderr)
    return { ...command(named, result.status!, 3), stdout: result.stdout, stderr: result.stderr,
      processExecuted: true, processCompleted: true }
  }
  const red = run(false)
  const green = run(true)
  assert.deepEqual(summarize([green]).verifiers.map(row => row.state), ['passed', 'passed'])
  assert.deepEqual(summarize([red]).failedRequiredVerifiers, [named])
  assert.deepEqual(summarize([]).missingRequiredVerifiers, [named])
  assert.deepEqual(summarize([{ ...green, target: 'npm test' }]).missingRequiredVerifiers, [named])
  assert.deepEqual(summarize([{
    ...command(named, 126, 3), denial: {
      category: 'sandbox_policy', reason_code: 'denied', message: 'Denied', tool: 'test_run',
      active_mode: null, required_mode: null, evidence: null,
    },
  }]).skippedRequiredVerifiers, [named])
  assert.deepEqual(summarize([green, { ...command('node update.mjs', 0, 4), tool: 'shell_exec' }])
    .missingRequiredVerifiers, ['npm test', named])
  assert.deepEqual(summarize([{ ...green, mutation_paths: ['math.js'] }])
    .missingRequiredVerifiers, ['npm test', named])
  assert.deepEqual(buildVerifierPlan('Fix the addition bug.', [named, 'npm run publish']).map(row => row.command), [named])
})

test('verifier plan creation extracts declared required commands', () => {
  const plan = buildVerifierPlan(
    'Verifier commands: npm run typecheck && npm test -- --run src/a.test.ts && npm run build',
  );

  assert.deepEqual(
    plan.map((item) => item.command),
    ['npm run typecheck', 'npm test -- --run src/a.test.ts', 'npm run build'],
  );
  assert.equal(
    plan.every((item) => item.required),
    true,
  );
  assert.equal(plan[0]?.source, 'user_required');
});

test('verifier plan creation extracts inline labeled commands from app tasks', () => {
  const plan = buildVerifierPlan(
    'AWEH-009. Verifier commands: npm run typecheck && npm test -- --run && npm run build. Expected outcome: component remains unchanged.',
  );

  assert.deepEqual(
    plan.map((item) => item.command),
    ['npm run typecheck', 'npm test -- --run', 'npm run build'],
  );
});

test('verifier command path variants normalize to canonical command keys', () => {
  const plan = buildVerifierPlan('Verifier commands: npm run build && npm test');
  const reconciled = reconcileVerifierPlan(plan, [
    command('/tmp/node_modules/.bin/npm run build', 0),
    command('"C:/Program Files/nodejs/npm" test', 0, 2),
  ]);
  const summary = summarizeVerifierContract(reconciled);

  assert.equal(reconciled[0]?.state, 'passed');
  assert.equal(reconciled[1]?.state, 'passed');
  assert.equal(summary.verifierCompletionSatisfied, true);
  assert.equal(summary.completionBlockingStatus, null);
});

test('required verifier command-path matrix supports parsed aliases and exact unknown-option commands', () => {
  const plan = buildVerifierPlan(
    'Verifier commands: npm run build && npm test && node --test && tsc -b && vitest run && jest',
  );
  const reconciled = reconcileVerifierPlan(plan, [
    command('./node_modules/.bin/npm run build', 0),
    command('"/usr/bin/npm" test', 0),
    command('"/usr/bin/node" --test', 0),
    command('tsc -b', 0),
    command('"C:/tmp/vitest" run', 0),
    command('/usr/local/bin/jest', 0),
  ]);
  const summary = summarizeVerifierContract(reconciled);

  assert.equal(summary.requiredVerifierCount, 6);
  assert.deepEqual(
    reconciled.map((entry) => entry.state),
    ['passed', 'passed', 'passed', 'passed', 'passed', 'passed'],
  );
  assert.equal(summary.verifierCompletionSatisfied, true);
  assert.equal(summary.completionBlockingStatus, null);
});

test('plans retain distinct executables and aliases but collapse identical parsed argv', () => {
  const plan = buildVerifierPlan(
    'Verifier commands: npm test && ./node_modules/.bin/npm run test && npm  "test" && npm run test',
  );

  assert.deepEqual(plan.map(row => row.command), ['npm test', './node_modules/.bin/npm run test', 'npm run test'])
})

test('plans preserve every requested instrumentation mode in either order', () => {
  const commands = ['node --test', 'node --test --experimental-test-coverage', 'node --test --test-only']
  for (const ordered of [commands, [...commands].reverse()]) {
    const task = 'Requirements:\n' + ordered.map(command => '- ' + command + ' must pass.').join('\n')
    const plan = buildVerifierPlan(task, ['node --test'])
    assert.deepEqual(plan.map(row => row.command), ordered)
    const result = summarizeVerifierContract(reconcileVerifierPlan(plan, [command('node --test', 0)]))
    assert.deepEqual(result.missingRequiredVerifiers, ordered.filter(command => command !== 'node --test'))
  }
})

test('quoted argument whitespace and token boundaries survive extraction, host merging and settlement', () => {
  const withSpace = 'node --test "my test.mjs"'
  const withTwo = 'node --test "my  test.mjs"'
  const plan = buildVerifierPlan('Requirements:\n- ' + withTwo + ' must pass.', [
    withSpace, "node  --test 'my  test.mjs'", 'node --test my test.mjs', 'node --test ""',
  ])
  assert.deepEqual(plan.map(row => row.command), [withTwo, withSpace, 'node --test my test.mjs', 'node --test ""'])
  assert.deepEqual(reconcileVerifierPlan(plan, [command(withSpace, 0)]).map(row => row.state),
    ['missing', 'passed', 'missing', 'missing'])
  assert.equal(reconcileVerifierPlan(plan, [command(withTwo, 0)])[0]?.state, 'passed')
})

test('an optional mode remains visible when a different mode is mandatory', () => {
  const plan = buildVerifierPlan('Run npm test before completing. Run npm test -- --coverage if possible.')
  assert.deepEqual(plan.map(row => [row.command, row.required]), [
    ['npm test', true], ['npm test -- --coverage', false],
  ])
});

test('verifier plan creation trims human cwd phrase from command text', () => {
  const plan = buildVerifierPlan(
    'The Node project is in app. Run npm test from app before completing.',
  );

  assert.deepEqual(
    plan.map((item) => item.command),
    ['npm test'],
  );
});

test('required verifier all pass satisfies completion', () => {
  const plan = buildVerifierPlan('Run npm test before completing.');
  const reconciled = reconcileVerifierPlan(plan, [command('npm test', 0)]);
  const summary = summarizeVerifierContract(reconciled);

  assert.equal(reconciled[0]?.state, 'passed');
  assert.equal(summary.verifierCompletionSatisfied, true);
  assert.equal(summary.completionBlockingStatus, null);
});

test('required verifier final pass after prior failure satisfies completion', () => {
  const plan = buildVerifierPlan('Run npm test before completing.');
  const reconciled = reconcileVerifierPlan(plan, [
    command('npm test', 1, 3),
    command('npm test', 0, 5),
  ]);
  const summary = summarizeVerifierContract(reconciled);

  assert.equal(reconciled[0]?.state, 'passed');
  assert.equal(reconciled[0]?.exitCode, 0);
  assert.equal(reconciled[0]?.executionHistory.length, 2);
  assert.deepEqual(
    reconciled[0]?.executionHistory.map((item) => [item.step, item.state, item.selected]),
    [
      [3, 'failed', false],
      [5, 'passed', true],
    ],
  );
  assert.equal(summary.verifierCompletionSatisfied, true);
  assert.equal(summary.completionBlockingStatus, null);
});

test('missing required verifier blocks completion', () => {
  const plan = buildVerifierPlan('Run npm test before completing.');
  const summary = summarizeVerifierContract(reconcileVerifierPlan(plan, []));

  assert.equal(summary.verifierCompletionSatisfied, false);
  assert.equal(summary.completionBlockingStatus, 'REQUIRED_VERIFIER_MISSING');
  assert.deepEqual(summary.missingRequiredVerifiers, ['npm test']);
});

test('failed required verifier blocks completion', () => {
  const plan = buildVerifierPlan('Run npm test before completing.');
  const summary = summarizeVerifierContract(reconcileVerifierPlan(plan, [command('npm test', 1)]));

  assert.equal(summary.verifierCompletionSatisfied, false);
  assert.equal(summary.completionBlockingStatus, 'REQUIRED_VERIFIER_FAILED');
  assert.deepEqual(summary.failedRequiredVerifiers, ['npm test']);
});

test('skipped required verifier after prior failure blocks completion', () => {
  const plan = buildVerifierPlan(
    'Verifier commands: npm run typecheck && npm test && npm run build',
  );
  const reconciled = reconcileVerifierPlan(plan, [command('npm run typecheck', 1)]);
  const summary = summarizeVerifierContract(reconciled);

  assert.equal(reconciled[1]?.state, 'skipped_due_to_prior_required_failure');
  assert.equal(reconciled[2]?.state, 'skipped_due_to_prior_required_failure');
  assert.equal(summary.completionBlockingStatus, 'REQUIRED_VERIFIER_SKIPPED');
  assert.deepEqual(summary.skippedRequiredVerifiers, ['npm test', 'npm run build']);
});

test('optional skipped verifier does not block completion', () => {
  const plan = buildVerifierPlan('Run npm test before completing. Run npm run lint if possible.');
  const summary = summarizeVerifierContract(reconcileVerifierPlan(plan, [command('npm test', 0)]));

  assert.equal(summary.requiredVerifierCount, 1);
  assert.equal(summary.requiredVerifierPassedCount, 1);
  assert.equal(summary.verifierCompletionSatisfied, true);
  assert.equal(
    summary.verifiers.find((item) => item.command === 'npm run lint')?.state,
    'skipped_optional',
  );
});

test('no required verifier reports explicit zero count', () => {
  const summary = summarizeVerifierContract(
    reconcileVerifierPlan(buildVerifierPlan('Create a file.'), []),
  );

  assert.equal(summary.requiredVerifierCount, 0);
  assert.equal(summary.verifierCompletionSatisfied, true);
});

test('buildVerifierPlan merges additional required verifiers from scope resolution', () => {
  const plan = buildVerifierPlan('Fix src/math.js only.', ['npm test']);
  assert.deepEqual(
    plan.map((item) => item.command),
    ['npm test'],
  );
  assert.equal(plan[0]?.source, 'user_required');
});

test('targeted run does not satisfy full-suite required verifier', () => {
  const plan = buildVerifierPlan('Run npm test before completing.');
  const summary = summarizeVerifierContract(
    reconcileVerifierPlan(plan, [command('npm test -- src/add.test.ts', 0)]),
  );

  assert.equal(summary.verifierCompletionSatisfied, false);
  assert.equal(summary.completionBlockingStatus, 'REQUIRED_VERIFIER_MISSING');
  assert.deepEqual(summary.missingRequiredVerifiers, ['npm test']);
});

test('full suite satisfies targeted required verifier (directional coverage)', () => {
  const plan = buildVerifierPlan(
    'Verifier commands: npm test -- --run src/add.test.ts',
  );
  const summary = summarizeVerifierContract(
    reconcileVerifierPlan(plan, [command('npm test', 0)]),
  );

  assert.equal(summary.verifierCompletionSatisfied, true);
  assert.equal(summary.completionBlockingStatus, null);
  assert.equal(summary.verifiers[0]?.state, 'passed');
});

test('full and targeted npm test remain distinct plan entries', () => {
  const plan = buildVerifierPlan(
    'Verifier commands: npm test && npm test -- src/a.test.ts',
  );
  assert.equal(plan.length, 2);
  assert.equal(plan[0]?.command, 'npm test');
  assert.equal(plan[1]?.command, 'npm test -- src/a.test.ts');
});

test('buildVerifierContractArtifacts honors additional required verifiers', () => {
  const artifacts = buildVerifierContractArtifacts({
    task: 'Fix src/math.js only.',
    toolCallLog: [command('npm test', 0)],
    runDir: '/tmp/run',
    additionalRequiredVerifiers: ['npm test'],
  });
  assert.equal(artifacts.summary.verifierCompletionSatisfied, true);
  assert.equal(artifacts.summary.requiredVerifierCount, 1);
});

// Execution argv parsing is platform-specific; unknown flags need exact identity.
test('platform paths and unknown-option aliases retain strict execution identity', () => {
  const summarize = (required: string, actual: string) => summarizeVerifierContract(
    reconcileVerifierPlan(buildVerifierPlan(`Verifier commands: ${required}`), [command(actual, 0)]),
  ).verifierCompletionSatisfied;
  assert.equal(summarize('npm run build', '.\\node_modules\\.bin\\npm run build'), process.platform === 'win32');
  assert.equal(summarize('tsc -b', '/opt/homebrew/bin/tsc -b'), false);
});
