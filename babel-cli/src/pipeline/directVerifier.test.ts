import assert from 'node:assert/strict'
import test from 'node:test'
import { inferCommandOnlyNoModificationRequest, inferVerifierCommandFromTask } from './executorRecovery.js'

test('Deep shortcuts require a single active command, including for placeholder rewrites', () => {
  for (const task of [
    'Do not run node --test.',
    'Do not execute npm test.',
    'Never run node probe.cjs.',
    'Explain how to run npm test.',
    'Explain how to run node --test before completing.',
    'Example: Run npm test.',
    'Run npm test. Ask me first.',
    'Run npm test after I approve.',
    'Run npm test if the fixture is ready.',
    'Run npm test. Only run node --test.',
    'Run node --test and run npm test.',
    '> Run node --test special-check.mjs before completing.',
    'Run node --test a.test.mjs. Run node --test b.test.mjs.',
    'Run node --test a.test.mjs && npm test.',
    'Run node --test a.test.mjs before completing. Do not run tests.',
    'Run npm test before completing. Never run npm run test.',
  ]) {
    const request = task + '\nDo not modify files.'
    assert.equal(inferCommandOnlyNoModificationRequest(request), null, task)
    assert.equal(inferVerifierCommandFromTask(request), null, task)
  }
})

test('Deep preserves command-only and placeholder argv without a completion suffix', () => {
  for (const command of [
    'node --test special-check.mjs',
    'node --test "a  b.test.mjs"',
    'npm test -- --runInBand',
    'npm run test:unit',
    'npm run typecheck',
    'npm run build',
  ]) {
    const task = 'Run ' + command + '. Do not modify files.'
    assert.equal(inferCommandOnlyNoModificationRequest(task), command)
    assert.equal(inferVerifierCommandFromTask(task), command)
  }
  assert.equal(inferCommandOnlyNoModificationRequest('Verifier commands: node --test special-check.mjs\nDo not modify files.'), 'node --test special-check.mjs')
  assert.equal(inferCommandOnlyNoModificationRequest('Run node probe.cjs. Do not modify files.'), 'node probe.cjs')
  assert.equal(inferCommandOnlyNoModificationRequest('Run npm test if possible. Do not modify files.'), 'npm test')
})
