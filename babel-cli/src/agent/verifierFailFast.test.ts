import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  formatPlatformVerifierUnusableObservation,
  isFatalWindowsProcessExit,
  logPlatformUnusableResult,
  toUnsignedExitCode,
} from './verifierFailFast.js';
import { createSessionEventLog, markInterruptedToolsOnResume, recordToolProposed, recordToolStarted,
  recordToolTerminal, resumedToolRecoveryGuidance, shouldSkipToolReExec } from './sessionEvents.js';

describe('verifierFailFast', () => {
  test('recognizes A06 DLL_INIT_FAILED exit', () => {
    assert.equal(isFatalWindowsProcessExit(3221225794), true);
  });

  test('recognizes signed NTSTATUS form', () => {
    // 0xC0000142 as signed int32
    const signed = 0xc0000142 | 0;
    assert.equal(isFatalWindowsProcessExit(signed), true);
    assert.equal(toUnsignedExitCode(signed), 3221225794);
  });

  test('does not treat normal test failures as fatal', () => {
    assert.equal(isFatalWindowsProcessExit(0), false);
    assert.equal(isFatalWindowsProcessExit(1), false);
    assert.equal(isFatalWindowsProcessExit(2), false);
    assert.equal(isFatalWindowsProcessExit(4), false);
    assert.equal(isFatalWindowsProcessExit(null), false);
  });

  test('observation tells model not to re-run', () => {
    const obs = formatPlatformVerifierUnusableObservation(
      'test_run',
      'python tests/runtests.py ...',
      3221225794,
    );
    assert.match(obs, /PLATFORM_VERIFIER_UNUSABLE/);
    assert.match(obs, /Do NOT re-run/);
    assert.match(obs, /0xC0000142/i);
  });
  test('a suppressed repeat is nonstarted while the original unresolved process stays blocked', () => {
    const log = createSessionEventLog('suppressed-verifier');
    const original = { turn_id: 'turn', tool_call_id: 'original', tool_name: 'test_run',
      idempotency_key: 'original', effect_class: 'idempotent' as const };
    recordToolProposed(log, original);
    recordToolStarted(log, original);
    markInterruptedToolsOnResume(log);
    const prior = JSON.stringify(log.events);
    const rows: Parameters<typeof logPlatformUnusableResult>[0]['toolCallLog'] = [];
    logPlatformUnusableResult({ toolCallLog: rows, tool: 'test_run', target: 'python tests/runtests.py',
      exitCode: 3221225794, meta: { index: 0 }, toolId: 0, callbacks: {} });
    assert.equal(rows[0]?.preDispatchNoEffect, true);
    assert.equal(rows[0]?.exit_code, 3221225794);
    const suppressed = { ...original, tool_call_id: 'suppressed', idempotency_key: 'suppressed' };
    recordToolProposed(log, suppressed);
    recordToolTerminal(log, { ...suppressed, cancelled: true, reason: 'pre_dispatch_denied_or_invalid',
      recovery_state: 'TOOL_NOT_STARTED', preDispatchNoEffect: rows[0]!.preDispatchNoEffect });
    assert.equal(JSON.stringify(log.events.slice(0, 3)), prior);
    assert.equal(shouldSkipToolReExec(log, 'original'), true);
    const guidance = resumedToolRecoveryGuidance(log)!;
    assert.match(guidance, /TOOL_OUTCOME_UNKNOWN/);
    assert.doesNotMatch(guidance, /TOOL_NOT_STARTED/);
  });
});
