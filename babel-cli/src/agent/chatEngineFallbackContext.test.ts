import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatEngine } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import { compileChatStack } from './chatStackCompile.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import type { ToolStreamEvent } from '../runners/base.js'

// Capture the serialized production receiver body, not the request-builder arguments.
class CapturingRunner extends DeepInfraApiRunner {
  readonly bodies: Array<{ messages: Array<{ role: string; content: string }> }> = []
  failRaw = false
  nativeFailures = 0
  announceNativeCall = false
  denyNativeWrite = false
  refuseNativeAt = 0
  errorFinish = false
  invalidNativeInput: 'arguments' | 'id' | 'duplicate' | null = null
  repairNativeArguments = false
  repeatInvalidArguments = false
  cancelOnInvalidArguments: (() => void) | null = null

  constructor() {
    super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} })
  }

  protected override getRequestMaxRetries(): number { return 1 }
  protected override getStreamMaxRetries(): number { return 0 }
  protected override async dispatchFetch(_url: string, init: RequestInit): Promise<Response> {
    this.bodies.push(JSON.parse(String(init.body)))
    if (this.failRaw) {
      this.failRaw = false
      throw new Error('fixture transport failure')
    }
    const answer = JSON.stringify({ type: 'completion', answer: 'Inspection complete.' })
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  }

  override async *executeWithToolsStream(): AsyncGenerator<ToolStreamEvent, void, undefined> {
    this.nativeFailures++
    if (this.nativeFailures === this.refuseNativeAt) {
      if (this.errorFinish) yield { type: 'error', message: 'Provider filtered the response (finish_reason: content_filter)' }
      else yield { type: 'done', finishReason: 'content_filter' }
      return
    }
    if (this.invalidNativeInput) {
      if (this.nativeFailures === 1 || this.repeatInvalidArguments) {
        // A valid call before the malformed call must remain undispatched too.
        if (this.invalidNativeInput === 'arguments') {
          yield { type: 'tool_use', id: `valid-before-invalid-${this.nativeFailures}`, name: 'read_file', input: { path: 'src/main.ts' } }
        }
        const call = { type: 'tool_use' as const, id: this.invalidNativeInput === 'id' ? '' : `invalid-call-${this.nativeFailures}`, name: 'read_file', input: this.invalidNativeInput === 'arguments' ? {} : { path: 'src/main.ts' } }
        yield call
        if (this.invalidNativeInput === 'duplicate') yield call
        this.cancelOnInvalidArguments?.()
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (this.repairNativeArguments && this.nativeFailures === 2) {
        yield { type: 'tool_use', id: 'corrected-read', name: 'read_file', input: { path: 'src/main.ts' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', text: 'Inspection finished.' }
        yield { type: 'done', finishReason: 'stop' }
      }
      return
    }
    if (this.denyNativeWrite) {
      if (this.nativeFailures === 1) {
        yield { type: 'tool_use', id: 'denied-write', name: 'write_file', input: { path: 'src/main.ts', content: 'forbidden change' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', text: 'The write was denied; no change was applied.' }
        yield { type: 'done', finishReason: 'stop' }
      }
      return
    }
    if (this.announceNativeCall) yield { type: 'tool_use', id: 'announced-call', name: 'read_file', input: { path: 'src/main.ts' } }
    throw new Error('fixture native transport failure')
  }
}

for (const route of ['refused_primary', 'refused_secondary', 'filtered_primary', 'filtered_secondary', 'ordinary_raw', 'legacy_fallback', 'native_downgrade', 'native_required', 'go_refusal', 'announced_native_failure', 'denied_native_write', 'invalid_arguments', 'unbudgeted_arguments_repair', 'unbudgeted_arguments_repeated', 'unbudgeted_arguments_cancelled', 'missing_id', 'duplicate_id'] as const) {
  test(`${route}: final HTTP body preserves policy and destination protocol`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-fallback-context-'))
    const keys = ['BABEL_NATIVE_TOOLS', 'BABEL_TOOL_PROFILE', 'BABEL_COMPACTION', 'BABEL_CHAT_MAX_COST']
    const prior = keys.map(key => process.env[key])
    process.env.BABEL_NATIVE_TOOLS = ['ordinary_raw', 'legacy_fallback', 'go_refusal'].includes(route) ? 'disabled' : 'enabled'
    process.env.BABEL_TOOL_PROFILE = route === 'native_required' ? 'native' : 'legacy'
    process.env.BABEL_COMPACTION = 'off'
    delete process.env.BABEL_CHAT_MAX_COST
    t.after(() => {
      keys.forEach((key, index) => {
        if (prior[index] === undefined) delete process.env[key]
        else process.env[key] = prior[index]
      })
      rmSync(root, { recursive: true, force: true })
    })
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/main.ts'), 'export const example = 1\n')
    writeFileSync(join(root, 'AGENTS.md'), 'Preserve POLICY_AGENT_SENTINEL in this task.\n')
    const runner = new CapturingRunner()
    runner.failRaw = route === 'legacy_fallback' || route === 'go_refusal'
    runner.announceNativeCall = route === 'announced_native_failure'
    runner.refuseNativeAt = route.endsWith('_primary') ? 1 : route.endsWith('_secondary') ? 2 : 0
    runner.errorFinish = route.startsWith('filtered_')
    runner.denyNativeWrite = route === 'denied_native_write'
    runner.invalidNativeInput = route === 'invalid_arguments' || route.startsWith('unbudgeted_arguments_') ? 'arguments' : route === 'missing_id' ? 'id' : route === 'duplicate_id' ? 'duplicate' : null
    runner.repairNativeArguments = route === 'unbudgeted_arguments_repair'
    runner.repeatInvalidArguments = route === 'unbudgeted_arguments_repeated'
    const policy = route === 'go_refusal'
      ? { provider: 'opencode-go', providerModelId: 'deepseek-v4-flash', nativeToolUse: false } as ResolvedModelPolicy
      : undefined
    const engine = new ChatEngine({
      task: 'Inspect GOAL_SENTINEL without changing files', projectRoot: root,
      model: 'deepseek-v4-flash', providerRunner: runner,
      ...(runner.refuseNativeAt || ['legacy_fallback', 'native_downgrade', 'native_required'].includes(route) ? { fallbackModel: 'deepseek-v4-flash' } : {}),
      ...(policy ? { providerPolicy: policy } : {}),
      systemContext: 'POLICY_COMPILED_SENTINEL', runtimeMode: 'direct',
      compiledChatStack: compileChatStack({ projectRoot: root, babelRoot: root }),
      maxTurns: 4,
      ...(route === 'invalid_arguments' ? { maxCostUsd: 2 } : {}),
    })
    if (route === 'unbudgeted_arguments_cancelled') runner.cancelOnInvalidArguments = () => engine.cancel()
    ;(engine as any).repoMapCache = '## Project map\nPOLICY_MAP_SENTINEL\n'
    ;(engine as any).generateRepoMap = async () => '## Project map\nPOLICY_MAP_SENTINEL\n'
    const events = []
    const announced: string[] = []
    const settled: string[] = []
    const completed: string[] = []
    let failureReason: string | undefined
    let finalAnswer: string | undefined
    let finalOutcome: string | undefined
    for await (const event of engine.submitMessageStream('Inspect GOAL_SENTINEL; preserve USER_SENTINEL', 'explain')) {
      events.push(event.type)
      if (event.type === 'failed') failureReason = event.reason_code
      if (event.type === 'done') {
        finalAnswer = event.answer
        finalOutcome = event.outcome
      }
      if (event.type === 'tool_start') {
        assert.ok(event.toolCallId)
        announced.push(event.toolCallId)
      }
      if (event.type === 'tool_failed') {
        assert.ok(event.toolCallId)
        settled.push(event.toolCallId)
      }
      if (event.type === 'tool_complete') completed.push(event.toolCallId!)
    }
    if (runner.refuseNativeAt) {
      assert.equal(runner.nativeFailures, runner.refuseNativeAt, 'a refusal is final')
      assert.equal(runner.bodies.length, 0, 'never retry a refusal as a raw request')
      assert.deepEqual(announced, [])
      assert.deepEqual(completed, [])
      assert.equal(finalAnswer, undefined)
      assert.ok(events.includes('failed'))
      return
    }
    if (route === 'announced_native_failure') {
      assert.equal(runner.bodies.length, 0, 'a failed announced native batch cannot downgrade into another actionable response')
      assert.deepEqual(settled, announced)
      assert.ok(events.includes('failed'))
      return
    }
    if (route === 'denied_native_write') {
      assert.deepEqual(announced, ['denied-write'])
      assert.deepEqual(settled, announced)
      assert.equal(readFileSync(join(root, 'src/main.ts'), 'utf8'), 'export const example = 1\n')
      return
    }
    if (runner.invalidNativeInput) {
      assert.equal(readFileSync(join(root, 'src/main.ts'), 'utf8'), 'export const example = 1\n')
      const allowance = engine.getTaskAllowanceSnapshot()
      assert.ok(allowance)
      assert.deepEqual(allowance.grant.costCap, route === 'invalid_arguments' ? { kind: 'finite', usd: 2 } : { kind: 'unlimited' })
      assert.equal(runner.bodies.length, 0, 'invalid native input never downgrades to raw HTTP')
      if (route === 'unbudgeted_arguments_cancelled') {
        assert.ok(events.includes('cancelled'))
        assert.deepEqual(completed, [])
        assert.equal(runner.nativeFailures, 1, 'cancelled owner cannot dispatch a repair')
        return
      }
      const rejection = JSON.parse(readFileSync(join((engine as unknown as { engineRunDir: string }).engineRunDir, 'native-tool-rejection.json'), 'utf8'))
      assert.equal(rejection.dispatched, false)
      assert.equal(rejection.reason, runner.invalidNativeInput === 'arguments' ? 'arguments_schema_invalid' : 'call_identity_invalid')
      if (route === 'unbudgeted_arguments_repair') {
        assert.equal(failureReason, undefined)
        assert.ok(events.includes('done'))
        assert.equal(finalOutcome, 'NO_CHANGE_REQUIRED')
        assert.equal(finalAnswer, 'Inspection finished.')
        assert.deepEqual(completed, ['corrected-read'], 'only the corrected batch may execute')
        assert.equal(runner.nativeFailures, 3, 'one correction request, then a final answer')
        return
      }
      assert.equal(failureReason, 'native_tool_protocol_invalid')
      assert.ok(events.includes('failed'), 'invalid native batches fail without executor dispatch')
      assert.equal(events.includes('tool_complete'), false)
      assert.equal(runner.nativeFailures, route === 'unbudgeted_arguments_repeated' ? 2 : 1)
      assert.equal(runner.bodies.length, 0)
      assert.deepEqual(settled, announced)
      return
    }
    if (route === 'go_refusal') {
      assert.equal(runner.bodies.length, 1)
      assert.ok(events.includes('failed'))
      return
    }
    if (route === 'native_required') {
      assert.equal(runner.nativeFailures, 2)
      assert.equal(runner.bodies.length, 0)
      assert.ok(events.includes('failed'))
      assert.deepEqual(announced, [])
      return
    }
    if (route === 'native_downgrade') assert.equal(runner.nativeFailures, 2)
    const body = runner.bodies.at(-1)!
    const system = body.messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    const user = body.messages.filter(message => message.role === 'user').map(message => message.content).join('\n')
    assert.equal(system.split('POLICY_COMPILED_SENTINEL').length - 1, 1)
    assert.equal(system.split('POLICY_AGENT_SENTINEL').length - 1, 1)
    assert.equal(system.split('POLICY_MAP_SENTINEL').length - 1, 1)
    assert.match(user, /GOAL_SENTINEL/)
    assert.match(user, /USER_SENTINEL/)
    assert.match(system, /Return one JSON object/)
    assert.match(user, /Respond with the JSON for your next action/)
    assert.doesNotMatch(user, /Use tools as needed, then answer the user/)
  })
}

test('a pinned runner cannot impersonate a different fallback model after a native failure', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-fallback-pinned-'))
  const prior = process.env.BABEL_NATIVE_TOOLS
  process.env.BABEL_NATIVE_TOOLS = 'enabled'
  t.after(() => {
    if (prior === undefined) delete process.env.BABEL_NATIVE_TOOLS
    else process.env.BABEL_NATIVE_TOOLS = prior
    rmSync(projectRoot, { recursive: true, force: true })
  })
  const runner = new CapturingRunner()
  const task = 'Inspect this project without editing files.'
  const engine = new ChatEngine({
    task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner,
    fallbackModel: 'another-model', maxTurns: 3,
  })
  t.after(() => engine.closeAdmissionStore())
  const events = []
  for await (const event of engine.submitMessageStream(task)) events.push(event.type)
  assert.equal(runner.nativeFailures, 1)
  assert.equal(runner.bodies.length, 0)
  assert.equal(events.at(-1), 'failed')
})
