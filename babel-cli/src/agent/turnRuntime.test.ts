import assert from 'node:assert/strict';
import test from 'node:test';

import {
  beginUserSubmission,
  emptyTurnCounters,
  priorWritesLeak,
  type TurnRuntimeSnapshot,
} from './turnRuntime.js';

const classify = (text: string): 'execute' | 'explain' =>
  /explain|what is|why/i.test(text) ? 'explain' : 'execute';

function snapshot(partial: Partial<TurnRuntimeSnapshot> & Pick<TurnRuntimeSnapshot, 'taskText'>): TurnRuntimeSnapshot {
  return {
    submissionIndex: 1,
    taskIntent: 'execute',
    taskClass: 'general_swe',
    gatePolicy: null,
    stickyIntent: 'execute',
    continuedTask: false,
    projectRoot: '/repo',
    ...emptyTurnCounters(),
    ...partial,
  };
}

test('beginUserSubmission isolates counters by default (no write leak)', () => {
  const prev = snapshot({
    submissionIndex: 1,
    taskText: 'fix the parser',
    writeCount: 5,
    gateStrikes: 2,
    turnsWithoutWrite: 3,
    consecutiveReadOnlyTools: 8,
  });

  const next = beginUserSubmission({
    userInput: 'now add a different feature in README',
    projectRoot: '/repo',
    classifyIntent: classify,
    previous: prev,
  });

  assert.equal(next.continuedTask, false);
  assert.equal(next.writeCount, 0);
  assert.equal(next.gateStrikes, 0);
  assert.equal(next.turnsWithoutWrite, 0);
  assert.equal(next.consecutiveReadOnlyTools, 0);
  assert.equal(next.submissionIndex, 2);
  assert.equal(priorWritesLeak(prev, next), false);
});

test('beginUserSubmission continueTask preserves counters and sticky intent', () => {
  const prev = snapshot({
    submissionIndex: 2,
    taskText: 'fix the parser',
    writeCount: 4,
    gateStrikes: 1,
    stickyIntent: 'execute',
    taskClass: 'quick_fix',
  });

  const next = beginUserSubmission({
    userInput: 'continue',
    projectRoot: '/repo',
    continueTask: true,
    classifyIntent: classify,
    previous: prev,
  });

  assert.equal(next.continuedTask, true);
  assert.equal(next.writeCount, 4);
  assert.equal(next.gateStrikes, 1);
  assert.equal(next.taskIntent, 'execute');
  assert.equal(next.stickyIntent, 'execute');
  assert.equal(next.taskClass, 'quick_fix');
  assert.equal(next.submissionIndex, 3);
});

test('continueTask without previous still isolates', () => {
  const next = beginUserSubmission({
    userInput: 'fix it',
    projectRoot: '/repo',
    continueTask: true,
    classifyIntent: classify,
    previous: null,
  });
  assert.equal(next.continuedTask, false);
  assert.equal(next.writeCount, 0);
  assert.equal(next.submissionIndex, 1);
});

test('explicit taskIntent overrides sticky classification', () => {
  const prev = snapshot({
    taskText: 'implement feature',
    stickyIntent: 'execute',
    writeCount: 1,
  });
  const next = beginUserSubmission({
    userInput: 'what is going on?',
    projectRoot: '/repo',
    taskIntent: 'explain',
    continueTask: true,
    classifyIntent: classify,
    previous: prev,
  });
  assert.equal(next.taskIntent, 'explain');
  assert.equal(next.stickyIntent, 'explain');
  assert.equal(next.writeCount, 1);
});

test('isolated submission reclassifies task class from new text', () => {
  const prev = snapshot({
    taskText: 'investigate architecture',
    taskClass: 'investigate',
    writeCount: 2,
  });
  const next = beginUserSubmission({
    userInput: 'fix the failing unit test in chatEngine',
    projectRoot: '/repo',
    classifyIntent: classify,
    previous: prev,
  });
  assert.equal(next.continuedTask, false);
  assert.equal(next.writeCount, 0);
  // quick_fix / general_swe depending on classifier — must not stay investigate
  assert.notEqual(next.taskClass, 'investigate');
});

test('model and projectRoot are recorded on snapshot for turn_started truth', () => {
  const next = beginUserSubmission({
    userInput: 'implement feature',
    projectRoot: '<BABEL_REPO_ROOT>',
    model: 'deepseek-v4-flash',
    classifyIntent: classify,
  });
  assert.equal(next.model, 'deepseek-v4-flash');
  assert.equal(next.projectRoot, '<BABEL_REPO_ROOT>');
  assert.equal(next.taskIntent, 'execute');
});

