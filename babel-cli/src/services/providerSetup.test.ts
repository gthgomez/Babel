import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSafeEnv } from '../utils/safeEnv.js'

function pinCatalogDate(t: TestContext, date = '2026-12-28'): void {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(date) })
}

test('a second named account preserves the first account credential and saves only a reference', async t => {
  pinCatalogDate(t)
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings, updateUserSettings } = await import('../config/userSettings.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-setup-accounts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const digest = createHash('sha256').update(`openrouter\0office`).digest('hex').slice(0, 32).toUpperCase()
  const ref = `BABEL_ACCOUNT_${digest}_API_KEY`
  const env = { BABEL_STATE_DIR: dir, BABEL_CONFIG_DIR: dir, OPENROUTER_API_KEY: 'first-fixture', [ref]: 'second-fixture' }
  updateUserSettings({ connections: { personal: { id: 'personal', provider: 'openrouter', model: 'vendor/first' } },
    defaults: { connection: 'personal', budgetUsd: 2 } }, { env })
  const answers = ['openrouter', 'office', 'yes', '/advanced', 'vendor/second', '', '', 'yes']
  const result = await runProviderSetup({ env, projectRoot: dir, interactive: true,
    question: async () => answers.shift() ?? '', write: () => {} })
  const settings = readUserSettings({ env })
  assert.equal(result.state, 'configured_unverified')
  assert.equal(settings.connections['office']?.apiKeyEnvVar, ref)
  assert.equal(settings.connections['personal']?.apiKeyEnvVar, undefined)
  assert.equal(env.OPENROUTER_API_KEY, 'first-fixture')
  assert.equal(getSafeEnv(env)[ref], undefined)
  assert.equal(JSON.stringify(settings).includes('second-fixture'), false)
})

test('noninteractive setup prints the private file and a placeholder example', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-setup-example-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: dir, BABEL_STATE_DIR: dir, OPENROUTER_API_KEY: 'sentinel-do-not-print' }
  let output = ''
  const result = await runProviderSetup({ env, projectRoot: dir, interactive: false, write: text => { output += text } })
  assert.equal(result.state, 'setup_required')
  assert.match(output, /babel-harness setup/)
  assert.match(output, /your-key-here/)
  assert.match(output, /DEEPINFRA_API_KEY=your-key-here/)
  assert.match(output, /Ollama/)
  assert.ok(output.includes(join(dir, '.env')))
  assert.equal(output.includes('sentinel-do-not-print'), false)
})

test('noninteractive fresh setup provides guidance without inference or selecting a provider', async () => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const env = { BABEL_STATE_DIR: mkdtempSync(join(tmpdir(), 'babel-setup-')) }
  const result = await runProviderSetup({ env, interactive: false, write: () => {} })
  assert.equal(result.state, 'setup_required')
  assert.equal(result.connection, null)
})

test('guided coding setup explains unqualified providers before saving a connection', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-unqualified-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: directory }
  const answers = ['groq', 'unknown-provider', '/cancel']
  let output = ''
  const result = await runProviderSetup({ env, projectRoot: directory, interactive: true,
    question: async prompt => {
      assert.match(prompt, /^Provider/)
      assert.ok(answers.length)
      return answers.shift()!
    }, write: text => { output += text } })
  assert.equal(result.cancelled, true)
  assert.equal(answers.length, 0)
  assert.match(output, /not yet qualified for coding/)
  assert.deepEqual(readUserSettings({ env }).connections, {})
})

test('OpenCode setup accepts its display name and keeps the existing subscription route', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-opencode-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory, BABEL_OPENCODE_GO_API_KEY: 'fixture-only' }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  const answers = ['OpenCode', 'yes', '#1']
  let output = ''
  const result = await runProviderSetup({ env, projectRoot: directory, interactive: true,
    question: async () => answers.shift()!, write: text => { output += text } })

  assert.match(output, /3\. OpenCode\n/)
  assert.match(output, /Bundled models for OpenCode/)
  assert.equal(result.state, 'configured_unverified')
  assert.equal(result.provider, 'opencode-go')
  assert.equal(readUserSettings({ env }).connections['opencode-go']?.provider, 'opencode-go')
  assert.equal(fetch.mock.callCount(), 0)
})

