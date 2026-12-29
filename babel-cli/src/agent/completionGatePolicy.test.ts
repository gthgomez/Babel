import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildGreenVerifierRejectionMessage,
  buildGateFeedbackForEngine,
  selectCompletionProof,
  type VerifierReceipt,
  evaluateCompletionGateForEngine,
  evaluateExecuteCompletionHonesty,
  groundedGreenRequiredVerifiersInToolLog,
  hasGreenVerifierReceipt,
  hasOnlyTestCountGap,
  hasVerifierShellComposition,
  isAgentOwnedAdHocVerifier,
  isAuthoritativeVerifierCommand,
  isInlineProbeVerifier,
  isLikelyVerifierCommand,
  isPackageManagerInstallCommand,
  matchesAuthoritativeVerifierAllowlist,
  requiresGreenVerifier,
  resolveVerificationPolicy,
  parseExecutedTestCounts,
  parseStructuredVerifierCommand,
  taskAsksForVerifier,
} from './completionGatePolicy.js';

describe('completionGatePolicy', () => {
  test('taskAsksForVerifier matches common wording', () => {
    assert.equal(taskAsksForVerifier('fix the bug and run npm test after making changes'), true);
    assert.equal(taskAsksForVerifier('just fix the typo'), false);
  });

  test('grounded green verifier requires positive execution evidence in the log entry', () => {
    const base = { tool: 'test_run', target: 'npm test', exit_code: 0 };
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['npm test'], [base]), false,
      'undefined processExecuted proves nothing');
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['npm test'], [
      { ...base, processExecuted: false, processCompleted: true },
    ]), false);
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['npm test'], [
      { ...base, processExecuted: true, processCompleted: true, simulated: true },
    ]), false, 'simulated execution never grounds a green verifier');
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['npm test'], [
      { ...base, processExecuted: true, processCompleted: true },
    ]), true);
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['npm test'], [
      { ...base, verifierExecuted: true },
    ]), true, 'authoritative executor flag still grounds the entry');
  });

  test('requiresGreenVerifier (legacy) from class or task', () => {
    assert.equal(
      requiresGreenVerifier({ requireGreenVerifierClass: true, task: 'fix x' }),
      true,
    );
    assert.equal(
      requiresGreenVerifier({
        requireGreenVerifierClass: false,
        task: 'fix and run tests before completing',
      }),
      true,
    );
    assert.equal(
      requiresGreenVerifier({ requireGreenVerifierClass: false, task: 'fix the typo' }),
      false,
    );
  });

  test('resolveVerificationPolicy escalates to strict when task asks', () => {
    assert.equal(
      resolveVerificationPolicy({ policy: 'required', task: 'fix and run tests before completing' }),
      'strict',
    );
    assert.equal(
      resolveVerificationPolicy({ policy: 'required', task: 'fix the typo' }),
      'required',
    );
    assert.equal(
      resolveVerificationPolicy({ policy: 'strict', task: 'fix the typo' }),
      'strict',
    );
    assert.equal(
      resolveVerificationPolicy({ policy: 'none', task: 'explain this code' }),
      'none',
    );
  });

  test('hasGreenVerifierReceipt only on exit 0', () => {
    assert.equal(hasGreenVerifierReceipt(null), false);
    assert.equal(
      hasGreenVerifierReceipt({ command: 'pytest', exit_code: 1, summary: '' }),
      false,
    );
    assert.equal(
      hasGreenVerifierReceipt({ command: 'pytest', exit_code: 0, summary: 'ok' }),
      true,
    );
  });

  test('honesty: no writes always reject', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: false,
      policy: 'strict',
      lastVerifierReceipt: { command: 't', exit_code: 0, summary: '' },
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'no_writes');
  });

  test('honesty: strict rejects missing and red verifier', () => {
    assert.equal(
      evaluateExecuteCompletionHonesty({
        hasWrite: true,
        policy: 'strict',
        lastVerifierReceipt: null,
        toolCallLog: [],
      }).reason,
      'verifier_missing',
    );
    assert.equal(
      evaluateExecuteCompletionHonesty({
        hasWrite: true,
        policy: 'strict',
        lastVerifierReceipt: { command: 'pytest', exit_code: 4, summary: '', authority: true },
        toolCallLog: [],
      }).reason,
      'verifier_red',
    );
  });

  test('honesty: strict green receipt allows', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: { command: 'pytest', exit_code: 0, summary: '15 passed in 0.03s', authority: true },
      toolCallLog: [],
    });
    assert.equal(r.allow, true);
  });

  test('honesty: none policy allows writes without verification', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'none',
      lastVerifierReceipt: null,
      toolCallLog: [],
    });
    assert.equal(r.allow, true);
  });

  test('honesty: required with missing verifier rejects', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'required',
      lastVerifierReceipt: null,
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('honesty: required with red verifier still allows (warns, user decides)', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'required',
      lastVerifierReceipt: { command: 'pytest', exit_code: 1, summary: '2 failed', authority: true },
      toolCallLog: [],
    });
    assert.equal(r.allow, true);
  });

  test('honesty: required with green receipt allows', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'required',
      lastVerifierReceipt: { command: 'pytest', exit_code: 0, summary: 'all pass', authority: true },
      toolCallLog: [],
    });
    assert.equal(r.allow, true);
  });

  test('rejection message mentions exit code when red', () => {
    const msg = buildGreenVerifierRejectionMessage('verifier_red', {
      command: 'pytest -q',
      exit_code: 1,
      summary: '',
    });
    assert.match(msg, /exit_code=1/);
    assert.match(msg, /pytest/);
  });

  test('rejection message includes project test commands when provided', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_red',
      { command: 'del test.py', exit_code: 1, summary: '' },
      ['npm test', 'npx jest'],
    );
    assert.match(msg, /npm test, npx jest/);
  });

  test('invalid verifier feedback does not demand an invented test when no project test command was found', () => {
    const msg = buildGreenVerifierRejectionMessage('verifier_receipt_invalid', null, [], 2)
    assert.match(msg, /No project test command was identified/i)
    assert.match(msg, /read_file.*since the last edit/i)
    assert.match(msg, /denied before dispatch did not run/i)
    assert.match(msg, /Do not repeat denied probes or invent/i)
    assert.match(msg, /does not certify completion/i)
    assert.doesNotMatch(msg, /MUST run and pass|re-run an authoritative project test command/i)
  })

  test('invalid verifier feedback still names available project tests and preserves the gate', () => {
    const msg = buildGreenVerifierRejectionMessage('verifier_receipt_invalid', null, ['npm test'], 2)
    assert.match(msg, /Re-run a listed authoritative project test command/i)
    assert.match(msg, /npm test/)
    assert.match(msg, /MUST run and pass one of the listed project verifiers/i)
    assert.doesNotMatch(msg, /No project test command was identified/i)
  })

  test('invalid verifier feedback names an explicitly required verifier when project discovery is empty', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_receipt_invalid', null, [], 2, ['python -m doctest solution.py'],
    )
    assert.match(msg, /required verifier command/i)
    assert.match(msg, /python -m doctest solution\.py/)
    assert.match(msg, /current accepted receipt/i)
    assert.doesNotMatch(msg, /No project test command was identified/i)
  })
});