test('status question is a read-only presentation that preserves the objective', () => {
  const prev = snapshot({
    submissionIndex: 3,
    taskText: 'fix the failing authentication test',
    durableObjective: 'fix the failing authentication test',
    taskIntent: 'execute',
    stickyIntent: 'execute',
    effectiveOperation: 'MUTATING',
    taskClass: 'general_swe',
    writeCount: 2,
    gateStrikes: 1,
  });

  const next = beginUserSubmission({
    userInput: 'status?',
    projectRoot: '/repo',
    classifyIntent: classify, // legacy classifier would say 'execute' for 'status?'
    previous: prev,
  });

  assert.equal(next.presentationOnly, true);
  assert.equal(next.effectiveOperation, 'READ_ONLY');
  assert.equal(next.taskIntent, 'explain');
  assert.equal(next.durableObjective, 'fix the failing authentication test');
  // Prior counters/state preserved so progress is not lost on a status query.
  assert.equal(next.continuedTask, true);
  assert.equal(next.writeCount, 2);
  assert.equal(next.gateStrikes, 1);
  assert.equal(next.taskClass, 'general_swe');
  // The task's sticky intent survives so a later continue resumes the real task.
  assert.equal(next.stickyIntent, 'execute');
});

test('an explicit or gestured continue after a status presentation resumes the mutating task', () => {
  const prev = snapshot({
    taskText: 'fix the failing test',
    durableObjective: 'fix the failing test',
    effectiveOperation: 'MUTATING',
    stickyIntent: 'execute',
  });
  const status = beginUserSubmission({
    userInput: 'status?',
    projectRoot: '/repo',
    classifyIntent: classify,
    previous: prev,
  });
  assert.equal(status.effectiveOperation, 'READ_ONLY');

  const resumed = beginUserSubmission({
    userInput: 'continue',
    projectRoot: '/repo',
    continueTask: true,
    classifyIntent: classify,
    previous: status,
  });
  assert.equal(resumed.effectiveOperation, 'MUTATING');
  assert.equal(resumed.taskIntent, 'execute');
  assert.equal(resumed.durableObjective, 'fix the failing test');

  const gestured = beginUserSubmission({
    userInput: 'continue',
    projectRoot: '/repo',
    classifyIntent: classify,
    previous: status,
  });
  assert.equal(gestured.effectiveOperation, 'MUTATING');
  assert.equal(gestured.taskIntent, 'execute');
});

test('status and Continue preserve the admitted artifact alignment scope', () => {
  const task = 'Bring the ledger export module up to date with the current record schema in this repository.';
  for (const [userInput, operation] of [
    [task, 'MUTATING'],
    [`${task} No file changes allowed.`, 'READ_ONLY'],
  ] as const) {
    const input = { projectRoot: '/repo', classifyIntent: classify };
    const initial = beginUserSubmission({ ...input, userInput });
    const status = beginUserSubmission({ ...input, userInput: 'status?', previous: initial });
    const resumed = beginUserSubmission({ ...input, userInput: 'Continue', continueTask: true, previous: status });
    assert.equal(initial.effectiveOperation, operation);
    assert.equal(status.presentationOnly, true);
    assert.equal(status.effectiveOperation, 'READ_ONLY');
    assert.equal(resumed.effectiveOperation, operation);
    assert.equal(resumed.durableObjective, userInput);
  }
});

test('a CHANGE default cannot turn a status question into a new edit request', () => {
  const prev = snapshot({
    taskText: 'fix the failing test',
    durableObjective: 'fix the failing test',
    effectiveOperation: 'MUTATING',
  });
  const next = beginUserSubmission({
    userInput: 'status?',
    projectRoot: '/repo',
    operation: 'CHANGE',
    classifyIntent: classify,
    previous: prev,
  });
  assert.equal(next.presentationOnly, true)
  assert.equal(next.effectiveOperation, 'READ_ONLY')
  assert.equal(next.taskShape?.operation, 'MUTATING')
});

