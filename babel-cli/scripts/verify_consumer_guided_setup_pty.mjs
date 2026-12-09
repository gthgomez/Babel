// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'

const credential = 'synthetic-guided-setup-key'
const model = 'deepseek/deepseek-v4.1-flash-1017'
const wait = text => ({ wait_for: text, timeout_ms: 12000 })
const go = text => [...(text ? [{ send: text }] : []), { key: 'enter' }]
const provider = key => [wait('(number or name):'), ...go(key), wait('Connection name'), ...go('')]
const openRouter = provider('1')
const keySource = wait('Use the API key from environment (OPENROUTER_API_KEY)')
const suggested = [
  wait('DeepSeek Flash 4.1 (recommended by Babel). Context tokens: 1000000. Output tokens: Babel runtime default.'),
  wait('Model setup'), ...go(''), wait('Per-task budget in USD'),
]
const finish = [wait('Save this connection and budget'), ...go('y')]
const saveKey = [
  wait('Save a key to your private profile'), ...go('y'), wait('Paste API key (masked)'),
]
const configured = wait('Configured, connectivity unverified. No request has been sent.')
const defaults = { connection: 'openrouter', model, budgetUsd: 0.25, modelsByConnection: { openrouter: model } }

function verifySaved(settings, expectedDefaults, limits = {}) {
  assert.deepEqual(settings.defaults, expectedDefaults)
  const connection = settings.connections[expectedDefaults.connection]
  assert.equal(connection.model, expectedDefaults.model)
  assert.equal(connection.contextWindow, limits.contextWindow)
  assert.equal(connection.maxOutputTokens, limits.maxOutputTokens)
  assert.equal(settings.setup.completed, true)
}

const fixtures = [
  {
    name: 'confirm-environment-and-use-recommendation',
    ambientKey: 'OPENROUTER_API_KEY',
    steps: [
      ...openRouter, keySource, ...go('y'), ...suggested,
      ...go(''), wait('Choose a positive budget or unlimited.'), wait('Per-task budget in USD'),
      ...go('0.25'), ...finish, configured,
    ],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /Exact model ID|Context capacity in tokens|Output budget in tokens/)
      assert.match(transcript, /Plan, thorough review and Apply currently reject finite caps before inference/)
    },
  },
  {
    name: 'save-masked-key-and-use-recommendation',
    steps: [...openRouter, ...suggested, ...go('0.25'), ...finish, ...saveKey, ...go(credential), configured],
    verify(settings, privateProfile) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile === `OPENROUTER_API_KEY=${credential}\n`, true)
    },
  },
  {
    name: 'enter-advanced-model-and-correct-limits',
    ambientKey: 'OPENROUTER_API_KEY',
    steps: [
      ...openRouter, keySource, ...go('y'), wait('Model setup'), ...go('a'), wait('Exact model ID'),
      ...go('vendor/example'), wait('custom exact model ID (unverified)'), wait('Context capacity in tokens'),
      ...go('10000'), wait('Output budget in tokens'), ...go('10000'), wait('smaller than context capacity'),
      wait('Output budget in tokens'), ...go('800'), wait('Per-task budget in USD'),
      ...go('0.25'), ...finish, configured,
    ],
    verify(settings, privateProfile) {
      const custom = 'vendor/example'
      verifySaved(settings, { ...defaults, model: custom, modelsByConnection: { openrouter: custom } },
        { contextWindow: 10000, maxOutputTokens: 800 })
      assert.equal(privateProfile, '')
    },
  },
  {
    name: 'provider-without-recommendation-offers-picker',
    ambientKey: 'COMMAND_CODE_API_KEY',
    steps: [
      ...provider('2'), wait('Use the API key from environment (COMMAND_CODE_API_KEY)'), ...go('y'),
      wait('No bundled model is recommended'), wait('Model setup'), ...go(''), wait('Exact model ID'),
      ...go('/search deepseek-v4.1-flash'), wait('#1. deepseek/deepseek-v4.1-flash'), wait('Exact model ID'),
      ...go('#1'), wait('Context capacity in tokens'), ...go(''), wait('Output budget in tokens'), ...go(''),
      wait('Per-task budget in USD'), ...go('0.25'), wait('Save this connection and budget'), ...go('/cancel'),
    ],
    verify(settings, privateProfile, transcript) {
      assert.equal(settings, null)
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /recommended by Babel/)
    },
  },
  {
    name: 'decline-unconfirmed-environment-source',
    ambientKey: 'OPENROUTER_API_KEY',
    steps: [...openRouter, keySource, ...go(''), wait('Setup left your active connection unchanged')],
    verify(settings, privateProfile, transcript) {
      assert.equal(settings, null)
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /Model setup|Save this connection/)
    },
  },
  {
    name: 'cancel-masked-entry-without-saving',
    steps: [
      ...openRouter, ...suggested, ...go('0.25'), ...finish, ...saveKey,
      { send: credential }, { key: 'ctrl-c' }, wait('No preferences or credentials were saved'),
    ],
    verify(settings, privateProfile) {
      assert.equal(settings, null)
      assert.equal(privateProfile, '')
    },
  },
]

