import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolStreamEvent } from '../runners/base.js'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture, removeSyntheticProviderFixture, summarizeSyntheticProviderOutput } from '../testinfra/synthetic-provider-fixture.mjs'

const otherWork = new Map([
  ['script', 'Run python generate.py.'],
  ['generator', 'Run the generator.'],
  ['linter', 'Run the project linter.'],
  ['implementation', 'Also implement the discount in checkout.ts.'],
  ['source-path', 'Also update checkout.ts.'],
  ['extra-script', 'Also create a Python script.'],
  ['extra-function', 'Also patch the checkout function.'],
  ['extra-ui', 'Add a back button to the UI.'],
  ['extra-doc', 'Also create CHANGELOG.md.'],
  ['second-doc', 'Write a summary to index.md.'],
  ['extra-inline', 'and add a sign-in page.'],
  ['extra-implicit', 'and index.md.'],
  ['mixed-no-tests', 'Also update checkout.ts. Do not run tests.'],
  ['mixed-no-shell', 'Do not run shell commands. Also implement the checkout logic.'],
])
const otherTargets = new Map([
  ['wrong-target', 'missing.txt'], ['compound-target', 'summary.txt.bak'],
  ['quoted-space', '"summary.txt backup"'], ['suffix', 'summary.txt~'],
  ['unclosed', "'summary.txt"], ['quoted-suffix', '`summary.txt~`'],
])
const expectedAnswers = {
  ...Object.fromEntries([...otherTargets.keys()].map(scenario => [scenario, 4])),
  'quoted-target': 2,
  ...Object.fromEntries([...otherWork.keys()].map(scenario => [scenario, 4])),
  readback: 2, 'intervening-read': 3, 'cached-read': 3,
  'missing-read': 4, 'stale-read': 4, 'partial-read': 4, 'required-check': 4,
  'changed-before-read': 4, 'code-edit': 4, 'unit-tests': 4, 'new-runner': 4, 'python-hint': 4,
}
const silentCases = ['silent', 'silent-read', 'silent-explicit', 'silent-separate']
const windowsCases = ['unsupported-platform']
const windowsTextCases = ['unsupported-platform']

// Windows process startup makes the aggregate run much longer than a single
// test deadline. Give disjoint cases fresh isolated projects under the same
// timeout. Use positive selections only. A matching parent can cause Node
// to run its children even when they do not match a negative filter.
function hostCheckGroups(): Array<{ title: string; filter?: string; expected?: string[] }> {
  const title = 'host verification fixture runs without ambient credentials or inference'
  if (process.platform !== 'win32') return [{ title }]
  const batches: string[][] = []
  const reads = Object.keys(expectedAnswers)
  for (let i = 0; i < reads.length; i += 5) batches.push(reads.slice(i, i + 5))
  for (let i = 0; i < silentCases.length; i += 2) batches.push(silentCases.slice(i, i + 2))
  batches.push([...windowsCases, ...windowsTextCases.map(name => 'text-' + name)])
  const selection = (names: string[]) => {
    assert.ok(names.every(name => /^[a-z-]+$/.test(name)))
    return 'stop after edit: (?:' + names.join('|') + ')$'
  }
  return batches.map(expected => ({ title: title + ' / ' + expected.join(', '), filter: '^' + selection(expected), expected }))
}