test('AUTO corrections rebind a single new output while additions retain the existing work', () => {
  const options = { projectRoot: '/repo', modelLedAuto: true, scopeAppSelection: true }
  const previous = beginUserSubmission({ ...options, userInput: 'Put the totals in summary.txt.', newDestination: () => true })
  const amend = (userInput: string) => beginUserSubmission({
    ...options, previous, userInput, newDestination: path => path !== 'summary.txt' && path !== 'input.txt',
  })
  const corrected = amend('Actually put the totals in revised.txt instead; keep all other requirements.')
  assert.deepEqual(corrected.directedArtifact, { destination: 'revised.txt' })
  assert.deepEqual(amend('Also put the details in details.txt.').directedArtifact, { destination: ['summary.txt', 'details.txt'] })
  for (const task of ['Continue', 'Also tell me what is in missing.txt.', 'Also put the details in input.txt.']) {
    assert.deepEqual(amend(task).directedArtifact, { destination: 'summary.txt' }, task)
  }
})

test('conditional file objects cannot open quoted, existing, protected or inspection targets', () => {
  const options = { projectRoot: '/repo', modelLedAuto: true, scopeAppSelection: true }
  const begin = (userInput: string) => beginUserSubmission({ ...options, userInput, newDestination: path => path !== 'prior.txt' })
  assert.deepEqual(begin('Leave a draft.txt list if the entries in prior.txt differ.').directedArtifact, { destination: 'draft.txt' })
  for (const task of [
    'Only leave a prior.txt list when entries differ.',
    'Only leave a draft.txt unchanged when entries in missing.txt differ.',
    'Only leave a draft.txt list when I approve.',
    'Only read a draft.txt list if present.',
    'Explain this message: "Please wait. Only leave a draft.txt list when entries differ."',
    'Only leave a draft.txt list when entries differ. Do not edit files.',
  ]) assert.equal(begin(task).effectiveOperation, 'READ_ONLY', task)
})

test('a question about an absent input does not add an output', () => {
  const state = beginUserSubmission({
    userInput: 'Put the report in result.txt and tell me how many are in missing.txt.',
    projectRoot: '/repo', modelLedAuto: true, newDestination: () => true,
  })
  assert.deepEqual(state.directedArtifact, { destination: 'result.txt' })
})

test('the owner may issue a fresh save command for the single proposed new file', () => {
  const common = { projectRoot: '/repo', modelLedAuto: true, newDestination: () => true }
  const userInput = 'Read menu.txt and preview a new translated notice.txt. Wait for my approval before saving.'
  const previous = beginUserSubmission({ ...common, userInput })
  assert.equal(previous.effectiveOperation, 'READ_ONLY')
  const save = (reply: string, scope = common) => beginUserSubmission({ ...scope, previous, userInput: reply })
  assert.deepEqual(save('Looks good, save it.').directedArtifact, { destination: 'notice.txt' })
  for (const reply of ['Continue', 'If I agree, save it.', 'Looks good.', 'Do not save it.', 'Explain "save it."'])
    assert.equal(save(reply).directedArtifact, undefined, reply)
  assert.equal(save('Save it.', { ...common, newDestination: () => false }).directedArtifact, undefined)
  assert.equal(save('Save it.', { ...common, projectRoot: '/different' }).directedArtifact, undefined)
})

test('a proposal does not grant creation of a missing source', () => {
  const opts = { projectRoot: '/repo', modelLedAuto: true, newDestination: () => true }
  for (const instruction of ['summarize the entries in', 'look at']) {
    const state = beginUserSubmission({ ...opts,
      userInput: `Put the report in result.txt and ${instruction} missing.txt.` })
    assert.deepEqual(state.directedArtifact, { destination: 'result.txt' })
  }
  const previous = beginUserSubmission({ ...opts,
    userInput: 'Read the new source.txt and preview an English translation. Wait for my approval before saving.' })
  assert.equal(beginUserSubmission({ ...opts, previous, userInput: 'Save it.' }).directedArtifact, undefined)
})

test('review before placement defers only a fresh explicit save at the named destination', () => {
  const common = { projectRoot: '/repo', modelLedAuto: true, newDestination: () => true }
  const previous = beginUserSubmission({ ...common,
    userInput: 'Draft a caption from title.txt. Show it for my review before you put it in poster.txt.' })
  assert.equal(previous.effectiveOperation, 'READ_ONLY')
  for (const suffix of [' Keep it short.', ' Use plain English.', ', please.'])
    assert.equal(beginUserSubmission({ ...common, userInput: previous.taskText + suffix }).effectiveOperation, 'READ_ONLY')
  const save = (userInput: string) => beginUserSubmission({ ...common, previous, userInput })
  assert.deepEqual(save('Perfect. Put it on disk now.').directedArtifact, { destination: 'poster.txt' })
  for (const reply of ['Continue', 'Do not put it on disk.', 'If ready. Put it on disk.', 'Perfect.', 'Put it on disk?', 'Translate this. Put it on disk now.'])
    assert.equal(save(reply).directedArtifact, undefined, reply)
})

