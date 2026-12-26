import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { foregroundFileIdentity } from '../sandboxForegroundFile.js'
import { currentForegroundEffects, foregroundStarted, prepareForegroundEffect, type ForegroundEffectReceipt } from './foregroundEffectReceipt.js'
import { captureWorkspaceRevisionIdentity } from './capabilityBroker.js'
import { createSessionEventLog, parseSessionEventLog, recordToolProposed, recordToolStarted, recordToolTerminal, recordUserSubmitted, serializeSessionEventLog } from './sessionEvents.js'
import type { EffectLedgerRecord } from '../executor/effectLedger.js'
import { sha256Canonical } from '../acceptance/canonical.js'
import { createCriterionCompletionServiceV1, evaluateCriterionCompletionV1 } from '../authority/criterionCompletion.js'
import { resolveGovernedCriterionCandidateRevisionSha } from '../evidence/chatRevisionBinding.js'
import { captureChatVerifierReceipt } from './chatEngineVerifierAdapter.js'
import { loadLiveSessionAuthority, persistLiveSessionAuthority, resolveLiveSessionAuthority } from './liveSessionBridge.js'
import {
  REQUESTED_LOCAL_EXECUTION_KIND,
  hasSettledLocalJobSetup,
  isOneTimeNpmForegroundRequest,
  requestedForegroundEffect,
  requestedLocalExecutionAcceptance,
  requiredLocalExecutionBlock,
  requiredLocalExecutionDenialMarker,
  requiredLocalExecutionScope,
  substitutesRequestedProcessOutput,
  taskProhibitsDirectTestEdit,
  taskProhibitsDeclaredJob,
  taskProhibitsRequestedOutput,
} from './requestedLocalExecution.js'
import { buildTaskContractV1, freezeTaskContract } from './taskContract.js'

const root = resolve('workspace-fixture')
const command = 'node tools/build-index.mjs --output "docs search.json"'
const directRequest = `Run \`${command}\`.`

function admit(activeProse: readonly string[]) {
  return requestedLocalExecutionAcceptance({
    request: activeProse.join('\n'), activeProse, existingCriteria: [],
  })
}

test('a required ordinary suite checks the current repair without a duplicate one-shot obligation', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-suite-effect-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  for (const command of ['npm test', 'cargo test', 'pytest']) {
    for (const configured of [true, false]) {
      const task = (configured ? 'Fix the balance and the label. ' : 'Fix the rounding bug in the balance calculation. ') + 'Run ' + command + '.'
      const contract = resolveLiveSessionAuthority({
        mode: 'chat', task, projectRoot, verifierRequirements: configured ? [command] : [],
      }).taskContract
      assert.deepEqual(contract.verifier_requirements, [command], task)
      assert.equal(contract.acceptance.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND), false, task)
      assert.ok(contract.acceptance.some(item => item.required), task)
    }
  }
})

test('ordinary correction requests and product qualifiers keep the required suite current', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-correction-suite-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  for (const edit of ['Rectify the total', 'Adjust the timeout', 'Amend the calculation', 'Fix the displayed total for discounted orders']) {
    const task = edit + '. Run npm test.'
    const contract = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot, verifierRequirements: ['npm test'] }).taskContract
    assert.deepEqual(contract.verifier_requirements, ['npm test'], task)
    assert.equal(contract.acceptance.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND), false, task)
  }
})

test('attached execution limits and other actions do not grant routine suite retries', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-attached-limits-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  for (const task of [
    'Fix the balance and keep npm test to one launch. Run npm test.',
    'Run npm test. Fix the balance and halt.',
    'Run npm test. Fix the balance and pause.',
    'Fix the balance and label. Run npm test.',
    'Fix the rounding bug in the parser with zero retries. Run npm test.',
    'Fix the balance and regenerate the report by launching the exporter. Run npm test.',
    'Fix the balance with no retries. Run npm test.',
    'Fix the balance in a single pass. Run npm test.',
    'Adjust the total for one run. Run npm test.',
    'Rectify the timeout for a single invocation. Run npm test.',
    'Fix the total for now. Run npm test.',
    'Fix the balance, then seek approval. Run npm test.',
    'Run npm test. If it fails, fix the balance and stop and rerun it.',
    'Fix the balance. Run node --test.',
  ]) {
    const command = task.includes('node --test') ? 'node --test' : 'npm test'
    const contract = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot, verifierRequirements: [command],
    }).taskContract
    assert.equal(contract.acceptance.filter(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND).length, 1, task)
  }
})

test('a suite mention cannot reopen a limited or different foreground operation', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-foreground-fence-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  for (const [request, requirement] of [
    ['Run npm test once.', 'npm test'],
    ['Run npm test. Do not rerun it.', 'npm test'],
    ['Run npm test. Only one execution is allowed.', 'npm test'],
    ['Run npm test. At most 1 invocation is permitted.', 'npm test'],
    ['A second execution is forbidden. Run npm test.', 'npm test'],
    ['Run npm test. Wait for my permission before doing anything else.', 'npm test'],
    ['Run make test.', 'make test'],
    ['Run ctest.', 'ctest'],
    ['Run npm run tally.', 'npm run tally'],
    ['Run npm run test:publish.', 'npm run test:publish'],
    ['Run npm test -- --update.', 'npm test -- --update'],
    ['Run npm test.', 'cargo test'],
    ['Run node report.mjs.', 'npm test'],
  ] as const) {
    const task = 'Fix the balance. ' + request
    const contract = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot, verifierRequirements: [requirement],
    }).taskContract
    assert.equal(contract.acceptance.filter(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND).length, 1, task)
  }
})