describe('isLikelyVerifierCommand', () => {
  test('recognizes common test runners', () => {
    assert.equal(isLikelyVerifierCommand('pytest'), true);
    assert.equal(isLikelyVerifierCommand('pytest tests/'), true);
    assert.equal(isLikelyVerifierCommand('npm test'), true);
    assert.equal(isLikelyVerifierCommand('npm run test -- --coverage'), true);
    assert.equal(isLikelyVerifierCommand('cargo test'), true);
    assert.equal(isLikelyVerifierCommand('go test ./...'), true);
    assert.equal(isLikelyVerifierCommand('make test'), true);
    assert.equal(isLikelyVerifierCommand('jest'), true);
    assert.equal(isLikelyVerifierCommand('mocha tests/'), true);
    assert.equal(isLikelyVerifierCommand('npx jest --coverage'), true);
    assert.equal(isLikelyVerifierCommand('deno test'), true);
    assert.equal(isLikelyVerifierCommand('bun test'), true);
    assert.equal(isLikelyVerifierCommand('ctest'), true);
    assert.equal(isLikelyVerifierCommand('dotnet test'), true);
    assert.equal(isLikelyVerifierCommand('rake test'), true);
    assert.equal(isLikelyVerifierCommand('rspec'), true);
    assert.equal(isLikelyVerifierCommand('pdm run test'), true);
    assert.equal(isLikelyVerifierCommand('poetry run pytest'), true);
    assert.equal(isLikelyVerifierCommand('tox'), true);
    assert.equal(isLikelyVerifierCommand('nox'), true);
  });

  test('recognises python variants', () => {
    assert.equal(isLikelyVerifierCommand('python -m pytest'), true);
    assert.equal(isLikelyVerifierCommand('python -m unittest discover'), true);
    assert.equal(isLikelyVerifierCommand('python -c "1+1"'), true);
    assert.equal(isLikelyVerifierCommand('python3 -c "import sys; print(1)"'), true);
    assert.equal(isLikelyVerifierCommand('python3 -m pytest tests/'), true);
  });

  test('recognises node -e as verifier (reproducer)', () => {
    assert.equal(isLikelyVerifierCommand('node -e "console.log(1)"'), true);
  });

  test('rejects shell utilities (B1 — must not become lastVerifierReceipt)', () => {
    // A03-class false_complete used this as the terminal "verifier"
    assert.equal(isLikelyVerifierCommand('del _verify_fix.py _test_qdp_fix.py'), false);
    assert.equal(isLikelyVerifierCommand('del _verify_fix.py'), false);
    assert.equal(isLikelyVerifierCommand('rm -rf temp'), false);
    assert.equal(isLikelyVerifierCommand('echo hello'), false);
    assert.equal(isLikelyVerifierCommand('ls'), false);
    assert.equal(isLikelyVerifierCommand('cat file.txt'), false);
    assert.equal(isLikelyVerifierCommand('type file.txt'), false);
    assert.equal(isLikelyVerifierCommand('dir'), false);
    assert.equal(isLikelyVerifierCommand('cd src'), false);
    assert.equal(isLikelyVerifierCommand('pwd'), false);
    assert.equal(isLikelyVerifierCommand('cp from to'), false);
    assert.equal(isLikelyVerifierCommand('mv from to'), false);
    assert.equal(isLikelyVerifierCommand('mkdir foo'), false);
    assert.equal(isLikelyVerifierCommand('rmdir foo'), false);
    assert.equal(isLikelyVerifierCommand('cls'), false);
    assert.equal(isLikelyVerifierCommand('clear'), false);
    assert.equal(isLikelyVerifierCommand('set FOO=bar'), false);
  });

  test('defaults to true for unknown commands (attempt logging only)', () => {
    assert.equal(isLikelyVerifierCommand('run_tests.sh'), true);
    assert.equal(isLikelyVerifierCommand('my_custom_test_runner'), true);
    assert.equal(isLikelyVerifierCommand('./scripts/verify.sh'), true);
  });

  test('package manager installs are not likely verifiers (4a5d hole)', () => {
    assert.equal(isLikelyVerifierCommand('pip install requests'), false);
    assert.equal(isLikelyVerifierCommand('pip3 install -U web'), false);
    assert.equal(isLikelyVerifierCommand('python -m pip install requests'), false);
    assert.equal(isLikelyVerifierCommand('npm install lodash'), false);
    assert.equal(isPackageManagerInstallCommand('pip install requests'), true);
    assert.equal(isPackageManagerInstallCommand('pytest tests/'), false);
  });

  test('empty or whitespace returns false', () => {
    assert.equal(isLikelyVerifierCommand(''), false);
    assert.equal(isLikelyVerifierCommand('   '), false);
  });

  test('null or undefined returns false', () => {
    assert.equal(isLikelyVerifierCommand(null), false);
    assert.equal(isLikelyVerifierCommand(undefined), false);
  });

  test('leading whitespace is trimmed before matching', () => {
    assert.equal(isLikelyVerifierCommand('  pytest'), true);
  });

  test('rejection message strikeCount=1 is standard', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_red',
      { command: 'pytest', exit_code: 1, summary: '' },
      undefined,
      1,
    );
    assert.match(msg, /exit_code=1/);
    assert.match(msg, /pytest/);
    assert.doesNotMatch(msg, /rejection #1/);
    assert.match(msg, /You may not complete/);
  });

  test('rejection message strikeCount=2 adds escalation', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_red',
      { command: 'del test.py', exit_code: 1, summary: '' },
      ['npm test'],
      2,
    );
    assert.match(msg, /rejection #2/);
    assert.match(msg, /available results do not establish completion/)
    assert.doesNotMatch(msg, /were not valid test runs/)
    assert.match(msg, /Do NOT use shell utilities/);
    assert.match(msg, /_verify\*\.py/);
  });

  test('rejection message strikeCount=3 adds FINAL ATTEMPT', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_missing',
      null,
      ['npm test'],
      3,
    );
    assert.match(msg, /rejection #3/);
    assert.match(msg, /FINAL ATTEMPT/);
    assert.match(msg, /Do NOT use shell utilities/);
    assert.match(msg, /_verify\*\.py/);
  });

  test('rejection message missing strikeCount (backward compat) still works', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_red',
      { command: 'pytest', exit_code: 1, summary: '' },
      ['npm test', 'npx jest'],
    );
    assert.match(msg, /npm test, npx jest/);
    assert.doesNotMatch(msg, /rejection/);
  });
});