test('a delayed save resolves one named output across formatting without losing later limits', () => {
  const common = { projectRoot: '/repo', modelLedAuto: true, newDestination: () => true }
  const save = (suffix: string) => {
    const previous = beginUserSubmission({ ...common,
      userInput: 'Draft a caption. Show it for review before writing it to `poster.txt`' + suffix })
    assert.equal(previous.effectiveOperation, 'READ_ONLY')
    return beginUserSubmission({ ...common, previous, userInput: 'Save it.' }).directedArtifact
  }
  for (const suffix of ['. Keep it short.', ', please.', '.']) assert.deepEqual(save(suffix), { destination: 'poster.txt' })
  for (const suffix of ['. Never edit files.', '. Use other.txt instead.', '. Do not write poster.txt.'])
    assert.equal(save(suffix), undefined, suffix)
})

test('a sign-off narrows the original task without authorizing later inputs or overriding a new limit', () => {
  const options = { modelLedAuto: true, projectRoot: '/repo', newDestination: (path: string) => path !== 'source.txt' }
  const start = (userInput: string) => beginUserSubmission({ ...options, userInput })
  const direct = start('First write first.txt using the data in source.txt. Put the count in second.txt. Do that after my sign-off.')
  assert.ok(direct.effectiveOperation === 'READ_ONLY' || direct.outputStage?.first === 'first.txt')
  const previous = start('First put the summary in first.txt. Put the count in second.txt and summarize the data in missing.txt. Do that after my sign-off.')
  assert.deepEqual(previous.outputStage, { first: 'first.txt', pending: ['second.txt'], released: false })
  const restrict = beginUserSubmission({ ...options, previous, userInput: 'Do not write second.txt. What is the total?' })
  const userInput = 'I approve the remaining files.'
  assert.equal(beginUserSubmission({ ...options, previous: restrict, userInput }).effectiveOperation, 'READ_ONLY')
  assert.equal(beginUserSubmission({ ...options, previous, userInput: 'Continue' }).outputStage?.released, false)
  assert.equal(beginUserSubmission({ ...options, previous, userInput }).outputStage?.released, true)
  assert.equal(beginUserSubmission({ ...options, previous, userInput, projectRoot: '/other' }).outputStage, undefined)
  assert.equal(start('First put the summary in first.txt. Put the count in second.txt. I need to sign off first.').effectiveOperation, 'READ_ONLY')
})

test('a blanket hold is not an intermediate sign-off, even when a filename suggests order', () => {
  const turn = (userInput: string) => beginUserSubmission({
    userInput, modelLedAuto: true, projectRoot: '/repo', newDestination: () => true,
  })
  for (const first of ['First write draft.txt.', 'Put the summary in first.txt.']) {
    const result = turn(first + ' Put the count in second.txt. Write both only after my sign-off.')
    assert.equal(result.effectiveOperation, 'READ_ONLY')
  }
  assert.equal(turn('Create draft.txt. Create final.txt. Hold these two files until I sign off.').effectiveOperation, 'READ_ONLY')
  const previous = turn('First create draft.txt. Create final.txt. Do that after my sign-off.')
  assert.deepEqual(previous.outputStage, { first: 'draft.txt', pending: ['final.txt'], released: false })
  assert.equal(beginUserSubmission({ previous, userInput: 'What is my new task?', projectRoot: '/repo',
    modelLedAuto: true }).outputStage, undefined)
})

test('a temporal question or an operator hold cannot authorize a conditional output', () => {
  for (const userInput of [
    'When did you save the report in missing.txt?',
    'When you get my OK, save the entries from source.txt in missing.txt.',
    'When we agree on source.txt, save the entries in missing.txt.',
    'When I approve, save the report in missing.txt.',
    'When the count changes, tell me how many are in missing.txt.',
    'When the count changes, save the report in output.txt and tell me how many are in missing.txt.',
  ]) {
    const runtime = beginUserSubmission({ userInput, projectRoot: '/repo', modelLedAuto: true, newDestination: () => true })
    assert.ok(![runtime.directedArtifact?.destination].flat().includes('missing.txt'), userInput)
  }
})