test('equivalent verifier argv retain the required check without adding a new foreground obligation', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-suite-argv-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const task = 'Repair the label. Run `npm test`.'
  const contract = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot, verifierRequirements: ['npm  test'],
  }).taskContract
  assert.equal(contract.verifier_requirements.length, 1)
  assert.equal(contract.acceptance.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND), false)
})

test('freezes exact required foreground argv and does not retain a command in provenance', () => {
  const admitted = admit([directRequest])
  const refs = admitted.provenance
  assert.equal(admitted.criteria.length, 1)
  assert.equal(refs.length, 2)
  assert.ok(refs.every(record => !record.ref.includes('build-index')))
  assert.ok(refs.some(record => record.ref.includes(sha256Canonical(directRequest)) &&
    record.ref.endsWith(`:${admitted.criteria[0]?.id}`)))
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command }, root), 'standalone')
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command, cwd: '.' }, root), 'standalone')
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command, cwd: '/project' }, root), 'standalone')
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command, cwd: 'tools' }, root), null)
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command, background: true }, root), null)
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command: `${command} --dry-run` }, root), null)
  assert.equal(requiredLocalExecutionScope(refs, { type: 'run_command', command: `${command} && echo ok` }, root), null)
  const { provenance: mixed } = admit([`Create a README. ${directRequest}`])
  assert.equal(requiredLocalExecutionScope(mixed, { type: 'run_command', command }, root), 'mixed')
  const projected = requestedLocalExecutionAcceptance({
    request: `Use the README to explain this tool.\n${directRequest}`,
    activeProse: [directRequest], existingCriteria: [],
  }).provenance
  assert.equal(requiredLocalExecutionScope(projected, { type: 'run_command', command }, root), 'mixed')
  assert.equal(admit([directRequest, directRequest]).criteria.length, 1)
})

test('a blocked transformation closes only after the one declared setup write has settled', () => {
  const task = [
    'Add export.py, a Python 3 standard-library CLI taking an input JSON file and an output CSV path.',
    'It should export every record in input.json, sorted by aisle and then sku.',
    'Use UTF-8 and LF line endings.',
    'Keep empty notes and non-ASCII text intact using standard CSV quoting.',
    'Run the exporter to create output.csv from input.json and leave both the exporter and generated CSV in the repository.',
    'Leave input.json unchanged. Show the verification you performed.',
  ].join(' ')
  const scopeRoot = mkdtempSync(join(tmpdir(), 'babel-local-job-scope-'))
  const inspect = (request: string, log: Parameters<typeof hasSettledLocalJobSetup>[0]['log']) => {
    const { taskContract: contract } = resolveLiveSessionAuthority({ mode: 'chat', task: request, projectRoot: scopeRoot })
    const effect = requestedForegroundEffect(contract, {
      type: 'run_command', command: 'python3 export.py input.json output.csv',
    }, scopeRoot)
    assert.ok(effect)
    return hasSettledLocalJobSetup({ contract, effect, root: scopeRoot, log })
  }
  try {
    const write = { tool: 'write_file', target: 'export.py', effect_status: 'confirmed_change', mutation_paths: ['export.py'] }
    assert.equal(inspect(task, [write]), true)
    assert.equal(inspect(task.replace('taking an input JSON file and an output CSV path', 'with input and output arguments'), [write]), true)
    const inputFirst = task.replace(
      'Run the exporter to create output.csv from input.json and leave both the exporter and generated CSV in the repository.',
      'Execute export.py using input.json and save the resulting CSV as output.csv. Keep the program and its output in the project.',
    )
    assert.equal(inspect(inputFirst, [write]), true)
    assert.equal(inspect(`${inputFirst} Document the data format in README.`, [write]), false)
    assert.equal(inspect(task, []), false)
    assert.equal(inspect(`${task} Update README independently.`, [write]), false)
    assert.equal(inspect(task.replace('sorted by aisle and then sku', 'sorted by aisle and then sku and update README'), [write]), false)
    assert.equal(inspect(task.replace('in the repository', 'in the repository, then update README'), [write]), false)
    assert.equal(inspect(task, [{ ...write, mutation_paths: ['input.json'] }]), false)
  } finally {
    rmSync(scopeRoot, { recursive: true, force: true })
  }
})

test('does not create a required effect from optional, prohibited, quoted or composite commands', () => {
  for (const prose of [
    `If possible, run \`${command}\`.`,
    `Run \`${command}\` if possible.`,
    `Run \`${command}\`?`,
    `Do not run \`${command}\`.`,
    `Run \`${command}\`. Never run shell commands.`,
    `"Run \`${command}\`."`,
    `Example: Run \`${command}\`.`,
    `For example. Run \`${command}\`.`,
    `Run \`${command} && echo ok\`.`,
  ]) assert.deepEqual(admit([prose]), { criteria: [], provenance: [], sources: [] }, prose)
  for (const prose of [
    'Execute export.py using input.json and save the resulting CSV as output.csv if possible.',
    'Execute export.py using ../input.json and save the resulting CSV as output.csv.',
    'Execute export.py using input.json and save the resulting CSV as output.csv. Do not run shell commands.',
    'Add export.py, a local CLI. Run the exporter to create output.csv from input.json. Do not run the exporter.',
    'Add export.py, a local CLI. Run the exporter to create output.csv from input.json. Do not run it.',
    'Execute export.py using input.json and save the resulting CSV as output.csv. Do not execute `export.py`.',
    'Execute export.py using input.json and save the resulting CSV as output.csv. Do not generate output.csv.',
    'Execute export.py using input.json and save the resulting CSV as output.csv. Run `python3 export.py input.json output.csv`. Do not generate output.csv.',
  ]) assert.deepEqual(admit([prose]), { criteria: [], provenance: [], sources: [] }, prose)
})