describe('gate command validation in evaluateExecuteCompletionHonesty', () => {
  test('bogus receipt command treated as verifier_missing', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: { command: 'del verifier.py', exit_code: 0, summary: '' },
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('bogus greenInLog entry does not satisfy verifier', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: null,
      toolCallLog: [
        { tool: 'run_command', target: 'echo pwd', detail: 'ok', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('bogus receipt in canonical mode yields verifier_missing (no toolCallLog fallback)', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: { command: 'del verifier.py', exit_code: 0, summary: '' },
      toolCallLog: [
        { tool: 'run_command', target: 'pytest', detail: '15 passed', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('bogus receipt with bogus greenInLog rejects', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: { command: 'del verifier.py', exit_code: 0, summary: '' },
      toolCallLog: [
        { tool: 'run_command', target: 'echo hi', detail: 'ok', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('real receipt with real greenInLog allows', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: { command: 'pytest tests/', exit_code: 0, summary: '15 passed in 0.03s', authority: true },
      toolCallLog: [
        { tool: 'test_run', target: 'npm test', detail: 'all pass', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, true);
  });

  test('bogus receipt with non-zero exit still verifier_missing (not verifier_red)', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: { command: 'ls', exit_code: 1, summary: '' },
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('B2: agent-owned _verify*.py green receipt is verifier_missing', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'python _verify_fix.py',
        exit_code: 0,
        summary: 'ok',
      },
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('B2: agent-owned _test_*.py green in log is not enough alone', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: null,
      toolCallLog: [
        {
          tool: 'run_command',
          target: 'python _test_qdp_fix.py',
          detail: 'ok',
          exit_code: 0,
        },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('B2: agent-owned green in canonical receipt mode rejects without toolCallLog fallback', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'python _verify_fix.py',
        exit_code: 0,
        summary: 'ok',
      },
      toolCallLog: [
        { tool: 'run_command', target: 'pytest tests/', detail: '15 passed', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });
});

describe('buildGateRejectUserMessageForEngine (P2.3 gate feedback)', () => {
  test('golden: verifier_missing message lists project tests and forbids ad-hoc scripts', async () => {
    const { buildGateRejectUserMessageForEngine } = await import('./completionGatePolicy.js');
    const msg = buildGateRejectUserMessageForEngine({
      task: 'fix the bug and run tests',
      taskClass: 'general_swe',
      toolCallLog: [
        { tool: 'write_file', target: 'src/foo.py', detail: 'ok', exit_code: 0 },
      ],
      lastVerifierReceipt: {
        command: 'python _verify_fix.py',
        exit_code: 0,
        summary: 'ok',
      },
      hasAnyWrites: true,
      projectTestCommands: ['pytest tests/test_foo.py -q'],
      gateStrikes: 1,
    });
    assert.match(msg, /verifier_missing|COMPLETION_GATE_REJECTED/i);
    assert.match(msg, /pytest tests\/test_foo\.py/);
    assert.match(msg, /_verify\*\.py/);
  });

  test('no-discovered-tests feedback retains task-required verifier commands on the engine path', async () => {
    const { buildGateRejectUserMessageForEngine } = await import('./completionGatePolicy.js');
    const msg = buildGateRejectUserMessageForEngine({
      task: 'Implement solution.py and run the specified verifier.',
      taskClass: 'general_swe',
      toolCallLog: [
        { tool: 'write_file', target: 'solution.py', detail: 'ok', exit_code: 0 },
      ],
      lastVerifierReceipt: null,
      hasAnyWrites: true,
      projectTestCommands: [],
      requiredVerifierCommands: ['python -m doctest solution.py'],
      verifierEvidenceErrors: ['receipt binding unavailable'],
      gateStrikes: 1,
    });
    assert.match(msg, /required verifier command\(s\) are configured/i);
    assert.match(msg, /python -m doctest solution\.py/);
    assert.match(msg, /denied before dispatch did not run/i);
    assert.doesNotMatch(msg, /No project test command was identified/i);
  });
});

describe('isAgentOwnedAdHocVerifier / isAuthoritativeVerifierCommand (B2)', () => {
  test('diagnostic names containing s remain non-authoritative without consuming another argument', () => {
    for (const command of [
      'node --test _verify_formatter.test.mjs',
      'node --test checks/_check_cases.spec.js',
      'python -m pytest _verify_cases.py',
      'node --test "_test_cases.test.mjs"',
    ]) {
      assert.equal(isAgentOwnedAdHocVerifier(command), true, command)
      assert.equal(isAuthoritativeVerifierCommand(command), false, command)
    }
    for (const command of [
      'node --test formatter.test.mjs',
      'pytest tests/test_cases.py',
      'node --test _verify unrelated.test.mjs',
    ]) {
      assert.equal(isAgentOwnedAdHocVerifier(command), false, command)
    }
    assert.equal(isAuthoritativeVerifierCommand('node --test formatter.test.mjs'), true)
    assert.equal(isAuthoritativeVerifierCommand('pytest tests/test_cases.py'), true)
  })

  test('flags A03-class agent scripts', () => {
    assert.equal(isAgentOwnedAdHocVerifier('python _verify_fix.py'), true);
    assert.equal(isAgentOwnedAdHocVerifier('python3 ./_verify_fix.py'), true);
    assert.equal(isAgentOwnedAdHocVerifier('python _test_qdp_fix.py'), true);
    assert.equal(isAgentOwnedAdHocVerifier('py _check_foo.py'), true);
    assert.equal(isAgentOwnedAdHocVerifier('_verify_fix.py'), true);
    assert.equal(isAgentOwnedAdHocVerifier('node _verify_tmp.js'), true);
  });

  test('does not flag project/dataset runners', () => {
    assert.equal(isAgentOwnedAdHocVerifier('pytest'), false);
    assert.equal(isAgentOwnedAdHocVerifier('pytest tests/test_foo.py'), false);
    assert.equal(isAgentOwnedAdHocVerifier('python -m pytest'), false);
    assert.equal(isAgentOwnedAdHocVerifier('npm test'), false);
    assert.equal(isAgentOwnedAdHocVerifier('python tests/test_astropy.py'), false);
    // underscore inside path segment but not agent-owned prefix
    assert.equal(isAgentOwnedAdHocVerifier('pytest tests/test_verify_api.py'), false);
  });

  test('authoritative requires allowlist + not agent-owned', () => {
    assert.equal(isAuthoritativeVerifierCommand('pytest tests/'), true);
    assert.equal(isAuthoritativeVerifierCommand('npm test'), true);
    assert.equal(isAuthoritativeVerifierCommand('del _verify_fix.py'), false);
    assert.equal(isAuthoritativeVerifierCommand('python _verify_fix.py'), false);
    assert.equal(isAuthoritativeVerifierCommand('python _test_qdp_fix.py'), false);
    // still "likely" for logging, not authoritative for honesty
    assert.equal(isLikelyVerifierCommand('python _verify_fix.py'), true);
    assert.equal(isAuthoritativeVerifierCommand('python _verify_fix.py'), false);
  });

  test('W1 deny-by-default: unknown and install commands never authoritative', () => {
    // Pre-W1 hole: isLikely default-true made pip install authoritative
    assert.equal(isAuthoritativeVerifierCommand('pip install requests'), false);
    assert.equal(isAuthoritativeVerifierCommand('python -m pip install requests'), false);
    assert.equal(isAuthoritativeVerifierCommand('npm install lodash'), false);
    assert.equal(isAuthoritativeVerifierCommand('yarn add left-pad'), false);
    // Unknown custom scripts are not authoritative without binding
    assert.equal(isAuthoritativeVerifierCommand('run_tests.sh'), false);
    assert.equal(isAuthoritativeVerifierCommand('my_custom_test_runner'), false);
    assert.equal(isAuthoritativeVerifierCommand('./scripts/verify.sh'), false);
    // 4a5d ad-hoc + install
    assert.equal(isAuthoritativeVerifierCommand('python _test_wikidata.py'), false);
    assert.equal(isAuthoritativeVerifierCommand('python _test_wikidata.py'), false);
  });

  test('W1 bound commands can authorize dataset fail_to_pass paths', () => {
    const bound = [
      'python -m pytest openlibrary/tests/core/test_wikidata.py::test_get_statement_values -q',
    ];
    assert.equal(
      isAuthoritativeVerifierCommand(
        'python -m pytest openlibrary/tests/core/test_wikidata.py::test_get_statement_values -q',
        bound,
      ),
      true,
    );
    // Bound exact prefix still requires not install/ad-hoc
    assert.equal(isAuthoritativeVerifierCommand('pip install requests', bound), false);
    assert.equal(
      matchesAuthoritativeVerifierAllowlist(
        'python -m pytest openlibrary/tests/core/test_wikidata.py::test_get_statement_values -q',
        bound,
      ),
      true,
    );
  });

  test('evaluate honesty rejects pip install green receipt (4a5d class)', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'pip install requests',
        exit_code: 0,
        summary: 'Successfully installed requests',
      },
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('honesty rejects targeted run when full suite is required (verifier_scope)', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'npx vitest run src/add.test.ts',
        exit_code: 0,
        summary: '1 passed',
        authority: true,
      },
      toolCallLog: [],
      requiredVerifierCommands: ['npm test'],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_scope');
  });

  test('honesty rejects same-family targeted when full suite is required', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'npm test -- src/add.test.ts',
        exit_code: 0,
        summary: '1 passed',
        authority: true,
      },
      toolCallLog: [],
      requiredVerifierCommands: ['npm test'],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_scope');
  });

  test('honesty allows full suite when required is full suite', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'npm test',
        exit_code: 0,
        summary: 'Tests:       4 passed, 4 total',
        tests_total: 4,
        tests_skipped: 0,
        authority: true,
      },
      toolCallLog: [],
      requiredVerifierCommands: ['npm test'],
    });
    assert.equal(r.allow, true);
    assert.equal(r.reason, null);
  });

  test('strict honesty honors explicit zero passes without rejecting count-free typechecks', () => {
    for (const [counts, allow] of [
      [{ tests_total: 1, tests_passed: 0, tests_skipped: 0 }, false],
      [{ tests_total: 0, tests_passed: 0, tests_skipped: 0 }, false],
      [{ tests_total: 1, tests_passed: 0, tests_skipped: 1 }, false],
      [{ tests_total: 1, tests_passed: 1, tests_skipped: 0 }, true],
    ] as const) {
      const result = evaluateExecuteCompletionHonesty({
        hasWrite: true, policy: 'strict', toolCallLog: [], requiredVerifierCommands: ['npm test'],
        lastVerifierReceipt: { command: 'npm test', exit_code: 0, summary: '', authority: true, ...counts },
      });
      assert.equal(result.allow, allow, JSON.stringify(counts));
    }
    const typecheck = evaluateExecuteCompletionHonesty({
      hasWrite: true, policy: 'strict', toolCallLog: [], requiredVerifierCommands: ['npm run typecheck'],
      lastVerifierReceipt: { command: 'npm run typecheck', exit_code: 0, summary: '', authority: true },
    });
    assert.equal(typecheck.allow, true);
  });

  test('honesty allows full suite when required is targeted (directional)', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: {
        command: 'npm test',
        exit_code: 0,
        summary: 'Tests:       4 passed, 4 total',
        tests_total: 4,
        tests_skipped: 0,
        authority: true,
      },
      toolCallLog: [],
      requiredVerifierCommands: ['npm test -- src/add.test.ts'],
    });
    assert.equal(r.allow, true);
  });

  test('resolveHonestyRequiredVerifiers prefers task verifier commands', async () => {
    const { resolveHonestyRequiredVerifiers } = await import('./completionGatePolicy.js');
    const required = resolveHonestyRequiredVerifiers({
      task: 'Fix bug. Run npm test before completing.',
      projectTestCommands: ['pytest'],
    });
    assert.deepEqual(required, ['npm test']);
  });

  test('rejection message for verifier_scope mentions narrow suite', () => {
    const msg = buildGreenVerifierRejectionMessage(
      'verifier_scope',
      { command: 'npx vitest run src/add.test.ts', exit_code: 0, summary: '' },
      ['npm test'],
    );
    assert.match(msg, /verifier_scope/);
    assert.match(msg, /too narrow|full required/i);
    assert.match(msg, /npm test/);
  });

  test('inline probes (python -c / node -e) are never authoritative', () => {
    // Live pilot failure mode: toy hello verifier greened completion honesty
    assert.equal(isInlineProbeVerifier("python -c \"print('hello')\""), true);
    assert.equal(isLikelyVerifierCommand("python -c \"print('hello')\""), true);
    assert.equal(isAuthoritativeVerifierCommand("python -c \"print('hello')\""), false);

    // Live pilot: simulate class under test without project import
    const simulated = `python -c "\nfrom dataclasses import dataclass\n# Simulate the WikidataEntity class\n"`;
    assert.equal(isInlineProbeVerifier(simulated), true);
    assert.equal(isAuthoritativeVerifierCommand(simulated), false);

    assert.equal(isInlineProbeVerifier("node -e \"console.log('ok')\""), true);
    assert.equal(isAuthoritativeVerifierCommand("node -e \"console.log('ok')\""), false);

    // Real runners still authoritative
    assert.equal(isAuthoritativeVerifierCommand('python -m pytest tests/'), true);
    assert.equal(isInlineProbeVerifier('python -m pytest tests/'), false);
  });

  test('W1.5 rejects shell composition from authoritative verifier evidence', () => {
    for (const command of [
      'pytest || true',
      'pytest; echo ok',
      'pytest && npm test',
      'pytest | tee result.log',
      'pytest > result.log',
      'cmd /c pytest',
      'powershell -Command pytest',
      'pytest $(echo test)',
    ]) {
      assert.equal(hasVerifierShellComposition(command), true, command);
      assert.equal(isAuthoritativeVerifierCommand(command), false, command);
    }
  });

  test('W1.5 preserves quoted verifier arguments in structured records', () => {
    const command = parseStructuredVerifierCommand('pytest "tests/test_a.py::test_case" -q', {
      verifierId: 'project:test_a',
      authoritySource: 'project_discovery',
    });
    assert.deepEqual(command, {
      verifierId: 'project:test_a',
      executable: 'pytest',
      args: ['tests/test_a.py::test_case', '-q'],
      authoritySource: 'project_discovery',
      displayCommand: 'pytest "tests/test_a.py::test_case" -q',
    });
    assert.equal(parseStructuredVerifierCommand('pytest; echo unsafe'), null);
  });
});

describe('planCompletionGateReject', () => {
  test('unsupported first completion receives bounded inspection recovery', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: false,
      policy: 'required',
      hardGate: true,
      hadToolCallsThisTurn: false,
      gateStrikes: 0,
      maxGateStrikes: 3,
    });
    assert.deepEqual(p, { kind: 'reject_continue', gateStrikesAfter: 1, useGreenMessage: false });
  });

  test('strict policy blocks instead of infinite reject_continue after max strikes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'strict',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 10,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
  });

  test('required + hardGate (headless/CI) hard-blocks after max strikes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'required',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 5,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
    if (p.kind === 'blocked') {
      assert.match(p.reason, /Headless\/CI hard-block|Gate blocked/i);
    }
  });

  test('required + interactive blocks after max strikes like headless', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'required',
      hardGate: false,
      hadToolCallsThisTurn: true,
      gateStrikes: 5,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
    if (p.kind === 'blocked') {
      assert.match(p.reason, /Interactive required-verification policy blocks/);
    }
  });

  test('mandatory verifier contract blocks interactive recovery after max strikes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'required',
      hardGate: false,
      hadToolCallsThisTurn: true,
      gateStrikes: 5,
      maxGateStrikes: 3,
      mandatoryVerifierContract: true,
    });
    assert.equal(p.kind, 'blocked');
  });

  test('mandatory verifier contract does not hard-block inspected no-change without writes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    for (const gateStrikes of [1, 5]) {
      const p = planCompletionGateReject({
        hasWrites: false,
        hasInspectedNoChange: true,
        policy: 'required',
        hardGate: false,
        hadToolCallsThisTurn: true,
        gateStrikes,
        maxGateStrikes: 3,
        mandatoryVerifierContract: true,
      });
      assert.equal(p.kind, 'soft_allow', `strikes=${gateStrikes}`);
    }
  });

  test('inspected no-change without mandatory contract may still interactive soft_allow after max strikes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: false,
      hasInspectedNoChange: true,
      policy: 'required',
      hardGate: false,
      hadToolCallsThisTurn: true,
      gateStrikes: 5,
      maxGateStrikes: 3,
      mandatoryVerifierContract: false,
    });
    assert.equal(p.kind, 'soft_allow');
  });

  test('required + hardGate reject_continue before max strikes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'required',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 1,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'reject_continue');
  });

  test('strict policy auto-BLOCKED after max strikes to prevent budget spiral', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'strict',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 3,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
    if (p.kind === 'blocked') {
      assert.match(p.reason, /Gate blocked/);
      assert.match(p.reason, /verifier/i);
    }
  });

  test('strict policy continues before max strikes', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: true,
      policy: 'strict',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 1,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'reject_continue');
  });

  // Bug B: headless zero-write after max strikes → blocked (not soft_allow)
  test('hardGate zero-write after max strikes → blocked (not soft_allow)', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: false,
      policy: 'required',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 3,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
    if (p.kind === 'blocked') {
      assert.match(p.reason, /No successful inspection/);
      assert.equal(p.missingInspection, true);
    }
  });

  test('hardGate zero-write with tool calls but before max strikes → reject_continue', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: false,
      policy: 'required',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 1,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'reject_continue');
  });

  test('interactive unsupported completion also stops after bounded recovery', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: false,
      policy: 'required',
      hardGate: false,
      hadToolCallsThisTurn: true,
      gateStrikes: 5,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
  });

  test('hardGate zero-write after max strikes + strict policy → blocked', async () => {
    const { planCompletionGateReject } = await import('./completionGatePolicy.js');
    const p = planCompletionGateReject({
      hasWrites: false,
      policy: 'strict',
      hardGate: true,
      hadToolCallsThisTurn: true,
      gateStrikes: 3,
      maxGateStrikes: 3,
    });
    assert.equal(p.kind, 'blocked');
    if (p.kind === 'blocked') {
      assert.match(p.reason, /No successful inspection/);
    }
  });

  test('verifierEvidenceErrors has highest precedence over policy none', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'none',
      lastVerifierReceipt: null,
      toolCallLog: [],
      verifierEvidenceErrors: ['bad receipt structure'],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_receipt_invalid');
  });

  test('stale canonical receipt is NOT overridden by unbound tool log entries', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: null,
      requiredVerifierCommands: ['npm test', 'pytest'],
      executedVerifierLedger: [
        { command: 'npm test', exit_code: 0, stale: true, authority: true } as any,
        { command: 'pytest', exit_code: 0, stale: false, authority: true } as any,
      ],
      toolCallLog: [
        { tool: 'run_command', target: 'npm test', exit_code: 0 },
        { tool: 'run_command', target: 'pytest', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_stale');
  });

  test('canonical empty ledger yields verifier_missing without toolCallLog fallback', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: null,
      executedVerifierLedger: [], // canonical mode active, but ledger is empty
      toolCallLog: [
        { tool: 'run_command', target: 'npm test', exit_code: 0 },
      ],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('receipt with authority: false does not satisfy completion gate', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: null,
      executedVerifierLedger: [
        { command: 'npm test', exit_code: 0, authority: false, stale: false } as any,
      ],
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_missing');
  });

  test('strict uses the latest result for each canonical verifier identity', () => {
    const r = evaluateExecuteCompletionHonesty({
      hasWrite: true,
      policy: 'strict',
      lastVerifierReceipt: null,
      executedVerifierLedger: [
        { command: 'npm test', exit_code: 0, authority: true, stale: false } as any,
        { command: 'npm test', exit_code: 1, authority: true, stale: false } as any,
      ],
      toolCallLog: [],
    });
    assert.equal(r.allow, false);
    assert.equal(r.reason, 'verifier_red');
  });

  test('required and strict reject stale canonical identities beside fresh evidence', () => {
    const ledger = [
      { command: 'npm test', exit_code: 0, authority: true, stale: true } as any,
      { command: 'pytest', exit_code: 0, authority: true, stale: false } as any,
    ];
    for (const policy of ['required', 'strict'] as const) {
      const result = evaluateExecuteCompletionHonesty({
        hasWrite: true,
        policy,
        lastVerifierReceipt: null,
        executedVerifierLedger: ledger,
        toolCallLog: [],
      });
      assert.equal(result.allow, false, policy);
      assert.equal(result.reason, 'verifier_stale', policy);
    }
  });

  test('all explicit required verifiers must have current authoritative attempts', () => {
    const base = {
      hasWrite: true,
      policy: 'strict' as const,
      lastVerifierReceipt: null,
      requiredVerifierCommands: ['npm test', 'pytest'],
      toolCallLog: [],
    };
    const complete = evaluateExecuteCompletionHonesty({
      ...base,
      executedVerifierLedger: [
        { command: 'npm test', exit_code: 0, authority: true, stale: false, summary: 'Tests:       3 passed, 3 total', tests_total: 3, tests_skipped: 0 } as any,
        { command: 'pytest', exit_code: 0, authority: true, stale: false, summary: '2 passed', tests_total: 2, tests_skipped: 0 } as any,
      ],
    });
    assert.equal(complete.allow, true);

    const incomplete = evaluateExecuteCompletionHonesty({
      ...base,
      executedVerifierLedger: [
        { command: 'npm test', exit_code: 0, authority: true, stale: false } as any,
      ],
    });
    assert.equal(incomplete.allow, false);
    assert.equal(incomplete.reason, 'verifier_scope');
  });

  test('unrelated green command does not satisfy bound Requirements harness', () => {
    const task = 'Fix source.js so the exported value is 2.\nRequirements:\n- `node verify.mjs` must pass.';
    const log = [
      { tool: 'read_file', target: 'src/source.js', index: 0, exit_code: 0 },
      {
        tool: 'run_command',
        target: 'npm test',
        exit_code: 0,
        processExecuted: true,
        processCompleted: true,
        verifierExecuted: true,
        index: 1,
      },
    ];
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['node verify.mjs'], log), false);
    assert.equal(
      evaluateCompletionGateForEngine({
        turnType: 'completion',
        taskIntent: 'execute',
        task,
        taskClass: 'quick_fix',
        toolCallLog: log,
        lastVerifierReceipt: null,
        requiredVerifierCommands: ['node verify.mjs'],
        requiredVerifiers: [],
        executedVerifierLedger: [],
      }),
      'reject',
    );
  });

  test('raw green tool-log shape cannot launder receipt adaptation errors', () => {
    // A command that printed exit 0 is not an adapted, owner-bound receipt. If
    // receipt adaptation reported errors, that is a fail-closed condition even
    // when the tool log happens to look green.
    const task = 'Fix parser.js so parseSum(2, 3) returns 5.\nRequirements:\n- `node check.mjs` must pass.';
    const log = [
      { tool: 'str_replace', target: 'test/parser.test.mjs', effect_status: 'confirmed_change' as const, index: 0 },
      {
        tool: 'run_command',
        target: 'node check.mjs',
        exit_code: 0,
        processExecuted: true,
        processCompleted: true,
        verifierExecuted: false,
        index: 1,
      },
    ];
    assert.equal(groundedGreenRequiredVerifiersInToolLog(['node check.mjs'], log), true);
    assert.equal(
      evaluateCompletionGateForEngine({
        turnType: 'completion',
        taskIntent: 'execute',
        task,
        taskClass: 'quick_fix',
        toolCallLog: log,
        lastVerifierReceipt: null,
        requiredVerifierCommands: ['node check.mjs'],
        requiredVerifiers: [],
        executedVerifierLedger: [],
        verifierEvidenceErrors: ['Missing host-bound required verifiers'],
      }),
      'reject',
    );
  });
});