test('switching accounts keeps the outgoing active model and other remembered models', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings, updateUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-remembered-models-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }
  const accounts = ['personal', 'office', 'third'].map(id => [id, { id, provider: 'openrouter' as const }] as const)
  updateUserSettings({
    connections: Object.fromEntries(accounts),
    defaults: {
      connection: 'personal', model: 'vendor/Personal-Exact',
      modelsByConnection: { personal: 'vendor/Personal-Stale', third: 'vendor/Third-Remembered' },
    },
  }, { env })
  assert.equal(readUserSettings({ env }).defaults?.modelsByConnection?.personal, 'vendor/Personal-Stale')
  const answers = ['openrouter', 'office', 'yes', '/advanced', 'vendor/Office-Exact', '', '', 'yes']
  await runProviderSetup({ env, projectRoot: directory, interactive: true,
    question: async () => answers.shift()!, write: () => {} })

  assert.deepEqual(readUserSettings({ env }).defaults?.modelsByConnection, {
    personal: 'vendor/Personal-Exact', office: 'vendor/Office-Exact', third: 'vendor/Third-Remembered',
  })
})

test('advanced setup saves explicit model and overrides without a cap or key in preferences', async t => {
  pinCatalogDate(t)
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const env = { BABEL_STATE_DIR: mkdtempSync(join(tmpdir(), 'babel-setup-')), OPENROUTER_API_KEY: 'fixture-only' }
  const answers = ['openrouter', 'yes', '/advanced', 'vendor/exact-model', '128000', '8192', 'yes']
  const result = await runProviderSetup({ env, interactive: true, question: async () => answers.shift() ?? '', write: () => {} })
  assert.equal(result.state, 'configured_unverified')
  const settings = readUserSettings({ env })
  assert.equal(settings.defaults?.connection, 'openrouter')
  assert.equal(settings.connections['openrouter']?.model, 'vendor/exact-model')
  assert.equal(settings.defaults?.budgetUsd, undefined)
  assert.equal(settings.setup?.completed, true)
  assert.equal(JSON.stringify(settings).includes(env.OPENROUTER_API_KEY), false)
})