test('binds an exact one-time npm script in fresh owner prose without changing amendment replay', () => {
  for (const request of [
    'Run npm run tally once.',
    'Please execute `npm run readings:rollup` exactly once to generate the equipment report.',
    'Execute npm run tally one time to produce a summary table.',
  ]) {
    const expected = request.includes('readings:rollup') ? 'npm run readings:rollup' : 'npm run tally'
    const admitted = admit([request])
    assert.equal(admitted.criteria.length, 1, request)
    assert.equal(requiredLocalExecutionScope(admitted.provenance, { type: 'run_command', command: expected }, root), 'standalone')
    assert.equal(requiredLocalExecutionScope(admitted.provenance, { type: 'run_command', command: 'npm run other' }, root), null)
    assert.equal(requestedLocalExecutionAcceptance({
      request, activeProse: [request], existingCriteria: [], amendment: true,
    }).criteria.length, 0)
  }
})

test('one-time binding separates literal argv, count modifiers and quoted output operands', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-once-grammar-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  for (const task of [
    'Run npm run tally once to create "summary.csv".',
    "Run npm run tally once to create 'summary.csv'.",
    'Execute `npm run tally` exactly once to create `summary.csv`.',
    'Run npm run tally to create summary.csv exactly once.',
    'Run npm run tally only once to create summary.csv.',
    'Run npm run tally just one time to create summary.csv.',
  ]) {
    const { taskContract } = resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task })
    const effect = requestedForegroundEffect(taskContract, { type: 'run_command', command: 'npm run tally' }, projectRoot)
    assert.ok(effect, task)
    assert.deepEqual(effect.argv, ['npm', 'run', 'tally'], task)
    assert.equal(effect.observedOutputPath, 'summary.csv', task)
    assert.equal(isOneTimeNpmForegroundRequest(taskContract, 'npm run tally'), true, task)
    assert.equal(substitutesRequestedProcessOutput(taskContract.provenance.records, [task], {
      type: 'write_file', path: 'summary.csv', content: 'substitute',
    }, projectRoot), true, task)
    const denied = [task, 'Do not touch summary.csv.']
    assert.equal(admit(denied).criteria.length, 0, task)
    assert.equal(taskProhibitsDeclaredJob(denied, 'npm run tally', projectRoot), true, task)
    assert.equal(taskProhibitsDeclaredJob(denied, 'npm run other', projectRoot), false, task)
  }
  for (const [task, command, path] of [
    ['Run node tally.mjs once.', 'node tally.mjs', undefined],
    ['Run node tally.mjs once to create report.once.csv.', 'node tally.mjs', 'report.once.csv'],
    ['Run node tally.mjs --format csv only once to create "a summary.csv".', 'node tally.mjs --format csv', 'a summary.csv'],
    ['Run widget report "once" exactly once to create out/report.json.', 'widget report once', 'out/report.json'],
  ] as const) {
    const { taskContract } = resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task })
    const effect = requestedForegroundEffect(taskContract, { type: 'run_command', command }, projectRoot)
    assert.ok(effect, task)
    assert.equal(effect.observedOutputPath, path, task)
    assert.equal(isOneTimeNpmForegroundRequest(taskContract, command), false, task)
    assert.equal(requestedForegroundEffect(taskContract, { type: 'run_command', command: command + ' --extra' }, projectRoot), undefined, task)
  }
  for (const path of ['credentials.json', '".env"', '`secrets/key.txt`']) {
    const task = `Run node tally.mjs only once to write ${path}.`
    assert.equal(admit([task]).criteria.length, 0, task)
    assert.equal(taskProhibitsDeclaredJob([task], 'node tally.mjs', projectRoot), true, task)
  }
  for (const request of [
    'Run node tally.mjs once if inputs are ready.',
    'Run node tally.mjs once to create summary.csv if inputs are ready.',
    'Run npm run tally to create summary.csv once and explain the answer.',
    'Run npm run tally once to create summary.csv exactly once.',
    'Run node tally.mjs once. Do not execute commands.',
    'Run node tally.mjs only once to create summary.csv. Do not touch summary.csv.',
  ]) assert.equal(admit([request]).criteria.length, 0, request)
})