describe('strict test evidence and recovery feedback', () => {
  const uncounted = { command: 'npm test', authority: true, exit_code: 0, summary: 'done' }
  test('a zero exit with no executed tests is not a test failure or sufficient evidence', () => {
    for (const receipt of [uncounted, { ...uncounted, tests_total: 0 },
      { ...uncounted, tests_total: 2, tests_passed: 0 }]) {
      const gap = { selectedCoveringReceipts: [], unresolvedRelevantFailures: [receipt], currentAttempts: [receipt],
        evidenceErrors: [], integrityFindings: [], missingRequirements: [] }
      const result = evaluateExecuteCompletionHonesty({ policy: 'strict', toolCallLog: [], hasWrite: true,
        requiredVerifiers: [], proofSelection: gap, lastVerifierReceipt: receipt })
      assert.equal(result.allow, false)
      assert.equal(hasOnlyTestCountGap(gap), true)
      assert.equal(hasOnlyTestCountGap({ ...gap, unresolvedRelevantFailures: [receipt, { ...receipt, exit_code: 1 }] }), false)
      assert.equal(hasOnlyTestCountGap({ ...gap, unresolvedRelevantFailures: [{ ...receipt, stale: true }] }), false)
      for (const strike of [1, 2, 3]) {
        const feedback = buildGreenVerifierRejectionMessage('verifier_test_count_unproven', receipt, ['npm test'], strike)
        assert.match(feedback, /exit(ed)? (with )?code 0/i)
        assert.match(feedback, /test count|tests ran/i)
        assert.doesNotMatch(feedback, /tests failed|verifier_red|fix the code|last verifier failed|not valid|must run/i)
      }
    }
  })

  test('a different passing receipt cannot erase a failed check or turn into the failed command', () => {
    const earlier = { ...uncounted, command: 'pytest', exit_code: 1 }
    for (const receipt of [uncounted, { ...uncounted, tests_total: 1, tests_passed: 1 },
      { ...uncounted, command: 'npm run typecheck' }]) {
      const result = evaluateExecuteCompletionHonesty({ policy: 'strict', hasWrite: true, toolCallLog: [],
        requiredVerifiers: [], lastVerifierReceipt: receipt, proofSelection: {
          selectedCoveringReceipts: [], unresolvedRelevantFailures: [earlier], currentAttempts: [earlier, receipt],
          evidenceErrors: [], integrityFindings: [], missingRequirements: [] } })
      assert.equal(result.reason, 'verifier_red')
      const feedback = buildGreenVerifierRejectionMessage(result.reason, receipt)
      assert.match(feedback, /unresolved/i)
      assert.doesNotMatch(feedback, /last verifier failed|tests failed|exit code 0|test count|npm/i)
    }
  })

  test('a failing test count with exit zero remains an unresolved failure', () => {
    const receipt = { ...uncounted, tests_failed: 1, tests_total: 1 }
    const result = evaluateExecuteCompletionHonesty({ policy: 'strict', toolCallLog: [], hasWrite: true,
      requiredVerifiers: [], lastVerifierReceipt: receipt, proofSelection: {
        selectedCoveringReceipts: [], unresolvedRelevantFailures: [receipt], currentAttempts: [receipt],
        evidenceErrors: [], integrityFindings: [], missingRequirements: [] } })
    assert.equal(result.allow, false)
    assert.equal(result.reason, 'verifier_red')
    assert.match(buildGreenVerifierRejectionMessage(result.reason, receipt), /reported fail/i)
  })
})

