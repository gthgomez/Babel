import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tmpdir } from 'node:os'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatVerifierOwner, chatVerifierRequirements, freezeChatVerifierCandidate, chatVerifierCandidateCurrent, inspectChatVerifierCandidate, describeChatVerifierBindingFailure } from './chatVerifierContext.js'
import { inspectPhysicalWorkspace, capturePhysicalWorkspace } from '../evidence/revisionBoundReceipt.js'

test('requirements bind host owner, exact targeted selectors and current environment independently from receipts', () => {
  const owner = chatVerifierOwner({ projectRoot: tmpdir(), sessionId: 'session', taskId: 'task', contractHash: 'contract' })!
  assert.equal(owner.workspaceRoot, realpathSync.native(tmpdir()))
  const [record] = chatVerifierRequirements(owner, ['node --test "test/Alpha  beta.test.js"'], 'Fix the parser and run its targeted tests')
  assert.equal(record!.executionContext.taskId, 'task')
  assert.equal(record!.requiredScope, 'targeted')
  assert.ok(record!.executionContext.targetSelectors.includes('test/Alpha  beta.test.js'))
  assert.equal(chatVerifierRequirements(owner, ['node --test test/a.js'], 'Run the full suite')[0]!.requiredScope, 'full_suite')
  assert.deepEqual(chatVerifierRequirements(undefined, ['npm test'], 'fix'), [])
})

test('a verifier changing source cannot certify its pre-dispatch candidate', async () => {
  const { mkdtempSync,writeFileSync,rmSync }=await import('node:fs')
  const { join }=await import('node:path')
  const { freezeChatVerifierCandidate,chatVerifierCandidateCurrent }=await import('./chatVerifierContext.js')
  const root=mkdtempSync(join(tmpdir(),'babel-verifier-candidate-'))
  try {
    writeFileSync(join(root,'package.json'),'{"scripts":{"test":"node --test"}}\n')
    writeFileSync(join(root,'source.js'),'export const value=1;\n')
    const candidate=freezeChatVerifierCandidate(root);assert.ok(candidate)
    assert.equal(chatVerifierCandidateCurrent(root,candidate),true)
    writeFileSync(join(root,'source.js'),'export const value=2;\n')
    assert.equal(chatVerifierCandidateCurrent(root,candidate),false)
  } finally {rmSync(root,{recursive:true,force:true})}
})

test('default engine currency uses live bytes; explicit missing-currency test override remains fail closed', async () => {
  const { ChatEngine }=await import('./chatEngine.js')
  const { captureAndRecordVerifierReceipt }=await import('./chatEngineVerifierAdapter.js')
  const { mkdtempSync,writeFileSync,rmSync }=await import('node:fs');const {join}=await import('node:path')
  const {execFileSync}=await import('node:child_process');const root=mkdtempSync(join(tmpdir(),'babel-engine-currency-'))
  try {
    writeFileSync(join(root,'package.json'),'{"scripts":{"test":"node --test"}}\n');writeFileSync(join(root,'source.js'),'export const value=1;\n')
    for(const args of [['init','-q'],['add','--all'],['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture']])execFileSync('git',args,{cwd:root,windowsHide:true})
    const engine=new ChatEngine({ model: 'deepseek-v4-flash-openrouter',task:'Run npm test before completing.',projectRoot:root,requiredVerifierCommands:['npm test']})
    const host=engine as unknown as {currentVerifierOwner:()=>import('../executor/contracts.js').VerifierEvidenceOwner;parity:import('./chatEngineParityBridge.js').ParityRuntime;executedVerifierLedger:import('../evidence/chatRevisionBinding.js').BoundChatVerifierReceipt[];verifierReceiptCache:Map<string,never>;buildVerifierInput:()=>{currentWorkspaceRevisionHash?:string;currentReceiptRevisionHashes:Record<string,string>}}
    const receipt=await captureAndRecordVerifierReceipt({projectRoot:root,command:'npm test',exitCode:0,summary:'# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0',mutationPaths:['source.js'],sessionEvents:host.parity.sessionEvents,turnId:'fixture',ledger:host.executedVerifierLedger,cache:host.verifierReceiptCache,writeCount:1,verifierOwner:host.currentVerifierOwner()})
    assert.ok(receipt)
    assert.equal(host.buildVerifierInput().currentWorkspaceRevisionHash,receipt.boundRevision!.compositeTreeHash)
    engine.setTestWorkspaceRevisionHash(null)
    assert.equal(host.buildVerifierInput().currentWorkspaceRevisionHash,undefined)
    assert.deepEqual(host.buildVerifierInput().currentReceiptRevisionHashes,{})
  } finally {rmSync(root,{recursive:true,force:true})}
})


test('the dispatch fence detects a changed dependency, file mode and unavailable workspace', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-candidate-inputs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'source.js'), 'original')
  mkdirSync(join(root, 'node_modules'))
  const dependency = join(root, 'node_modules', 'input.js')
  writeFileSync(dependency, 'original')
  const candidate = freezeChatVerifierCandidate(root)
  assert.ok(candidate)
  writeFileSync(dependency, 'modified')
  assert.equal(chatVerifierCandidateCurrent(root, candidate), false)
  writeFileSync(dependency, 'original')
  assert.equal(chatVerifierCandidateCurrent(root, candidate), true)
  if (process.platform !== 'win32') {
    chmodSync(dependency, 0o700)
    assert.equal(chatVerifierCandidateCurrent(root, candidate), false)
  }
  writeFileSync(join(root, '.env'), '')
  assert.equal(freezeChatVerifierCandidate(root), null)
  assert.equal(chatVerifierCandidateCurrent(root, null), false)
})

test('unresolved ancestor Git metadata has a safe diagnostic and never becomes plain evidence', t => {
  const parent = mkdtempSync(join(tmpdir(), 'babel-binding-ancestor-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'project')
  mkdirSync(root)
  writeFileSync(join(root, 'source.js'), 'export const value = 1\n')
  const bound = inspectPhysicalWorkspace(root)
  assert.equal(bound.status, 'bound')
  assert.deepEqual(capturePhysicalWorkspace(root), bound.status === 'bound' ? bound.workspace : null)
  mkdirSync(join(parent, '.git'))
  assert.deepEqual(inspectPhysicalWorkspace(root), { status: 'unavailable', reason: 'git_identity_unresolved' })
  assert.equal(capturePhysicalWorkspace(root), null)
  assert.deepEqual(inspectChatVerifierCandidate(root), { candidate: null, reason: 'git_identity_unresolved' })
  const message = describeChatVerifierBindingFailure('git_identity_unresolved')
  assert.match(message, /ancestor.*consistent repository identity/)
  assert.equal(message.includes(parent), false)
  rmSync(join(parent, '.git'), { recursive: true })
  assert.equal(inspectChatVerifierCandidate(root).candidate !== null, true)
})