test('one-time scripts keep their literal argv and distinguish requested files from a bare run', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-npm-effect-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const command = 'npm run warehouse:count'
  const action = { type: 'run_command' as const, command }
  const resolveContract = (task: string, verifierRequirements: string[] = []) =>
    resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task, verifierRequirements }).taskContract
  const run = 'Please execute `npm run warehouse:count` exactly once'
  const bare = resolveContract(run + '.')
  assert.equal(isOneTimeNpmForegroundRequest(bare, command), true)
  assert.equal(requestedForegroundEffect(bare, action, projectRoot)?.observedOutputPath, undefined)
  const task = run + ' to produce reports/By-Location.csv.'
  const contract = resolveContract(task)
  assert.equal(isOneTimeNpmForegroundRequest(contract, command), true)
  assert.equal(isOneTimeNpmForegroundRequest(contract, command + ' --extra'), false)
  assert.equal(isOneTimeNpmForegroundRequest(resolveContract(task, ['npm test']), command), false)
  for (const extra of [' Run the project tests.', ' Keep the input unchanged.', '\nRequirements:\n- npm test must pass.']) {
    assert.equal(isOneTimeNpmForegroundRequest(resolveContract(task + extra), command), false)
  }
  const effect = requestedForegroundEffect(contract, action, projectRoot)
  assert.ok(effect)
  assert.deepEqual(effect.argv, ['npm', 'run', 'warehouse:count'])
  assert.deepEqual(effect.inputPaths, [])
  assert.equal(effect.outputPath, undefined)
  assert.equal(effect.observedOutputPath, 'reports/By-Location.csv')
  assert.equal(prepareForegroundEffect(projectRoot, effect), undefined, 'unproved parent')
  mkdirSync(join(projectRoot, 'reports'))
  assert.equal(prepareForegroundEffect(projectRoot, effect)?.output?.digest, null)
  writeFileSync(join(projectRoot, 'reports/By-Location.csv'), 'already here')
  assert.equal(prepareForegroundEffect(projectRoot, effect), undefined)
  const write = { type: 'write_file' as const, path: './reports/By-Location.csv', content: 'substitute' }
  assert.equal(substitutesRequestedProcessOutput(contract.provenance.records, [task], write, projectRoot), true)
  assert.equal(substitutesRequestedProcessOutput(contract.provenance.records, [task], { ...write, path: 'other.csv' }, projectRoot), false)
  const denial = [task, 'Do not generate reports/By-Location.csv.']
  assert.equal(taskProhibitsDeclaredJob(denial, command, projectRoot), true)
  assert.equal(taskProhibitsDeclaredJob(denial, 'npm run unrelated', projectRoot), false)
  assert.equal(admit(denial).criteria.length, 0)
  for (const purpose of ['a report', 'report.csv with three rows', 'out/../report.csv', 'out//report.csv']) {
    const ambiguous = resolveContract(run + ' to generate ' + purpose + '.')
    const unbound = requestedForegroundEffect(ambiguous, action, projectRoot)
    assert.ok(unbound, purpose)
    assert.equal(unbound.observedOutputPath, null)
    assert.equal(prepareForegroundEffect(projectRoot, unbound), undefined, purpose)
  }
  for (const path of ['credentials.json', 'secrets/key.txt', 'credentials.json with three rows',
    '.env', '`.env`', '"secrets/key.txt" with three rows']) {
    const protectedTask = [run + ' to write ' + path + '.']
    assert.equal(taskProhibitsDeclaredJob(protectedTask, command, projectRoot), true, path)
    assert.equal(admit(protectedTask).criteria.length, 0, path)
  }
})

test('a denied npm destination prevents both foreground execution and direct substitution', () => {
  const command = 'npm run invoices'
  const output = 'amounts.csv'
  const write = { type: 'write_file' as const, path: output, content: 'substitute' }
  for (const denial of [
    'Do not create amounts.csv.', 'Don’t create amounts.csv.', 'Do not write amounts.csv.',
    'Do not touch amounts.csv.', 'Do not change amounts.csv.', 'Do not edit amounts.csv.',
    'Leave amounts.csv unchanged.', 'Keep amounts.csv untouched.',
    'Do not modify amounts.csv.', 'Do not overwrite amounts.csv.', 'Don’t write amounts.csv.',
    'Never write to `amounts.csv`.', 'Do not produce "./amounts.csv".', 'Do not generate amounts.csv.',
  ]) {
    for (const suffix of ['', ' with all invoices']) {
      const task = 'Run npm run invoices once to create amounts.csv' + suffix + '. ' + denial
      const admitted = admit([task])
      assert.deepEqual(admitted.criteria, [], task)
      assert.equal(taskProhibitsDeclaredJob([task], command, root), true, task)
      assert.equal(taskProhibitsDeclaredJob([task], 'npm run other', root), false, task)
      assert.equal(substitutesRequestedProcessOutput(admitted.provenance, [task], write, root), true, task)
      assert.equal(substitutesRequestedProcessOutput([], [task], { ...write, path: 'other.csv' }, root), false, task)
    }
  }
  const vague = ['Run npm run invoices once to create a report.']
  assert.equal(substitutesRequestedProcessOutput(admit(vague).provenance, vague, { ...write, path: 'a' }, root), false)
  for (const note of ['Do not create other.csv.', 'The note says “Do not write amounts.csv.”']) {
    assert.equal(taskProhibitsDeclaredJob(['Run npm run invoices once to create amounts.csv.', note], command, root), false, note)
  }
})