test('fresh OpenRouter setup confirms the key source and accepts the recommended model with Enter', async t => {
  pinCatalogDate(t)
  const { getSetupStatus, runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-default-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: directory, BABEL_CONFIG_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  assert.equal(getSetupStatus(env).provider, null)
  const answers = [
    [/^Provider/, 'openrouter'],
    [/^Use the API key from the environment \(OPENROUTER_API_KEY\)/, 'yes'],
    [/^Default model.*\[Enter for DeepSeek Flash 4\.1 1214\]/, ''],
  ] as const
  let step = 0
  let output = ''
  const result = await runProviderSetup({ env, interactive: true, question: async prompt => {
    const answer = answers[step++]
    assert.ok(answer)
    assert.match(prompt, answer[0])
    return answer[1]
  }, write: text => { output += text } })
  assert.equal(step, answers.length)
  assert.match(output, /DeepSeek Flash 4\.1 1214 \(recommended by Babel\)/)
  assert.doesNotMatch(output, /Context capacity|Output budget|Per-task budget/)
  assert.doesNotMatch(output, /fixture-only/)
  assert.equal(result.model, 'deepseek/deepseek-v4.1-flash-1214')
  assert.equal(result.state, 'configured_unverified')
  const settings = readUserSettings({ env })
  assert.equal(settings.connections.openrouter?.contextWindow, undefined)
  assert.equal(settings.connections.openrouter?.maxOutputTokens, undefined)
  assert.equal(settings.defaults?.budgetUsd, undefined)
  assert.equal(fetch.mock.callCount(), 0)
})

for (const [name, date] of [
  ['an expired catalog entry remains listed without a recommendation', '2027-03-29'],
  ['a future-verified catalog entry remains listed without a recommendation', '2026-12-09'],
] as const) {
  test(name, async t => {
    pinCatalogDate(t, date)
    const { runProviderSetup } = await import('./providerSetup.js')
    const directory = mkdtempSync(join(tmpdir(), 'babel-setup-expired-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
    const answers = ['openrouter', 'yes', '/search deepseek-v4.1-flash-1214', '', '/cancel']
    let output = ''
    const result = await runProviderSetup({
      env: { BABEL_STATE_DIR: directory, BABEL_CONFIG_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }, interactive: true,
      question: async prompt => { assert.ok(answers.length); assert.doesNotMatch(prompt, /Enter for/); return answers.shift()! },
      write: text => { output += text },
    })
    assert.equal(answers.length, 0)
    assert.equal(result.cancelled, true)
    assert.match(output, /Bundled models for OpenRouter/)
    assert.match(output, /#1\. deepseek\/deepseek-v4\.1-flash-1214/)
    assert.doesNotMatch(output, /recommended by Babel/)
    assert.match(output, /Choose a displayed model number/)
    assert.equal(fetch.mock.callCount(), 0)
  })
}

for (const legacy of [false, true]) {
  test(`declining setup preserves the ${legacy ? 'legacy' : 'explicit'} account selection and preferences`, async t => {
    const { getSetupStatus, runProviderSetup } = await import('./providerSetup.js')
    const { updateUserSettings, userSettingsPath } = await import('../config/userSettings.js')
    const directory = mkdtempSync(join(tmpdir(), 'babel-setup-decline-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const env = { BABEL_STATE_DIR: directory, OPENROUTER_API_KEY: 'synthetic-key' }
    updateUserSettings({
      connections: { personal: { id: 'personal', provider: 'openrouter', model: 'vendor/original' } },
      defaults: { connection: 'personal', ...(!legacy ? { model: 'vendor/original' } : {}), budgetUsd: 2 },
      setup: { completed: true, step: 'complete', connection: 'personal' },
    }, { env })
    const path = userSettingsPath(env)
    const previous = readFileSync(path, 'utf8')
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
    const answers = ['openrouter', 'personal', 'yes', '/advanced', 'vendor/replacement', '', '', 'no']
    const result = await runProviderSetup({ env, interactive: true, question: async () => answers.shift()!, write: () => {} })

    assert.equal(answers.length, 0)
    assert.equal(result.connection, 'personal')
    assert.equal(result.model, 'vendor/original')
    assert.equal(getSetupStatus(env).model, 'vendor/original')
    assert.equal(readFileSync(path, 'utf8'), previous)
    assert.equal(fetch.mock.callCount(), 0)
  })
}

test('fresh setup can skip to the composer without creating a profile or sending a request', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { userSettingsPath } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-skip-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: directory }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  let output = ''
  const result = await runProviderSetup({ env, interactive: true, question: async () => '0', write: text => { output += text } })

  assert.equal(result.state, 'setup_required')
  assert.equal(result.connection, null)
  assert.equal(existsSync(userSettingsPath(env)), false)
  assert.equal(fetch.mock.callCount(), 0)
  assert.match(output, /0\. Skip setup/)
})

test('search can hide the recommendation and an alternate model requires explicit selection', async t => {
  pinCatalogDate(t)
  const { getSetupStatus, runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-catalog-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: directory, OPENROUTER_API_KEY: 'synthetic-key' }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  const alternate = 'xiaomi/mimo-v2.6-flash'
  const answers = ['1', 'yes', '/search mimo-v2.6-flash', '', '#1']
  const prompts: string[] = []
  let output = ''
  const result = await runProviderSetup({ env, interactive: true, question: async prompt => {
    assert.ok(answers.length)
    prompts.push(prompt)
    return answers.shift()!
  }, write: text => { output += text } })

  assert.equal(answers.length, 0)
  assert.match(output, /1\. OpenRouter\n2\. Command Code\n3\. OpenCode\n/)
  assert.match(prompts[2]!, /Enter for DeepSeek Flash 4\.1/)
  assert.ok(prompts.slice(3).every(prompt => !prompt.includes('Enter for')))
  assert.match(output, /#1\. xiaomi\/mimo-v2\.6-flash/)
  assert.match(output, /Choose a displayed model number/)
  assert.equal(result.connection, 'openrouter')
  assert.equal(getSetupStatus(env).model, alternate)
  assert.equal(readUserSettings({ env }).defaults?.budgetUsd, undefined)
  assert.equal(fetch.mock.callCount(), 0)
})

for (const confirm of [true, false]) {
  test(`going back from review revises the draft before ${confirm ? 'saving' : 'declining'}`, async t => {
    const { runProviderSetup } = await import('./providerSetup.js')
    const { readUserSettings, updateUserSettings, userSettingsPath } = await import('../config/userSettings.js')
    const directory = mkdtempSync(join(tmpdir(), 'babel-setup-back-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const env = { BABEL_STATE_DIR: directory, BABEL_CONFIG_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }
    updateUserSettings({
      connections: { personal: { id: 'personal', provider: 'openrouter', model: 'vendor/original' } },
      defaults: { connection: 'personal', model: 'vendor/original', budgetUsd: 2 },
    }, { env })
    const path = userSettingsPath(env)
    const previous = readFileSync(path, 'utf8')
    const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
    const answers = [
      [/^Provider/, 'openrouter'],
      [/^Connection name/, 'personal'],
      [/^Use the API key/, 'yes'],
      [/^Default model/, '/advanced'],
      [/^Exact model ID/, 'vendor/first'],
      [/^Context capacity/, '128000'],
      [/^Output budget/, '8192'],
      [/^Save this model/, '/back'],
      [/^Default model/, '/advanced'],
      [/^Exact model ID/, 'vendor/revised'],
      [/^Context capacity/, ''],
      [/^Output budget/, ''],
      [/^Save this model/, confirm ? 'yes' : 'no'],
    ] as const
    let step = 0
    const result = await runProviderSetup({ env, interactive: true, write: () => {}, question: async prompt => {
      const answer = answers[step++]
      assert.ok(answer, 'setup asked an unexpected question')
      assert.match(prompt, answer[0])
      assert.equal(readFileSync(path, 'utf8'), previous)
      return answer[1]
    } })
    assert.equal(step, answers.length, 'Back should revisit the model before confirmation')
    const settings = readUserSettings({ env })
    assert.equal(result.connection, 'personal')
    assert.equal(result.model, confirm ? 'vendor/revised' : 'vendor/original')
    assert.equal(settings.defaults?.budgetUsd, 2)
    assert.equal(settings.connections.personal?.contextWindow, undefined)
    assert.equal(settings.connections.personal?.maxOutputTokens, undefined)
    if (!confirm) assert.equal(readFileSync(path, 'utf8'), previous)
    assert.equal(fetch.mock.callCount(), 0)
  })
}

test('invalid advanced context and output stay at their own fields until corrected', async t => {
  pinCatalogDate(t)
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings, userSettingsPath } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-invalid-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  const answers = [
    [/^Provider/, 'openrouter'],
    [/^Use the API key/, 'yes'],
    [/^Default model/, '/advanced'],
    [/^Exact model ID/, 'vendor/exact-model'],
    [/^Context capacity/, 'd'],
    [/^Context capacity/, '9007199254740992'],
    [/^Context capacity/, '128000'],
    [/^Output budget/, '128000'],
    [/^Output budget/, '-2'],
    [/^Output budget/, '8192'],
    [/^Save this model/, 'yes'],
  ] as const
  let step = 0
  let output = ''
  const result = await runProviderSetup({ env, interactive: true, write: text => { output += text }, question: async prompt => {
    const answer = answers[step++]
    assert.ok(answer, 'setup asked an unexpected question')
    assert.match(prompt, answer[0])
    assert.equal(existsSync(userSettingsPath(env)), false)
    return answer[1]
  } })
  assert.equal(step, answers.length)
  assert.equal(result.state, 'configured_unverified')
  const settings = readUserSettings({ env })
  assert.equal(settings.connections.openrouter?.model, 'vendor/exact-model')
  assert.equal(settings.connections.openrouter?.contextWindow, 128000)
  assert.equal(settings.connections.openrouter?.maxOutputTokens, 8192)
  assert.equal(settings.defaults?.budgetUsd, undefined)
  assert.match(output, /positive whole number/)
  assert.match(output, /smaller than context/)
  assert.equal(existsSync(join(directory, '.env')), false)
  assert.equal(fetch.mock.callCount(), 0)
})

test('confirming a switch preserves the legacy exact model on the prior account', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings, resolveEffectiveSettings, userSettingsPath } = await import('../config/userSettings.js')
  const { writeFileSync } = await import('node:fs')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-switch-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: directory, BABEL_CONFIG_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }
  writeFileSync(userSettingsPath(env), JSON.stringify({
    schemaVersion: 1,
    connections: {
      personal: { id: 'personal', provider: 'openrouter', model: 'vendor/older-model' },
      office: { id: 'office', provider: 'openrouter', model: 'vendor/office', contextWindow: 24000, maxOutputTokens: 1500 },
    },
    defaults: { connection: 'personal', model: 'vendor/Personal-Exact', budgetUsd: 2 },
  }))
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  const answers = ['', 'office', 'yes', '/advanced', '', '', '', 'yes']
  const result = await runProviderSetup({ env, interactive: true, question: async () => answers.shift()!, write: () => {} })
  assert.equal(result.connection, 'office')
  assert.equal(result.model, 'vendor/office')
  const settings = readUserSettings({ env })
  assert.equal(settings.connections.office?.contextWindow, 24000)
  assert.equal(settings.connections.office?.maxOutputTokens, 1500)
  assert.equal(settings.defaults?.budgetUsd, 2)
  assert.equal(resolveEffectiveSettings({ settings, env, session: { connection: 'personal' } }).model.value, 'vendor/Personal-Exact')
  assert.equal(fetch.mock.callCount(), 0)
})

test('back and cancel tokens stay in the form and leave a previously saved profile intact', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { updateUserSettings, userSettingsPath } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-navigation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory, OPENROUTER_API_KEY: 'fixture-only' }
  updateUserSettings({ connections: { personal: { id: 'personal', provider: 'openrouter', model: 'vendor/original' } },
    defaults: { connection: 'personal', model: 'vendor/original', budgetUsd: 2 } }, { env })
  const before = readFileSync(userSettingsPath(env), 'utf8')
  const journey = [
    [/^Provider/, 'openrouter'], [/^Connection name/, 'invalid name'],
    [/^Connection name/, 'personal'], [/^Use the API key/, 'yes'], [/^Default model/, '/back'],
    [/^Provider/, ''], [/^Connection name/, ''], [/^Use the API key/, 'yes'], [/^Default model/, '/advanced'], [/^Exact model ID/, '/unrecognized'],
    [/^Exact model ID/, 'vendor/Exact+Variant'], [/^Context capacity/, '10000'],
    [/^Output budget/, '800'], [/^Save this model/, '/cancel'],
  ] as const
  let index = 0
  const result = await runProviderSetup({ env, interactive: true, write: () => {}, question: async prompt => {
    const step = journey[index++]
    assert.ok(step)
    assert.match(prompt, step[0])
    return step[1]
  } })
  assert.equal(index, journey.length)
  assert.equal(result.cancelled, true)
  assert.equal(readFileSync(userSettingsPath(env), 'utf8'), before)
})

test('guided setup requires correction of a malformed saved model ID', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { updateUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-invalid-model-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory, COMMAND_CODE_API_KEY: 'fixture-only' }
  updateUserSettings({
    connections: { personal: { id: 'personal', provider: 'command-code', model: '/back' } },
    defaults: { connection: 'personal', budgetUsd: 2 },
  }, { env })
  const answers = [
    [/^Provider/, ''], [/^Connection name/, ''], [/^Use the API key/, 'yes'], [/^Default model/, '/advanced'],
    [/^Exact model ID:/, ''], [/^Exact model ID:/, 'vendor/manual'],
    [/^Context capacity/, ''], [/^Output budget/, ''], [/^Save this model/, 'yes'],
  ] as const
  let index = 0
  const result = await runProviderSetup({ env, interactive: true, write: () => {}, question: async prompt => {
    const answer = answers[index++]
    assert.ok(answer)
    assert.match(prompt, answer[0])
    return answer[1]
  } })
  assert.equal(index, answers.length)
  assert.equal(result.model, 'vendor/manual')
})

