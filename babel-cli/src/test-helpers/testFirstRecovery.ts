import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { ChatEngine } from '../agent/chatEngine.js'
import { prepareObjectiveSubmission, type ObjectiveAdmissionHost } from '../agent/chatEngineObjectiveAdmission.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust } from '../config/workspaceTrust.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import { recordToolProposed, recordToolTerminal } from '../agent/sessionEvents.js'
import type { ChatToolAction } from '../agent/chatToolDefinitions.js'
import type { ChatEngineActionExecutorHost } from '../agent/chatEngineContracts.js'
import type { ToolContext } from '../localTools.js'

export const checks = `import test from 'node:test'
import assert from 'node:assert/strict'
import { debit } from '../agent/balance.js'
import { label } from '../agent/display.js'

test('debit', () => assert.equal(debit(15, 7), 8))
test('label', () => assert.equal(label(8), '8 credits'))
`
export const before = {
  'balance.js': 'export function debit(n, by) { return n + by }\n',
  'display.js': 'export function label(n) { return String(n) }\n',
}
export const after = {
  'balance.js': 'export function debit(n, by) { return n - by }\n',
  'display.js': 'export function label(n) { return n + " credits" }\n',
}
export const suite = 'balances.mjs'
export const verify = { type: 'run_command', command: 'npm test' } as const
export const addTests = { type: 'write_file', path: suite, content: checks } as const
export const fixBalance = { type: 'write_file', path: 'balance.js', content: after['balance.js'] } as const
export const fixDisplay = { type: 'write_file', path: 'display.js', content: after['display.js'] } as const

export function fixture(t: TestContext, git = true, options: {
  task?: string
  script?: string
  requiredVerifierCommands?: string[]
  existing?: Record<string, string>
} = {}) {
  const storage = mkdtempSync(join(tmpdir(), 'babel-test-first-'))
  const root = join(storage, 'project')
  mkdirSync(root)
  const environment = {
    BABEL_LIVE: 'true', BABEL_RUNS_DIR: join(storage, 'runs'), BABEL_EXECUTION_PROFILE: 'dev_local',
    BABEL_STATE_DIR: join(storage, 'state'), BABEL_CONFIG_DIR: join(storage, 'config'),
    BABEL_ALLOW_HOST_FALLBACK: '1', BABEL_DRY_RUN: 'false', BABEL_DRY_RUN_SOURCE: 'session',
  }
  const original = Object.keys(environment).map(key => [key, process.env[key]] as const)
  let admitted: ChatEngine | undefined
  t.after(() => {
    admitted?.closeAdmissionStore()
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(storage, { recursive: true, force: true })
  })
  Object.assign(process.env, environment)
  for (const [path, contents] of Object.entries(before)) writeFileSync(join(root, path), contents)
  writeFileSync(join(root, 'other.js'), 'export const preserved = true\n')
  for (const [path, contents] of Object.entries(options.existing ?? {})) writeFileSync(join(root, path), contents)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: options.script ?? 'node --test ' + suite } }))
  if (git) {
    for (const args of [['init', '-q'], ['add', '--all'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']]) {
      execFileSync('git', args, { cwd: root, windowsHide: true })
    }
  }
  const task = options.task ?? 'Fix debit and the credit label. Add regression tests. Run npm test.'
  grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env)
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task, projectRoot: root, requiredVerifierCommands: options.requiredVerifierCommands ?? ['npm test'] })
  admitted = engine
  attachSessionAdmissionStore(engine)
  // Direct action tests still need the stream wrapper's durable attempt owner.
  engine['activateSubmissionGeneration'](1)
  const objective = prepareObjectiveSubmission(engine as unknown as ObjectiveAdmissionHost, { userInput: task })
  const claim = engine['admitCurrentSubmission'](1, task, {
    taskId: objective.taskId, taskClass: objective.submission.runtime.taskClass, attemptId: objective.attemptId,
  })
  assert.ok(claim)
  assert.equal(engine.admitUserSubmission({ userInput: task }, { model: 'fixture-model', provider: 'ollama' }, objective).status, 'committed')
  engine['initializeSubmissionControl'](1)
  const host = engine as unknown as ChatEngineActionExecutorHost & {
    executeOneAction: (action: ChatToolAction, context: ToolContext, callbacks: object, meta: object) => Promise<{ observation: string }>
  }
  const context: ToolContext = { agentId: 'test', runId: 'test', runDir: join(storage, 'runtime'), babelRoot: root, projectRoot: root }
  const run = async (action: ChatToolAction) => {
    const id = 'action-' + (++host._turnIndex)
    const identity = { turn_id: host.parity.turnId!, tool_call_id: id, tool_name: action.type }
    recordToolProposed(host.parity.sessionEvents, identity)
    const { observation } = await host.executeOneAction(action, context, {}, { index: host._turnIndex, idempotencyKey: id })
    const row = host.toolCallLog.at(-1)!
    const started = host.parity.sessionEvents.events.some(event => event.kind === 'tool_started' && event.tool_call_id === id)
    recordToolTerminal(host.parity.sessionEvents, { ...identity, ...(started
      ? { ...(row.exit_code !== undefined ? { exit_code: row.exit_code } : {}), content: observation, failed: !!row.error }
      : { cancelled: true, reason: 'pre_dispatch_denied_or_invalid', recovery_state: 'TOOL_NOT_STARTED' as const }) })
    return observation
  }
  const contents = (path: string) => readFileSync(join(root, path), 'utf8')
  const inspect = async () => {
    for (const path of Object.keys(before)) await run({ type: 'read_file', path })
  }
  return { root, run, host, inspect, contents }
}

export async function observedFailure(t: TestContext, git = true) {
  const project = fixture(t, git)
  await project.inspect()
  await project.run(addTests)
  const red = await project.run(verify)
  assert.equal(project.host.lastVerifierReceipt?.exit_code, 1, red)
  assert.deepEqual(project.host.workingState.recoveryGate?.reproduction?.remainingTargets.slice().sort(), Object.keys(before), red)
  return project
}

export async function ordinaryFailure(t: TestContext, git: boolean, sameFile = false, task?: string) {
  const project = fixture(t, git, {
    ...(task ? { task } : {}),
    existing: {
      [suite]: checks,
      ...(sameFile ? { 'display.js': after['display.js'] } : {}),
    },
  })
  const { run, inspect, host, contents } = project
  await inspect()
  const broken = 'export function debit(n, by) { return n + by + 1 }\n'
  const edit = await run({ type: 'write_file', path: 'balance.js', content: broken })
  assert.equal(contents('balance.js'), broken, edit)
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  assert.ok(host.workingState.recoveryGate, red)
  assert.equal(host.workingState.recoveryGate.reproduction, undefined)
  await inspect()
  return project
}

export const conditionalTask = 'Run npm test. If it fails, fix debit and the credit label and rerun it.'

export async function conditionalFailure(t: TestContext, setup = '', git = false, script?: string) {
  const project = fixture(t, git, { task: conditionalTask, existing: { [suite]: setup + checks }, ...(script ? { script } : {}) })
  await project.inspect()
  const red = await project.run(verify)
  assert.equal(project.host.lastVerifierReceipt?.exit_code, 1, red)
  assert.ok(project.host.lastVerifierReceipt.tests_failed, red)
  return project
}