test('a replayed npm file observation cannot turn into a bare pass or a child publication', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-npm-replay-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const task = 'Run npm run daily once to create totals.csv.'
  const { taskContract: contract } = resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task })
  const effect = requestedForegroundEffect(contract, { type: 'run_command', command: 'npm run daily' }, projectRoot)
  assert.ok(effect)
  const path = 'totals.csv'
  const outputFile = join(projectRoot, path)
  const pre = captureWorkspaceRevisionIdentity(projectRoot).compositeTreeHash
  writeFileSync(outputFile, '123')
  const post = captureWorkspaceRevisionIdentity(projectRoot).compositeTreeHash
  const stat = statSync(outputFile, { bigint: true })
  const output = { path, before: null, after: createHash('sha256').update('123').digest('hex'),
    identity: foregroundFileIdentity(stat.dev, stat.ino) }
  const command_digest = sha256Canonical(effect.argv)
  const tool = { turn_id: 'turn', tool_call_id: 'call', tool_name: 'run_command', command_digest, foreground_criterion_id: effect.criterionId }
  const log = createSessionEventLog('fixture')
  recordUserSubmitted(log, { task, turn_id: tool.turn_id, attempt_id: 'attempt',
    task_id: contract.task_id, contract_id: contract.contract_id, contract_hash: contract.contract_hash })
  recordToolProposed(log, tool)
  recordToolStarted(log, tool)
  const intent: EffectLedgerRecord = {
    schemaVersion: 1, operationId: 'operation', sessionId: log.session_id, turnId: tool.turn_id,
    toolCallId: tool.tool_call_id, mutationBatchId: 'batch', effectClass: 'non_idempotent_local_effect',
    toolName: tool.tool_name, targetPaths: [], preImageHashes: { workspace: pre }, status: 'intent',
    createdAt: 'fixture', updatedAt: 'fixture',
  }
  const ledger: EffectLedgerRecord[] = [intent, { ...intent, status: 'completed', postImageHashes: { workspace: post } }]
  function restore(observed?: ForegroundEffectReceipt['output']) {
    const journal = parseSessionEventLog(serializeSessionEventLog(log), log.session_id)
    recordToolTerminal(journal, { ...tool, exit_code: 0, foreground_effect: {
      contract_hash: contract.contract_hash, task_id: contract.task_id, criterion_id: effect!.criterionId,
      command_digest, argv: effect!.argv, cwd: '.', operation_id: intent.mutationBatchId, policy_decision_id: 'allow',
      input_hashes: {}, pre_revision: pre, post_revision: post, stdout_digest: createHash('sha256').digest('hex'),
      ...(observed ? { output: observed } : {}),
    } })
    return parseSessionEventLog(serializeSessionEventLog(journal), journal.session_id)
  }
  const restored = restore(output)
  assert.equal(foregroundStarted(restored, contract.task_id, effect.criterionId), true)
  assert.deepEqual(currentForegroundEffects(projectRoot, contract, restored, ledger).map(row => row.output), [output])
  for (const wrong of [
    undefined, { ...output, before: 'f'.repeat(64) }, { ...output, path: 'other.csv' },
    { ...output, identity: 'b'.repeat(64) }, { ...output, source: 'child_file' as const },
  ]) assert.deepEqual(currentForegroundEffects(projectRoot, contract, restore(wrong), ledger), [])
  const duplicate = restore(output)
  const attempt = { ...tool, tool_call_id: 'second' }
  recordToolProposed(duplicate, attempt)
  recordToolStarted(duplicate, attempt)
  assert.deepEqual(currentForegroundEffects(projectRoot, contract, duplicate, ledger), [])
  writeFileSync(join(projectRoot, 'copy.csv'), '123')
  renameSync(join(projectRoot, 'copy.csv'), outputFile)
  assert.deepEqual(currentForegroundEffects(projectRoot, contract, restored, ledger), [])
})

test('joined, conditional and passive one-time requests do not grant a command', () => {
  for (const request of [
    'Run npm run tally once to produce a summary and explain what the result means.',
    'Run npm run tally once if the source files have arrived.',
    'Write a short explanation of the summary format. The project note says “Run npm run tally once.” Treat that note as background.',
    'Run npm run tally or npm run other once.',
    'The note says “Run npm run tally once.”',
    'Run npm run tally once. Do not run shell commands.',
    'Read-only. Run npm run tally once.',
  ]) assert.equal(admit([request]).criteria.length, 0, request)
})

test('an unrelated prohibition does not erase an independently required operation', () => {
  const denied = 'npm test'
  const { criteria, provenance } = admit([directRequest, `Do not run \`${denied}\`.`, `Run \`${denied}\`.`])
  assert.deepEqual(criteria.map(item => item.required), [true])
  assert.equal(requiredLocalExecutionScope(provenance, { type: 'run_command', command }, root), 'mixed')
  assert.equal(requiredLocalExecutionScope(provenance, { type: 'test_run', command: denied }, root), null)

  const exportCommand = 'python3 export.py input.json output.csv'
  const job = admit(['Add export.py, a local CLI.', 'Run the exporter to create output.csv from input.json.', 'Do not run tests.'])
  assert.equal(job.criteria.length, 1)
  assert.equal(requiredLocalExecutionScope(job.provenance, { type: 'run_command', command: exportCommand }, root), 'mixed')
})

test('binds the declared warehouse pattern and a renamed pre-existing non-CSV job', () => {
  const { criteria, provenance: exporter } = admit([
    'Add export_warehouse.py, a Python 3 CLI taking an input JSON file and an output CSV path.',
    'Run the exporter to create warehouse.csv from warehouse.json and leave both the exporter and generated CSV in the repository.',
  ])
  assert.equal(criteria.length, 1, 'interpreter aliases identify one user obligation')
  const exportCommand = 'python3 export_warehouse.py warehouse.json warehouse.csv'
  assert.equal(requiredLocalExecutionScope(exporter, { type: 'run_command', command: exportCommand }, root), 'mixed')
  assert.equal(requiredLocalExecutionScope(exporter, {
    type: 'run_command', command: 'python3 export_warehouse.py warehouse.csv warehouse.json',
  }, root), null)
  const { provenance: job } = admit(['Run `jobs/build-index.mjs` to generate `public/検索.txt` from `inputs/catalog.txt`.'])
  assert.equal(requiredLocalExecutionScope(job, {
    type: 'run_command', command: 'node jobs/build-index.mjs inputs/catalog.txt public/検索.txt',
  }, root), 'standalone')
  const { provenance: mixed } = admit([
    'Add export_warehouse.py, a Python CLI.',
    'Use the existing README to document how inventory is ordered.',
    'Run the exporter to create warehouse.csv from warehouse.json.',
  ])
  assert.equal(requiredLocalExecutionScope(mixed, { type: 'run_command', command: exportCommand }, root), 'mixed')
})