if (!isSyntheticProviderFixtureReady()) {
  for (const { title, filter, expected } of hostCheckGroups()) test(title, async t => {
    const fixture = prepareSyntheticProviderFixture(); t.after(() => removeSyntheticProviderFixture(fixture.root))
    const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap',
      ...(filter ? ['--test-name-pattern', filter] : []), fileURLToPath(import.meta.url)],
    { cwd: fixture.cwd, env: fixture.env, windowsHide: true, signal: t.signal, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''; child.stdout.on('data', chunk => { output += String(chunk) }); child.stderr.on('data', chunk => { output += String(chunk) })
    const code = await new Promise<number>(resolve => { child.once('error', () => resolve(1)); child.once('close', value => resolve(value ?? 1)) })
    const summary = summarizeSyntheticProviderOutput(output, code)
    t.diagnostic(summary)
    for (const failure of output.matchAll(/^not ok \d+ - stop after edit: ([a-z-]+)$/gm)) t.diagnostic('Failed case ' + failure[1])
    assert.equal(code, 0, 'isolated host verification must pass')
    const actual = Array.from(output.matchAll(/^ok \d+ - stop after edit: ([a-z-]+)$/gm), match => match[1])
    if (expected) {
      assert.deepEqual(actual, expected)
      const counts = JSON.parse(summary)
      assert.equal(counts.tests, expected.length)
      assert.equal(counts.passed, expected.length)
      assert.equal(counts.skipped, 0)
    }
    else assert.ok(actual.length > 0, 'the isolated process must report successful cases')
  })
} else {
  const { ChatEngine } = await import('./chatEngine.js')
  const { babelReviewModelPolicy } = await import('../services/babelChatReview.js')
  process.env['BABEL_LIVE'] = 'true'
  process.env['BABEL_DIFF_CRITIC'] = '0'
  const root = process.cwd()
  function assertSettledCheckEffects(engine: InstanceType<typeof ChatEngine>, ids: readonly (string | undefined)[]) {
    for (const id of ids) {
      assert.ok(typeof id === 'string', 'a physical verifier needs its own call identity')
      const row = engine['toolCallLog'].find(entry => entry.toolCallId === id)
      assert.ok(row, 'a physical verifier needs its own observed tool row')
      assert.equal(row.processExecuted, true)
      assert.equal(row.processCompleted, true)
      assert.equal(row.effect_status, 'confirmed_no_change', 'a completed check must settle its observed workspace effect')
    }
  }
  function scriptedRunner(next: () => ToolStreamEvent | null | undefined, answer = 'Updated the calculation.') {
    return {
      async *executeWithToolsStream() {
        const call = next()
        yield call ?? { type: 'text_delta', text: answer }
        yield { type: 'done', finishReason: call ? 'tool_calls' : 'stop' }
      },
      async execute() { return { type: 'completion', answer } },
      async executeRaw() { return answer },
      getLastInvocationMetadata() { return null },
      buildNativeToolsWireBody(messages: unknown, tools: unknown) {
        return JSON.stringify({ model: 'fixture', max_tokens: 4096, messages, tools, stream: true })
      },
      getNativeRequestReservedCompletionTokens() { return 4096 },
    }
  }

  for (const [scenario, expected] of Object.entries(expectedAnswers)) {
    test('stop after edit: ' + scenario, async t => {
      const output = scenario === 'code-edit' ? 'summary.ts' : 'summary.txt'
      const target = otherTargets.get(scenario) ?? (scenario === 'quoted-target' ? '`summary.txt`' : output)
      const followup = otherWork.get(scenario)
      const task = `Create ${target} containing the title from source.txt${followup?.startsWith('and ') ? '' : '.'}` +
        (scenario === 'required-check' ? ' Run tests before completing.' : scenario === 'unit-tests' ? ' Run unit tests.' :
          followup ? ' ' + followup : '')
      const title = 'Quarterly report\n'.repeat(scenario === 'partial-read' ? 201 : 1)
      t.after(() => {
        rmSync(join(root, output), { force: true })
        if (scenario === 'new-runner') rmSync(join(root, 'package.json'))
        if (scenario === 'python-hint') rmSync(join(root, 'test_title.py'))
        rmSync(join(root, 'source.txt'), { force: true })
      })
      writeFileSync(join(root, 'source.txt'), title)
      if (scenario === 'python-hint') writeFileSync(join(root, 'test_title.py'), 'def test_title(): pass\n')
      const read = (id: string, path: string): ToolStreamEvent => ({ type: 'tool_use', id, name: 'read_file', input: { path } })
      const calls: Array<ToolStreamEvent | null> = [
        { type: 'tool_use', id: 'list', name: 'list_dir', input: { path: '.' } },
        read('source', 'source.txt'),
        { type: 'tool_use', id: 'write', name: 'write_file', input: { path: output, content: title } },
      ]
      if (scenario === 'intervening-read') calls.push(null)
      if (scenario !== 'missing-read') calls.push(read('summary', output))
      if (scenario === 'cached-read') calls.push(null, read('again', 'source.txt'))
      let answers = 0
      const runner = scriptedRunner(() => {
        const call = calls.shift()
        if (call?.type === 'tool_use' && call.id === 'summary') {
          if (scenario === 'changed-before-read') writeFileSync(join(root, output), 'changed\n')
          if (scenario === 'new-runner') writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
        }
        if (!call) {
          answers++
          if (answers === 2 && scenario === 'stale-read') writeFileSync(join(root, output), 'changed\n')
        }
        return call
      }, `Created ${output} from source.txt.`)
      const engine = new ChatEngine({
        task, projectRoot: root, model: 'mimo-v2.5', maxTurns: 12,
        executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
        providerRunner: runner as never, providerPolicy: babelReviewModelPolicy('mimo-v2.5', root),
      })
      const result = await engine.submitMessage(task, {})
      const feedback = engine.getParityEventLog().events.flatMap(e => e.kind === 'assistant_message' &&
        e.provenance === 'controller' && e.content.includes('COMPLETION_GATE_REJECTED') ? [e.content] : [])
      assert.equal(engine.getParityRuntime().sessionEvents.events.some(e => e.kind === 'verifier_attempt'), false)
      assert.equal(readFileSync(join(root, 'source.txt'), 'utf8'), title)
      const changed = scenario === 'stale-read' || scenario === 'changed-before-read'
      assert.equal(readFileSync(join(root, output), 'utf8'), changed ? 'changed\n' : title)
      assert.equal(answers, expected)
      if (scenario === 'required-check' || scenario === 'missing-read') {
        assert.equal(result.outcome, 'BLOCKED_POLICY')
      } else {
        assert.equal(result.outcome, 'UNVERIFIED_PATCH')
        assert.match(result.answer, /No authoritative verifier execution is recorded/)
      }
      assert.equal(feedback.length, answers - 1)
      if (!otherTargets.has(scenario) && !otherWork.has(scenario) && !['required-check', 'unit-tests', 'code-edit', 'new-runner', 'python-hint'].includes(scenario)) {
        for (const message of feedback) {
          assert.match(message, /No authoritative verifier/)
          assert.match(message, /read back/i)
          assert.doesNotMatch(message, /receipt_invalid|metadata|tests failed/i)
        }
      }
    })
  }
  const explicit = 'Fix rate.js so total(4) returns 12.\nRequirements:\n- `npm test` must pass.'
  const source = 'export function total(n) { return n }\n'
  const check = `import test from 'node:test'
import assert from 'node:assert/strict'
import { total } from './rate.js'
test('charge per unit', () => assert.equal(total(4), 12))
`
  const plain = 'npm test'
  const named = 'npm run test:unit'
  if (process.platform !== 'win32') for (const [scenario, required, supplied, recovered] of [
    ['alias', [plain], ['npm run test'], [plain]],
    ['alias-settled', [plain], ['npm run test', plain], []],
    ['dual', [plain, named], [plain], [named]],
    ['dual-reversed', [named, plain], [named], [plain]],
    ['dual-both-missing', [plain, named], [], [plain, named]],
    ['dual-settled', [named, plain], [plain, named], []],
    ['dual-lifecycle', [plain, named], [plain], []],
    ['dual-deferred', [plain, named], [plain], []],
  ] as const) test('stop after edit: ' + scenario, async () => {
    const task = 'Fix rate.js so total(4) returns 12.\nRequirements:\n' +
      required.map(command => '- `' + command + '` must pass.').join('\n') +
      (scenario === 'dual-deferred' ? '\n- Ask me before running any further tests.' : '')
    const entry = 'node --test rate.test.mjs'
    const scripts = { test: entry, 'test:unit': entry, 'test:other': entry,
      ...(scenario === 'dual-lifecycle' ? { 'posttest:unit': 'echo unexpected' } : {}) }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts }))
    writeFileSync(join(root, 'rate.js'), source)
    writeFileSync(join(root, 'rate.test.mjs'), check)
    const calls: ToolStreamEvent[] = [
      { type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'rate.js' } },
      { type: 'tool_use', id: 'edit', name: 'str_replace', input: { file_path: 'rate.js', old_str: 'return n }', new_str: 'return n * 3 }' } },
      ...supplied.map((command, i) => ({ type: 'tool_use' as const, id: 'check-' + i, name: 'test_run', input: { command } })),
    ]
    const engine = new ChatEngine({
      task, projectRoot: root, model: 'mimo-v2.5', maxTurns: 14,
      executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
      providerRunner: scriptedRunner(() => calls.shift()) as never, providerPolicy: babelReviewModelPolicy('mimo-v2.5', root),
    })
    const result = await engine.submitMessage(task, {})
    const events = engine.getParityRuntime().sessionEvents.events
    const attempts = events.flatMap(e => e.kind === 'verifier_attempt' && e.authoritative ? [e] : [])
    assert.deepEqual(attempts.flatMap(e => e.receipt?.host_check ? [e.receipt.command] : []), recovered)
    assertSettledCheckEffects(engine, attempts.map(e => e.tool_call_id))
    if (scenario === 'dual-lifecycle' || scenario === 'dual-deferred') {
      assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
      return
    }
    assert.deepEqual(attempts.map(e => e.receipt?.command), [...supplied, ...recovered])
    assert.equal(result.outcome, 'VERIFIED_COMPLETE')
  })

  if (process.platform !== 'win32') for (const [scenario, condition] of [
    ['scope', ''], ['scope-tamper', ''], ['scope-other', ''],
    ['scope-missing', ''], ['scope-added', ''], ['scope-disallowed', ''],
    ['scope-forbidden', ' Do not run tests.'], ['scope-approval', ' Ask me before running tests.'],
    ['scope-once', ' Run npm test only once.'],
  ] as const) test('stop after edit: ' + scenario, async t => {
    if (scenario === 'scope-disallowed') {
      process.env['BABEL_DISALLOWED_TOOLS'] = 'test_run'
      t.after(() => { delete process.env['BABEL_DISALLOWED_TOOLS'] })
    }
    if (scenario === 'scope-added') t.after(() => rmSync(join(root, 'extra.test.mjs'), { force: true }))
    const task = 'Fix the bug. Only edit rate.js.' + condition
    const manifest = JSON.stringify({ type: 'module', scripts: { test: 'node --test' } })
    writeFileSync(join(root, 'package.json'), manifest)
    writeFileSync(join(root, 'rate.js'), source)
    writeFileSync(join(root, 'rate.test.mjs'), check)
    const calls: ToolStreamEvent[] = [
      { type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'rate.js' } },
      { type: 'tool_use', id: 'edit', name: 'str_replace', input: { file_path: 'rate.js', old_str: 'return n }', new_str: 'return n * 3 }' } },
      { type: 'tool_use', id: 'direct', name: 'run_command', input: { command: scenario === 'scope-other' ? 'npm run build' : plain } },
    ]
    const runner = scriptedRunner(() => {
      const call = calls.shift()
      if (!call && scenario === 'scope-tamper') writeFileSync(join(root, 'rate.test.mjs'), check + '\n')
      if (!call && scenario === 'scope-added') writeFileSync(join(root, 'extra.test.mjs'), check)
      if (!call && scenario === 'scope-missing') rmSync(join(root, 'rate.test.mjs'), { force: true })
      return call
    })
    const engine = new ChatEngine({
      task, projectRoot: root, model: 'mimo-v2.5', maxTurns: 12,
      executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
      providerRunner: runner as never, providerPolicy: babelReviewModelPolicy('mimo-v2.5', root),
    })
    const result = await engine.submitMessage(task, {})
    const events = engine.getParityRuntime().sessionEvents.events
    assert.equal(events.some(e => e.kind === 'tool_started' && e.tool_call_id === 'direct'), false)
    const attempts = events.flatMap(e => e.kind === 'verifier_attempt' ? [e] : [])
    assert.equal(attempts.length, scenario === 'scope' ? 1 : 0)
    if (scenario === 'scope') {
      assert.ok(events.some(e => e.kind === 'tool_cancelled' && e.tool_call_id === 'direct' && e.preDispatchNoEffect))
      assert.equal(attempts[0]?.authoritative, true)
      assert.equal(attempts[0]?.receipt?.host_check?.kind, 'private-node-snapshot')
      assert.equal(attempts[0]?.receipt?.command, plain)
      assert.equal(attempts[0]?.receipt?.tests_passed, 1)
      assert.equal(readFileSync(join(root, 'rate.test.mjs'), 'utf8'), check)
      assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), manifest)
      assert.equal(result.outcome, 'UNVERIFIED_PATCH')
    }
  })

  const withheld = new Map([
    ['foreground', 'Run `npm test`.'],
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
  const cases = process.platform === 'win32' ? [...windowsCases]
    : ['repair', 'implicit-repair', 'correct', 'wrong', 'prior', 'baseline', 'ordinary', 'prohibited', 'tamper', 'lifecycle', 'once', ...withheld.keys()]
  cases.push(...silentCases)
  const textCases = process.platform === 'win32' ? windowsTextCases
    : ['correct', 'wrong', 'ordinary', 'prohibited', 'approval', 'foreground', 'lifecycle', 'disallowed']
  const routes = [
    ...cases.map(scenario => ({ scenario, text: false })),
    ...textCases.map(scenario => ({ scenario, text: true })),
  ]
  for (const { scenario, text } of routes) test('stop after edit: ' + (text ? 'text-' : '') + scenario, async t => {
    if (scenario === 'disallowed') {
      process.env['BABEL_DISALLOWED_TOOLS'] = 'test_run'
      t.after(() => { delete process.env['BABEL_DISALLOWED_TOOLS'] })
    }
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
    const calls: Array<ToolStreamEvent | null> = [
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
    const runner = scriptedRunner(() => {
      const call = calls.shift()
      if (!call && scenario === 'tamper') writeFileSync(join(root, 'rate.test.mjs'), check + '\n')
      return call
    })
    const policy = babelReviewModelPolicy('mimo-v2.5', root)
    const replies = [
      '[TOOL:read_file]\npath: rate.js',
      '[TOOL:read_file]\npath: rate.test.mjs',
      '[TOOL:str_replace]\nfile_path: rate.js\nold_str: return n }\nnew_str: return ' + replacement + ' }',
    ]
    const textRunner = {
      async *executeRawStream() { yield replies.shift() ?? 'Updated the calculation.' },
      getLastInvocationMetadata() { return null },
    }
    const engine = new ChatEngine({
      task, projectRoot: root, model: 'mimo-v2.5', maxTurns: 16,
      executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
      providerRunner: (text ? textRunner : runner) as never,
      providerPolicy: text ? { ...policy, nativeToolUse: false } : policy,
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
    if (scenario === 'disallowed') {
      // The executor records a denied proposal as a failed tool, never as a verifier run.
      assert.ok(events.some(e => e.kind === 'tool_failed' && e.tool_call_id === starts[0] &&
        e.error_preview?.includes('[TOOL_POLICY]')))
      assert.ok(!events.some(e => e.kind === 'verifier_attempt'))
      assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
      return
    }
    assert.deepEqual(receipts.map(e => e.exit_code), expected)
    assertSettledCheckEffects(engine, receipts.map(e => e.tool_call_id))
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