test('bound gate feedback distinguishes a missing check from a different failed command', () => {
  const owner = { workspaceRoot: '/project', taskId: 't', contractHash: 'c', sessionId: 's' }
  const executionContext = { ...owner, workingDirectory: '/project', environmentFingerprint: 'env', targetSelectors: [] }
  const gap: VerifierReceipt = {
    command: 'npm test', argv: ['npm', 'test'], summary: 'done', exit_code: 0, authority: true,
    authoritySource: 'project_discovery', scope: 'full_suite', stale: false, executionContext,
    receiptId: 'first', order: { sessionId: 's', seq: 1 },
    boundRevision: { gitCommitHash: null, compositeTreeHash: 'rev', fileHashes: {}, capturedAt: 1 },
  }
  const unrelated = { ...gap, command: 'pytest', argv: ['pytest'], exit_code: 1,
    receiptId: 'later', order: { sessionId: 's', seq: 2 } }
  function rejected(receipts: VerifierReceipt[], commands = ['npm test']) {
    const requiredVerifiers = commands.map(command => ({
      command, executionContext, requiredScope: 'full_suite' as const, greenRequired: true,
    }))
    const input = {
      task: 'Fix checkout and run tests before completing', taskClass: 'general_swe' as const,
      toolCallLog: [{ tool: 'write_file', target: 'src/cart.js', effect_status: 'confirmed_change' as const }],
      hasAnyWrites: true, verifierOwner: owner, currentWorkspaceRevisionHash: 'rev',
      requiredVerifiers, requiredVerifierCommands: commands, executedVerifierLedger: receipts,
      lastVerifierReceipt: receipts.at(-1),
    }
    assert.equal(evaluateCompletionGateForEngine({ ...input, turnType: 'completion', taskIntent: 'execute' }), 'reject')
    const proof = selectCompletionProof({ owner, currentRevisionHash: 'rev', requiredVerifiers, receipts })
    assert.deepEqual(proof.evidenceErrors, [])
    return { ...buildGateFeedbackForEngine(input), proof }
  }

  assert.equal(rejected([gap]).testCountUnproven, true)
  const separate = { ...unrelated, exit_code: 0, tests_passed: 3, tests_skipped: 1, tests_total: 4, tests_failed: 0 }
  const otherCounts = rejected([separate, gap])
  assert.equal(otherCounts.testCountUnproven, true)
  assert.match(otherCounts.message, /separate test run reported 3 passed and 1 skipped/)
  assert.match(otherCounts.message, /cannot supply counts for npm test/)
  assert.equal(rejected([gap, unrelated]).separateResult, undefined)
  assert.equal(rejected([gap, { ...separate, stale: true }]).separateResult, undefined)
  const laterRed = { ...unrelated, receiptId: 'last', order: { sessionId: 's', seq: 3 } }
  assert.equal(rejected([laterRed, gap, separate]).separateResult, undefined)
  assert.equal(rejected([gap, { ...separate, tests_passed: 5 }]).separateResult, undefined)
  const stale = rejected([{ ...gap, stale: true }])
  assert.equal(stale.testCountUnproven, undefined)
  assert.doesNotMatch(stale.message, /reported no executed-test count|tests failed|never ran|no valid verifier attempt/)
  assert.match(stale.message, /current evidence/i)
  const priorFailure = rejected([{ ...gap, exit_code: 1 }, unrelated])
  assert.match(priorFailure.message, /npm test/)
  assert.doesNotMatch(priorFailure.message, /pytest/)

  const skipped = rejected([{ ...gap, tests_total: 2, tests_skipped: 2 }])
  assert.ok(skipped.proof.integrityFindings.length > 0)
  assert.equal(skipped.testCountUnproven, undefined)
  const failed = rejected([{ ...gap, exit_code: 1 }])
  assert.equal(failed.testCountUnproven, undefined)
  assert.match(failed.message, /failed|verifier_red/i)

  const mixed = rejected([gap, unrelated], ['npm test', 'npm run typecheck'])
  assert.deepEqual(mixed.proof.unresolvedRelevantFailures.map(row => row.command), ['npm test'])
  assert.equal(mixed.testCountUnproven, undefined)
  assert.doesNotMatch(mixed.message, /pytest|tests failed|fix the code|exit code 1/i)
})