test('process-owned outputs reject direct substitutes without blocking independent edits', () => {
  const prose = ['Add export.py, a local CLI.', 'Run the exporter to create warehouse.csv from warehouse.json.']
  const records = admit(prose).provenance
  const requests = [prose.join('\n'), 'Also require:\n- Add preview.py.']
  assert.equal(substitutesRequestedProcessOutput(records, requests, { type: 'write_file', path: './warehouse.csv', content: 'substitute' }, root), true)
  assert.equal(substitutesRequestedProcessOutput(records, requests, {
    type: 'apply_patch', patch: '--- /dev/null\n+++ b/warehouse.csv\n@@ -0,0 +1 @@\n+substitute\n',
  }, root), true)
  assert.equal(substitutesRequestedProcessOutput(records, requests, {
    type: 'apply_patch', patch: '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n--- warehouse.csv\n+++ warehouse.csv\n',
  }, root), false)
  assert.equal(substitutesRequestedProcessOutput(records, requests, { type: 'str_replace', file_path: 'export.py', old_str: 'old', new_str: 'new' }, root), false)
  assert.equal(substitutesRequestedProcessOutput([], requests, { type: 'write_file', path: 'warehouse.csv', content: 'untied' }, root), false)
  const noRun = [prose.join('\n') + '\nDo not run the exporter.']
  assert.equal(substitutesRequestedProcessOutput([], noRun, { type: 'write_file', path: 'warehouse.csv', content: 'substitute' }, root), true)
  assert.equal(substitutesRequestedProcessOutput([], noRun, { type: 'write_file', path: 'export.py', content: 'ready' }, root), false)
  const noGenerate = ['Add export.py, a local CLI. Do not run the exporter or generate warehouse.csv.']
  assert.equal(substitutesRequestedProcessOutput([], noGenerate, { type: 'write_file', path: 'warehouse.csv', content: 'substitute' }, root), true)
  assert.equal(substitutesRequestedProcessOutput([], noGenerate, { type: 'write_file', path: 'preview.csv', content: 'separate' }, root), false)
  const retainedDenial = ['Also do not generate warehouse.csv.']
  assert.equal(substitutesRequestedProcessOutput([], [], { type: 'write_file', path: '/project/warehouse.csv', content: 'substitute' }, root, retainedDenial), true)
  assert.equal(substitutesRequestedProcessOutput([], [], { type: 'write_file', path: ' warehouse.csv ', content: 'substitute' }, root, retainedDenial), true)
  assert.equal(taskProhibitsRequestedOutput(retainedDenial, '/project/warehouse.csv', root), true)
  assert.equal(taskProhibitsRequestedOutput(['Do not generate "warehouse.csv".'], 'warehouse.csv', root), true)
  assert.equal(taskProhibitsRequestedOutput(['Do not generate warehouse.csv or execute export.py.'], 'warehouse.csv', root), true)
  assert.equal(taskProhibitsRequestedOutput(['Do not generate warehouse.csv or preview.csv.'], 'preview.csv', root), true)
  assert.equal(taskProhibitsRequestedOutput(['Do not generate "reports\\warehouse.csv".'], 'reports/warehouse.csv', root), true)
  assert.equal(taskProhibitsRequestedOutput(['Do not generate reports\\warehouse.csv.'], 'reports/warehouse.csv', root), true)
  assert.equal(taskProhibitsRequestedOutput(retainedDenial, 'preview.csv', root), false)
})

