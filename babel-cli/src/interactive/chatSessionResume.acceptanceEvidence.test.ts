import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createSessionEventLog,
  recordCompletionDecision,
  recordTurnEnded,
  recordUserSubmitted,
  rewriteSessionEventLog,
} from '../agent/sessionEvents.js';
import { createThreadEventLog, endTurn, persistThreadEventLog, startTurn } from '../agent/threadEventLog.js';
import { readDurableTerminalTruth } from '../services/durableTerminalTruth.js';
import type { CriterionEvidenceResultV1 } from '../evidence/evidenceGraph.js';
import {
  formatResumedTerminalNotice,
  resumedMissingAcceptanceCriteria,
} from './chatSessionResume.js';

const sessionId = 'resume-criteria-fixture';

function decisionEvidence(status: 'missing' | 'satisfied' = 'missing'): CriterionEvidenceResultV1 {
  return {
    requirement_id: 'criterion-1',
    description: 'The required npm test passes',
    required: true,
    status,
    evidence_refs: [],
    proof_plan: status === 'missing' ? 'run_frozen_verifier' : 'none',
  };
}

function makeLog(root: string, options: { decisions?: number; corrupt?: boolean; unsafe?: string; criteria?: number; duplicateTerminal?: boolean; wrongTurnDecision?: boolean; omitted?: number } = {}) {
  const log = createSessionEventLog(sessionId);
  recordUserSubmitted(log, { turn_id: 'older-turn', task: 'older task', projectRoot: root });
  recordTurnEnded(log, { turn_id: 'older-turn', outcome: 'VERIFIED_COMPLETE', status: 'completed' });
  recordCompletionDecision(log, 'older-turn', {
    requestedOutcome: 'completed', finalOutcome: 'VERIFIED_COMPLETE', allowed: true,
    reason: 'older turn was verified', evidenceRefs: [], policyVersion: 'fixture-policy',
    acceptanceEvidence: [decisionEvidence()],
  });
  recordUserSubmitted(log, { turn_id: 'latest-turn', task: 'latest task', projectRoot: root });
  recordTurnEnded(log, { turn_id: 'latest-turn', outcome: 'UNVERIFIED_PATCH', status: 'completed' });
  if (options.duplicateTerminal) {
    recordTurnEnded(log, { turn_id: 'latest-turn', outcome: 'UNVERIFIED_PATCH', status: 'completed' });
  }
  const evidence = Array.from({ length: options.criteria ?? 1 }, (_, index) => ({
    ...decisionEvidence(),
    requirement_id: `criterion-${index + 1}`,
    description: options.unsafe && index === 0 ? options.unsafe : `The required npm test ${index + 1} passes`,
  }));
  for (let index = 0; index < (options.decisions ?? 1); index += 1) {
    recordCompletionDecision(log, options.wrongTurnDecision ? 'older-turn' : 'latest-turn', {
      requestedOutcome: 'completed',
      finalOutcome: options.corrupt ? 'VERIFIED_COMPLETE' : 'UNVERIFIED_PATCH',
      allowed: false,
      reason: 'required acceptance evidence is missing',
      evidenceRefs: [],
      policyVersion: 'fixture-policy',
      acceptanceEvidence: evidence,
      ...(options.omitted !== undefined ? { acceptanceEvidenceOmitted: options.omitted } : {}),
    });
  }
  return log;
}

