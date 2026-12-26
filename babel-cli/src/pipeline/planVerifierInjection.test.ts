import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resetDockerAvailabilityCache, setDockerAvailableForTest } from '../config/benchmarkContainer.js';
import { inferIntentContract } from '../services/liteFullRouter.js';
import { runPreExecutorSafetyGates } from './preExecutorGates.js';

import type { SwePlan } from '../schemas/agentContracts.js';
import {
  extractRequiredVerifierCommandsFromTask,
  hasImplementationVerificationStrategy,
  injectVerificationStepsIntoPlan,
  plannedVerificationCommandsFromPlan,
  resolveProjectSuiteRequest,
} from './planVerifierInjection.js';

function basePlan(): SwePlan {
  return {
    plan_version: '1.0',
    thinking: '',
    plan_type: 'IMPLEMENTATION_PLAN',
    task_summary: 'Fix math',
    known_facts: [],
    assumptions: [],
    risks: [],
    minimal_action_set: [
      {
        step: 1,
        description: 'Write fix',
        tool: 'file_write',
        target: 'src/math.js',
        rationale: 'Apply the fix',
        reversible: true,
        verification: 'File updated',
      },
    ],
    root_cause: 'Wrong operator',
    out_of_scope: [],
  };
}

test('synthesized file verification targets Linux when Docker runs on a Windows host', () => {
  const previous = { image: process.env['BABEL_BENCHMARK_DOCKER_IMAGE'], profile: process.env['BABEL_EXECUTION_PROFILE'] };
  setDockerAvailableForTest(true);
  process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'synthetic/fixture:unit';
  process.env['BABEL_EXECUTION_PROFILE'] = 'safe_repo';
  try {
    const result = injectVerificationStepsIntoPlan(basePlan(), 'Write the requested source file.', null);
    assert.deepEqual(result.commands, ['cat src/math.js']);
  } finally {
    for (const [key, value] of [['BABEL_BENCHMARK_DOCKER_IMAGE', previous.image], ['BABEL_EXECUTION_PROFILE', previous.profile]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetDockerAvailabilityCache();
  }
});

test('extractRequiredVerifierCommandsFromTask parses run-before-completing wording', () => {
  const commands = extractRequiredVerifierCommandsFromTask(
    'Fix src/math.js. Run npm test before completing.',
  );
  assert.deepEqual(commands, ['npm test']);
});

test('named npm scripts remain required in any list position and Markdown spelling', () => {
  const commands = ['npm test', 'npm run test:unit', 'npm run test:integration']
  for (const first of commands) for (const second of commands.filter(item => item !== first)) {
    const ordered = [first, second, ...commands.filter(item => item !== first && item !== second)]
    for (const heading of ['Requirements:', '## Acceptance criteria', '### Requirements:']) {
      for (const quoted of [true, false]) {
        const task = [heading, ...ordered.map(command => '- ' + (quoted ? '`' + command + '`' : command) + ' must pass.'),
          '', '## Optional', '- npm run test:diagnostic must pass.'].join('\n')
        assert.deepEqual(extractRequiredVerifierCommandsFromTask(task), ordered, task)
        assert.deepEqual(injectVerificationStepsIntoPlan(basePlan(), task, null).commands, ordered, task)
      }
    }
  }
})

test('named commands are recognized in explicit lists and do not open authorization for arbitrary scripts', () => {
  const commands = ['npm test', 'npm run test:unit']
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Verifier commands: npm test && npm run test:unit'), commands)
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Verifier commands: npm run deploy'), [])
  const task = [
    'Requirements:', 'npm test must pass.', 'npm run test:unit must pass.',
    'Do not run npm run test:denied.', 'npm run test:optional must pass if possible.',
    'Notes:', 'npm run test:extra must pass.',
  ].join('\n')
  assert.deepEqual(extractRequiredVerifierCommandsFromTask(task), commands)
})

test('verifier commands shown inside a fenced example are not task requirements', () => {
  const task = [
    'Fix parser behavior.',
    'Requirements:',
    '```text',
    '- node --test test/example.test.cjs must pass.',
    '```',
    '- node --test test/required.test.cjs must pass.',
  ].join('\n');
  assert.deepEqual(extractRequiredVerifierCommandsFromTask(task), ['node --test test/required.test.cjs']);
});

test('injectVerificationStepsIntoPlan inserts verifier steps before file writes', () => {
  const result = injectVerificationStepsIntoPlan(
    basePlan(),
    'Fix src/math.js. Run npm test before completing.',
    null,
  );
  assert.equal(result.injected, true);
  assert.deepEqual(result.commands, ['npm test']);
  assert.equal(result.plan.minimal_action_set[0]?.tool, 'test_run');
  assert.equal(result.plan.minimal_action_set[0]?.target, 'npm test');
  assert.equal(result.plan.minimal_action_set[1]?.tool, 'file_write');
  assert.ok(plannedVerificationCommandsFromPlan(result.plan).includes('npm test'));
});

test('injectVerificationStepsIntoPlan discovers npm test from package.json when task is silent', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-verifier-inject-'));
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify(
        {
          scripts: { test: 'node --test' },
        },
        null,
        2,
      ),
      'utf8',
    );
    const result = injectVerificationStepsIntoPlan(basePlan(), 'Fix src/math.js only.', root);
    assert.equal(result.injected, true);
    assert.deepEqual(result.commands, ['npm test']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a requested project suite runs after the patch even if the plan already checks the baseline', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-verifier-inject-'));
  try {
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test:unit":"node --test","test":"node --test"}}');
    const plan = injectVerificationStepsIntoPlan(basePlan(), 'Fix src/math.js. Run npm test.', root).plan;
    const task = 'Fix src/math.js without changing its interface, and verify it with tests.';
    const result = injectVerificationStepsIntoPlan(plan, task, root);
    assert.equal(result.injected, true);
    assert.deepEqual(result.commands, ['npm test']);
    assert.deepEqual(result.plan.minimal_action_set.map(step => [step.tool, step.target]), [
      ['test_run', 'npm test'], ['file_write', 'src/math.js'], ['test_run', 'npm test'],
    ]);
    assert.equal(injectVerificationStepsIntoPlan(result.plan, task, root).injected, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the pre-executor gate preserves a reviewed plan and refuses a deselected required suite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-checklist-scope-'));
  try {
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
    const task = 'Fix src/math.js. Verify it with tests.';
    const ctx = { projectRoot: root, taskContext: task, intentContract: inferIntentContract(task),
      projectSuite: resolveProjectSuiteRequest(task, root), checklistReviewed: true, babelRoot: root };
    const initial = basePlan();
    const approved = injectVerificationStepsIntoPlan(initial, task, root, ctx.projectSuite).plan;
    assert.equal((await runPreExecutorSafetyGates({ ...ctx, approvedPlan: approved })).ok, true);
    for (const selected of [initial, { ...approved, minimal_action_set: approved.minimal_action_set.map(step =>
      step.tool === 'test_run' ? { ...step, target: 'npm test -- --coverage' } : step) }]) {
      const result = await runPreExecutorSafetyGates({ ...ctx, approvedPlan: selected });
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.reason, /selected plan omits/);
    }
    assert.deepEqual(resolveProjectSuiteRequest('Fix src/math.js. Run the project tests. Run npm run test:unit before completing.', root),
      { command: 'npm test' });
    const combined = 'Fix src/math.js. Verify it with tests.\nVerifier commands: npm run typecheck';
    const mixed = injectVerificationStepsIntoPlan(initial, combined, root);
    assert.deepEqual(mixed.plan.minimal_action_set.map(step => step.target), ['src/math.js', 'npm run typecheck', 'npm test']);
    const named = 'Fix src/math.js. Verify it with tests.\nVerifier commands: npm test';
    const namedSuite = resolveProjectSuiteRequest(named, root);
    assert.deepEqual(namedSuite, { command: 'npm test' });
    assert.deepEqual(injectVerificationStepsIntoPlan(initial, named, root, namedSuite).plan.minimal_action_set.map(step => step.target),
      ['src/math.js', 'npm test']);
    const prohibited = 'Fix src/math.js. Verify it with tests. Do not run tests.';
    assert.deepEqual(injectVerificationStepsIntoPlan(initial, prohibited, root).commands, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('hasImplementationVerificationStrategy accepts verification text on implementation steps', () => {
  const plan = basePlan();
  plan.minimal_action_set[0] = {
    ...plan.minimal_action_set[0]!,
    description: 'Update math implementation',
    verification: 'npm test passes after the write',
  };
  assert.equal(hasImplementationVerificationStrategy(plan), true);
  assert.equal(plannedVerificationCommandsFromPlan(plan).length, 0);
});

test('hasImplementationVerificationStrategy rejects bare file-write plans without verify cues', () => {
  assert.equal(hasImplementationVerificationStrategy(basePlan()), false);
});

test('injectVerificationStepsIntoPlan is a no-op for read-only plans', () => {
  const reportPlan = {
    ...basePlan(),
    plan_type: 'EVIDENCE_REQUEST' as const,
  };
  const result = injectVerificationStepsIntoPlan(
    reportPlan,
    'Run npm test before completing.',
    null,
  );
  assert.equal(result.injected, false);
  assert.equal(result.plan.minimal_action_set.length, 1);
});

test('injectVerificationStepsIntoPlan synthesizes content-verification from file_write targets when task and project are silent', () => {
  const plan: SwePlan = {
    ...basePlan(),
    plan_type: 'IMPLEMENTATION_PLAN',
    minimal_action_set: [
      {
        step: 1,
        description: 'Create status file',
        tool: 'file_write',
        target: 'exact-status.txt',
        rationale: 'Write the status file',
        reversible: true,
        verification: 'File created',
      },
    ],
  };
  const result = injectVerificationStepsIntoPlan(
    plan,
    'Create exact-status.txt containing the exact string "autonomous exact ok".',
    null,
  );
  assert.equal(result.injected, true);
  assert.ok(result.commands.length === 1, `expected 1 command, got ${result.commands.length}`);
  // Synthesized verification steps run AFTER file_write (file doesn't exist yet before write)
  assert.equal(result.plan.minimal_action_set[0]?.tool, 'file_write');
  assert.equal(result.plan.minimal_action_set[1]?.tool, 'shell_exec');
  // The synthesized command should read the target file
  assert.ok(
    result.commands[0]?.includes('exact-status.txt'),
    `expected command to reference exact-status.txt, got "${result.commands[0]}"`,
  );
  // hasImplementationVerificationStrategy must see the injected verification (field contains "Verify")
  assert.equal(hasImplementationVerificationStrategy(result.plan), true);
});

test('injectVerificationStepsIntoPlan synthesizes verification for multiple file_writes', () => {
  const plan: SwePlan = {
    ...basePlan(),
    plan_type: 'IMPLEMENTATION_PLAN',
    minimal_action_set: [
      {
        step: 1,
        description: 'Create a.txt',
        tool: 'file_write',
        target: 'a.txt',
        rationale: 'Write alpha file',
        reversible: true,
        verification: 'Created',
      },
      {
        step: 2,
        description: 'Create b.txt',
        tool: 'file_write',
        target: 'b.txt',
        rationale: 'Write beta file',
        reversible: true,
        verification: 'Created',
      },
    ],
  };
  const result = injectVerificationStepsIntoPlan(
    plan,
    'Create a.txt and b.txt containing the exact strings alpha and beta.',
    null,
  );
  assert.equal(result.injected, true);
  assert.ok(result.commands.length >= 2, `expected >=2 commands, got ${result.commands.length}`);
  // Synthesized verification steps appear AFTER file_writes (files don't exist yet before writes)
  assert.equal(result.plan.minimal_action_set[0]?.tool, 'file_write');
  assert.equal(result.plan.minimal_action_set[1]?.tool, 'file_write');
  assert.equal(result.plan.minimal_action_set[2]?.tool, 'shell_exec');
  assert.equal(result.plan.minimal_action_set[3]?.tool, 'shell_exec');
  assert.equal(hasImplementationVerificationStrategy(result.plan), true);
});

test('injectVerificationStepsIntoPlan does not synthesize for binary/non-text targets', () => {
  const plan: SwePlan = {
    ...basePlan(),
    plan_type: 'IMPLEMENTATION_PLAN',
    minimal_action_set: [
      {
        step: 1,
        description: 'Create binary artifact',
        tool: 'file_write',
        target: 'output.bin',
        rationale: 'Write binary data',
        reversible: true,
        verification: 'Created',
      },
    ],
  };
  const result = injectVerificationStepsIntoPlan(plan, 'Create output.bin with binary data.', null);
  // .bin is not a recognized text extension, so no synthesis should happen
  assert.equal(result.injected, false);
});

test('injectVerificationStepsIntoPlan prefers task-text verifier over synthesis', () => {
  const plan: SwePlan = {
    ...basePlan(),
    plan_type: 'IMPLEMENTATION_PLAN',
    minimal_action_set: [
      {
        step: 1,
        description: 'Create status file',
        tool: 'file_write',
        target: 'exact-status.txt',
        rationale: 'Write the status file',
        reversible: true,
        verification: 'File created',
      },
    ],
  };
  const result = injectVerificationStepsIntoPlan(
    plan,
    'Create exact-status.txt. Run npm test before completing.',
    null,
  );
  assert.equal(result.injected, true);
  // Must use `npm test` from task text, not the synthesized cat/type command
  assert.ok(
    result.commands.some((c) => c === 'npm test'),
    `expected npm test in commands, got ${JSON.stringify(result.commands)}`,
  );
});

test('task verifier extraction preserves dotted selectors and literal quoted argument whitespace/case', () => {
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Fix the bug. Run node --test tests/math.test.ts before completing.'), ['node --test tests/math.test.ts'])
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Run node --test "tests/Alpha  beta.test.ts" before completing.'), ['node --test "tests/Alpha  beta.test.ts"'])
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Verifier commands: node --test "tests/Alpha  beta.test.ts"; node --test "tests/alpha  beta.test.ts"'), ['node --test "tests/Alpha  beta.test.ts"','node --test "tests/alpha  beta.test.ts"'])
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Run node --test "tests/semicolon; selector.test.ts" before completing.'), ['node --test "tests/semicolon; selector.test.ts"'])
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Run npm test. Read a file before completing.'), [])
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('Do not run node --test tests/math.test.ts before completing.'), [])
  assert.deepEqual(extractRequiredVerifierCommandsFromTask('README says "Run node --test tests/math.test.ts before completing".'), [])
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Fix parser.js.\nRequirements:\n- node --test test/parser.test.cjs must pass.'),
    ['node --test test/parser.test.cjs'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask(
      'Fix parser.js.\nRequirements:\n- `node check.mjs` must pass.',
    ),
    ['node check.mjs'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask(
      'Fix parser.js.\nRequirements:\n- `npm run verify` must pass.',
    ),
    ['npm run verify'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Sample:\n- node --test test/parser.test.cjs must pass.'),
    [],
    'commands in examples are not promoted into required verification',
  )
})

test('prose delimiters inside quoted selectors never terminate the required command', () => {
  for (const selector of ['tests/a before completing b.test.ts','tests/verifier is value.test.ts']) {
    const command=`node --test "${selector}"`
    assert.deepEqual(extractRequiredVerifierCommandsFromTask(`Run ${command} before completing.`),[command])
  }
})

test('trailing verification imperatives and bare quoted commands extract exact checks', () => {
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Fix src/calc.mjs so add(2, 3) returns 5. Run `node --test test/calc.test.mjs` to verify.'),
    ['node --test test/calc.test.mjs'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Add a subtract export to src/calc.mjs. Run `npm test`.'),
    ['npm test'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Fix the parser. Verify by running `npm test`.'),
    ['npm test'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Fix the parser. Run `npm test` and make sure the suite passes.'),
    ['npm test'],
  )
  assert.deepEqual(
    extractRequiredVerifierCommandsFromTask('Explain why the docs say run `npm test`.'),
    [],
  )
})
