import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { matchingOutputLine } from './requested-output-line.js'
import { frozenExactForegroundCommands } from './requestedLocalExecution.js'
import type { ForegroundEffectReceipt } from './foregroundEffectReceipt.js'

const run = 'Run export.mjs to create summary.txt from lanes.csv.'
const inline = ' Make sure summary.txt contains exactly the line "Total: 10".'
const named = '\nRequirements:\n- summary.txt must contain exactly the line "Total: 10".'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

test('both literal forms bind only to the one original operation and its captured bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-line-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const tail of [inline, named]) {
    const contract = resolveLiveSessionAuthority({ mode: 'chat', projectRoot: root, task: run + tail }).taskContract
    assert.equal(contract.acceptance.length, 2)
    assert.deepEqual([...frozenExactForegroundCommands(contract).keys()], ['node export.mjs lanes.csv summary.txt'])
    const [line, job] = contract.acceptance
    assert.ok(line && job)
    assert.match(line.verification.target!, /^foreground-line:v1:/)
    const output = { source: 'child_file' as const, path: 'summary.txt', before: null, after: sha('Total: 10\n') }
    const effect: ForegroundEffectReceipt = {
      contract_hash: contract.contract_hash, task_id: contract.task_id, criterion_id: job.id, cwd: '.',
      operation_id: 'op', command_digest: 'command', policy_decision_id: 'decision', input_hashes: {},
      pre_revision: 'before', post_revision: 'after', argv: ['node', 'export.mjs', 'lanes.csv', 'summary.txt'],
      stdout_digest: sha(''), output,
    }
    for (const ending of ['', '\n', '\r\n']) {
      const exact = { ...output, after: sha('Total: 10' + ending) }
      assert.equal(matchingOutputLine(contract, job, { ...effect, output: exact }), line)
    }
    const { source: _source, ...snapshot } = output
    for (const other of [
      { contract_hash: 'another' }, { criterion_id: 'another' }, { task_id: 'another' },
      { output: snapshot }, { output: { ...output, before: sha('prior') } },
      { output: { ...output, path: 'other.txt' } },
      ...['Total: -10', 'Total: 10 ', 'Total: 10\n\n', 'Total: 10\nextra'].map(text => ({ output: { ...output, after: sha(text) } })),
    ]) assert.equal(matchingOutputLine(contract, job, { ...effect, ...other }), undefined)
  }
})

test('additional prose, conflicting paths, escapes and ambiguous values retain their original obligations', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-extra-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const tail of [
    named + '\n- Do not include notes.', inline + ' Also sort the file.',
    inline.replace('summary.txt', 'different.txt'), inline.replace('10', '10\\nextra'),
    inline.replace('10', '10" or "11'), named.replace('exactly the line', 'a line like'),
  ]) {
    const contract = resolveLiveSessionAuthority({ mode: 'chat', projectRoot: root, task: run + tail }).taskContract
    assert.equal(contract.acceptance.some(row => row.verification.target?.startsWith('foreground-line:')), false, tail)
  }
})
