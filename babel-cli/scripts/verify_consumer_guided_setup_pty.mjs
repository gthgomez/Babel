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
const model = 'deepseek/deepseek-v4.1-flash-1214'
const wait = text => ({ wait_for: text, timeout_ms: 12000 })
const go = text => [...(text ? [{ send: text }] : []), { key: 'enter' }]
const provider = key => [wait('Choose an AI service'), ...go(key)]
const openRouter = provider('1')
const keySource = wait('Use the API key from the environment (OPENROUTER_API_KEY)')
const privateKeySource = [
  wait('Use the API key from your private profile (OPENROUTER_API_KEY)'),
  wait('y to use existing, a to enter another, /cancel'),
]
const modelPrompt = wait('Default model (#number')
const recommended = [wait('DeepSeek Flash 4.1 1214 (recommended by Babel)'), wait('Enter: save default')]
const suggested = [...recommended, ...go('')]
const explicitModelRequired = wait('Choose a displayed model number')
const masked = wait('Paste API key (masked)')
const configured = wait('Configured, connectivity unverified. Setup did not send your task.')
const defaults = { connection: 'openrouter', model, modelsByConnection: { openrouter: model } }
const initialProfile = `OPENROUTER_API_KEY=${credential}\n`
const overriddenModel = 'fixture/different-openrouter-model'
const mockAnswer = 'Hello from the configured provider.'
const task = 'Hello!'
const openRepair = [
  { send: '\x10' }, wait('Repair provider key (keeps your draft)'), { key: 'enter' }, masked,
]
const repairedStartup = [
  wait('Setup ›'), { send: task + '\r\r' },
  ...openRouter, masked, ...go(credential), ...suggested, configured,
  wait('Connection › Hello!'), wait('F2  Repair provider key'), wait('Authentication rejected'),
  { send: 'x' }, wait('Hello!x'),
  { send: '\x1bOQ' }, masked, { key: 'ctrl-c' }, wait('Connection ›'), wait('Hello!x'),
  ...openRepair, ...go(replacement), wait('Input › Hello!x'), wait('Authentication accepted'),
  { key: '\x7f' }, wait(task),
]
const closeStartup = [...go('/exit'), wait('Babel session ended')]
const headlessTasks = [
  ['run', '--mode', 'chat-headless', '--json', task],
  ['plan', '--json', 'Plan a small change to this project.'],
  ['ask', '--json', 'What can you tell me about this project?'],
]

function verifySaved(settings, expectedDefaults, limits = {}) {
  assert.deepEqual(settings.defaults, expectedDefaults)
  const connection = settings.connections[expectedDefaults.connection]
  assert.equal(connection.model, expectedDefaults.model)
  assert.equal(connection.contextWindow, limits.contextWindow)
  assert.equal(connection.maxOutputTokens, limits.maxOutputTokens)
  assert.equal(settings.setup.completed, true)
}

function verifyRepairedStartup(settings, privateProfile, transcript) {
  verifySaved(settings, defaults)
  assert.equal(privateProfile === `OPENROUTER_API_KEY=${replacement}\n`, true)
  assert.doesNotMatch(transcript, /Exact model ID|Context capacity in tokens|Output budget in tokens/)
}

