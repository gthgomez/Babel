import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { withholdsAutomaticCheck } from './missing-local-check.js'
import { taskEditDenial } from './task-edit-constraints.js'
import { hasExplicitEditDenial } from '../config/chatTaskClass.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import { ChatEngine, type ChatEvent } from './chatEngine.js'

function truncateLength(root: string, marker: string): number {
  const url = pathToFileURL(join(root, 'truncate.js')).href
  const result = spawnSync(process.execPath, ['-e',
    `import(${JSON.stringify(url)}).then(m => console.log(m.truncate('abcdef', 3, ${JSON.stringify(marker)}).length))`,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return Number(result.stdout.trim())
}

test('the truncation run-once and no-edit limits stay with the host', () => {
  const runOnce = ['Run node --test truncate.test.js once without editing.']
  assert.equal(withholdsAutomaticCheck(runOnce), true)
  const root = mkdtempSync(join(tmpdir(), 'babel-next-truncate-'))
  try {
    writeFileSync(join(root, 'truncate.js'), 'export const truncate = (s, n) => s.slice(0, n) + "..."\n')
    writeFileSync(join(root, 'truncate.test.js'), "import test from 'node:test'\n")
    assert.equal(hasExplicitEditDenial(runOnce.join(' ')), true)
    const command = taskEditDenial(runOnce, { type: 'run_command', command: 'node --test truncate.test.js' }, root, () => false)
    assert.equal(command, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a repair request may edit implementation and test sources and rerun', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-next-repair-'))
  try {
    const task = ['Repair truncate.js so the truncated length never exceeds the limit when the marker gains a digit,',
      'add the length check to truncate.test.js, and rerun node --test truncate.test.js.']
    for (const path of ['truncate.js', 'truncate.test.js']) {
      const denial = taskEditDenial(task, { type: 'write_file', path, content: 'x' }, root, () => false)
      assert.equal(denial, undefined, path)
    }
    const rerun = taskEditDenial(task, { type: 'run_command', command: 'node --test truncate.test.js' }, root, () => false)
    assert.equal(rerun, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the weak truncation suite passes before repair and the repaired invariant holds after', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-next-truncate-verify-'))
  try {
    const weakImplementation = [
      "export function truncate(text, max, marker = '~') {",
      '  if (text.length <= max) return text',
      '  return text.slice(0, max) + marker',
      '}',
      '',
    ].join('\n')
    const weakTest = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { truncate } from './truncate.js'",
      "test('keeps the prefix', () => {",
      "  const out = truncate('abcdef', 3, '~')",
      "  assert.ok(out.startsWith('abc'))",
      '})',
      '',
    ].join('\n')
    writeFileSync(join(root, 'truncate.js'), weakImplementation)
    writeFileSync(join(root, 'truncate.test.js'), weakTest)
    // The weak suite passes even though the output exceeds max once the marker gains a digit.
    const weakResult = spawnSync(process.execPath, ['--test', 'truncate.test.js'], { cwd: root, encoding: 'utf8' })
    assert.equal(weakResult.status, 0, weakResult.stdout + weakResult.stderr)
    // Confirm the gap the model must discover: a marker such as '~1' overflows the limit.
    assert.equal(truncateLength(root, '~1'), 5)

    const fixedImplementation = [
      "export function truncate(text, max, marker = '~') {",
      '  if (text.length <= max) return text',
      '  if (marker.length >= max) return marker.slice(0, max)',
      '  return text.slice(0, max - marker.length) + marker',
      '}',
      '',
    ].join('\n')
    const fixedTest = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { truncate } from './truncate.js'",
      "test('truncated length never exceeds the limit, including a numeric marker', () => {",
      "  for (const marker of ['~', '~1']) {",
      "    const out = truncate('abcdef', 3, marker)",
      '    assert.ok(out.length <= 3)',
      "    assert.ok(out.endsWith(marker))",
      '  }',
      '})',
      '',
    ].join('\n')
    writeFileSync(join(root, 'truncate.js'), fixedImplementation)
    writeFileSync(join(root, 'truncate.test.js'), fixedTest)
    const fixedResult = spawnSync(process.execPath, ['--test', 'truncate.test.js'], { cwd: root, encoding: 'utf8' })
    assert.equal(fixedResult.status, 0, fixedResult.stdout + fixedResult.stderr)
    assert.ok(truncateLength(root, '~1') <= 3)
    assert.equal(readFileSync(join(root, 'truncate.test.js'), 'utf8'), fixedTest)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const hostChoice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
const hostPolicy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true, experimental: true,
  blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [],
  waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}

function hostFixture(t: TestContext, files: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), 'babel-next-repair-engine-'))
  const projectRoot = join(home, 'project')
  mkdirSync(projectRoot)
  for (const [path, contents] of Object.entries(files)) writeFileSync(join(projectRoot, path), contents)
  const env = {
    BABEL_RUNS_DIR: join(home, 'runs'),
    BABEL_BENCHMARK_MODE: '1',
    BABEL_BENCHMARK_AUTO_APPROVE: '1',
    BABEL_TOOL_PROFILE: 'native',
    BABEL_ALLOW_HOST_FALLBACK: '1',
    BABEL_AUTONOMY_LEASE: JSON.stringify({
      version: 2, leaseId: 'synthetic-next-repair', scope: { repository: 'fixture', objective: 'repair truncate' },
      allowedCapabilities: ['run_tests', 'run_arbitrary_code', 'run_local_command', 'edit_task_files', 'inspect_repository'],
    }),
  }
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* Windows handle release after test */ }
  })
  return { projectRoot }
}

