import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  buildEvidencePrBody,
  loadImplementorShipEvidenceFromArtifacts,
  loadImplementorShipEvidenceFromRunDir,
  mergeShipEvidenceSources,
} from './shipEvidencePrBody.js';

describe('shipEvidencePrBody (W3.1)', () => {
  test('buildEvidencePrBody includes task, writes, verification, test plan', () => {
    const body = buildEvidencePrBody({
      task: 'Fix parser off-by-one',
      write_count: 2,
      tools_before_first_write: 3,
      changed_files: ['src/parser.ts'],
      verification: [{ command: 'npm test', status: 'passed', exit_code: 0 }],
      phase_gate_write_block_count: 0,
      status: 'ANSWER_READY',
    });
    assert.ok(body.includes('Fix parser off-by-one'));
    assert.ok(body.includes('src/parser.ts'));
    assert.ok(body.includes('npm test'));
    assert.ok(body.includes('Test plan'));
    assert.ok(body.includes('Babel implementor'));
  });

  test('loadImplementorShipEvidenceFromRunDir reads harness fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-ev-pr-'));
    writeFileSync(
      join(dir, 'harness.json'),
      JSON.stringify({
        status: 'ANSWER_READY',
        write_count: 1,
        env_blocked: false,
        phase_gate_write_block_count: 2,
        changed_files: ['src/a.ts'],
        task: 'edit a',
      }),
      'utf8',
    );
    const ev = loadImplementorShipEvidenceFromRunDir(dir);
    assert.equal(ev.write_count, 1);
    assert.equal(ev.phase_gate_write_block_count, 2);
    assert.deepEqual(ev.changed_files, ['src/a.ts']);
    assert.equal(ev.task, 'edit a');
  });

  test('mergeShipEvidenceSources unions files and notes', () => {
    const merged = mergeShipEvidenceSources({
      runEvidence: { write_count: 1, changed_files: ['a.ts'] },
      changedFiles: ['b.ts'],
      prSummary: ['summary line'],
      verification: [{ command: 't', status: 'passed' }],
    });
    assert.ok(merged.changed_files?.includes('a.ts'));
    assert.ok(merged.changed_files?.includes('b.ts'));
    assert.equal(merged.verification?.length, 1);
    assert.ok(merged.notes?.some((n) => n.includes('summary line')));
  });

  test('ship evidence requires a current completion verdict, not an observed exit code', () => {
    for (const { status, exit_code, stale, authority, expected } of [
      { status: 'pass', exit_code: 0, expected: 'passed' },
      { status: 'fail', exit_code: 1, expected: 'failed' },
      { status: 'incomplete', exit_code: 0 },
      { status: 'stale', exit_code: 0 },
      { status: 'not_run', exit_code: 0 },
      { status: 'pass', exit_code: 0, stale: true },
      { status: 'pass', exit_code: 0, authority: false },
      { status: 'pass', exit_code: 1 },
    ]) {
      const artifact = JSON.stringify({
        completion_verification: { status, authority, verification: { command: 'npm test', exit_code, stale } },
      });
      const evidence = loadImplementorShipEvidenceFromArtifacts(new Map([['cli_payload.json', artifact]]));
      assert.deepEqual(evidence.verification, expected ? [{ command: 'npm test', status: expected, exit_code }] : undefined);
    }
  });

  test('ship completion pass rejects explicit contradictions and malformed evidence', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-ev-verdict-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const { label, payload, gate, receipt, expected } of [
      { label: 'legacy pass', expected: 'passed' },
      { label: 'current pass', payload: { terminal_outcome: 'VERIFIED_COMPLETE' }, expected: 'passed' },
      { label: 'current no change', payload: { cli_payload: { terminal_outcome: 'NO_CHANGE_REQUIRED' } }, expected: 'passed' },
      { label: 'current failure', payload: { terminal_outcome: 'UNVERIFIED_PATCH' }, gate: { status: 'fail' }, receipt: { exit_code: 1 }, expected: 'failed' },
      { label: 'non-boolean freshness', receipt: { stale: 'false' } },
      { label: 'denied receipt', receipt: { authority: false } },
      { label: 'explicitly optional', gate: { required: false } },
      { label: 'non-boolean requirement', gate: { required: 'false' } },
      { label: 'explicitly optional failed observation', gate: { status: 'fail', required: false }, receipt: { exit_code: 1 } },
      { label: 'malformed receipt authority', receipt: { authority: null } },
      { label: 'non-boolean gate authority', gate: { authority: 'true' } },
      { label: 'length stop', payload: { terminal_outcome: 'INFRA_FAILURE', reason_detail: 'output_truncated' } },
      { label: 'malformed outcome', payload: { terminal_outcome: false } },
      { label: 'length without outcome', payload: { reason_detail: 'output_truncated' } },
      { label: 'malformed reason', payload: { reason_detail: false } },
      { label: 'nested failure', payload: { terminal_outcome: 'VERIFIED_COMPLETE', cli_payload: { terminal_outcome: 'INFRA_FAILURE' } } },
      { label: 'outer failure', payload: { terminal_outcome: 'INFRA_FAILURE', cli_payload: { terminal_outcome: 'VERIFIED_COMPLETE' } } },
    ]) {
      const current = label !== 'legacy pass';
      const verification = { command: 'npm test', exit_code: 0, ...(current ? { stale: false, authority: true } : {}), ...receipt };
      const artifact = JSON.stringify({
        ...payload,
        completion_verification: { status: 'pass', ...(current ? { required: true, authority: true } : {}), ...gate, verification },
      });
      writeFileSync(join(dir, 'cli_payload.json'), artifact);
      const verdict = expected ? [{ command: 'npm test', status: expected, exit_code: verification.exit_code }] : undefined;
      assert.deepEqual(loadImplementorShipEvidenceFromRunDir(dir).verification, verdict, `${label} from run directory`);
      assert.deepEqual(loadImplementorShipEvidenceFromArtifacts(new Map([['cli_payload.json', artifact]])).verification,
        verdict, `${label} from exported artifacts`);
    }
  });
});