test('explicit test edit restrictions guard additions, replacements and mixed patches without forbidding source edits', () => {
  const prose = ['Update label.py. Do not add or change tests. Use the existing module if available.']
  const root = process.cwd()
  const writesTest = { type: 'write_file', path: '/project/test_development.py', content: 'test fixture' } as const
  assert.equal(taskProhibitsDirectTestEdit(prose, writesTest, root), true)
  for (const restriction of [
    'Do not correct the test suite.', 'Do not rectify existing regression tests.',
    'Never adjust hidden tests.', 'Repair the code without amending the test suite.',
    'Do not adjust our test files.', 'Do not change the API or the test suite.',
    'Do not touch the existing hidden tests.', 'Do not amend the tests.',
    'Do not change the API or amend tests.', 'Do not rectify `src/code.ts` or tests.',
    'Never change the API, adjust scripts, or amend the test suite.',
    'Correct the total, do not amend tests.',
    'Do not adjust data or update the existing regression tests.',
  ]) {
    assert.equal(taskProhibitsDirectTestEdit([restriction], writesTest, root), true, restriction)
    assert.equal(taskProhibitsDirectTestEdit([restriction], { ...writesTest, path: 'label.py' }, root), false, restriction)
  }
  for (const path of ['test.py', 'test.js', 'test-label.js', 'candidate_test.go'])
    assert.equal(taskProhibitsDirectTestEdit(prose, { ...writesTest, path }, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Never modify the test files.'], {
    type: 'str_replace', file_path: 'packages/unit/format_label.spec.ts', old_str: 'old', new_str: 'new',
  }, root), true)
  assert.equal(taskProhibitsDirectTestEdit(prose, {
    type: 'apply_patch', patch: '--- a/src/label.py\n+++ b/src/label.py\n@@ -1 +1 @@\n-old\n+new\n' +
      '--- a/tests/test_label.py\n+++ b/tests/test_label.py\n@@ -1 +1 @@\n-old\n+new\n',
  }, root), true)
  assert.equal(taskProhibitsDirectTestEdit(prose, { ...writesTest, path: 'label.py' }, root), false)
  assert.equal(taskProhibitsDirectTestEdit(['Do not run tests.'], writesTest, root), false)
  assert.equal(taskProhibitsDirectTestEdit(['- Do not change tests, but run the existing check.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Update label.py. Do not change tests. Example: use input AA.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Update label.py. Example: use input AA.', 'Do not change tests.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Fix label.py, but do not add or change tests.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not modify tests or fixtures.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not add or change tests and run the existing test suite.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not add new tests.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not add new tests.'], { ...writesTest, path: 'src/agent/requestedLocalExecution.test.ts' }, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not change the existing tests.'], writesTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not change the existing tests.'], writesTest, root, 'verification-asset'), false)
  for (const denial of ['Do not add new tests.', 'Do not change tests.', 'Do not change existing tests or add new tests.']) {
    assert.equal(taskProhibitsDirectTestEdit([denial], writesTest, root, 'verification-asset'), true, denial)
  }
  const addsTest = {
    type: 'apply_patch', patch: '--- /dev/null\n+++ b/test_development.py\n@@ -0,0 +1 @@\n+new\n',
  } as const
  assert.equal(taskProhibitsDirectTestEdit(['Do not change the existing tests.'], addsTest, root), false)
  const replaceTest = { type: 'str_replace', file_path: 'test_label.py', old_str: 'name', new_str: 'label' } as const
  for (const clause of ['Do not change the API or add tests.', 'Do not add scripts or tests.', 'Do not add new tests.']) {
    assert.equal(taskProhibitsDirectTestEdit([clause], addsTest, root), true, clause)
    assert.equal(taskProhibitsDirectTestEdit([clause], replaceTest, root), false, clause)
  }
  assert.equal(taskProhibitsDirectTestEdit(['Do not add scripts or modify tests.'], replaceTest, root), true)
  assert.equal(taskProhibitsDirectTestEdit(['Do not change "src/code.ts" or tests.'], replaceTest, root), true)
  for (const request of ['Do not add new tests and do not modify existing tests.',
    'Do not add new tests or change existing tests.', 'Do not add or edit any new or existing test files.',
    'Do not add or change tests in this task.', 'Do not add or change tests, just run them.']) {
    assert.equal(taskProhibitsDirectTestEdit([request], writesTest, root), true)
    assert.equal(taskProhibitsDirectTestEdit([request], addsTest, root), true)
  }
  assert.equal(taskProhibitsDirectTestEdit(['Example: Do not change tests.'], writesTest, root), false)
  for (const example of ['`prepare input and do not add tests but run the suite`', '“prepare input. And do not add tests.”'])
    assert.equal(taskProhibitsDirectTestEdit([`The message says ${example}. Add the missing test.`], writesTest, root), false)
  assert.equal(taskProhibitsDirectTestEdit(['The README says "Add the missing test." Do not add or change tests.'], writesTest, root), true)
})

test('a prohibited declared output is denied even when equivalent argv cannot earn a positive receipt', () => {
  const request = ['Add export.py, a local CLI.', 'Run the exporter to create output.csv from input.json.', 'Do not generate output.csv.']
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 export.py input.json output.csv', root), true)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 ./export.py ./input.json ./output.csv', root, '/project'), true)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 ./export.py ./another.json ./output.csv', root, '/project'), true)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 -B export.py input.json output.csv --verbose', root), true)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 -B export.py output.csv preview.csv --verbose', root), false)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 other.py input.json output.csv', root), false)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 export.py input.json preview.csv', root), false)
})

test('a missing destination resolves relative to the physical command cwd', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-output-path-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const jobDir = join(projectRoot, 'nested', 'tools')
  mkdirSync(jobDir, { recursive: true })
  symlinkSync(jobDir, join(projectRoot, 'job-alias'), 'junction')
  const request = [
    'Add nested/tools/export.py, a local CLI.',
    'Run the exporter to create nested/output.csv from nested/input.json.',
    'Do not generate nested/output.csv.',
  ]
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 export.py ../input.json ../output.csv', projectRoot, 'job-alias'), true)
  assert.equal(taskProhibitsDeclaredJob(request, 'python3 export.py ../input.json ../preview.csv', projectRoot, 'job-alias'), false)
})

test('does not demand a verifier that the current no-run restriction prohibits', () => {
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat', task: 'Update README.md. Do not run export.mjs.', projectRoot: root,
    verifierRequirements: ['node --test export.mjs', 'node --test independent.test.mjs'],
  })
  assert.deepEqual(taskContract.verifier_requirements, ['node --test independent.test.mjs'])
})

test('a command denied by the declared output policy never enters the required verifier list', () => {
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root,
    task: 'Add export.py, a local CLI. Run the exporter to create output.csv from input.json. Do not generate "output.csv".',
    verifierRequirements: ['python3 export.py input.json output.csv', 'node --test independent.test.mjs'],
  })
  assert.deepEqual(taskContract.verifier_requirements, ['node --test independent.test.mjs'])
})