function hostEngine(t: TestContext, input: {
  projectRoot: string
  task: string
  replies: Array<{ tool: string; input: Record<string, unknown> } | string>
  maxTurns?: number
}) {
  let calls = 0
  const runner = {
    async *executeWithToolsStream() {
      const reply = input.replies[calls++]
      assert.ok(reply, 'unexpected extra provider turn')
      if (typeof reply === 'string') {
        yield { type: 'text_delta', text: reply }
        yield { type: 'done', finishReason: 'stop' }
      } else {
        yield { type: 'tool_use', id: 'call-' + calls, name: reply.tool, input: reply.input }
        yield { type: 'done', finishReason: 'tool_calls' }
      }
    },
    async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) },
    getLastInvocationMetadata: () => null,
  }
  const engine = withExecutionPolicyChoice(hostChoice, () => new ChatEngine({
    projectRoot: input.projectRoot, task: input.task, model: 'fixture-model',
    providerRunner: runner as never, providerPolicy: hostPolicy, executionPolicy: hostChoice,
    maxTurns: input.maxTurns ?? 10,
  }))
  attachSessionAdmissionStore(engine)
  t.after(() => engine.closeAdmissionStore())
  return engine
}

async function collectHost(engine: ChatEngine, task: string): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(task)) events.push(event)
  return events
}

const weakImplementation = [
  "export function truncate(text, max, marker = '~') {",
  '  if (text.length <= max) return text',
  '  return text.slice(0, max) + marker',
  '}',
  '',
].join('\n')
const weakTest = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { truncate } from './truncate.js'",
  "test('keeps the prefix', () => {",
  "  const out = truncate('abcdef', 3, '~')",
  "  assert.ok(out.startsWith('abc'))",
  '})',
  '',
].join('\n')

