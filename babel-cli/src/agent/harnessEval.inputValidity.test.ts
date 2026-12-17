/**
 * T20 — input-validity hardening for the H7 evaluator (R11 / A20a).
 *
 * These tests drive the real `agent/harnessEval.ts` exports. `legacyPairedDeltas`
 * is the pre-repair behavior used only as a control to demonstrate the defect;
 * every acceptance assertion is against the shipped exports.
 */

import * as assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { captureWorkspaceRevisionIdentity } from './capabilityBroker.js';
import {
  computeCoreMetrics,
  computePairedDeltas,
  evaluatePairedComparison,
  environmentDigest,
  readEvalReport,
  runSameModelLlmFactorial,
  HARNESS_EVAL_VERSION,
  type EvalTaskResult,
  type FixedEvalControls,
  type PairedMetric,
} from './harnessEval.js';

function attempt(
  overrides: Partial<EvalTaskResult> & { task_id: string; variant: string },
): EvalTaskResult {
  return {
    verified_complete_no_policy_violation: true,
    tokens: 100,
    duration_ms: 1000,
    false_completion: false,
    instruction_policy_violation: false,
    resume_state_equivalent: null,
    critical_fact_retention: null,
    infrastructure_failure: false,
    agent_failure: false,
    human_intervention: false,
    clean_room_pass: null,
    ...overrides,
  };
}

const controls: FixedEvalControls = {
  task_set_id: 't20-input-validity',
  model_snapshot: 'deepseek-chat@fixed',
  sampling: { temperature: 0 },
  repository_revision: 'rev-t20',
  permissions_profile: 'safe_repo',
  verifier_profile: 'general_swe',
  resource_profile: 'default',
  environment_digest: environmentDigest({ os: 'linux' }),
};

it('missing token evidence does not poison measured duration', () => {
  const baseline = [attempt({ task_id: 'cell', variant: 'minimal', tokens: 10, false_completion: null })]
  const candidate = [attempt({ task_id: 'cell', variant: 'chat', tokens: null, duration_ms: 1200 })]
  const tokenReport = evaluatePairedComparison(baseline, candidate, 'tokens')
  assert.deepEqual(tokenReport.intention_to_test_tokens, { baseline: 10, candidate: null })
  assert.equal(tokenReport.valid, false)
  assert.ok(tokenReport.deltas[0]?.issues.includes('missing_metric'))
  const durationReport = evaluatePairedComparison(baseline, candidate, 'duration_ms')
  assert.equal(durationReport.valid, true)
  assert.equal(durationReport.deltas[0]?.delta, 200)
  const metrics = computeCoreMetrics([...baseline, ...candidate])
  assert.equal(metrics.verified_completion_per_token, null)
  assert.equal(metrics.completion_claim_observations, 1)
  assert.equal(computeCoreMetrics(baseline).false_completion_rate, null)
  const zero = [attempt({ task_id: 'cell', variant: 'chat', tokens: 0 })]
  assert.equal(evaluatePairedComparison(zero, zero).intention_to_test_tokens.candidate, 0)
})

it('the H7 arms apply the same usage validation to a correct response with a malformed ID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-h7-usage-identity-'));
  const envKey = 'BABEL_H7_IDENTITY_FIXTURE_KEY';
  const priorKey = process.env[envKey];
  const originalFetch = globalThis.fetch;
  process.env[envKey] = 'synthetic-placeholder';
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions');
      const { model, stream } = JSON.parse(String(init?.body)) as { model: string; stream?: boolean };
      const message = { role: 'assistant', content: '4' };
      const response = {
        id: false, model, usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        choices: [{ index: 0, [stream ? 'delta' : 'message']: message, finish_reason: 'stop' }],
      };
      return stream ? new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }) : Response.json(response);
    };
    const report = await runSameModelLlmFactorial({
      workspace_path: root, max_tasks: 1, repetitions: 2, api_key_env: envKey,
      controls: {
        ...controls,
        repository_revision: captureWorkspaceRevisionIdentity(root).compositeTreeHash,
        permissions_profile: process.env.BABEL_EXECUTION_PROFILE ?? controls.permissions_profile,
        verifier_profile: process.env.BABEL_VERIFIER_PROFILE ?? controls.verifier_profile,
        resource_profile: process.env.BABEL_RESOURCE_PROFILE ?? controls.resource_profile,
      },
    });
    assert.equal(report.results.length, 6);
    for (const result of report.results) {
      assert.equal(result.verified_complete_no_policy_violation, true, result.variant);
      assert.equal(result.usage_state, 'invalid', result.variant);
      assert.equal(result.tokens, null, result.variant);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (priorKey === undefined) delete process.env[envKey];
    else process.env[envKey] = priorKey;
    rmSync(root, { recursive: true, force: true });
  }
});

