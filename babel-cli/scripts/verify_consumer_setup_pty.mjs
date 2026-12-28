// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'

const credential = 'synthetic-pty-setup-credential'
const replacement = 'synthetic-pty-replacement-credential'
const model = 'deepseek/deepseek-v4.1-flash-1214'
const intro = 'Babel is a coding agent'
const go = text => [...(text ? [{ send: text }] : []), { key: 'enter' }]
const wait = text => ({ wait_for: text, timeout_ms: 12000 })

const startup = [wait('Input ›')]
const setup = [
  ...go('/setup'), wait(`${intro} that can inspect`), wait('Choose an AI service'),
]
const fields = [
  ...go(''), wait('Choose an account'), ...go(''), wait('Use the API key'), ...go('y'),
  wait('Default model (#number'), ...go('/advanced'), wait('Exact model ID'),
  ...go(''), wait('Context capacity in tokens'), ...go(''), wait('Output budget in tokens'),
  ...go(''), wait('Save this model'),
]
const close = [
  { send: '\x15' }, ...go('/help setup'), wait('Help for "/setup"'),
  ...go('/exit'), wait('Babel session ended'),
]

const fixtures = [
  {
    name: 'fresh-setup-cancelled',
    steps: [
      wait('Setup ›'), { send: 'Hello?\r\r' }, wait('Choose an AI service'),
      { send: '\x1b' }, wait('Setup › Hello?'), wait('Not sent'), wait('F2  Connection options'),
      { send: '\x1bOQ' }, wait('Choose an AI service'),
      { send: '\x1b' }, wait('Setup › Hello?'), wait('Not sent'), ...close,
    ],
    fresh: true, repeated: true,
  },
  {
    name: 'save-after-resize',
    steps: [
      ...startup, ...go('/settings set budgetUsd 0.25'), wait('Saved budgetUsd = 0.25'),
      ...setup, ...fields, { resize: [34, 120] }, { sleep_ms: 200 },
      ...go('?'), wait('Enter yes to save or no to cancel.'), wait('Save this model'), ...go('y'),
      wait('Configured, connectivity unverified'), wait('Input ›'), ...close,
    ],
    budgetUsd: 0.25,
    resized: true,
  },
  {
    name: 'cancel-then-reopen',
    steps: [
      ...startup, ...setup, ...fields, { key: 'ctrl-c' },
      wait('Setup cancelled'), wait('Input ›'),
      ...setup, ...go('0'), wait('Input ›'), ...close,
    ],
    budgetUsd: 'unlimited',
    repeated: true,
  },
  {
    name: 'rejected-credential-then-new-account',
    steps: [
      wait('Provider authentication was rejected'), wait('Connection ›'),
      ...go('/provider check'), wait('provider rejected the credential'),
      ...setup, ...go(''), wait('Choose an account'), ...go('Add account'),
      wait('Connection name'), ...go('pty-recovery'), wait('Paste API key (masked)'),
      ...go(replacement), wait('Default model (#number'), ...go(`/search ${model}`),
      wait('Default model (#number'), ...go('#1'), wait('Configured, connectivity unverified'), wait('Input ›'),
      ...go('/provider check --json'), wait('"status": "authenticated"'), ...close,
    ],
    budgetUsd: 'unlimited',
    accountRecovery: true,
  },
]

const budgetCorrection = {
  name: 'invalid-budget-correction',
  steps: [
    ...startup, ...go('/settings set budgetUsd oops'), wait('budgetUsd must be a positive number'),
    ...go('/settings set budgetUsd 0'), wait('budgetUsd must be a positive number'),
    ...go('/settings set budgetUsd 0.25'), wait('Saved budgetUsd = 0.25'), ...close,
  ],
  budgetUsd: 0.25,
}