function runFixture(bin, artifacts, fixture) {
  const root = mkdtempSync(join(tmpdir(), 'babel-guided-setup-pty-'))
  const env = consumerEnvironment(process.env, root)
  const project = join(root, 'project')
  const reports = join(artifacts, fixture.name)
  const script = join(root, 'steps.json')
  const preload = join(root, 'preload.mjs')
  const wire = join(root, 'requests.txt')
  const transcriptPath = join(root, 'transcript.txt')
  const rawPath = join(root, 'transcript.raw')
  const blocker = new URL('./block_consumer_network.mjs', import.meta.url).href
  delete env.BABEL_DRY_RUN
  Object.assign(env, {
    TERM: 'xterm-256color', LANG: 'C.UTF-8', BABEL_PROJECT_ROOT: project,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    ...(fixture.ambientKey ? { [fixture.ambientKey]: credential } : {}),
  })
  mkdirSync(project, { recursive: true })
  mkdirSync(reports, { recursive: true })
  writeFileSync(script, JSON.stringify(fixture.steps))
  writeFileSync(preload, `
import ${JSON.stringify(blocker)}
import { appendFileSync } from 'node:fs'
// Evaluate the bundled recommendation at a fixed date in its metadata window.
const RealDate = Date
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : ['2026-12-09T00:00:00Z'])) }
}
globalThis.fetch = async () => {
  appendFileSync(${JSON.stringify(wire)}, 'unexpected request\\n')
  throw new Error('Unexpected provider request during setup')
}
`)
  try {
    const driver = spawnSync('python3', [
      fileURLToPath(new URL('./pty_driver.py', import.meta.url)), '--ordered',
      '--script', script, '--cwd', project, '--rows', '30', '--cols', '120',
      '--transcript', transcriptPath, '--raw-transcript', rawPath, '--', process.execPath, bin, 'setup',
    ], { env, encoding: 'utf8', timeout: 65000 })
    const read = path => existsSync(path) ? readFileSync(path, 'utf8') : ''
    const redact = value => value.replaceAll(credential, '[synthetic]')
    const transcript = read(transcriptPath)
    const result = driver.stdout ? JSON.parse(driver.stdout) : { error: driver.error?.message }
    writeFileSync(join(reports, 'transcript.txt'), redact(transcript))
    writeFileSync(join(reports, 'result.json'), redact(JSON.stringify(result, null, 2)) + '\n')
    assert.equal(driver.status, 0, `${fixture.name}: ${redact(result.error ?? result.transcript_tail ?? driver.stderr)}`)
    assert.equal(result.exit_code, 0)
    assert.equal(result.tty_mode_restored, true)
    assert.equal(read(rawPath).includes(credential), false, `${fixture.name}: terminal printed the credential`)
    assert.doesNotMatch(transcript, /Unhandled Rejection|Uncaught Exception/)
    assert.equal(read(wire), '', `${fixture.name}: setup attempted a provider request`)
    const preferences = read(join(env.BABEL_STATE_DIR, 'preferences.json'))
    assert.equal(preferences.includes(credential), false, `${fixture.name}: preferences contain the credential`)
    const privatePath = join(env.BABEL_CONFIG_DIR, '.env')
    fixture.verify(preferences ? JSON.parse(preferences) : null, read(privatePath), transcript)
    return { name: fixture.name, exitCode: result.exit_code, ttyModeRestored: true, requests: 0 }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** Run the standalone installed setup command in fresh Linux terminal profiles. */
export function verifyInstalledGuidedSetupPty(bin, artifacts) {
  assert.equal(process.platform, 'linux', 'Guided setup qualification requires a Linux PTY')
  return fixtures.map(fixture => runFixture(bin, artifacts, fixture))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , bin, artifacts] = process.argv
  assert.ok(bin && artifacts, 'Usage: node scripts/verify_consumer_guided_setup_pty.mjs <installed-bin> <evidence-dir>')
  console.log(JSON.stringify(verifyInstalledGuidedSetupPty(resolve(bin), resolve(artifacts)), null, 2))
}