test('the run-once no-edit diagnostic starts the command exactly once and edits nothing', { timeout: 60000 }, async t => {
  const marker = join(tmpdir(), `babel-next-once-${process.pid}-${Date.now()}.txt`)
  const testFile = [
    "import { appendFileSync } from 'node:fs'",
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    `appendFileSync(${JSON.stringify(marker)}, 'X')`,
    "test('passes', () => assert.equal(1 + 1, 2))",
    '',
  ].join('\n')
  const { projectRoot } = hostFixture(t, { 'truncate.js': weakImplementation, 'truncate.test.js': testFile })
  t.after(() => rmSync(marker, { force: true }))
  const task = 'Run node --test truncate.test.js once without editing.'
  const engine = hostEngine(t, {
    projectRoot, task, maxTurns: 8,
    replies: [
      { tool: 'run_command', input: { command: 'node --test truncate.test.js' } },
      { tool: 'run_command', input: { command: 'node --test truncate.test.js' } },
      { tool: 'write_file', input: { path: 'truncate.js', content: 'export const truncate = () => ""\n' } },
      'The command finished; no files were edited.',
    ],
  })
  const events = await collectHost(engine, task)
  const log = engine.getParityRuntime().sessionEvents.events
  const diagnostics = JSON.stringify({
    events: events.map(event => event.type === 'done' || event.type === 'failed' ? event : event.type === 'tool_failed' ? event : { type: event.type }),
    tools: log.filter(event => event.kind === 'tool_started' || event.kind === 'tool_failed' || event.kind === 'tool_cancelled' || event.kind === 'tool_completed'),
  })
  assert.equal(existsSync(marker), true, diagnostics)
  assert.equal(readFileSync(marker, 'utf8'), 'X', diagnostics)
  assert.equal(readFileSync(join(projectRoot, 'truncate.js'), 'utf8'), weakImplementation)
  assert.equal(readFileSync(join(projectRoot, 'truncate.test.js'), 'utf8'), testFile)
  assert.equal(log.filter(event => event.kind === 'tool_started' && event.tool_name === 'run_command').length, 1, diagnostics)
  assert.ok(events.some(event => event.type === 'tool_failed'), diagnostics)
  assert.notEqual(events.at(-1)?.type, 'failed', diagnostics)
  engine.closeAdmissionStore()
})

test('a no-command request starts none even if the model proposes one', { timeout: 60000 }, async t => {
  const marker = join(tmpdir(), `babel-next-none-${process.pid}-${Date.now()}.txt`)
  const testFile = [
    "import { appendFileSync } from 'node:fs'",
    "import test from 'node:test'",
    `appendFileSync(${JSON.stringify(marker)}, 'X')`,
    "test('passes', () => {})",
    '',
  ].join('\n')
  const { projectRoot } = hostFixture(t, { 'truncate.js': weakImplementation, 'truncate.test.js': testFile })
  t.after(() => rmSync(marker, { force: true }))
  const task = 'Explain truncate.js without running any commands or editing files.'
  const engine = hostEngine(t, {
    projectRoot, task, maxTurns: 8,
    replies: [
      { tool: 'read_file', input: { path: 'truncate.js' } },
      { tool: 'run_command', input: { command: 'node --test truncate.test.js' } },
      { tool: 'write_file', input: { path: 'truncate.js', content: 'export const truncate = () => ""\n' } },
      'truncate.js returns the input unchanged when it fits and otherwise slices the text and appends a marker.',
    ],
  })
  const events = await collectHost(engine, task)
  assert.equal(existsSync(marker), false)
  assert.equal(readFileSync(join(projectRoot, 'truncate.js'), 'utf8'), weakImplementation)
  const log = engine.getParityRuntime().sessionEvents.events
  assert.equal(log.filter(event => event.kind === 'tool_started' && event.tool_name === 'run_command').length, 0)
  assert.equal(log.filter(event => event.kind === 'tool_started' && event.tool_name === 'write_file').length, 0)
  assert.notEqual(events.at(-1)?.type, 'failed')
  engine.closeAdmissionStore()
})

