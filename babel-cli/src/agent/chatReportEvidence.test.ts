import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hashFinalRevisionFile } from '../authority/finalRevision.js'
import { recordEffectIntent, recordEffectTerminal } from '../executor/effectLedger.js'
import { priorEditReport, unsupportedObservation } from './chatReportEvidence.js'
import { createThreadEventLog, recordAssistantToolCalls } from './threadEventLog.js'
import { projectFileRead } from './codingLoop/readWindow.js'
import { ResponseEvidenceRetry } from './chatResponseEvidence.js'

test('prior edits require a settled write and cannot vouch for later contents or another path', t => {
  const root = mkdtempSync(join(tmpdir(), 'report-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const name = 'phase.txt'
  const path = join(root, name)
  const content = 'scheduled\n'
  const eventLog = createThreadEventLog()
  recordAssistantToolCalls(eventLog, 'original', 'Writing', [{ id: 'write', type: 'function',
    function: { name: 'write_file', arguments: JSON.stringify({ path: name, content }) } }])
  const host = { engineRunDir: root, options: { projectRoot: root }, toolCallLog: [],
    parity: { eventLog, turnId: 'next', sessionEvents: { session_id: 'session' } },
  } as unknown as Parameters<typeof priorEditReport>[0]
  writeFileSync(path, 'draft\n')
  const intent = recordEffectIntent({ runDir: root, sessionId: 'session', turnId: 'original', toolCallId: 'write',
    mutationBatchId: 'batch', effectClass: 'reconcilable_mutation', toolName: 'write_file',
    targetPaths: [path], preImageHashes: { [path]: hashFinalRevisionFile(root, name)! }, intendedContent: content })
  const report = 'I changed phase.txt to scheduled.'
  assert.deepEqual(priorEditReport(host, report), {})
  writeFileSync(path, content)
  recordEffectTerminal(root, intent, { status: 'completed', postImageHashes: { [path]: hashFinalRevisionFile(root, name)! } })
  writeFileSync(path, 'delayed\n')
  assert.equal(priorEditReport(host, report).supportedPath, name)
  assert.equal(priorEditReport(host, 'I changed phase.txt from draft to scheduled.').supportedPath, name)
  assert.ok(priorEditReport(host, 'I changed phase.txt from closed to scheduled.').discrepancy)
  assert.ok(priorEditReport(host, 'The edit put closed in phase.txt.').discrepancy)
  assert.ok(priorEditReport(host, 'The edit set phase.txt to delayed.').discrepancy)
  assert.ok(priorEditReport(host, 'phase.txt contains scheduled.').discrepancy)
  const read = projectFileRead(name, { stdout: 'delayed\n', exit_code: 0, stderr: '' })
  host.toolCallLog.push({ index: 0, target: name, tool: 'read_file', readCoverage: read.coverage, read_revision_hash: read.digest })
  assert.deepEqual(priorEditReport(host, 'phase.txt contains delayed.'), {})
  assert.ok(priorEditReport(host, report + ' It now contains scheduled.').discrepancy)
  assert.equal(priorEditReport(host, report + ' It now contains delayed.').supportedPath, name)
  assert.ok(priorEditReport(host, 'phase.txt contains scheduled.').discrepancy)
  const retry = new ResponseEvidenceRetry()
  assert.equal(retry.inspect({ answer: report + ' I edited other.txt.', receipt: null, ledger: [],
    hasConfirmedMutation: false, supportedHistoryPath: name, turn: 0, maxTurns: 3 })?.kind, 'retry')
})

test('numeric observations distinguish supplied data from unsupported measurements', () => {
  assert.equal(unsupportedObservation('Compute eight squared.', 'The actual result is 64.'), undefined)
  assert.ok(unsupportedObservation('Describe the sign: "Keep off the grass."', 'Result: 94.', true))
  assert.ok(unsupportedObservation('Read the trace for run 317.', 'Measured output: 31.'))
  assert.equal(unsupportedObservation('The trace shows 31.', 'Observed value: 31.'), undefined)
  assert.equal(unsupportedObservation('Compute six times seven.', 'The answer is 42.'), undefined)
  assert.equal(unsupportedObservation('Explain the error.', 'I have no observed result.'), undefined)
})

test('a repeated rejected interpretation is not validated by an unavailable second review', () => {
  const retry = new ResponseEvidenceRetry()
  const evidence = { receipt: null, ledger: [], hasConfirmedMutation: false, maxTurns: 4 }
  assert.equal(retry.inspect({ ...evidence, answer: 'Discard the parcel.', turn: 0,
    translationDiscrepancy: 'The requested action is different.' })?.kind, 'retry')
  assert.equal(retry.inspect({ ...evidence, answer: 'Discard the parcel', turn: 1 })?.kind, 'fail')
})

test('a self-contained result does not imply an external measurement', () => {
  assert.equal(unsupportedObservation('What is the result of eleven times six?', '66'), undefined)
})
