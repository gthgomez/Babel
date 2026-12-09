// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'

const credential = 'synthetic-guided-setup-key'
const replacement = 'synthetic-guided-replacement-key'
const model = 'deepseek/deepseek-v4.1-flash-1017'
const wait = text => ({ wait_for: text, timeout_ms: 12000 })
const go = text => [...(text ? [{ send: text }] : []), { key: 'enter' }]
const provider = key => [wait('(number or name):'), ...go(key)]
const openRouter = provider('1')
const keySource = wait('Use the API key from the environment (OPENROUTER_API_KEY)')
const privateKeySource = [
  wait('Use the API key from your private profile (OPENROUTER_API_KEY)'),
  wait('y to use existing, a to enter another, /cancel'),
]
const modelPrompt = wait('Default model (#number')
const suggested = [wait('DeepSeek Flash 4.1 (recommended by Babel)'), modelPrompt, ...go('#1')]
const masked = wait('Paste API key (masked)')
const configured = wait('Configured, connectivity unverified. No request has been sent.')
const defaults = { connection: 'openrouter', model, modelsByConnection: { openrouter: model } }
const initialProfile = `OPENROUTER_API_KEY=${credential}\n`
const overriddenModel = 'fixture/different-openrouter-model'
const repairedResponse = 'Hello from the repaired connection.'
const openRepair = [
  { send: '\x10' }, wait('Repair provider key (keeps your draft)'), { key: 'enter' }, masked,
]
const repairedStartup = [
  ...openRouter, masked, ...go(credential), ...suggested, configured,
  wait('Provider authentication was rejected'), wait('Connection ›'),
  { send: 'Hello!x' }, wait('Hello!x'),
  ...openRepair, { key: 'ctrl-c' }, wait('Connection ›'), wait('Hello!x'),
  ...openRepair, ...go(replacement), wait('Spending is off for hosted inference'), wait('Hello!x'),
  { key: '\x7f' }, { key: 'enter' }, wait('Prompt not sent. Spending is off'), wait('Hello!'),
]
const authorize = [{ send: '\x15' }, ...go('/settings set budgetUsd unlimited'), wait('Saved budgetUsd = unlimited'), wait('Input ›')]
const closeStartup = [...go('/exit'), wait('Babel session ended')]

function verifySaved(settings, expectedDefaults, limits = {}) {
  assert.deepEqual(settings.defaults, expectedDefaults)
  const connection = settings.connections[expectedDefaults.connection]
  assert.equal(connection.model, expectedDefaults.model)
  assert.equal(connection.contextWindow, limits.contextWindow)
  assert.equal(connection.maxOutputTokens, limits.maxOutputTokens)
  assert.equal(settings.setup.completed, true)
}

function verifyRepairedStartup(settings, privateProfile, transcript, budget = undefined) {
  verifySaved(settings, { ...defaults, ...(budget !== undefined ? { budgetUsd: budget } : {}) })
  assert.equal(privateProfile === `OPENROUTER_API_KEY=${replacement}\n`, true)
  assert.doesNotMatch(transcript, /Exact model ID|Context capacity in tokens|Output budget in tokens|Per-task budget in USD/)
}