const fixtures = [
  {
    name: 'confirm-environment-and-accept-recommendation-with-enter',
    ambientKey: 'OPENROUTER_API_KEY',
    checkHeadless: true,
    steps: [...openRouter, keySource, ...go('y'), ...suggested, configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile, '')
      assert.match(transcript, /Bundled models for OpenRouter/)
      assert.match(transcript, /#2\./)
      assert.doesNotMatch(transcript, /Connection name|Exact model ID|Context capacity|Output budget|Per-task budget/)
    },
  },
  {
    name: 'save-masked-key-and-accept-recommendation-with-enter',
    steps: [...openRouter, masked, ...go('short'), wait('Enter a valid API key'), masked, ...go(credential), ...suggested, configured],
    verify(settings, privateProfile) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile === initialProfile, true)
    },
  },
  {
    name: 'search-hides-the-default-and-an-alternate-requires-selection',
    steps: [...openRouter, masked, ...go(credential), ...recommended, ...go('/search mimo-v2.6-flash'),
      wait('#1. xiaomi/mimo-v2.6-flash'), modelPrompt, ...go(''), explicitModelRequired, modelPrompt, ...go('#1'), configured],
    verify(settings, privateProfile, transcript) {
      const alternate = 'xiaomi/mimo-v2.6-flash'
      verifySaved(settings, { ...defaults, model: alternate, modelsByConnection: { openrouter: alternate } })
      assert.equal(privateProfile === initialProfile, true)
      assert.doesNotMatch(transcript.slice(transcript.indexOf('#1. xiaomi/mimo-v2.6-flash')), /Enter for|Exact model ID|Context capacity|Output budget/)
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
      ...go('a'), wait('Update the key and restart Babel'), keySource, ...go('y'), ...suggested, configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, defaults)
      assert.equal(privateProfile === `OPENROUTER_API_KEY=${replacement}\n`, true)
      assert.doesNotMatch(transcript, /a to enter another|Paste API key|Enter y to use the existing key or \/cancel/)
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
      modelPrompt, ...go(''), explicitModelRequired, modelPrompt, ...go('/search deepseek-v4.1-flash'),
      wait('#1. deepseek/deepseek-v4.1-flash'), modelPrompt, ...go('#1'), configured],
    verify(settings, privateProfile, transcript) {
      const picked = 'deepseek/deepseek-v4.1-flash'
      verifySaved(settings, { connection: 'command-code', model: picked, modelsByConnection: { 'command-code': picked } })
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /recommended by Babel|Enter for|Exact model ID|Context capacity in tokens|Output budget in tokens|z-ai\/glm-5\.3-flash/)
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
    steps: [...openRouter, keySource, ...go('y'), wait(`#1. ${policyOverride.modelId}`), modelPrompt,
      ...go(''), explicitModelRequired, modelPrompt, ...go('#1'), configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, { ...defaults, model: policyOverride.modelId, modelsByConnection: { openrouter: policyOverride.modelId } })
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /recommended by Babel|Enter for|other-provider\/model|unverified\/model|disabled\/model|Bundled models for|Exact model ID|Context capacity|Output budget/)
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
      ...go(''), explicitModelRequired, modelPrompt, ...go('/advanced'), wait('Exact model ID'), ...go('fixture-local'), wait('Context capacity'), ...go(''),
      wait('Output budget'), ...go(''), wait('Save this model'), ...go('y'), configured],
    verify(settings, privateProfile, transcript) {
      verifySaved(settings, { connection: 'ollama', model: 'fixture-local', modelsByConnection: { ollama: 'fixture-local' } })
      assert.equal(privateProfile, '')
      assert.doesNotMatch(transcript, /Paste API key|Per-task budget|Enter for/)
    },
  },
  {
    name: 'fresh-startup-repairs-credential-and-explicitly-sends-edited-draft', startup: 'send',
    steps: [...repairedStartup, { key: 'enter' }, wait(mockAnswer), ...closeStartup],
    verify: verifyRepairedStartup,
  },
  {
    name: 'repair-keeps-the-edited-draft-unsent', startup: 'hold',
    steps: [...repairedStartup, { send: '\x15' }, ...closeStartup],
    verify: verifyRepairedStartup,
  },
  {
    name: 'fresh-manual-provider-selection-without-a-cap', startup: 'manual', checkHeadless: true,
    ambientKey: 'OPENROUTER_API_KEY',
    steps: [wait('Input ›'), wait('Authentication accepted'), ...go(task), wait(mockAnswer), ...closeStartup],
    verify(settings, profile) {
      assert.equal(settings.defaults.connection, 'openrouter')
      assert.equal(settings.connections.openrouter.model, model)
      assert.equal(settings.defaults.budgetUsd, undefined)
      assert.equal(settings.setup?.completed, undefined)
      assert.equal(profile, '')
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
  const read = path => existsSync(path) ? readFileSync(path, 'utf8') : ''
  const requests = () => read(wire).trim().split('\n').filter(Boolean)
  delete env.BABEL_DRY_RUN
  Object.assign(env, {
    TERM: 'xterm-256color', LANG: 'C.UTF-8', BABEL_PROJECT_ROOT: project, BABEL_RUNS_DIR: join(root, 'runs'),
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    ...(fixture.ambientKey ? { [fixture.ambientKey]: credential } : {}),
  })
  mkdirSync(project, { recursive: true })
  mkdirSync(env.HOME, { recursive: true })
  mkdirSync(reports, { recursive: true })
  if (fixture.checkHeadless) {
    const git = spawnSync('git', ['init', '--quiet'], { env, cwd: project, encoding: 'utf8' })
    assert.ifError(git.error)
    assert.equal(git.status, 0, git.stderr)
    writeFileSync(join(project, 'README.md'), '# Mock provider fixture\n')
  }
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
  constructor(...args) { super(...(args.length ? args : ['2026-12-28T00:00:00Z'])) }
}
globalThis.fetch = async (url, request) => {
  const record = value => appendFileSync(${JSON.stringify(wire)}, value + '\\n')
  const auth = new Headers(request?.headers).get('authorization')
  const key = auth === 'Bearer ' + ${JSON.stringify(credential)} ? 'initial'
    : auth === 'Bearer ' + ${JSON.stringify(replacement)} ? 'replacement' : 'unexpected'
  const surface = process.env.BABEL_FIXTURE_SURFACE
  if ((${Boolean(fixture.startup)} || surface) && key !== 'unexpected') {
    if (String(url) === 'https://openrouter.ai/api/v1/models/user' && request?.method === 'GET' && !request.body) {
      record('metadata ' + key)
      if (key === 'initial' && ${fixture.startup === 'send' || fixture.startup === 'hold'}) return new Response('{}', { status: 401 })
      return Response.json({ data: [{ id: ${JSON.stringify(model)}, supported_parameters: ['tools'] }] })
    }
    if (String(url) === 'https://openrouter.ai/api/v1/chat/completions' && request?.method === 'POST') {
      const body = JSON.parse(String(request.body))
      const lastUser = body.messages?.findLast(message => message.role === 'user')
      const user = lastUser?.content
      if (typeof user === 'string' && body.model === ${JSON.stringify(model)}) {
        const answer = ${JSON.stringify(mockAnswer)}
        let text
        let stage
        if (surface === 'run' && user === ${JSON.stringify(task)} && key === 'initial') {
          stage = 'run'
          text = answer
        } else if (['plan', 'ask'].includes(surface) && key === 'initial') {
          const discovery = user.includes('# Babel Lite Read-Only Discovery')
          stage = discovery ? surface + ' discovery' : surface
          text = JSON.stringify(discovery ? { actions: [{ type: 'finish', summary: 'Fixture discovery completed', verification: [] }] }
            : { schema_version: 1, status: surface === 'plan' ? 'PLAN_READY' : 'ANSWER_READY', summary: answer, answer })
        } else if (!surface && user === ${JSON.stringify(task)} && key === ${JSON.stringify(fixture.startup === 'manual' ? 'initial' : 'replacement')}) {
          stage = 'chat'
          text = answer
        }
        if (stage) {
          record('inference ' + stage)
          const packet = { model: body.model, usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } }
          if (!body.stream) return Response.json({ ...packet, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] })
          packet.choices = [{ index: 0, delta: { content: text }, finish_reason: 'stop' }]
          return new Response('data: ' + JSON.stringify(packet) + '\\n\\ndata: [DONE]\\n\\n', {
            headers: { 'content-type': 'text/event-stream' },
          })
        }
      }
    }
  }
  record('unexpected request')
  throw new Error('Unexpected provider request during setup')
}
`)
  try {
    const cli = (args, surface) => {
      const result = spawnSync(process.execPath, [bin, ...args], {
        env: { ...env, ...(surface ? { BABEL_FIXTURE_SURFACE: surface } : {}) }, cwd: project, encoding: 'utf8', timeout: 30000,
      })
      assert.ifError(result.error)
      return { status: result.status, output: result.stdout + result.stderr }
    }
    const redact = value => value.replaceAll(credential, '[synthetic]').replaceAll(replacement, '[synthetic]')
    if (fixture.startup === 'manual') {
      for (const args of [['provider', 'connect', 'openrouter', '--model', model], ['provider', 'use', 'openrouter', '--save', 'user']]) {
        const result = cli(args)
        assert.equal(result.status, 0, redact(result.output))
      }
      assert.deepEqual(requests(), [], 'manual provider setup sent an unsolicited request')
    }
    const driver = spawnSync('python3', [
      fileURLToPath(new URL('./pty_driver.py', import.meta.url)), '--ordered',
      '--script', script, '--cwd', project, '--rows', '30', '--cols', '120',
      '--transcript', transcriptPath, '--raw-transcript', rawPath, '--', process.execPath, bin, ...(fixture.startup ? [] : ['setup']),
    ], { env, encoding: 'utf8', timeout: 65000 })
    const transcript = read(transcriptPath)
    const result = driver.stdout ? JSON.parse(driver.stdout) : { error: driver.error?.message }
    writeFileSync(join(reports, 'transcript.txt'), redact(transcript))
    writeFileSync(join(reports, 'result.json'), redact(JSON.stringify(result, null, 2)) + '\n')
    writeFileSync(join(reports, 'transcript.raw'), redact(read(rawPath)))
    writeFileSync(join(reports, 'requests.json'), JSON.stringify(requests(), null, 2) + '\n')
    assert.equal(driver.status, 0, `${fixture.name}: ${redact(result.error ?? result.transcript_tail ?? driver.stderr)}`)
    assert.equal(result.exit_code, 0)
    assert.equal(result.tty_mode_restored, true)
    assert.equal(read(rawPath) === redact(read(rawPath)), true, `${fixture.name}: terminal printed a credential`)
    assert.doesNotMatch(transcript, /Unhandled Rejection|Uncaught Exception|Spending is off|settings set budgetUsd/)
    const expectedRequests = fixture.startup ? ['metadata initial'] : []
    if (fixture.startup === 'send' || fixture.startup === 'hold') expectedRequests.push('metadata replacement')
    if (fixture.startup === 'send' || fixture.startup === 'manual') expectedRequests.push('inference chat')
    const verifyWire = () => {
      const actual = requests()
      writeFileSync(join(reports, 'requests.json'), JSON.stringify(actual, null, 2) + '\n')
      assert.deepEqual(actual, expectedRequests)
    }
    verifyWire()
    const preferences = read(join(env.BABEL_STATE_DIR, 'preferences.json'))
    assert.equal(preferences === redact(preferences), true, `${fixture.name}: preferences contain a credential`)
    fixture.verify(preferences ? JSON.parse(preferences) : null, read(privatePath), transcript)
    if (fixture.checkHeadless) {
      for (const args of headlessTasks) {
        const [surface] = args
        const headless = cli(args, surface)
        writeFileSync(join(reports, `${surface}.txt`), redact(headless.output))
        assert.equal(headless.status, 0, `${surface}: ${redact(headless.output)}`)
        assert.ok(headless.output.includes(mockAnswer), `${surface} omitted the mocked answer`)
        if (surface === 'plan' || surface === 'ask') expectedRequests.push(`inference ${surface} discovery`)
        expectedRequests.push(`inference ${surface}`)
        verifyWire()
      }
      if (!fixture.startup) {
        const cap = cli(['settings', 'set', 'budgetUsd', '0.25'])
        assert.equal(cap.status, 0, redact(cap.output))
        assert.equal(JSON.parse(read(join(env.BABEL_STATE_DIR, 'preferences.json'))).defaults.budgetUsd, 0.25)
        for (const args of headlessTasks.slice(1)) {
          const [surface] = args
          const capped = cli(args, surface)
          writeFileSync(join(reports, `${surface}-with-cap.txt`), redact(capped.output))
          assert.notEqual(capped.status, 0)
          assert.match(capped.output, /BUDGET_UNSUPPORTED/)
          verifyWire()
        }
      }
    }
    return { name: fixture.name, exitCode: result.exit_code, ttyModeRestored: true, requests: requests().length }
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