test('resume notice projects missing criteria from the unique latest-turn decision appended after terminal', () => {
  const sessionDir = mkdtempSync(join(tmpdir(), 'babel-resume-criteria-'));
  try {
    rewriteSessionEventLog(sessionDir, makeLog(sessionDir));
    const terminal = readDurableTerminalTruth(sessionDir, sessionId);
    assert.equal(terminal.turn_id, 'latest-turn');
    assert.equal(terminal.outcome, 'UNVERIFIED_PATCH');
    const missing = resumedMissingAcceptanceCriteria(sessionDir, sessionId, terminal);
    assert.deepEqual(missing, { items: ['The required npm test 1 passes'], remaining: 0 });
    assert.match(formatResumedTerminalNotice(terminal, missing), /UNVERIFIED_PATCH/);
    assert.match(formatResumedTerminalNotice(terminal, missing), /The required npm test 1 passes/);
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('resume notice bounds missing criteria and rejects unsafe persisted evidence', () => {
  const many = mkdtempSync(join(tmpdir(), 'babel-resume-many-'));
  const unsafe = mkdtempSync(join(tmpdir(), 'babel-resume-unsafe-'));
  try {
    rewriteSessionEventLog(many, makeLog(many, { criteria: 5 }));
    const manyTruth = readDurableTerminalTruth(many, sessionId);
    const manyEvidence = resumedMissingAcceptanceCriteria(many, sessionId, manyTruth);
    assert.deepEqual(manyEvidence, {
      items: ['The required npm test 1 passes', 'The required npm test 2 passes', 'The required npm test 3 passes'],
      remaining: 2,
    });
    const notice = formatResumedTerminalNotice(manyTruth, manyEvidence);
    assert.match(notice, /The required npm test 1 passes; The required npm test 2 passes; The required npm test 3 passes; and 2 more/);
    assert.doesNotMatch(notice, /npm test 4/);

    rewriteSessionEventLog(unsafe, makeLog(unsafe, { unsafe: 'unsafe\u001b[31m criterion' }));
    const unsafeTruth = readDurableTerminalTruth(unsafe, sessionId);
    assert.equal(resumedMissingAcceptanceCriteria(unsafe, sessionId, unsafeTruth), null);
    assert.doesNotMatch(formatResumedTerminalNotice(unsafeTruth, null), /unsafe/);
  } finally {
    rmSync(many, { recursive: true, force: true });
    rmSync(unsafe, { recursive: true, force: true });
  }
});

test('resume notice omits criterion text containing credentials or any terminal and format controls', () => {
  const unsafeDescriptions = [
    'OPENROUTER_API_KEY=plain-printable-secret-canary-123456',
    'Bearer printable-token-canary-123456789',
    'sk-or-v1-123456789012345678901234',
    'unsafe\u001b[31mANSI',
    'unsafe\u009b31mC1',
    'unsafe\u007fDEL',
    'unsafe\u0085NEL',
    'unsafe\u202eBIDI',
    'unsafe\u2066ISOLATE',
    `unsafe ${'x'.repeat(180)} OPENROUTER_API_KEY=late-secret-canary`,
  ];
  for (const [index, description] of unsafeDescriptions.entries()) {
    const dir = mkdtempSync(join(tmpdir(), `babel-resume-unsafe-${index}-`));
    try {
      rewriteSessionEventLog(dir, makeLog(dir, { unsafe: description }));
      const terminal = readDurableTerminalTruth(dir, sessionId);
      const missing = resumedMissingAcceptanceCriteria(dir, sessionId, terminal);
      const notice = formatResumedTerminalNotice(terminal, missing);
      assert.doesNotMatch(notice, /printable-secret-canary|printable-token-canary|sk-or-v1|late-secret-canary|ANSI|C1|BIDI|ISOLATE/u);
      assert.doesNotMatch(notice, /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('resume notice requires a unique matching terminal event and decision for the selected turn', async () => {
  for (const [label, options] of [
    ['no decision', { decisions: 0 }],
    ['wrong turn', { decisions: 1, wrongTurnDecision: true }],
    ['ambiguous terminal', { decisions: 1, duplicateTerminal: true }],
    ['omitted archive entries', { decisions: 1, omitted: 2 }],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `babel-resume-${label.replace(/\s+/g, '-')}-`));
    try {
      rewriteSessionEventLog(dir, makeLog(dir, options));
      const terminal = readDurableTerminalTruth(dir, sessionId);
      assert.equal(resumedMissingAcceptanceCriteria(dir, sessionId, terminal), null, label);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const summaryOnly = mkdtempSync(join(tmpdir(), 'babel-resume-summary-only-'));
  try {
    writeFileSync(join(summaryOnly, 'terminal_status_summary.json'), `${JSON.stringify({
      schema_version: 1,
      artifact_type: 'babel_terminal_status_summary',
      status: 'UNVERIFIED_PATCH',
      terminal_outcome: 'UNVERIFIED_PATCH',
      turn_id: 'latest-turn',
    })}\n`);
    const terminal = readDurableTerminalTruth(summaryOnly, sessionId);
    assert.equal(terminal.outcome, 'UNVERIFIED_PATCH');
    assert.equal(resumedMissingAcceptanceCriteria(summaryOnly, sessionId, terminal), null);
  } finally {
    rmSync(summaryOnly, { recursive: true, force: true });
  }

  const orphan = mkdtempSync(join(tmpdir(), 'babel-resume-orphan-'));
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-resume-orphan-project-'));
  try {
    const thread = createThreadEventLog(sessionId);
    const turnId = startTurn(thread, {
      task: 'orphan terminal fixture', model: 'fixture-model', provider: 'ollama',
      projectRoot, policyPreset: 'workspace_write',
    });
    endTurn(thread, turnId, 'UNVERIFIED_PATCH', 'completed');
    await persistThreadEventLog(orphan, thread);
    const log = createSessionEventLog(sessionId);
    recordUserSubmitted(log, { turn_id: turnId, task: 'orphan terminal fixture', projectRoot });
    recordCompletionDecision(log, turnId, {
      requestedOutcome: 'completed', finalOutcome: 'UNVERIFIED_PATCH', allowed: false,
      reason: 'fixture', evidenceRefs: [], policyVersion: 'fixture-policy',
      acceptanceEvidence: [decisionEvidence()],
    });
    rewriteSessionEventLog(orphan, log);
    const terminal = readDurableTerminalTruth(orphan, sessionId);
    assert.equal(terminal.outcome, 'UNVERIFIED_PATCH');
    assert.equal(resumedMissingAcceptanceCriteria(orphan, sessionId, terminal), null);
  } finally {
    rmSync(orphan, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('resume notice falls back when latest turn has duplicate decisions or outcome mismatch', () => {
  const duplicate = mkdtempSync(join(tmpdir(), 'babel-resume-duplicate-'));
  const mismatch = mkdtempSync(join(tmpdir(), 'babel-resume-mismatch-'));
  try {
    rewriteSessionEventLog(duplicate, makeLog(duplicate, { decisions: 2 }));
    const duplicateTruth = readDurableTerminalTruth(duplicate, sessionId);
    assert.equal(resumedMissingAcceptanceCriteria(duplicate, sessionId, duplicateTruth), null);
    assert.doesNotMatch(formatResumedTerminalNotice(duplicateTruth, null), /required npm test/);

    rewriteSessionEventLog(mismatch, makeLog(mismatch, { corrupt: true }));
    const mismatchTruth = readDurableTerminalTruth(mismatch, sessionId);
    assert.equal(resumedMissingAcceptanceCriteria(mismatch, sessionId, mismatchTruth), null);
    assert.doesNotMatch(formatResumedTerminalNotice(mismatchTruth, null), /required npm test/);
  } finally {
    rmSync(duplicate, { recursive: true, force: true });
    rmSync(mismatch, { recursive: true, force: true });
  }
});