const fixtures = [
  {
    name: 'confirm-environment-and-pick-recommendation',
    ambientKey: 'OPENROUTER_API_KEY',
    checkHeadlessSpending: true,
    steps: [...openRouter, keySource, ...go('y'), ...suggested, configured, wait('Spending is off')],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile, '')
      assert.match(transcript, /Bundled models for OpenRouter/)
      assert.match(transcript, /#2\./)
      assert.doesNotMatch(transcript, /Connection name|Exact model ID|Context capacity|Output budget|Per-task budget/)
    },
  },
  {
    name: 'save-masked-key-and-pick-model-after-invalid-key',
    steps: [...openRouter, masked, ...go('short'), wait('Enter a valid API key'), masked, ...go(credential), ...suggested, configured],
    verify(settings, privateProfile) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile === initialProfile, true)
    },
  },
  {
    name: 'replace-effective-private-profile-key-for-new-connection',
    seedProfile: initialProfile,
    steps: [...openRouter, ...privateKeySource, ...go('a'), masked, ...go(replacement), ...suggested, configured],
    verify(settings, privateProfile) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile === `OPENROUTER_API_KEY=${replacement}\n`, true)
    },
  },
  {
    name: 'cancel-at-model-list-discards-masked-replacement',
    seedProfile: initialProfile,
    steps: [...openRouter, ...privateKeySource, ...go('a'), masked, ...go(replacement), modelPrompt,
      ...go('/cancel'), wait('No preferences or credentials were saved')],
    verify(settings, privateProfile) {
      assert.equal(settings, null)
      assert.equal(privateProfile === initialProfile, true)
    },
  },
  {
    name: 'explain-environment-precedence-with-a-shadowed-private-key',
    ambientKey: 'OPENROUTER_API_KEY',
    seedProfile: `OPENROUTER_API_KEY=${replacement}\n`,
    steps: [...openRouter, wait('update OPENROUTER_API_KEY in the environment and restart Babel'), keySource,
      ...go('a'), wait('Enter y to use the existing key or /cancel'), keySource, ...go('y'), ...suggested, configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile === `OPENROUTER_API_KEY=${replacement}\n`, true)
      assert.doesNotMatch(transcript, /a to enter another|Paste API key/)
    },
  },
  {
    name: 'enter-advanced-model-and-correct-limits',
    ambientKey: 'OPENROUTER_API_KEY',
    steps: [...openRouter, keySource, ...go('y'), modelPrompt, ...go('/advanced'), wait('Exact model ID'),
      ...go('vendor/example'), wait('Context capacity in tokens'),
      ...go('10000'), wait('Output budget in tokens'), ...go('10000'), wait('smaller than context capacity'),
      wait('Output budget in tokens'), ...go('800'), wait('Save this model'), ...go('y'), configured],
    verify(settings, privateProfile) {
      const custom = 'vendor/example'
      verifySaved(settings, { ...defaults, model: custom, modelsByConnection: { openrouter: custom } },
        { contextWindow: 10000, maxOutputTokens: 800 })
      assert.equal(privateProfile, '')
    },
  },
  {
    name: 'provider-without-recommendation-picks-bundled-model-directly',
    ambientKey: 'COMMAND_CODE_API_KEY',
    steps: [...provider('2'), wait('Use the API key from the environment (COMMAND_CODE_API_KEY)'), ...go('y'),
      modelPrompt, ...go('/search deepseek-v4.1-flash'), wait('#1. deepseek/deepseek-v4.1-flash'), modelPrompt, ...go('#1'), configured],
    verify(settings, privateProfile, transcript) {
      const picked = 'deepseek/deepseek-v4.1-flash'
      verifySaved(settings, { connection: 'command-code', model: picked, modelsByConnection: { 'command-code': picked } })
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /recommended by Babel|Exact model ID|Context capacity in tokens|Output budget in tokens|z-ai\/glm-5\.3-flash/)
    },
  },
  ...[
    { source: 'explicit', modelId: overriddenModel, name: 'explicit-policy-with-rebound-model-key' },
    { source: 'private', modelId: overriddenModel, name: 'private-policy-with-rebound-model-key' },
    { source: 'private', modelId: model, name: 'private-policy-with-matching-model-id' },
  ].map(policyOverride => ({
    name: policyOverride.name,
    ambientKey: 'OPENROUTER_API_KEY',
    policyOverride,
    steps: [...openRouter, keySource, ...go('y'), wait(`#1. ${policyOverride.modelId}`), modelPrompt, ...go('#1'), configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, { ...defaults, model: policyOverride.modelId, modelsByConnection: { openrouter: policyOverride.modelId } })
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /recommended by Babel|other-provider\/model|unverified\/model|disabled\/model|Bundled models for|Exact model ID|Context capacity|Output budget/)
    },
  })),
  {
    name: 'decline-unconfirmed-environment-source', ambientKey: 'OPENROUTER_API_KEY',
    steps: [...openRouter, keySource, ...go('/cancel')],
    verify(settings, privateProfile, transcript) {
      assert.equal(settings, null)
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /Default model|Paste API key/)
    },
  },
  {
    name: 'cancel-masked-entry-without-saving',
    steps: [...openRouter, masked, { send: credential }, { key: 'ctrl-c' }, wait('No preferences or credentials were saved')],
    verify(settings, privateProfile) {
      assert.equal(settings, null)
      assert.equal(privateProfile, '')
    },
  },
  {
    name: 'keyless-empty-catalog-goes-to-advanced-only-on-request',
    steps: [...provider('ollama'), wait('No bundled coding models are available for ollama'), modelPrompt,
      ...go('/advanced'), wait('Exact model ID'), ...go('fixture-local'), wait('Context capacity'), ...go(''),
      wait('Output budget'), ...go(''), wait('Save this model'), ...go('y'), configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, { connection: 'ollama', model: 'fixture-local', modelsByConnection: { ollama: 'fixture-local' } })
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /Paste API key|Per-task budget|Spending is off/)
    },
  },
  {
    name: 'fresh-startup-repairs-credential-and-sends-only-after-spending-authorization', startup: 'send',
    steps: [...repairedStartup, ...authorize, ...go('Hello!'), wait(repairedResponse), ...closeStartup],
    verify: (settings, profile, transcript) => verifyRepairedStartup(settings, profile, transcript, 'unlimited'),
  },
  {
    name: 'fresh-startup-retains-edited-draft-with-spending-off', startup: 'hold',
    steps: [...repairedStartup, { send: '\x15' }, ...closeStartup],
    verify: verifyRepairedStartup,
  },
  {
    name: 'explicit-spending-authorization-does-not-submit-the-draft', startup: 'authorize',
    steps: [...repairedStartup, ...authorize, ...closeStartup],
    verify: (settings, profile, transcript) => verifyRepairedStartup(settings, profile, transcript, 'unlimited'),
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
  if (fixture.policyOverride) {
    const policyPath = fixture.policyOverride.source === 'private'
      ? join(env.BABEL_CONFIG_DIR, 'model-policy.json') : join(root, 'model-policy-override.json')
    mkdirSync(dirname(policyPath), { recursive: true })
    writeFileSync(policyPath, JSON.stringify({
      models: {
        'deepseek-v4.1-flash-openrouter': {
          provider: 'openrouter', model_id: fixture.policyOverride.modelId, tier: 'standard',
          native_tool_use: true, context_window: 1000000, source_url: 'https://example.invalid/models',
          verified_at: '2026-10-30', expires_at: '2027-01-28',
        },
        other: { provider: 'command-code', model_id: 'other-provider/model', tier: 'standard' },
        unverified: { provider: 'openrouter', model_id: 'unverified/model', tier: 'standard', native_tool_use_unverified: true },
        disabled: { provider: 'openrouter', model_id: 'disabled/model', tier: 'standard', enabled: false },
      },
    }))
    if (fixture.policyOverride.source === 'explicit') env.BABEL_MODEL_POLICY_PATH = policyPath
  }
  const privatePath = join(env.BABEL_CONFIG_DIR, '.env')
  if (fixture.seedProfile) {
    mkdirSync(env.BABEL_CONFIG_DIR, { recursive: true, mode: 0o700 })
    writeFileSync(privatePath, fixture.seedProfile, { mode: 0o600 })
  }
  writeFileSync(script, JSON.stringify(fixture.steps))
  writeFileSync(preload, `
import ${JSON.stringify(blocker)}
import { appendFileSync } from 'node:fs'
// Evaluate the bundled recommendation at a fixed date in its metadata window.
const RealDate = Date
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : ['2026-12-09T00:00:00Z'])) }
}
globalThis.fetch = async (url, request) => {
  const record = value => appendFileSync(${JSON.stringify(wire)}, value + '\\n')
  const auth = new Headers(request?.headers).get('authorization')
  const key = auth === 'Bearer ' + ${JSON.stringify(credential)} ? 'initial'
    : auth === 'Bearer ' + ${JSON.stringify(replacement)} ? 'replacement' : 'unexpected'
  if (${Boolean(fixture.startup)} && key !== 'unexpected') {
    if (String(url) === 'https://openrouter.ai/api/v1/models/user' && request?.method === 'GET' && !request.body) {
      record('metadata ' + key)
      if (key === 'initial') return new Response('{}', { status: 401 })
      return Response.json({ data: [{ id: ${JSON.stringify(model)}, supported_parameters: ['tools'] }] })
    }
    if (String(url) === 'https://openrouter.ai/api/v1/chat/completions' && request?.method === 'POST') {
      const body = JSON.parse(String(request.body))
      const lastUser = body.messages?.findLast(message => message.role === 'user')
      if (key === 'replacement' && body.model === ${JSON.stringify(model)} && body.stream && lastUser?.content === 'Hello!') {
        record('inference edited draft')
        const packet = { model: body.model, choices: [{ index: 0, delta: { content: ${JSON.stringify(repairedResponse)} }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } }
        return new Response('data: ' + JSON.stringify(packet) + '\\n\\ndata: [DONE]\\n\\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
    }
  }
  record('unexpected request')
  throw new Error('Unexpected provider request during setup')
}
`)
  try {
    const driver = spawnSync('python3', [
      fileURLToPath(new URL('./pty_driver.py', import.meta.url)), '--ordered',
      '--script', script, '--cwd', project, '--rows', '30', '--cols', '120',
      '--transcript', transcriptPath, '--raw-transcript', rawPath, '--', process.execPath, bin, ...(fixture.startup ? [] : ['setup']),
    ], { env, encoding: 'utf8', timeout: 65000 })
    const read = path => existsSync(path) ? readFileSync(path, 'utf8') : ''
    const redact = value => value.replaceAll(credential, '[synthetic]').replaceAll(replacement, '[synthetic]')
    const transcript = read(transcriptPath)
    const result = driver.stdout ? JSON.parse(driver.stdout) : { error: driver.error?.message }
    writeFileSync(join(reports, 'transcript.txt'), redact(transcript))
    writeFileSync(join(reports, 'result.json'), redact(JSON.stringify(result, null, 2)) + '\n')
    assert.equal(driver.status, 0, `${fixture.name}: ${redact(result.error ?? result.transcript_tail ?? driver.stderr)}`)
    assert.equal(result.exit_code, 0)
    assert.equal(result.tty_mode_restored, true)
    assert.equal(read(rawPath) === redact(read(rawPath)), true, `${fixture.name}: terminal printed a credential`)
    assert.doesNotMatch(transcript, /Unhandled Rejection|Uncaught Exception/)
    if (fixture.checkHeadlessSpending) {
      const headless = spawnSync(process.execPath, [bin, 'run', '--mode', 'chat-headless', '--json', 'Explain this project.'],
        { env, cwd: project, encoding: 'utf8', timeout: 30000 })
      assert.ifError(headless.error)
      assert.notEqual(headless.status, 0)
      assert.match(headless.stdout + headless.stderr, /SPENDING_DISABLED|Spending is off/)
    }
    const requests = read(wire).trim().split('\n').filter(Boolean)
    writeFileSync(join(reports, 'requests.json'), JSON.stringify(requests, null, 2) + '\n')
    const expectedRequests = fixture.startup ? ['metadata initial', 'metadata replacement'] : []
    if (fixture.startup === 'send') expectedRequests.push('inference edited draft')
    assert.deepEqual(requests, expectedRequests)
    const preferences = read(join(env.BABEL_STATE_DIR, 'preferences.json'))
    assert.equal(preferences === redact(preferences), true, `${fixture.name}: preferences contain a credential`)
    fixture.verify(preferences ? JSON.parse(preferences) : null, read(privatePath), transcript)
    return { name: fixture.name, exitCode: result.exit_code, ttyModeRestored: true, requests: requests.length }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** Run standalone setup and first launch in fresh installed Linux terminal profiles. */
export function verifyInstalledGuidedSetupPty(bin, artifacts) {
  assert.equal(process.platform, 'linux', 'Guided setup qualification requires a Linux PTY')
  return fixtures.map(fixture => runFixture(bin, artifacts, fixture))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , bin, artifacts] = process.argv
  assert.ok(bin && artifacts, 'Usage: node scripts/verify_consumer_guided_setup_pty.mjs <installed-bin> <evidence-dir>')
  console.log(JSON.stringify(verifyInstalledGuidedSetupPty(resolve(bin), resolve(artifacts)), null, 2))
}