test('unexpected setup failure reports a safe command error and allows the next invocation', async () => {
  const { runSetupCommand } = await import('./providerSetup.js')
  let output = ''
  assert.equal(await runSetupCommand(async () => { throw new Error('private-error-fixture') }, text => { output += text }), undefined)
  assert.match(output, /Setup could not complete.*provider status/)
  assert.doesNotMatch(output, /private-error-fixture/)
  const next = { state: 'configured_unverified', connection: 'personal', provider: 'openrouter', model: 'vendor/exact' } as const
  assert.deepEqual(await runSetupCommand(async () => next), next)
})

test('credential save with a concurrent preference edit reports the recoverable partial result', async t => {
  pinCatalogDate(t)
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings, updateUserSettings } = await import('../config/userSettings.js')
  const { VirtualTerminal } = await import('../interactive/testing/ptyHarness.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-partial-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory }
  const terminal = new VirtualTerminal({ isTTY: true })
  const answers = ['openrouter', '#1']
  const pending = runProviderSetup({ env, interactive: true, write: text => {
    if (text.includes('Credential saved')) updateUserSettings({ defaults: { budgetUsd: 9 } }, { env })
  },
    question: async () => { assert.ok(answers.length); return answers.shift()! },
    credentialInput: { input: terminal.stdin, output: terminal.stderr },
  })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  assert.deepEqual(readUserSettings({ env }).connections, {})
  assert.equal(existsSync(join(directory, '.env')), false)
  terminal.sendLine('fixture-staged-key')
  const result = await pending
  assert.deepEqual(result.partial, { credential: 'saved_to_private_profile', preferences: 'write_unconfirmed' })
  assert.equal(readUserSettings({ env }).defaults?.budgetUsd, 9)
  assert.deepEqual(readUserSettings({ env }).connections, {})
  assert.equal(readFileSync(join(directory, '.env'), 'utf8') === 'OPENROUTER_API_KEY=fixture-staged-key\n', true)
  assert.equal(terminal.getRawOutput().includes('fixture-staged-key'), false)
})