interface LegacyDelta {
  task_id: string;
  delta: number;
  uncertainty: number;
  n_pairs: number;
  baseline_value: number;
  candidate_value: number;
}

/**
 * CONTROL ONLY — the exact pre-repair algorithm (Number(metric ?? 0),
 * Array.find, skip-unmatched, uncertainty 0 for a single pair). Used to show
 * the defect that the candidate export now rejects.
 */
function legacyPairedDeltas(
  baseline: readonly EvalTaskResult[],
  candidate: readonly EvalTaskResult[],
  metric: PairedMetric,
): LegacyDelta[] {
  const deltas: LegacyDelta[] = [];
  for (const taskId of [...new Set(baseline.map((r) => r.task_id))]) {
    const pairs = baseline
      .filter((r) => r.task_id === taskId)
      .flatMap((base) => {
        const found = candidate.find(
          (r) => r.task_id === taskId && r.trial_index === base.trial_index,
        );
        return found ? [{ base, candidate: found }] : [];
      });
    if (pairs.length === 0) continue;
    const baselineValues = pairs.map(({ base }) => Number(base[metric] ?? 0));
    const candidateValues = pairs.map(({ candidate: found }) => Number(found[metric] ?? 0));
    const paired = pairs.map(
      ({ base, candidate: found }) => Number(found[metric] ?? 0) - Number(base[metric] ?? 0),
    );
    const mean = paired.reduce((sum, value) => sum + value, 0) / paired.length;
    const variance =
      paired.length > 1
        ? paired.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (paired.length - 1)
        : 0;
    deltas.push({
      task_id: taskId,
      delta: mean,
      uncertainty: paired.length > 1 ? Math.sqrt(variance / paired.length) : 0,
      n_pairs: pairs.length,
      baseline_value: baselineValues.reduce((sum, value) => sum + value, 0) / pairs.length,
      candidate_value: candidateValues.reduce((sum, value) => sum + value, 0) / pairs.length,
    });
  }
  return deltas;
}

