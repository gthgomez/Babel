import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stripAnsi } from './theme.js';
import {
  ALL_REVIEW_KINDS,
  buildReviewCard,
  classifyReviewCard,
  looksLikeVerifiedSuccess,
  presentChatReview,
  reviewCardKindToken,
  reviewTitleTone,
} from './reviewCard.js';

describe('review card — truthful terminal states', () => {
  it('treats verifier-passed complete as VERIFIED_COMPLETE', () => {
    const card = presentChatReview({
      outcome: 'VERIFIED_COMPLETE',
      changedFiles: ['src/foo.ts'],
      verification: { ran: true, passed: true, command: 'npm test', exitCode: 0 },
      summary: 'Fixed retry leak',
      costUsd: 0.0123,
    });
    assert.equal(card.kind, 'VERIFIED_COMPLETE');
    assert.equal(card.looksLikeVerifiedSuccess, true);
    assert.equal(reviewCardKindToken(card.kind), 'REVIEW_KIND:VERIFIED_COMPLETE');
    const text = stripAnsi(card.body);
    assert.match(text, /Verified complete/);
    assert.match(text, /src\/foo\.ts/);
    assert.match(text, /npm test/);
    assert.doesNotMatch(text, /REVIEW_KIND:/);
  });

  it('does not treat mutation with no verifier as verified success', () => {
    const card = presentChatReview({
      outcome: 'UNVERIFIED_PATCH',
      changedFiles: ['src/foo.ts'],
      verification: { ran: false },
      summary: 'Edited foo',
    });
    assert.equal(card.kind, 'COMPLETE_UNVERIFIED');
    assert.equal(card.looksLikeVerifiedSuccess, false);
    assert.equal(reviewCardKindToken(card.kind), 'REVIEW_KIND:COMPLETE_UNVERIFIED');
    const text = stripAnsi(card.body);
    assert.match(text, /unverified|Not run/i);
    assert.doesNotMatch(text, /Verified complete/);
    assert.doesNotMatch(text, /REVIEW_KIND:/);
  });

  it('reports a settled check without a verifier receipt as unverified', () => {
    const card = presentChatReview({
      outcome: 'UNVERIFIED_PATCH',
      changedFiles: ['src/foo.ts'],
      verificationReason: 'Check "npm test" exited with code 0. No completion verifier receipt was recorded.',
    });
    assert.equal(card.looksLikeVerifiedSuccess, false);
    assert.match(stripAnsi(card.body), /exited with code 0.*No completion verifier receipt/);
  });

  it('does not treat verification nonzero as verified success', () => {
    const card = presentChatReview({
      outcome: 'UNVERIFIED_PATCH',
      changedFiles: ['src/foo.ts'],
      verification: { ran: true, passed: false, command: 'npm test', exitCode: 1 },
    });
    assert.equal(card.kind, 'VERIFICATION_FAILED');
    assert.equal(looksLikeVerifiedSuccess(card.kind), false);
    const text = stripAnsi(card.body);
    assert.match(text, /Verification failed/);
    assert.match(text, /^Checks$/m);
    assert.doesNotMatch(text, /^Verified$/m);
    assert.match(text, /exit 1/);
    assert.doesNotMatch(text, /REVIEW_KIND:/);
  });

  it('classifies blocked, cancelled, budget, infra, and agent failure distinctly', () => {
    const cases = [
      { outcome: 'BLOCKED_POLICY', kind: 'BLOCKED' },
      { outcome: 'CANCELLED', kind: 'CANCELLED' },
      { outcome: 'BUDGET_EXHAUSTED', kind: 'BUDGET_EXHAUSTED' },
      { outcome: 'INFRA_FAILURE', kind: 'INFRA_FAILURE' },
      { outcome: 'AGENT_FAILURE', kind: 'AGENT_FAILURE' },
      { outcome: 'UNKNOWN', kind: 'UNKNOWN' },
    ] as const;
    const titles = new Set<string>();
    for (const c of cases) {
      const card = presentChatReview({ outcome: c.outcome, summary: 'details' });
      assert.equal(card.kind, c.kind);
      assert.equal(card.looksLikeVerifiedSuccess, false);
      titles.add(card.title);
      assert.equal(reviewCardKindToken(card.kind), `REVIEW_KIND:${c.kind}`);
      assert.doesNotMatch(card.body, /REVIEW_KIND:/);
    }
    assert.equal(titles.size, cases.length);
  });

  it('exposes every required kind as visually distinct', () => {
    const rendered = ALL_REVIEW_KINDS.map((kind) => {
      const card = presentChatReview({
        outcome:
          kind === 'COMPLETE_UNVERIFIED'
            ? 'UNVERIFIED_PATCH'
            : kind === 'VERIFICATION_FAILED'
              ? 'UNVERIFIED_PATCH'
              : kind,
        verification:
          kind === 'VERIFIED_COMPLETE'
            ? { ran: true, passed: true, command: 't', exitCode: 0 }
            : kind === 'VERIFICATION_FAILED'
              ? { ran: true, passed: false, command: 't', exitCode: 2 }
              : { ran: false },
        changedFiles: ['a.ts'],
      });
      return stripAnsi(card.body);
    });
    assert.equal(new Set(rendered).size, ALL_REVIEW_KINDS.length);
  });

  it('maps VERIFIED_COMPLETE without a verifier to unverified', () => {
    assert.equal(
      classifyReviewCard({ outcome: 'VERIFIED_COMPLETE', verification: { ran: false } }),
      'COMPLETE_UNVERIFIED',
    );
  });

  // ── Acceptance Tests T13–T16: Mode-Aware Completion Cards ────────────────

  it('T13: Read-only query with 0 changed files omits Diff and Run verification actions', () => {
    const card = buildReviewCard({
      outcome: 'NO_CHANGE_REQUIRED',
      changedFiles: [],
      verificationPolicy: 'none',
    });
    const text = stripAnsi(card.body);
    assert.doesNotMatch(text, /\[Enter\] Continue/);
    assert.doesNotMatch(text, /\[D\] Diff/);
    assert.doesNotMatch(text, /\[R\] Run verification/);
    assert.doesNotMatch(text, /\nNext\n/);
  });

  it('suggests reviewing the executed cases when the required binding is missing', () => {
    const result = buildReviewCard({
      outcome: 'UNVERIFIED_PATCH',
      status: 'completed',
      changedFiles: ['math.js'],
      verification: { ran: true, passed: true, command: 'npm test', exitCode: 0 },
      focusedVerificationNeeded: true,
    });
    assert.equal(result.kind, 'COMPLETE_UNVERIFIED');
    assert.match(result.body, /Review the executed cases against the missing requirement/);
    assert.doesNotMatch(result.body, /Add a focused check|Run verification/);
  });

  it('reports a zero-exit check with no passing tests without a green mark', () => {
    const result = buildReviewCard({
      outcome: 'UNVERIFIED_PATCH',
      status: 'completed',
      changedFiles: ['math.js'],
      verification: { ran: true, passed: true, command: 'node --test', exitCode: 0 },
      verifierReportedNoPasses: true,
    });
    assert.equal(result.kind, 'COMPLETE_UNVERIFIED');
    assert.match(result.body, /node --test \(exit 0; no passing tests recorded\)/);
    assert.doesNotMatch(result.body, /✓/);
    assert.match(result.body, /Run verification/);
  });

  it('T14: Mutating run with changed files provides Diff and Run verification actions', () => {
    const card = buildReviewCard({
      outcome: 'UNVERIFIED_PATCH',
      changedFiles: ['src/app.ts'],
      verification: { ran: false },
    });
    const text = stripAnsi(card.body);
    assert.match(text, /\[D\] Diff/);
    assert.match(text, /\[R\] Run verification/);
    assert.doesNotMatch(text, /\[Enter\] Continue/);
  });

  it('T15: Read-only query with verificationPolicy: none omits Not run — not verified', () => {
    const card = buildReviewCard({
      outcome: 'NO_CHANGE_REQUIRED',
      changedFiles: [],
      verificationPolicy: 'none',
    });
    const text = stripAnsi(card.body);
    assert.doesNotMatch(text, /Not run — not verified/);
  });

  it('T16: Blocked verification is distinct from test failure', () => {
    const blockedCard = buildReviewCard({
      outcome: 'BLOCKED',
      verification: { ran: false, status: 'blocked' },
    });
    const failedCard = buildReviewCard({
      outcome: 'UNVERIFIED_PATCH',
      verification: { ran: true, passed: false, command: 'npm test', exitCode: 1 },
    });
    const blockedText = stripAnsi(blockedCard.body);
    const failedText = stripAnsi(failedCard.body);

    assert.match(blockedText, /Verification blocked/);
    assert.match(failedText, /Verification failed/);
  });

  it('verification-N/A Complete uses success tone, not muted', () => {
    assert.equal(reviewTitleTone('COMPLETE_UNVERIFIED', true), 'success');
    assert.equal(reviewTitleTone('VERIFIED_COMPLETE', true), 'success');
    assert.equal(reviewTitleTone('COMPLETE_UNVERIFIED', false), 'warning');
  });

  it('does not echo a 200-character transcript prefix as Summary', () => {
    const answer =
      "I'm ready to help. What would you like me to work on?\n\nI'm a conversational coding agent operating in `C:\\Workspace`. I can investigate code, diagnose issues, and apply fixes directly.\n\nA few things I can help with.";
    const card = buildReviewCard({
      outcome: 'NO_CHANGE_REQUIRED',
      verificationApplicability: 'not_applicable',
      summary: answer.slice(0, 200),
      transcriptAnswer: answer,
      costUsd: 0.001,
      tokens: 50,
    });
    const text = stripAnsi(card.body);
    assert.doesNotMatch(text, /^Summary$/m);
    assert.doesNotMatch(text, /A few things I/);
    assert.match(text, /\$0\.0010 this turn/);
    assert.match(text, /50 cumulative tokens/);
    assert.doesNotMatch(text, /session/);
  });

  it('keeps a distinct engineering summary and labels session tokens when mixed-scope', () => {
    const card = presentChatReview({
      outcome: 'UNVERIFIED_PATCH',
      changedFiles: ['src/a.ts'],
      verification: { ran: false },
      summary: 'Patched the login timeout.',
      transcriptAnswer: 'I updated src/a.ts to raise the timeout and added a regression test.',
      costUsd: 0.0013,
      tokens: 9286,
      sessionTokens: 44682,
    });
    const text = stripAnsi(card.body);
    assert.match(text, /Summary/);
    assert.match(text, /Patched the login timeout/);
    assert.match(text, /\$0\.0013 this turn/);
    assert.match(text, /9,286 cumulative tokens/);
    assert.match(text, /\(session 44,682\)/);
  });

  it('T16b: Read-only query with verificationApplicability: not_applicable displays clean Complete title', () => {
    const card = buildReviewCard({
      status: 'completed',
      outcome: 'COMPLETE_UNVERIFIED',
      changedFiles: [],
      verificationApplicability: 'not_applicable',
    });
    assert.equal(card.title, 'Response complete');
    const text = stripAnsi(card.body);
    assert.match(text, /Response complete/);
    assert.doesNotMatch(text, /Complete — unverified/);
    assert.doesNotMatch(text, /Not run — not verified/);
    assert.doesNotMatch(text, /\[D\] Diff/);
    assert.doesNotMatch(text, /\[R\] Run verification/);
    assert.doesNotMatch(text, /\[Enter\] Continue/);
    assert.doesNotMatch(text, /\nNext\n/);
  });

  it('scopes do-not-resume warning to session-consistency failures only', () => {
    const ordinary = buildReviewCard({ outcome: 'AGENT_FAILURE', summary: 'provider timeout' });
    assert.doesNotMatch(stripAnsi(ordinary.body), /Do not resume this session blindly/);
    const lifecycle = buildReviewCard({
      outcome: 'AGENT_FAILURE',
      summary: 'Internal session-state consistency failure',
      sessionConsistencyFailure: true,
    });
    assert.match(stripAnsi(lifecycle.body), /Do not resume this session blindly/);
  });

  it('describes a rejected credential and unconfirmed spend without engineering boilerplate', () => {
    const card = buildReviewCard({
      outcome: 'BLOCKED_EXTERNAL',
      reasonCode: 'provider_failure',
      reasonDetail: 'authentication',
      verificationPolicy: 'required',
      inspectionCoverage: { basis: 'recorded_tool_results', source_reads: 0, visual_checks: 'not_established', completeness: 'not_established' },
      summary: 'HTTP 401',
      costUsd: 0,
      costComplete: false,
      usageComplete: false,
      unknownChargeCount: 1,
    });
    const text = stripAnsi(card.body);
    assert.equal(card.kind, 'BLOCKED');
    assert.match(text, /Provider authentication was rejected/);
    assert.match(text, /Run \/provider status, then update the selected credential/);
    assert.match(text, /Provider usage and spend are unconfirmed/);
    assert.doesNotMatch(text, /Checks|Source reads|Coverage|HTTP 401|\$0|unresolved charge/);
  });

  it('keeps actual edits, verifier results and measured cost on a later auth failure', () => {
    const card = buildReviewCard({
      outcome: 'BLOCKED_EXTERNAL',
      reasonCode: 'provider_failure',
      reasonDetail: 'authentication',
      changedFiles: ['src/foo.ts'],
      verification: { ran: true, passed: true, command: 'npm test', exitCode: 0 },
      inspectionCoverage: { basis: 'recorded_tool_results', source_reads: 1, visual_checks: 'not_established', completeness: 'not_established' },
      costUsd: 0.002,
      reportedCostUsd: 0.002,
      costComplete: false,
      unknownChargeCount: 1,
    });
    const text = stripAnsi(card.body);
    assert.equal(card.kind, 'BLOCKED');
    assert.match(text, /src\/foo\.ts/);
    assert.match(text, /npm test \(exit 0\)/);
    assert.match(text, /Source reads: 1 successful operation this turn\./);
    assert.match(text, /\$0\.0020 provider-reported/);
    assert.match(text, /1 request with unconfirmed cost/);
    assert.doesNotMatch(text, /Verified complete|unresolved charge|Visual checks|Coverage completeness/);
  });

  it('omits always-on Continue and zero cost; keeps taxonomy and real next actions', () => {
    const readonly = presentChatReview({
      outcome: 'NO_CHANGE_REQUIRED',
      verificationPolicy: 'not_applicable',
      costUsd: 0,
      tokens: 0,
      summary: 'Answered from repo facts.',
    });
    const readonlyText = stripAnsi(readonly.body);
    assert.equal(readonly.kind, 'COMPLETE_UNVERIFIED');
    assert.equal(readonly.looksLikeVerifiedSuccess, false);
    assert.doesNotMatch(readonlyText, /Cost/);
    assert.doesNotMatch(readonlyText, /Next/);
    assert.doesNotMatch(readonlyText, /Not run — not verified/);

    const failed = presentChatReview({
      outcome: 'UNVERIFIED_PATCH',
      changedFiles: ['src/a.ts'],
      verification: { ran: true, passed: false, command: 'npm test', exitCode: 1 },
      costUsd: 0.02,
      tokens: 1200,
    });
    const failedText = stripAnsi(failed.body);
    assert.equal(failed.kind, 'VERIFICATION_FAILED');
    assert.match(failedText, /Verification failed/);
    assert.match(failedText, /\[F\] Fix/);
    assert.match(failedText, /\$0\.0200/);
    assert.doesNotMatch(failedText, /\[Enter\] Continue/);

    const cancelled = presentChatReview({ outcome: 'CANCELLED' });
    assert.equal(cancelled.kind, 'CANCELLED');
    assert.doesNotMatch(stripAnsi(cancelled.body), /\[Enter\] Continue/);
  });
});

it('does not reconstruct verified completion from a check or contradictory status fields', () => {
  const check = { ran: true, passed: true, command: 'npm test', exitCode: 0 }
  for (const input of [
    {}, { outcome: 'other' }, { outcome: 'VERIFIED_COMPLETE', verifierReportedNoPasses: true },
    ...[{ exitCode: 1 }, { status: 'failed' as const }, { status: 'blocked' as const },
        { status: 'not_run' as const }, { historical: true }].map(fields => ({
      outcome: 'VERIFIED_COMPLETE', verification: { ...check, ...fields },
    })),
  ]) {
    const card = buildReviewCard({ status: 'completed', verification: check, ...input })
    assert.equal(card.looksLikeVerifiedSuccess, false, JSON.stringify(input))
    if ('verification' in input) assert.doesNotMatch(stripAnsi(card.body), /✓ npm test/)
  }
  const read = buildReviewCard({ outcome: 'UNVERIFIED_PATCH', verificationPolicy: 'none' })
  assert.doesNotMatch(read.title, /Response complete/i)
})