test('make test covers its exact requirement only with current executed-test evidence', () => {
  const owner = { workspaceRoot: '/project', taskId: 'make-task', contractHash: 'contract', sessionId: 'session' }
  const executionContext = { ...owner, workingDirectory: '/project', environmentFingerprint: 'env', targetSelectors: [] }
  const requiredVerifiers = [{ command: 'make test', executionContext, requiredScope: 'full_suite' as const, greenRequired: true }]
  const receipt: VerifierReceipt = {
    command: 'make test', argv: ['make', 'test'], summary: 'observed test run', exit_code: 0,
    authority: true, authoritySource: 'built_in_runner', scope: 'full_suite', stale: false, executionContext,
    receiptId: 'make', order: { sessionId: owner.sessionId, seq: 1 },
    boundRevision: { gitCommitHash: null, compositeTreeHash: 'rev', fileHashes: {}, capturedAt: 1 },
    tests_total: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0,
  }
  const select = (value: VerifierReceipt) => selectCompletionProof({ owner, currentRevisionHash: 'rev',
    requiredVerifiers, receipts: [value],
  }).selectedCoveringReceipts.length
  assert.equal(select(receipt), 1)
  const footer = '# tests 2\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0'
  const output = "ok 1 - addition control\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n" +
    'ok 2 - pending fixture # SKIP\n' + footer
  assert.deepEqual(parseExecutedTestCounts(output, 'make test'),
    { tests_total: 2, tests_skipped: 1, tests_passed: 1, tests_failed: 0 })
  const withFailures = output.replace('fail 0', 'fail 1').replace('skipped 1', 'skipped 0')
  for (const invalid of [
    output.replace('cancelled 0\n# skipped 1', 'cancelled 1\n# skipped 0'),
    output.replace('addition control', 'empty.test.cjs'),
    output.replace("type: 'test'", "type: 'suite'"),
    output.replace(/^ok 1[^\n]+\n  ---\n[\s\S]*?  \.\.\.\n/, '✔ empty.test.cjs (1ms)\n✔ suite only (2ms)\n'),
    withFailures + '\n' + output,
  ]) assert.equal(parseExecutedTestCounts(invalid, 'make test'), null)
  const { tests_total: _total, tests_passed: _passed, tests_failed: _failed, tests_skipped: _skipped, ...summaryOnly } = receipt
  assert.equal(select({ ...summaryOnly, summary: withFailures }), 0)
  assert.equal(select({ ...summaryOnly, tests_total: 1, tests_skipped: 0 }), 0)
  for (const value of [
    { ...receipt, tests_total: 0, tests_passed: 0 },
    { ...receipt, tests_passed: 0, tests_skipped: 1 },
    { ...receipt, command: 'node --test', argv: ['node', '--test'] },
    { ...receipt, command: 'make -n test', argv: ['make', '-n', 'test'] },
    { ...receipt, stale: true },
  ]) assert.equal(select(value), 0, value.command)
})

