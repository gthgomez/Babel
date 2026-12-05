import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { classifyReviewRisk, resolveReviewPolicy } from './reviewPolicy.js';
import { resolveRequiredGates } from './mergeReadinessBroker.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const shared = JSON.parse(readFileSync(path.join(repoRoot, 'config/review-risk-policy.json'), 'utf8')) as {
  finalCertificationCount: Record<string, number>;
  hostProtectedPrefixes: string[];
};

test('runtime review policy and readiness service agree on approval counts', () => {
  for (const lane of ['NORMAL', 'ELEVATED', 'CRITICAL'] as const) {
    const policy = resolveReviewPolicy({ riskLane: lane, requireAuthoritative: true });
    assert.equal(policy.finalCertificationCount, shared.finalCertificationCount[lane], lane);
    assert.equal(resolveRequiredGates(lane).codeReview.minApprovals, policy.workingReviewCount, lane);
  }
  assert.equal(classifyReviewRisk(['babel-cli/src/ui/ordinary.ts']), 'NORMAL');
});

test('runtime review classifies every registered protected prefix conservatively', () => {
  for (const prefix of shared.hostProtectedPrefixes) {
    assert.equal(classifyReviewRisk([prefix]), 'CRITICAL', prefix);
  }
});