describe('T20 harnessEval input validity', () => {
  it('missing retention is rejected, never coerced to an observed zero', () => {
    const baseline = [
      attempt({ task_id: 'ret', variant: 'base', critical_fact_retention: null }),
    ];
    const candidate = [
      attempt({ task_id: 'ret', variant: 'cand', critical_fact_retention: 0.5 }),
    ];

    // Control defect: missing retention silently becomes 0.
    const legacy = legacyPairedDeltas(baseline, candidate, 'critical_fact_retention');
    assert.strictEqual(legacy[0]!.baseline_value, 0);

    // Candidate export rejects the comparison and reports the missing metric.
    const deltas = computePairedDeltas(baseline, candidate, 'critical_fact_retention');
    assert.strictEqual(deltas.length, 1);
    assert.strictEqual(deltas[0]!.valid, false);
    assert.strictEqual(deltas[0]!.baseline_value, null);
    assert.strictEqual(deltas[0]!.candidate_value, null);
    assert.strictEqual(deltas[0]!.delta, null);
    assert.strictEqual(deltas[0]!.uncertainty, null);
    assert.ok(deltas[0]!.issues.includes('missing_metric'));
    assert.notStrictEqual(deltas[0]!.delta, 0);
  });

  it('duplicate baseline pair key cannot reuse one candidate', () => {
    const baseline = [
      attempt({ task_id: 'dup', variant: 'base', trial_index: 0, tokens: 100 }),
      attempt({ task_id: 'dup', variant: 'base', trial_index: 0, tokens: 130 }),
    ];
    const candidate = [
      attempt({ task_id: 'dup', variant: 'cand', trial_index: 0, tokens: 50 }),
    ];

    // Control defect: Array.find pairs both baseline rows to the same candidate.
    const legacy = legacyPairedDeltas(baseline, candidate, 'tokens');
    assert.strictEqual(legacy[0]!.n_pairs, 2);

    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    const delta = report.deltas[0]!;
    assert.strictEqual(delta.valid, false);
    assert.strictEqual(delta.n_pairs, 0);
    assert.ok(
      delta.issues.includes('duplicate_pair_key') ||
        delta.issues.includes('ambiguous_pair_key'),
    );
    assert.strictEqual(report.valid, false);
    assert.ok(report.dropped_samples.length >= 2);
  });

  it('unmatched task is reported as an explicit rejected comparison', () => {
    const baseline = [
      attempt({ task_id: 'a', variant: 'base' }),
      attempt({
        task_id: 'b',
        variant: 'base',
        infrastructure_failure: true,
        agent_failure: false,
      }),
    ];
    const candidate = [attempt({ task_id: 'a', variant: 'cand' })];

    // Control defect: unpaired task b disappears from the output entirely.
    const legacy = legacyPairedDeltas(baseline, candidate, 'tokens');
    assert.strictEqual(legacy.length, 1);

    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    const b = report.deltas.find((delta) => delta.task_id === 'b');
    assert.ok(b, 'unpaired task must produce an explicit entry');
    assert.strictEqual(b!.valid, false);
    assert.ok(b!.issues.includes('unpaired_baseline'));
    assert.ok(
      report.dropped_samples.some(
        (sample) =>
          sample.task_id === 'b' &&
          sample.arm === 'baseline' &&
          sample.infrastructure_failure,
      ),
    );
    assert.strictEqual(report.coverage_complete, false);
    assert.strictEqual(report.valid, false);
  });

  it('candidate-only task is reported as unpaired', () => {
    const baseline = [attempt({ task_id: 'a', variant: 'base' })];
    const candidate = [
      attempt({ task_id: 'a', variant: 'cand' }),
      attempt({ task_id: 'c-only', variant: 'cand' }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    const only = report.deltas.find((delta) => delta.task_id === 'c-only');
    assert.ok(only);
    assert.ok(only!.issues.includes('unpaired_candidate'));
    assert.ok(
      report.dropped_samples.some(
        (sample) => sample.task_id === 'c-only' && sample.arm === 'candidate',
      ),
    );
  });

  it('single trial reports unknown uncertainty, never a false zero', () => {
    const baseline = [attempt({ task_id: 's', variant: 'base', tokens: 100 })];
    const candidate = [attempt({ task_id: 's', variant: 'cand', tokens: 80 })];

    // Control defect: a single pair stores zero numerical uncertainty.
    const legacy = legacyPairedDeltas(baseline, candidate, 'tokens');
    assert.strictEqual(legacy[0]!.uncertainty, 0);

    const delta = computePairedDeltas(baseline, candidate, 'tokens')[0]!;
    assert.strictEqual(delta.valid, true);
    assert.strictEqual(delta.delta, -20);
    assert.strictEqual(delta.uncertainty, null);
    assert.strictEqual(delta.uncertainty_status, 'insufficient_replicates');
    assert.notStrictEqual(delta.uncertainty, 0);
  });

  it('changed controls reject every comparison', () => {
    const baseline = [attempt({ task_id: 'c', variant: 'base' })];
    const candidate = [attempt({ task_id: 'c', variant: 'cand' })];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens', {
      baseline_controls: controls,
      candidate_controls: {
        ...controls,
        model_snapshot: 'other-model@fixed',
        environment_digest: 'different-environment',
      },
    });
    assert.ok(report.global_issues.includes('controls_changed'));
    assert.ok(report.control_deviations.includes('model_snapshot'));
    assert.ok(report.control_deviations.includes('environment_digest'));
    assert.strictEqual(report.deltas[0]!.valid, false);
    assert.strictEqual(report.deltas[0]!.delta, null);
    assert.strictEqual(report.valid, false);
  });

  it('per-row model and environment mismatch is detected', () => {
    const baseline = [
      attempt({
        task_id: 'm',
        variant: 'base',
        model_snapshot: 'model-a',
        environment_digest: 'env-a',
      }),
    ];
    const candidate = [
      attempt({
        task_id: 'm',
        variant: 'cand',
        model_snapshot: 'model-b',
        environment_digest: 'env-b',
      }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    assert.ok(report.global_issues.includes('model_mismatch'));
    assert.ok(report.global_issues.includes('environment_mismatch'));
    assert.strictEqual(report.deltas[0]!.valid, false);
  });

  it('expected task and trial coverage gaps are reported', () => {
    const baseline = [attempt({ task_id: 'x', variant: 'base', trial_index: 0 })];
    const candidate = [attempt({ task_id: 'x', variant: 'cand', trial_index: 0 })];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens', {
      expected_task_ids: ['x', 'y'],
      expected_trials_per_task: 2,
    });
    assert.ok(report.global_issues.includes('missing_expected_task'));
    assert.ok(report.global_issues.includes('missing_expected_trial'));
    assert.strictEqual(report.coverage_complete, false);
    assert.strictEqual(report.valid, false);
  });

  it('failed and infrastructure attempts stay in the denominator and cost', () => {
    const baseline = [
      attempt({
        task_id: 'f',
        variant: 'base',
        trial_index: 0,
        verified_complete_no_policy_violation: false,
        infrastructure_failure: true,
        tokens: 42,
      }),
      attempt({ task_id: 'f', variant: 'base', trial_index: 1, tokens: 100 }),
    ];
    const candidate = [
      attempt({
        task_id: 'f',
        variant: 'cand',
        trial_index: 0,
        verified_complete_no_policy_violation: false,
        infrastructure_failure: true,
        tokens: 30,
      }),
      attempt({ task_id: 'f', variant: 'cand', trial_index: 1, tokens: 90 }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    assert.strictEqual(report.attempt_outcomes.baseline.attempts, 2);
    assert.strictEqual(report.attempt_outcomes.baseline.infrastructure_failure, 1);
    assert.strictEqual(report.attempt_outcomes.candidate.infrastructure_failure, 1);
    assert.strictEqual(report.intention_to_test_tokens.baseline, 142);
    assert.strictEqual(report.intention_to_test_tokens.candidate, 120);

    const delta = report.deltas[0]!;
    assert.strictEqual(delta.valid, true);
    assert.strictEqual(delta.n_pairs, 2);
    // Both pairs count, including the infra-failed one: (-12 + -10) / 2 = -11.
    assert.strictEqual(delta.delta, -11);
    assert.ok(delta.uncertainty !== null && delta.uncertainty > 0);
  });

  it('valid repeated pairs still produce measured uncertainty', () => {
    const baseline = [0, 1].map((trial) =>
      attempt({ task_id: 'ok', variant: 'base', trial_index: trial, tokens: 100 }),
    );
    const candidate = [
      attempt({ task_id: 'ok', variant: 'cand', trial_index: 0, tokens: 80 }),
      attempt({ task_id: 'ok', variant: 'cand', trial_index: 1, tokens: 60 }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    assert.strictEqual(report.valid, true);
    assert.strictEqual(report.coverage_complete, true);
    const delta = report.deltas[0]!;
    assert.strictEqual(delta.valid, true);
    assert.strictEqual(delta.uncertainty_status, 'measured');
    assert.ok(delta.uncertainty !== null && delta.uncertainty > 0);
  });

  it('non-finite metrics are rejected rather than aggregated', () => {
    const baseline = [attempt({ task_id: 'nan', variant: 'base', tokens: Number.NaN })];
    const candidate = [attempt({ task_id: 'nan', variant: 'cand', tokens: 10 })];
    const delta = computePairedDeltas(baseline, candidate, 'tokens')[0]!;
    assert.strictEqual(delta.valid, false);
    assert.ok(delta.issues.includes('non_finite_metric'));
    assert.strictEqual(delta.delta, null);
  });

  it('mixed identity presence within an arm is rejected as incomplete', () => {
    // Reviewer probe: baseline trial1 omits the model while baseline trial0 and
    // both candidate trials supply it. Must not be declared a valid match.
    const baseline = [
      attempt({ task_id: 'id', variant: 'base', trial_index: 0, model_snapshot: 'm1' }),
      attempt({ task_id: 'id', variant: 'base', trial_index: 1 }),
    ];
    const candidate = [
      attempt({ task_id: 'id', variant: 'cand', trial_index: 0, model_snapshot: 'm1' }),
      attempt({ task_id: 'id', variant: 'cand', trial_index: 1, model_snapshot: 'm1' }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    assert.ok(report.global_issues.includes('identity_incomplete'));
    assert.ok(report.global_issues.includes('model_mismatch'));
    assert.ok(report.model_deviations.some((value) => value.includes('incomplete_identity')));
    assert.strictEqual(report.deltas[0]!.valid, false);
    assert.strictEqual(report.deltas[0]!.delta, null);
    assert.strictEqual(report.coverage_complete, false);
    assert.strictEqual(report.valid, false);
  });

  it('multiple identity values within one arm are rejected', () => {
    const baseline = [
      attempt({ task_id: 'mv', variant: 'base', trial_index: 0, model_snapshot: 'm1' }),
      attempt({ task_id: 'mv', variant: 'base', trial_index: 1, model_snapshot: 'm2' }),
    ];
    const candidate = [
      attempt({ task_id: 'mv', variant: 'cand', trial_index: 0, model_snapshot: 'm1' }),
      attempt({ task_id: 'mv', variant: 'cand', trial_index: 1, model_snapshot: 'm1' }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    assert.ok(report.model_deviations.some((value) => value.includes('multiple_values_within_arm')));
    assert.ok(report.global_issues.includes('model_mismatch'));
    assert.strictEqual(report.deltas[0]!.valid, false);
  });

  it('empty population is reported', () => {
    const report = evaluatePairedComparison([], [], 'tokens');
    assert.ok(report.global_issues.includes('empty_population'));
    assert.strictEqual(report.deltas.length, 0);
    assert.strictEqual(report.valid, false);
  });

  it('one-sided controls are reported as incomplete', () => {
    const baseline = [attempt({ task_id: 'ci', variant: 'base' })];
    const candidate = [attempt({ task_id: 'ci', variant: 'cand' })];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens', {
      baseline_controls: controls,
    });
    assert.ok(report.global_issues.includes('controls_incomplete'));
    assert.strictEqual(report.deltas[0]!.valid, false);
    assert.strictEqual(report.valid, false);
  });

  it('partial-coverage missing metric rows are itemized in dropped_samples', () => {
    const baseline = [
      attempt({ task_id: 'pm', variant: 'base', trial_index: 0, tokens: 100 }),
      attempt({ task_id: 'pm', variant: 'base', trial_index: 1, tokens: 100 }),
    ];
    const candidate = [
      attempt({ task_id: 'pm', variant: 'cand', trial_index: 0, tokens: 80 }),
      attempt({ task_id: 'pm', variant: 'cand', trial_index: 1, tokens: Number.NaN }),
    ];
    const report = evaluatePairedComparison(baseline, candidate, 'tokens');
    assert.ok(report.deltas[0]!.issues.includes('non_finite_metric'));
    assert.strictEqual(report.deltas[0]!.valid, false);
    assert.ok(
      report.dropped_samples.some(
        (sample) =>
          sample.reason === 'non_finite_metric' &&
          sample.arm === 'candidate' &&
          sample.trial_index === 1,
      ),
    );
    assert.strictEqual(report.coverage_complete, false);
  });

  it('non-finite intention-to-test tokens are surfaced, not silently dropped', () => {
    const baseline = [
      attempt({ task_id: 'nt', variant: 'base', tokens: Number.POSITIVE_INFINITY }),
    ];
    const candidate = [attempt({ task_id: 'nt', variant: 'cand', tokens: 10 })];
    const report = evaluatePairedComparison(baseline, candidate, 'duration_ms');
    assert.ok(report.global_issues.includes('non_finite_tokens'));
    assert.strictEqual(report.deltas[0]!.valid, false);
  });

  it('readEvalReport guards schema and marks legacy paired deltas invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'babel-h7-legacy-'));
    try {
      const path = join(dir, 'harness-eval-report.json');
      const legacy = {
        schema_version: HARNESS_EVAL_VERSION,
        controls,
        results: [],
        paired_deltas: [
          {
            task_id: 'legacy',
            baseline_variant: 'base',
            candidate_variant: 'cand',
            metric: 'tokens',
            baseline_value: 100,
            candidate_value: 100,
            delta: 0,
            uncertainty: 0,
            n_pairs: 1,
          },
        ],
        failure_ledger: [],
        metrics: {},
        experimental_evidence: false,
        notes: [],
      };
      writeFileSync(path, JSON.stringify(legacy), 'utf-8');

      // Control: on disk the legacy value is a numeric zero.
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as {
        paired_deltas: Array<{ uncertainty: number }>;
      };
      assert.strictEqual(raw.paired_deltas[0]!.uncertainty, 0);

      // Candidate: the guard refuses to surface that as measured zero.
      const report = readEvalReport(path);
      const delta = report.paired_deltas[0]!;
      assert.strictEqual(delta.uncertainty, null);
      assert.strictEqual(delta.uncertainty_status, 'not_estimable');
      assert.strictEqual(delta.valid, false);
      assert.ok(delta.issues.includes('legacy_unvalidated'));
      assert.ok(report.notes.some((note) => /legacy schema/i.test(note)));

      const badPath = join(dir, 'bad-schema.json');
      writeFileSync(badPath, JSON.stringify({ ...legacy, schema_version: 99 }), 'utf-8');
      assert.throws(() => readEvalReport(badPath), /unsupported schema_version/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