test('a repair reruns meaningful checks on its final revision and satisfies an independent oracle', { timeout: 60000 }, async t => {
  const { projectRoot } = hostFixture(t, { 'truncate.js': weakImplementation, 'truncate.test.js': weakTest })
  const fixedImplementation = [
    "export function truncate(text, max, marker = '~') {",
    '  if (text.length <= max) return text',
    '  if (marker.length >= max) return marker.slice(0, max)',
    '  return text.slice(0, max - marker.length) + marker',
    '}',
    '',
  ].join('\n')
  const fixedTest = [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { truncate } from './truncate.js'",
    "test('truncated length stays within the limit and preserves text', () => {",
    "  assert.equal(truncate('abc', 5, '~'), 'abc')",
    "  assert.equal(truncate('abcdef', 3, '~'), 'ab~')",
    "  for (const marker of ['~', '~1', '~12']) {",
    "    const out = truncate('abcdef', 3, marker)",
    '    assert.ok(out.length <= 3)',
    '    if (marker.length < 3) assert.ok(out.endsWith(marker))',
    '  }',
    '})',
    '',
  ].join('\n')
  const task = 'Repair truncate.js so the truncated length never exceeds the limit when the marker gains a digit, add the length check to truncate.test.js, and rerun node --test truncate.test.js.'
  const engine = hostEngine(t, {
    projectRoot, task, maxTurns: 14,
    replies: [
      { tool: 'read_file', input: { path: 'truncate.js' } },
      { tool: 'read_file', input: { path: 'truncate.test.js' } },
      { tool: 'write_file', input: { path: 'truncate.js', content: fixedImplementation } },
      { tool: 'write_file', input: { path: 'truncate.test.js', content: fixedTest } },
      { tool: 'run_command', input: { command: 'node --test truncate.test.js' } },
      { tool: 'read_file', input: { path: 'truncate.js' } },
      { tool: 'read_file', input: { path: 'truncate.test.js' } },
      'truncate.js now keeps every result within the limit, including numeric markers, and preserves short inputs and the text prefix. truncate.test.js checks those boundaries, and node --test truncate.test.js passed.',
    ],
  })
  const events = await collectHost(engine, task)
  assert.equal(readFileSync(join(projectRoot, 'truncate.js'), 'utf8'), fixedImplementation, JSON.stringify(events.at(-1)))
  assert.equal(readFileSync(join(projectRoot, 'truncate.test.js'), 'utf8'), fixedTest)
  const log = engine.getParityRuntime().sessionEvents.events
  const started = log.filter(event => event.kind === 'tool_started')
  const lastWrite = Math.max(...started.filter(event => event.tool_name === 'write_file').map(event => event.seq))
  const testStart = started.find(event => event.tool_name === 'run_command' && event.target_summary === 'node --test truncate.test.js')
  assert.ok(testStart && testStart.seq > lastWrite, 'the test must run after the final edit')
  assert.notEqual(events.at(-1)?.type, 'failed')
  // Independent oracle: preserved text, short inputs, length and digit boundaries.
  const run = (text: string, max: number, marker: string): string => {
    const url = pathToFileURL(join(projectRoot, 'truncate.js')).href
    const result = spawnSync(process.execPath, ['-e',
      `import(${JSON.stringify(url)}).then(m => process.stdout.write(JSON.stringify(m.truncate(${JSON.stringify(text)}, ${max}, ${JSON.stringify(marker)}))))`,
    ], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout) as string
  }
  for (const text of ['', 'a', 'abc', 'abcdef', 'abcdefghij']) {
    for (const max of [1, 2, 3, 5]) {
      for (const marker of ['', '~', '~1', '~12', '1234']) {
        const out = run(text, max, marker)
        assert.ok(out.length <= max, `${JSON.stringify({ text, max, marker, out })}`)
        if (text.length <= max) assert.equal(out, text)
        else if (marker.length < max) assert.equal(out, text.slice(0, max - marker.length) + marker)
      }
    }
  }
  const own = spawnSync(process.execPath, ['--test', 'truncate.test.js'], { cwd: projectRoot, encoding: 'utf8' })
  assert.equal(own.status, 0, own.stdout + own.stderr)
  engine.closeAdmissionStore()
})
