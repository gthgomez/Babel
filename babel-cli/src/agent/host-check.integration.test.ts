import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture, removeSyntheticProviderFixture, summarizeSyntheticProviderOutput } from '../testinfra/synthetic-provider-fixture.mjs'

if (!isSyntheticProviderFixtureReady()) {
  test('host verification fixture runs without ambient credentials or inference', async t => {
    const fixture = prepareSyntheticProviderFixture(); t.after(() => removeSyntheticProviderFixture(fixture.root))
    const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', fileURLToPath(import.meta.url)],
    { cwd: fixture.cwd, env: fixture.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''; child.stdout.on('data', chunk => { output += String(chunk) }); child.stderr.on('data', chunk => { output += String(chunk) })
    const code = await new Promise<number>(resolve => { child.once('error', () => resolve(1)); child.once('close', value => resolve(value ?? 1)) })
    t.diagnostic(summarizeSyntheticProviderOutput(output, code))
    for (const failure of output.matchAll(/^not ok \d+ - stop after edit: ([a-z-]+)$/gm)) t.diagnostic('Failed case ' + failure[1])
    assert.equal(code, 0, 'isolated host verification must pass')
  })
} else {
  const { ChatEngine } = await import('./chatEngine.js')
  const { babelReviewModelPolicy } = await import('../services/babelChatReview.js')
  process.env['BABEL_LIVE'] = 'true'
  process.env['BABEL_DIFF_CRITIC'] = '0'
  const root = process.cwd()
  const explicit = 'Fix rate.js so total(4) returns 12.\nRequirements:\n- `npm test` must pass.'
  const source = 'export function total(n) { return n }\n'
  const check = `import test from 'node:test'
import assert from 'node:assert/strict'
import { total } from './rate.js'
test('charge per unit', () => assert.equal(total(4), 12))
`
  const withheld = new Map([
    ['approval', 'Run tests only after my approval.'],
    ['separate-approval', 'Run tests. Ask me first.'],
    ['defer-bullet', 'Requirements:\n- Hold off on running tests.'],
    ['subprocess-ban', 'No subprocesses.'],
    ['skip', 'Skip running the test suite.'],
    ['bullet', 'Requirements:\n- Do not run any commands without my approval.'],
    ['conditional', 'Requirements:\n- Run tests after I approve.'],
    ['no-automatic', 'No automatic tests.'],
    ['no-process', 'Do not run anything.'],
    ['no-test', 'Do not test.'],
    ['named-denial', 'Skip npm test.'],
    ['project-ban', 'Do not run the project tests.'],
    ['npm-ban', 'Do not run npm scripts.'],
    ['other-command', 'Run `node --test only.mjs`.'],
    ['limited-command', 'Run `node --test only.mjs` and no other tests.'],
  ])
  const cases = process.platform === 'win32' ? ['unsupported-platform']
    : ['repair', 'implicit-repair', 'correct', 'wrong', 'prior', 'baseline', 'ordinary', 'prohibited', 'tamper', 'lifecycle', 'once', ...withheld.keys()]
  cases.push('silent', 'silent-read', 'silent-explicit', 'silent-separate')
  for (const scenario of cases) test('stop after edit: ' + scenario, async () => {
    const repair = scenario.endsWith('repair')
    const separate = scenario === 'silent-separate'
    const task = scenario === 'silent' || scenario === 'silent-read' || separate
      ? 'Fix the price calculation and run the project tests.'
      : withheld.has(scenario) ? 'Fix rate.js. ' + withheld.get(scenario) : repair ? 'Let customers see the full price with shipping at checkout.'
      : scenario === 'ordinary' ? 'Let customers see their final charge.'
        : scenario === 'prohibited' ? 'Fix rate.js. Do not run tests.'
          : scenario === 'once' ? 'Fix rate.js. Run npm test only once.' : explicit
    const replacement = scenario === 'wrong' ? 'n + 3' : 'n * 3'
    const scripts = { test: 'node --test rate.test.mjs', ...(scenario === 'lifecycle' ? { posttest: 'echo after' } : {}) }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts }))
    writeFileSync(join(root, 'rate.js'), source)
    writeFileSync(join(root, 'rate.test.mjs'), check)
    const calls: Array<import('../runners/base.js').ToolStreamEvent | null> = [
      { type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'rate.js' } },
      { type: 'tool_use', id: 'inspect', name: 'read_file', input: { path: 'rate.test.mjs' } },
      { type: 'tool_use', id: 'edit', name: 'str_replace', input: { file_path: 'rate.js', old_str: 'return n }', new_str: 'return ' + replacement + ' }' } },
    ]
    const silent = scenario.startsWith('silent')
    if (silent) {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node rate.test.mjs' } }))
      writeFileSync(join(root, 'rate.test.mjs'), [
        "import assert from 'node:assert/strict'", "import { total } from './rate.js'", 'assert.equal(total(4), 12)', '',
      ].join('\n'))
      calls.push({ type: 'tool_use', id: 'provider-check', name: 'test_run', input: { command: 'npm test' } })
      if (separate) calls.push(null, {
        type: 'tool_use', id: 'separate-check', name: 'test_run', input: { command: 'node --test rate.test.mjs' },
      })
      if (scenario === 'silent-read') calls.push(null, {
        type: 'tool_use', id: 'read-report', name: 'read_file', input: { path: 'rate.test.mjs' },
      })
    }
    if (scenario === 'baseline' || scenario === 'prior') calls.splice(scenario === 'prior' ? 3 : 2, 0, {
      type: 'tool_use', id: 'provider-check', name: 'test_run', input: { command: 'npm test' },
    })
    if (repair) {
      writeFileSync(join(root, 'checkout.js'), "import { shipping } from './shipping.js'\nexport function total(cents) { return cents }\n")
      writeFileSync(join(root, 'shipping.js'), "export function shipping(cents) { return 500 }\n")
      writeFileSync(join(root, 'rate.test.mjs'), `import test from 'node:test'
import assert from 'node:assert/strict'
import { total } from './checkout.js'
test('orders below 50 pay 5', () => assert.equal(total(4900), 5400))
test('free shipping starts at 50', () => assert.equal(total(5000), 5000))
`)
      const read = (id: string, path: string) => ({ type: 'tool_use' as const, id, name: 'read_file', input: { path } })
      const edit = (id: string, file_path: string, old_str: string, new_str: string) =>
        ({ type: 'tool_use' as const, id, name: 'str_replace', input: { file_path, old_str, new_str } })
      calls.splice(0, calls.length, read('tests', 'rate.test.mjs'), read('checkout', 'checkout.js'), read('ship', 'shipping.js'),
        edit('charge', 'checkout.js', 'return cents', 'return cents + shipping(cents)'),
        edit('ship-cost', 'shipping.js', 'return 500', 'return cents > 5000 ? 0 : 500'),
        scenario === 'implicit-repair' ? null : { type: 'tool_use', id: 'provider-check', name: 'test_run', input: { command: 'npm test' } },
        read('recheck', 'rate.test.mjs'), read('fresh-read', 'shipping.js'),
        edit('threshold', 'shipping.js', 'cents > 5000', 'cents >= 5000'))
    }
    const runner = {
      async *executeWithToolsStream() {
        const call = calls.shift()
        if (!call && scenario === 'tamper') writeFileSync(join(root, 'rate.test.mjs'), check + '\n')
        yield call ?? { type: 'text_delta', text: 'Updated the calculation.' }
        yield { type: 'done', finishReason: call ? 'tool_calls' : 'stop' }
      },
      async execute() { return { type: 'completion', answer: 'Updated the calculation.' } },
      async executeRaw() { return 'Updated the calculation.' },
      getLastInvocationMetadata() { return null },
      buildNativeToolsWireBody(messages: unknown, tools: unknown) {
        return JSON.stringify({ model: 'fixture', max_tokens: 4096, messages, tools, stream: true })
      },
      getNativeRequestReservedCompletionTokens() { return 4096 },
    }
    const engine = new ChatEngine({
      task, projectRoot: root, model: 'mimo-v2.5', maxTurns: 16,
      executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
      providerRunner: runner as never, providerPolicy: babelReviewModelPolicy('mimo-v2.5', root),
    })
    const result = await engine.submitMessage(task, {})
    const events = engine.getParityRuntime().sessionEvents.events
    if (repair) assert.match(readFileSync(join(root, 'shipping.js'), 'utf8'), />= 5000/)
    else assert.equal(readFileSync(join(root, 'rate.js'), 'utf8'), source.replace('n }', replacement + ' }'))
    const starts = events.flatMap(e => e.kind === 'tool_started' && e.tool_name === 'test_run' ? [e.tool_call_id] : [])
    const denied = withheld.has(scenario) || ['prohibited', 'tamper', 'lifecycle', 'once', 'unsupported-platform'].includes(scenario)
    const expected = denied ? [] : separate ? [0, 0] : repair || scenario === 'baseline' ? [1, 0] : [scenario === 'wrong' ? 1 : 0]
    assert.equal(starts.length, expected.length)
    const receipts = events.flatMap(e => e.kind === 'verifier_attempt' && e.authoritative ? [e] : [])
    assert.deepEqual(receipts.map(e => e.exit_code), expected)
    if (silent) {
      const feedback = engine.getParityEventLog().events.flatMap(e => e.kind === 'assistant_message' &&
        e.provenance === 'controller' && e.content.includes('COMPLETION_GATE_REJECTED') ? [e.content] : [])
      assert.equal(feedback.length, scenario === 'silent-read' || separate ? 2 : 1)
      for (const message of feedback) {
        assert.match(message, /test counts/)
        assert.doesNotMatch(message, /tests failed|verifier_red|fix the code/i)
      }
      assert.equal(result.outcome, 'BLOCKED_POLICY')
      assert.match(result.blockedReport?.reason ?? '', /exited with code 0/)
      assert.match(result.blockedReport?.missing ?? '', /test counts/)
      if (separate) {
        for (const summary of [feedback.at(-1), result.blockedReport?.reason]) {
          assert.match(summary ?? '', /separate Node test run reported 1 passed and 0 skipped/)
          assert.match(summary ?? '', /cannot supply counts for npm test/)
        }
        assert.doesNotMatch(feedback[0] ?? '', /separate Node test run/)
      }
      assert.deepEqual(starts, separate ? ['provider-check', 'separate-check'] : ['provider-check'])
    }
    const ids = starts.filter(id => id !== 'provider-check' && id !== 'separate-check')
    assert.deepEqual(events.flatMap(e => e.kind === 'policy_intervened' && e.source === 'completion_gate' &&
      e.action === 'host_check_snapshot' ? [e.detail] : []), ids)
    for (const id of ids) {
      const metadata = receipts.find(e => e.tool_call_id === id)?.receipt?.host_check
      assert.equal(metadata?.tool_call_id, id)
      assert.equal(metadata?.kind, 'private-node-snapshot')
      assert.equal(metadata?.environment_policy, 'private-node-offline-v1')
      const history = engine.getParityEventLog().events
      assert.ok(history.some(e => e.kind === 'assistant_message' && e.provenance === 'controller' &&
        e.authoritative === false && e.content.includes('Host check')))
      assert.ok(!history.some(e => (e.kind === 'assistant_tool_calls' && e.tool_calls.some(c => c.id === id)) ||
        (e.kind === 'tool_result' && e.tool_call_id === id)))
    }
    if (scenario === 'lifecycle') assert.ok(events.some(e => e.kind === 'policy_intervened' && e.action === 'host_check_unavailable'))
    if (['correct', 'prior', 'baseline'].includes(scenario)) assert.equal(result.outcome, 'VERIFIED_COMPLETE')
    else assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
  })
}
