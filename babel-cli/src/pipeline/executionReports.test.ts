import assert from 'node:assert/strict'
import test from 'node:test'
import type { EvidenceBundle } from '../evidence.js'
import { writeValidatedExecutionReport } from './executionReports.js'
import { writeValidatedExecutionReport as legacyWrite } from '../stages/executorHelpers.js'

test('a publication error retains its real cause and never retries with a fabricated schema failure', () => {
  for (const write of [writeValidatedExecutionReport, legacyWrite]) {
    const error = Object.assign(new Error('fixture storage failure'), { code: 'EIO' })
    let writes = 0
    const evidence = { writeExecutionLog() { writes++; if (writes === 1) throw error } } as unknown as EvidenceBundle
    assert.throws(() => write(evidence, { status: 'ACTIVATION_REFUSED', reason: 'No execution requested', gate: 'ACTIVATION_GATE_FAIL' }, []),
      (thrown: unknown) => thrown === error)
    assert.equal(writes, 1)
  }
})

test('both report callers share one writer and invalid schemas retain the explicit failure report', () => {
  assert.equal(legacyWrite, writeValidatedExecutionReport)
  const recorded: unknown[] = []
  const evidence = { writeExecutionLog(report: unknown) { recorded.push(report) } } as unknown as EvidenceBundle
  writeValidatedExecutionReport(evidence, { status: 'invented' }, [])
  assert.equal(recorded.length, 1)
  assert.equal((recorded[0] as { status: string }).status, 'EXECUTION_HALTED')
})