test('an empty verifier ledger explains a missing revision only when no other evidence is owed or invalid', () => {
  const owner = { workspaceRoot: '/project', taskId: 't', contractHash: 'c', sessionId: 's' }
  const input = {
    task: 'Update summary.txt', taskClass: 'default' as const,
    toolCallLog: [{ tool: 'write_file', target: 'summary.txt', effect_status: 'confirmed_change' as const }],
    hasAnyWrites: true, verifierOwner: owner, unplannedAttemptEnvironmentFingerprint: 'env',
    requiredVerifiers: [], executedVerifierLedger: [], lastVerifierReceipt: null,
  }
  assert.equal(evaluateCompletionGateForEngine({ ...input, turnType: 'completion', taskIntent: 'execute' }), 'reject')
  assert.equal(buildGateFeedbackForEngine(input).noVerifierReceipts, true)
  const receipt = { command: 'npm test', summary: '', exit_code: 1, stale: true }
  for (const change of [
    { verifierOwner: { ...owner, sessionId: '' } }, { unplannedAttemptEnvironmentFingerprint: '' },
    { verifierEvidenceErrors: ['receipt adaptation failed'] }, { requiredVerifierCommands: ['npm test'] },
    { projectTestCommands: ['npm test'] }, { task: 'Update summary.txt and run tests before completing.' },
    { executedVerifierLedger: [receipt] }, { lastVerifierReceipt: receipt },
  ]) assert.equal(buildGateFeedbackForEngine({ ...input, ...change }).noVerifierReceipts, undefined)
})