function doFixture(bin, artifacts, { name, steps, budgetUsd, resized, repeated, accountRecovery, fresh }) {
  const dir = mkdtempSync(join(tmpdir(), 'babel-setup-pty-'))
  const env = consumerEnvironment(process.env, dir)
  const workspace = join(dir, 'workspace')
  const reports = join(artifacts, name)
  const script = join(dir, 'steps.json')
  const rawPath = join(dir, 'transcript.raw')
  const textPath = join(dir, 'transcript.txt')
  const wirePath = join(dir, 'wire.jsonl')
  const preload = join(dir, 'preload.mjs')
  const blocker = new URL('./block_consumer_network.mjs', import.meta.url).href
  delete env.BABEL_DRY_RUN
  Object.assign(env, {
    BABEL_PROJECT_ROOT: workspace, BABEL_RUNS_DIR: join(dir, 'runs'),
    LANG: 'C.UTF-8', ...(!fresh ? { OPENROUTER_API_KEY: credential } : {}), TERM: 'xterm-256color',
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  })
  for (const path of [workspace, env.BABEL_STATE_DIR, env.HOME, reports]) mkdirSync(path, { recursive: true })

  const prefs = join(env.BABEL_STATE_DIR, 'preferences.json')
  const initialPrefs = JSON.stringify({
    schemaVersion: 1,
    connections: { openrouter: { id: 'openrouter', provider: 'openrouter', model, apiKeyEnvVar: 'OPENROUTER_API_KEY' } },
    defaults: { connection: 'openrouter', model, budgetUsd: 'unlimited' },
    setup: { completed: true },
  })
  if (!fresh) writeFileSync(prefs, initialPrefs)
  writeFileSync(script, JSON.stringify(steps))
  writeFileSync(preload, `
import ${JSON.stringify(blocker)}
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, request) => {
  const authorization = new Headers(request?.headers).get('authorization')
  const key = authorization === 'Bearer ' + ${JSON.stringify(credential)} ? 'initial'
    : authorization === 'Bearer ' + ${JSON.stringify(replacement)} ? 'replacement' : 'unexpected'
  const metadata = String(url) === 'https://openrouter.ai/api/v1/models/user' && request?.method === 'GET' && !request.body
  appendFileSync(${JSON.stringify(wirePath)}, (metadata ? key : 'unexpected request') + '\\n')
  if (!metadata || key === 'unexpected') throw new Error('Unexpected provider request')
  if (${Boolean(accountRecovery)} && key === 'initial') return new Response('{}', { status: 401 })
  return Response.json({ data: [{ id: ${JSON.stringify(model)}, supported_parameters: ['tools'] }] })
}
`)
  try {
    const driver = spawnSync('python3', [
      fileURLToPath(new URL('./pty_driver.py', import.meta.url)),
      '--ordered', '--script', script, '--cwd', workspace, '--rows', '30', '--cols', '100',
      '--raw-transcript', rawPath, '--transcript', textPath, '--', process.execPath, bin,
    ], { env, encoding: 'utf8', timeout: 65000 })
    const read = path => existsSync(path) ? readFileSync(path, 'utf8') : ''
    const redact = value => value.replaceAll(credential, '[synthetic]').replaceAll(replacement, '[synthetic]')
    const raw = read(rawPath)
    const transcript = read(textPath)
    const result = driver.stdout ? JSON.parse(driver.stdout) : { error: driver.error?.message }
    writeFileSync(join(reports, 'transcript.raw'), redact(raw))
    writeFileSync(join(reports, 'result.json'), redact(JSON.stringify(result, null, 2)) + '\n')
    writeFileSync(join(reports, 'wire.jsonl'), read(wirePath))
    const positions = [...raw.matchAll(/Babel is a coding agent/g)].map(match => match.index)
    assert.equal(positions.length, name === 'invalid-budget-correction' ? 0 : repeated ? 2 : 1, `${name}: each setup opens exactly once`)
    for (const offset of fresh ? [] : positions) {
      const entry = raw.slice(Math.max(raw.lastIndexOf('Input ›', offset), raw.lastIndexOf('Connection ›', offset)), offset)
      assert.match(entry, /\x1b\[\?25h\x1b\[2J\x1b\[H\r?\n$/, `${name}: clean viewport and visible cursor before setup`)
    }
    assert.equal(driver.status, 0, `${name}: ${redact(result.error ?? result.transcript_tail ?? driver.stderr)}`)
    assert.equal(result.exit_code, 0)
    assert.equal(result.cursor_restored, true)
    assert.equal(result.tty_mode_restored, true)
    assert.equal(result.sgr_reset_at_exit, true)
    assert.doesNotMatch(transcript, /(?:Unhandled Rejection|Uncaught Exception)/i)
    assert.equal(raw.includes(credential) || raw.includes(replacement), false, `${name}: terminal printed a synthetic credential`)
    const observedRequests = read(wirePath).trim().split('\n').filter(Boolean)
    assert.deepEqual(observedRequests, fresh ? [] : accountRecovery ? ['initial', 'initial', 'replacement', 'replacement'] : ['initial'])
    const saved = read(prefs)
    if (fresh) {
      assert.equal(saved, '', 'fresh cancellation leaves preferences absent')
      assert.doesNotMatch(transcript, /Guide · search actions/, 'F2 goes straight to setup')
    }
    else assert.equal(JSON.parse(saved).defaults.budgetUsd, budgetUsd)
    if (name === 'cancel-then-reopen') assert.equal(saved, initialPrefs, 'cancellation leaves preferences untouched')
    if (accountRecovery) {
      assert.equal(JSON.parse(saved).defaults.connection, 'pty-recovery')
      assert.equal(JSON.parse(saved).defaults.model, model)
      assert.equal(JSON.parse(saved).connections['pty-recovery'].model, model)
      assert.match(transcript, /"inference": "unverified"/)
    }
    if (resized) {
      const returned = raw.slice(raw.lastIndexOf('\x1b[?1049l', raw.indexOf('Configured, connectivity unverified')))
      assert.doesNotMatch(returned, /(?:\r?\n){34}/)
      assert.match(returned, /\x1b\[1;1H[\s\S]*Configured, connectivity unverified[\s\S]*Input ›[\s\S]*\x1b\[34;1H/)
    }
    return { name, exitCode: result.exit_code, durationMs: result.duration_ms, cursorRestored: true, ttyModeRestored: true, requests: observedRequests }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Drive the installed CLI through real Linux PTY setup and subsequent commands. */
export function verifyInstalledSetupPty(bin, artifacts, { requireBudgetCorrection = false } = {}) {
  assert.equal(process.platform, 'linux', 'Installed setup qualification requires a Linux PTY')
  const journeys = requireBudgetCorrection ? [...fixtures, budgetCorrection] : fixtures
  return journeys.map(fixture => doFixture(bin, artifacts, fixture))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , bin, artifacts, requirement] = process.argv
  assert.ok(bin && artifacts && (!requirement || requirement === '--budget-correction'),
    'Usage: node scripts/verify_consumer_setup_pty.mjs <installed-bin> <evidence-dir> [--budget-correction]')
  console.log(JSON.stringify(verifyInstalledSetupPty(resolve(bin), resolve(artifacts), {
    requireBudgetCorrection: requirement === '--budget-correction',
  }), null, 2))
}