test('compatible setup validates the endpoint and allows custom exact models without authentication', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const directory = mkdtempSync(join(tmpdir(), 'babel-setup-compatible-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: directory, BABEL_STATE_DIR: directory }
  const answers = ['openai-compatible', 'http://example.invalid/v1', 'http://localhost:11434/v1',
    'no', '/advanced', 'vendor/custom:Exact', '', '', 'yes']
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected setup request') })
  let output = ''
  const result = await runProviderSetup({ env, interactive: true, write: text => { output += text },
    question: async () => { assert.ok(answers.length); return answers.shift()! } })
  assert.equal(result.state, 'configured_unverified')
  const account = readUserSettings({ env }).connections['openai-compatible']
  assert.equal(account?.authentication, 'none')
  assert.equal(account?.baseUrl, 'http://localhost:11434/v1')
  assert.equal(account?.model, 'vendor/custom:Exact')
  assert.match(output, /Enter an HTTPS or loopback HTTP/)
  assert.equal(calls.mock.callCount(), 0)
})

test('saved accounts use a picker and provider shortcuts follow the displayed order', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { updateUserSettings, readUserSettings } = await import('../config/userSettings.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-saved-picker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: dir, BABEL_CONFIG_DIR: dir }
  updateUserSettings({
    connections: {
      Work: { id: 'Work', provider: 'command-code', model: 'vendor/old' },
      work: { id: 'work', provider: 'command-code', model: 'vendor/example' },
      '1': { id: '1', provider: 'command-code', model: 'vendor/other' },
    },
    defaults: { connection: 'work' }, setup: { completed: true, connection: 'Work' },
  }, { env })
  const before = readUserSettings({ env })
  let steps = 0
  const result = await runProviderSetup({
    env, projectRoot: dir, interactive: true, write() {},
    question: async () => { throw new Error('unexpected account name prompt') },
    pick: async rows => {
      if (++steps === 1) {
        assert.equal(rows[0]?.value, 'command-code')
        assert.equal(rows[0]?.shortcut, '1')
        return 'command-code'
      }
      assert.deepEqual(rows.map(row => row.value), ['work', '1', 'Work', '/add', '/back'])
      assert.equal(rows[0]?.description, 'Saved default')
      assert.ok(rows.every(row => !row.shortcut))
      const { CommandPalette } = await import('../ui/palette.js')
      for (const id of ['work', 'Work', '1']) {
        const picker = new CommandPalette(undefined, rows) as unknown as {
          handleKeyEvent(event: unknown): void; renderToScreen(): void; resolve(): void; choice: string | null
        }
        picker.resolve = picker.renderToScreen = () => {}
        picker.handleKeyEvent({ name: 'paste', sequence: id })
        picker.handleKeyEvent({ name: 'enter' })
        assert.equal(picker.choice, id)
      }
      return '/cancel'
    },
  })
  assert.equal(result.cancelled, true)
  assert.equal(steps, 2)
  assert.deepEqual(readUserSettings({ env }), before)
})

test('a saved compatible model takes precedence over a new recommendation', async t => {
  pinCatalogDate(t)
  const { runProviderSetup } = await import('./providerSetup.js')
  const { updateUserSettings } = await import('../config/userSettings.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-current-model-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: dir, BABEL_CONFIG_DIR: dir, OPENROUTER_API_KEY: 'fixture-only' }
  const model = 'xiaomi/mimo-v2.6-flash'
  updateUserSettings({
    connections: { openrouter: { id: 'openrouter', provider: 'openrouter', model } },
    defaults: { connection: 'openrouter' }, setup: { completed: true },
  }, { env })
  const steps = ['openrouter', 'openrouter', 'y', '/cancel']
  await runProviderSetup({ env, projectRoot: dir, interactive: true, write() {},
    pick: async (rows, options) => {
      const step = steps.shift()
      assert.ok(step)
      if (step === '/cancel') {
        assert.equal(rows[0]?.value, model)
        assert.equal(rows[0]?.description, 'Current')
        assert.equal(options?.requireSelection, false)
      }
      return step
    },
  })
  assert.equal(steps.length, 0)
})

test('setup picker supports model search, back and cancel without persisting a draft', async t => {
  pinCatalogDate(t)
  const { runProviderSetup } = await import('./providerSetup.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-picker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: dir, BABEL_CONFIG_DIR: dir, OPENROUTER_API_KEY: 'fixture-only' }
  const before = readUserSettings({ env })
  const actions = ['openrouter', 'y', '/search deepseek', '/back', '/cancel']
  const result = await runProviderSetup({
    env, projectRoot: dir, interactive: true, write() {},
    question: async () => { throw new Error('unexpected text question') },
    pick: async rows => {
      const next = actions.shift()
      assert.ok(next)
      if (next === 'y') {
        const { CommandPalette } = await import('../ui/palette.js')
        for (const answer of ['n', 'NO', 'No', 'y']) {
          const picker = new CommandPalette(undefined, rows) as unknown as {
            handleKeyEvent(event: unknown): void; renderToScreen(): void; resolve(): void; choice: string | null
          }
          picker.resolve = picker.renderToScreen = () => {}
          picker.handleKeyEvent({ name: 'paste', sequence: answer })
          picker.handleKeyEvent({ name: 'enter' })
          assert.equal(picker.choice, answer === 'y' ? 'y' : '/back')
        }
      }
      if (next === '/back') assert.ok(rows.some(row => /deepseek/i.test(row.command)))
      if (!next.startsWith('/')) assert.ok(rows.some(row => row.value === next))
      return next
    },
  })
  assert.equal(result.cancelled, true)
  assert.equal(actions.length, 0)
  assert.deepEqual(readUserSettings({ env }), before)
})

test('external key help stays in the picker without rejecting the help action', async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-key-help-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: dir, BABEL_CONFIG_DIR: dir, OPENROUTER_API_KEY: 'fixture-only' }
  const steps = ['openrouter', 'a', '/cancel']
  let output = ''
  const result = await runProviderSetup({ env, projectRoot: dir, interactive: true,
    write(text) { output += text },
    pick: async (_rows, options) => {
      const step = steps.shift()
      assert.ok(step)
      if (step === '/cancel') {
        assert.match(options?.prompt ?? '', /restart Babel/)
        assert.ok((options?.prompt?.length ?? 0) <= 40)
        assert.match(options?.compactGroup ?? '', /OPENROUTER_API_KEY/)
      }
      return step
    },
  })
  assert.equal(result.cancelled, true)
  assert.equal(steps.length, 0)
  assert.doesNotMatch(output, /Enter y to use the existing key/)
})

test('Windows setup holds raw input between native pickers and restores it on failure and cancel',
  { skip: process.platform !== 'win32' }, async t => {
  const { runProviderSetup } = await import('./providerSetup.js')
  const { CommandPalette } = await import('../ui/palette.js')
  const dir = mkdtempSync(join(tmpdir(), 'babel-picker-mode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: dir, BABEL_CONFIG_DIR: dir, OPENROUTER_API_KEY: 'fixture-only' }
  const a11y = process.env['BABEL_A11Y']
  process.env['BABEL_A11Y'] = '0'
  t.after(() => {
    if (a11y === undefined) delete process.env['BABEL_A11Y']
    else process.env['BABEL_A11Y'] = a11y
  })
  const patch = (obj: object, key: string, value: unknown) => {
    const old = Object.getOwnPropertyDescriptor(obj, key)
    Object.defineProperty(obj, key, { value, writable: true, configurable: true })
    t.after(() => { if (old) Object.defineProperty(obj, key, old); else Reflect.deleteProperty(obj, key) })
  }
  for (const stream of [process.stdin, process.stdout, process.stderr]) patch(stream, 'isTTY', true)
  patch(process.stdout, 'rows', 24)
  patch(process.stdout, 'columns', 80)
  patch(process.stdin, 'isRaw', false)
  const changes: boolean[] = []
  patch(process.stdin, 'setRawMode', (mode: boolean) => { changes.push(mode); Object.assign(process.stdin, { isRaw: mode }) })
  let count = 0
  t.mock.method(CommandPalette, 'choose', async () => {
    assert.equal(process.stdin.isRaw, true)
    if (++count === 1) return 'openrouter'
    if (count === 2) throw new Error('picker failed')
    return null
  })
  const setup = () => runProviderSetup({ env, projectRoot: dir, interactive: true, write() {} })
  await assert.rejects(setup, /picker failed/)
  assert.equal(process.stdin.isRaw, false)
  assert.equal((await setup()).cancelled, true)
  assert.deepEqual(changes, [true, false, true, false])
  Object.assign(process.stdin, { isRaw: true })
  assert.equal((await setup()).cancelled, true)
  assert.equal(process.stdin.isRaw, true)
  assert.equal(changes.length, 4)
})