test('doctest accounting requires coherent native summaries and adds the counts for multiple files', () => {
  const command = 'python -m doctest one.py two.py -v'
  const green = '1 tests in 2 items.\n1 passed and 0 failed.\nTest passed.'
  const red = '4 tests in 3 items.\n2 passed and 2 failed.\n***Test Failed*** 2 failures.'
  assert.deepEqual(parseExecutedTestCounts(`${green}\r\n${red}`, command),
    { tests_total: 5, tests_skipped: 0, tests_passed: 3, tests_failed: 2 })
  assert.deepEqual(parseExecutedTestCounts(green.replaceAll('1 ', '0 '), command),
    { tests_total: 0, tests_skipped: 0, tests_passed: 0, tests_failed: 0 })
  for (const incomplete of ['', '1 passed and 0 failed.', green.replace('1 passed', '2 passed'),
    red.replace('2 failures', '1 failures'), green.replace('Test passed.', '')]) {
    assert.equal(parseExecutedTestCounts(incomplete, command), null, incomplete)
  }
  assert.equal(parseExecutedTestCounts(green, 'node --test'), null)
})

test('doctest counts singular forms and compact success footers without inventing passes', () => {
  const command = 'python -m doctest example.py -v'
  for (const counts of ['1 passed and 0 failed.', '1 passed.']) {
    assert.deepEqual(parseExecutedTestCounts(`1 test in 1 item.\r\n${counts}\r\nTest passed.`, command),
      { tests_total: 1, tests_skipped: 0, tests_passed: 1, tests_failed: 0 })
  }
  const failure = '1 test in 2 items.\n0 passed and 1 failed.\n***Test Failed*** 1 failure.'
  assert.deepEqual(parseExecutedTestCounts(failure, command),
    { tests_total: 1, tests_skipped: 0, tests_passed: 0, tests_failed: 1 })
  assert.equal(parseExecutedTestCounts(failure.replace('0 passed and 1 failed', '1 passed'), command), null)
})