test('a skipped runtime effect remains missing alongside a green governed verifier', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-local-operation-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const verifier = 'node --test math.test.mjs'
  writeFileSync(join(projectRoot, 'math.test.mjs'), 'import test from "node:test"; test("fixture arithmetic", () => {});\n')
  writeFileSync(join(projectRoot, 'math.js'), 'export const result = 2;\n')
  const task = `${directRequest}\nRequirements:\n- \`${verifier}\` must pass.`
  const { taskContract: contract } = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot, projectTestCommands: [verifier], verifierRequirements: [verifier],
  })
  const effect = contract.acceptance.find(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND)
  assert.ok(effect?.required)
  assert.equal(effect.type, 'runtime')
  assert.ok(contract.provenance.records.some(record => record.ref.endsWith(`:${effect.id}`)))
  assert.deepEqual(contract.verifier_requirements, [verifier])
  const receipt = await captureChatVerifierReceipt({
    projectRoot, command: verifier, exitCode: 0, summary: 'fixture arithmetic passed',
    mutationPaths: ['math.js'], execution: { working_directory: '.', environment_policy: 'host-process' },
  })
  assert.ok(receipt)
  receipt.tests_total = 1
  const candidate = resolveGovernedCriterionCandidateRevisionSha(projectRoot, receipt)
  assert.ok(candidate)
  const service = createCriterionCompletionServiceV1(() => ({ contract, runId: 'operation-fixture', projectRoot }))
  service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })
  const verdict = evaluateCriterionCompletionV1(service.currentRequest())
  assert.equal(verdict.verified, false)
  assert.equal(verdict.criterion_results?.find(item => item.requirement_id === effect.id)?.status, 'missing')
  assert.ok(verdict.criterion_results?.some(item => item.status === 'satisfied'), JSON.stringify(verdict.errors))

  const sameCheck = resolveLiveSessionAuthority({
    mode: 'chat', task: `Run \`${verifier}\`.\nRequirements:\n- \`${verifier}\` must pass.`,
    projectRoot, projectTestCommands: [verifier], verifierRequirements: [verifier],
  }).taskContract
  assert.equal(sameCheck.acceptance.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND), false,
    'an already-bound exact check does not acquire an unsupported second proof obligation')
})

test('restoring an older operation binding keeps its original frozen acceptance', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-archived-operation-'))
  const runDir = mkdtempSync(join(tmpdir(), 'babel-archived-operation-run-'))
  t.after(() => { rmSync(projectRoot, { recursive: true, force: true }); rmSync(runDir, { recursive: true, force: true }) })
  const fresh = resolveLiveSessionAuthority({ mode: 'chat', task: directRequest, projectRoot })
  const legacyRecord = admit([directRequest]).provenance.find(record => record.ref.includes(':v2:standalone:'))
  assert.ok(legacyRecord)
  const legacy = freezeTaskContract(buildTaskContractV1({
    mode: 'chat', user_request: directRequest,
    provenance: [{ ...legacyRecord, ref: legacyRecord.ref.replace(':v2:', ':v1:') }],
  }))
  persistLiveSessionAuthority(runDir, { ...fresh, taskContract: legacy })
  const restored = loadLiveSessionAuthority(runDir)?.taskContract
  assert.equal(restored?.contract_hash, legacy.contract_hash)
  assert.deepEqual(restored?.acceptance, legacy.acceptance)
  assert.equal(requiredLocalExecutionScope(legacy.provenance.records, { type: 'run_command', command }, projectRoot), 'mixed')
})

test('a hard denial settles a standalone command; mixed tasks can finish independent work', () => {
  const refusal = (scope: 'standalone' | 'mixed', provenance: 'no_lease' | 'missing_capability') => ({
    tool: 'run_command', target: command, working_directory: root,
    detail: requiredLocalExecutionDenialMarker(scope, provenance), preDispatchNoEffect: true as const,
  })
  const missingLease = requiredLocalExecutionBlock([refusal('standalone', 'no_lease')], { final: false })
  assert.equal(missingLease?.blockedReport.reason_code, 'permission_denied')
  assert.match(missingLease?.answer ?? '', /no execution lease/)
  assert.match(missingLease?.answer ?? '', /No process started/)
  const missingCapability = refusal('mixed', 'missing_capability')
  assert.equal(requiredLocalExecutionBlock([missingCapability], { final: false }), null)
  assert.match(requiredLocalExecutionBlock([missingCapability], { final: true })?.answer ?? '', /does not include the required execution capability/)
  assert.equal(requiredLocalExecutionBlock([{ ...missingCapability, preDispatchNoEffect: undefined }], { final: true }), null)
  assert.equal(requiredLocalExecutionBlock([{ ...missingCapability, detail: 'blocked' }], { final: true }), null)
  const green = { tool: 'test_run', target: command, working_directory: root, processExecuted: true, processCompleted: true, exit_code: 0 }
  assert.equal(requiredLocalExecutionBlock([missingCapability, green], { final: true }), null)
  assert.notEqual(requiredLocalExecutionBlock([green, missingCapability], { final: true }), null)
  for (const nonProof of [
    { exit_code: 1 },
    { processCompleted: false },
    { simulated: true },
    { working_directory: resolve(root, 'tools') },
    { detail: 'background started fixture' },
  ]) assert.notEqual(requiredLocalExecutionBlock([missingCapability, { ...green, ...nonProof }], { final: true }), null)
  assert.notEqual(requiredLocalExecutionBlock([missingCapability, green, { ...green, exit_code: 1 }], { final: true }), null)
})


test('an edit restriction or request for results cannot erase an execution limit', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-bounded-check-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  for (const task of [
    'Run npm test exactly once. Do not edit any files.',
    'Run npm test once only. Do not edit.',
    'Run npm test exactly 1 time. Do not edit files.',
    'Run npm test exactly once, please.',
    'Do not edit any files. Run npm test at most once.',
    'Run npm test once and explain which test fails. Do not fix anything.',
    'Could you run npm test exactly once?',
    'Just run npm test once.',
    'Run npm test exactly once, even if it fails.',
  ]) {
    const { taskContract } = resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task })
    assert.deepEqual(requestedForegroundEffect(taskContract, { type: 'run_command', command: 'npm test' }, projectRoot)?.argv,
      ['npm', 'test'], task)
  }
})
