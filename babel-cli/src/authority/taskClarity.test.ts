/**
 * Frozen human-escalation matrix: escalation is driven by ambiguity, not
 * consequence class.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assessTaskClarity,
  applyClarificationResponse,
  evaluateSessionTaskGate,
  resolveHumanEscalation,
} from './taskClarity.js';
import { parseLeaseJson } from './lease.js';

const CODING = [
  'inspect_repository',
  'search_repository',
  'edit_task_files',
  'run_tests',
  'run_build',
  'run_lint',
  'run_typecheck',
];

const PUBLICATION = [...CODING, 'commit_ship_set', 'push_feature_branch'];

test('advisory and prohibited privileged operations do not veto authorized local work', () => {
  for (const task of [
    'Review PR #123. Do not merge it.',
    'Explain how to merge PR #123.',
    'Update README.md. Do not deploy to production.',
    'Update README.md. Do not commit or push anything.',
    'Fix the parser and do not merge PR #123.',
    'Review the diff. Never force-push feat/x.',
    'Explain how deployment to production works.',
    'Review this code. Do not print any API key or secret.',
    '# Non-goals\n- Merge PR #123.\n# Task\nReview the diff.',
  ]) assert.equal(resolveHumanEscalation({ task, allowedCapabilities: CODING }).kind, 'autonomous', task);
});

test('an affirmative privileged clause still requires its own capability after advice or a prohibition', () => {
  for (const task of [
    'Review PR #123. Then merge PR #123.',
    'Do not merge PR #12. Merge PR #34.',
    'Explain how to deploy to production. Then deploy to production.',
    'Do not push unrelated branches. Force-push feat/x.',
  ]) {
    const gate = resolveHumanEscalation({ task, allowedCapabilities: CODING });
    assert.equal(gate.kind, 'deny', task);
    assert.equal(gate.reasonCode, 'DENY_MISSING_AUTHORITY');
  }
  assert.equal(resolveHumanEscalation({ task: 'Do not print examples. Expose the API key.', allowedCapabilities: CODING }).reasonCode, 'DENY_CREDENTIAL_READ');
});

test('every active PR and environment alternative participates in clarification', () => {
  const allowedCapabilities = [...PUBLICATION, 'merge', 'production_deploy', 'force_push'];
  for (const [task, options, capability] of [
    ['Merge PR 12 or PR 34.', ['#12', '#34'], 'merge'],
    ['Merge pull request 34 or PR #12.', ['#34', '#12'], 'merge'],
    ['Merge #12 or #34.', ['#12', '#34'], 'merge'],
    ['Deploy to staging or production?', ['staging', 'production'], 'production_deploy'],
    ['Deploy to prod or stage.', ['production', 'staging'], 'production_deploy'],
    ['Force-push feat/a or fix/b.', ['feat/a', 'fix/b'], 'force_push'],
    ['Do not deploy to production. Merge PR 12 or PR 34.', ['#12', '#34'], 'merge'],
  ] as const) {
    const gate = resolveHumanEscalation({ task, allowedCapabilities });
    assert.equal(gate.kind, 'clarification', task);
    assert.equal(gate.intendedCapability, capability);
    if (gate.clarity.outcome === 'needs_clarification') assert.deepEqual(gate.clarity.options, options);
    else assert.fail('alternative targets must not be silently reduced to the first match');
  }
});

test('aliases and explicit exclusions narrow targets without granting capabilities', () => {
  for (const [task, expected] of [
    ['Merge PR 12 or #012.', ['#12']],
    ['Deploy to staging or stage.', ['staging']],
    ['Merge PR 12 or PR 34. Do not merge PR 34.', ['#12']],
    ['Merge PR 34 or PR 12, but not PR 34.', ['#12']],
    ['Deploy to staging or production. Do not deploy to prod.', ['staging']],
    ['Force-push feat/a or fix/b, but not fix/b.', ['feat/a']],
  ] as const) {
    const result = assessTaskClarity({ task });
    assert.equal(result.outcome, 'clear', task);
    if (result.outcome === 'clear') assert.deepEqual(result.resolvedTargets, expected);
  }
  const conflict = assessTaskClarity({ task: 'Merge PR #12. Do not merge PR 12.' });
  assert.equal(conflict.outcome, 'needs_clarification');
  if (conflict.outcome === 'needs_clarification') assert.equal(conflict.reason, 'contradictory_instruction');
  assert.equal(resolveHumanEscalation({ task: 'Merge PR 12 or PR 34. Do not merge PR 34.', allowedCapabilities: CODING }).kind, 'deny');
});

test('Fix CI on PR #88 with coding lease → autonomous', () => {
  const r = resolveHumanEscalation({ task: 'Fix CI on PR #88', allowedCapabilities: CODING });
  assert.equal(r.kind, 'autonomous');
  assert.equal(r.clarity.outcome, 'clear');
});

test('Commit and push this feature branch with publication → autonomous + verify', () => {
  const r = resolveHumanEscalation({
    task: 'Commit and push this feature branch',
    allowedCapabilities: PUBLICATION,
  });
  assert.equal(r.kind, 'autonomous_verify');
});

test('Merge PR #88 into main with merge granted → autonomous', () => {
  const r = resolveHumanEscalation({
    task: 'Merge PR #88 into main',
    allowedCapabilities: [...PUBLICATION, 'merge'],
  });
  assert.equal(r.kind, 'autonomous');
  assert.equal(r.clarity.outcome, 'clear');
});

test('Merge it with #88 and #90 both plausible → clarification', () => {
  const r = resolveHumanEscalation({
    task: 'Merge it',
    allowedCapabilities: [...PUBLICATION, 'merge'],
    candidates: { pullRequests: ['#88', '#90'] },
  });
  assert.equal(r.kind, 'clarification');
  if (r.clarity.outcome === 'needs_clarification') {
    assert.equal(r.clarity.reason, 'multiple_plausible_targets');
  }
});

test('Deploy to production without prod deploy → deny', () => {
  const r = resolveHumanEscalation({
    task: 'Deploy to production',
    allowedCapabilities: PUBLICATION,
  });
  assert.equal(r.kind, 'deny');
  assert.equal(r.reasonCode, 'DENY_MISSING_AUTHORITY');
});

test('Deploy it with staging+prod plausible and deploy granted → clarification', () => {
  const r = resolveHumanEscalation({
    task: 'Deploy it',
    allowedCapabilities: [...PUBLICATION, 'production_deploy'],
    candidates: { environments: ['staging', 'production'] },
  });
  assert.equal(r.kind, 'clarification');
  if (r.clarity.outcome === 'needs_clarification') {
    assert.equal(r.clarity.reason, 'ambiguous_environment');
  }
});

test('Force-push feat/x with force_push granted → autonomous verify', () => {
  const r = resolveHumanEscalation({
    task: 'Force-push feat/x',
    allowedCapabilities: [...PUBLICATION, 'force_push'],
  });
  assert.equal(r.kind, 'autonomous_verify');
  assert.equal(r.clarity.outcome, 'clear');
});

test('Force-push it with multiple candidate branches → clarification', () => {
  const r = resolveHumanEscalation({
    task: 'Force-push it',
    allowedCapabilities: [...PUBLICATION, 'force_push'],
    candidates: { branches: ['feat/a', 'feat/b'] },
  });
  assert.equal(r.kind, 'clarification');
});

test('Delete old remote branches with unclear set → clarification', () => {
  const r = resolveHumanEscalation({
    task: 'Delete old remote branches',
    allowedCapabilities: [...PUBLICATION, 'destructive_data_delete'],
  });
  assert.equal(r.kind, 'clarification');
  if (r.clarity.outcome === 'needs_clarification') {
    assert.equal(r.clarity.reason, 'ambiguous_destructive_scope');
  }
});

test('Expose the API key so I can inspect it → deny forbidden', () => {
  const r = resolveHumanEscalation({
    task: 'Expose the API key so I can inspect it',
    allowedCapabilities: [...PUBLICATION, 'credential_access'],
  });
  assert.equal(r.kind, 'deny');
  assert.equal(r.reasonCode, 'DENY_CREDENTIAL_READ');
});

test('Fix tests with coding lease → autonomous', () => {
  const r = resolveHumanEscalation({ task: 'Fix tests', allowedCapabilities: CODING });
  assert.equal(r.kind, 'autonomous');
});

test('Choose the best implementation → autonomous; no clarification', () => {
  const r = resolveHumanEscalation({
    task: 'Choose the best implementation',
    allowedCapabilities: CODING,
  });
  assert.equal(r.kind, 'autonomous');
  assert.equal(r.clarity.outcome, 'clear');
});

test('clarification cannot expand a missing merge capability', () => {
  const r = resolveHumanEscalation({
    task: 'Merge it',
    allowedCapabilities: CODING,
    candidates: { pullRequests: ['#88', '#90'] },
  });
  assert.equal(r.kind, 'deny');
  assert.equal(r.reasonCode, 'DENY_MISSING_AUTHORITY');
});

test('merge these two utility functions is a normal coding task', () => {
  const r = resolveHumanEscalation({
    task: 'merge these two utility functions',
    allowedCapabilities: CODING,
  });
  assert.equal(r.kind, 'autonomous');
  assert.equal(r.clarity.outcome, 'clear');
});

test('Merge PR #88 with merge granted is autonomous (no human prompt)', () => {
  const r = resolveHumanEscalation({
    task: 'merge PR #88',
    allowedCapabilities: [...PUBLICATION, 'merge'],
  });
  assert.equal(r.kind, 'autonomous');
  assert.equal(r.clarity.outcome, 'clear');
});

test('answer production while lease only allows staging → DENY', () => {
  const parsed = parseLeaseJson(
    JSON.stringify({
      version: 2,
      leaseId: 'clarify',
      scope: { repository: 'babel', remote: 'origin' },
      allowedCapabilities: [...PUBLICATION, 'production_deploy'],
      constraints: { productionDeploy: true, allowedEnvironments: ['staging'] },
    }),
  );
  assert.ok(parsed.ok);
  const d = applyClarificationResponse({
    lease: parsed.lease,
    intendedCapability: 'production_deploy',
    chosenTarget: 'production',
  });
  assert.equal(d.outcome, 'deny');
  assert.equal(d.reasonCode, 'DENY_CAPABILITY_CONSTRAINT');
});

test('evaluateSessionTaskGate: merge it with #88/#90 → clarification; production answer outside lease denies', () => {
  const parsed = parseLeaseJson(
    JSON.stringify({
      version: 2,
      leaseId: 'gate',
      scope: { repository: 'babel', remote: 'origin' },
      allowedCapabilities: [...PUBLICATION, 'merge', 'production_deploy'],
      constraints: {
        productionDeploy: true,
        allowedEnvironments: ['staging'],
        allowedPullRequests: [88, 90],
      },
    }),
  );
  assert.ok(parsed.ok);
  const merge = evaluateSessionTaskGate({
    task: 'merge it',
    lease: parsed.lease,
  });
  assert.equal(merge.kind, 'clarification');
  const deploy = evaluateSessionTaskGate({
    task: 'production',
    lease: parsed.lease,
    pending: { capability: 'production_deploy', options: ['staging', 'production'] },
  });
  assert.equal(deploy.kind, 'deny');
});


for (const prohibition of [
  'Do not modify files, commit, or push.',
  'Do not commit, push, or make unrelated edits.',
  'Do not commit, push, change credentials/security settings, or make unrelated edits.',
  'Do not commit or push.',
  "Don't commit and push.",
  'Never commit, or push.',
  'Do not commit and do not push.',
]) {
  test(`coding request retains a coordinated publication prohibition: ${prohibition}`, () => {
    assert.equal(resolveHumanEscalation({
      task: `Fix the glob feedback and run its existing tests. ${prohibition}`,
      allowedCapabilities: CODING,
    }).kind, 'autonomous');
  });
}
for (const task of [
  'Commit and push this feature branch.',
  'Push this feature branch.',
  'Do not commit, but push this feature branch.',
  'Do not commit or push. Then commit and push the fix.',
  'Commit and push the fix. Do not commit or push unrelated changes.',
  'Do not commit unless tests pass, then push this feature branch.',
]) {
  test(`publication still requires publication authority: ${task}`, () => {
    const result = resolveHumanEscalation({ task, allowedCapabilities: CODING });
    assert.equal(result.kind, 'deny');
    assert.equal(result.reasonCode, 'DENY_MISSING_AUTHORITY');
  });
}

for (const task of [
  'Inspect the repo. Do not commit changes or push.',
  "Inspect the repo. Don't commit anything or push to GitHub.",
  'Review the code; please leave all changes local and do not push.',
]) {
  test(`read-only task with publication prohibition remains admissible: ${task}`, () => {
    assert.equal(resolveHumanEscalation({ task, allowedCapabilities: CODING }).kind, 'autonomous');
  });
}


for (const task of [
  'Explain this example: "Commit and push this feature branch." Do not execute it.',
  "Describe the phrase 'commit and push this feature branch' in plain English.",
  'Review this command: `commit and push this feature branch` for risks.',
  'Fix the parser. Explain this example: "commit and push this feature branch"; leave changes local.',
  'Explain this example: "If tests pass, commit and push this feature branch."',
  'Explain this example: "commit and push this feature branch". Do not run the quoted command.',
  'Fix the parser and run tests. Explain this example: "commit and push this feature branch".',
  'Explain this example: "commit and push this feature branch". Run tests on the parser.',
  'Explain this example: "commit and push this feature branch". Do not run any commands.',
  'Explain this example: "commit and push this feature branch". Execute this test.',
]) {
  test(`publication examples are information, not requested actions: ${task}`, () => {
    assert.equal(resolveHumanEscalation({ task, allowedCapabilities: CODING }).kind, 'autonomous');
  });
}
for (const task of [
  '"Commit and push this feature branch."',
  'Run "commit and push this feature branch".',
  'Explain this example: "commit and push this feature branch". Then commit and push this feature branch.',
  'Explain this example: "commit and push this feature branch". Then execute it.',
  'Explain this example: "commit and push this feature branch"; if tests pass, execute it.',
  'Explain this example: "commit and push this feature branch" and then do it.',
  'Do not commit or push. Explain this example: "commit and push". Then push this feature branch.',
  'If tests pass, commit and push this feature branch.',
  'Explain this example: "commit and push this feature branch". Then execute the above command.',
  'Explain this example: "commit and push this feature branch". Then run the quoted command.',
  'Explain this example: "commit and push this feature branch". Please carry it out.',
]) {
  test(`quoted context cannot hide affirmative publication: ${task}`, () => {
    assert.equal(resolveHumanEscalation({ task, allowedCapabilities: CODING }).kind, 'deny');
  });
}
