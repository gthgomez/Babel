import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Command } from 'commander'
import { registerConnectionCommands } from './connectionCommands.js'

test('connection commands share readable defaults and one structured document on demand', async t => {
  const profile = mkdtempSync(join(tmpdir(), 'babel-connection-output-'))
  const key = 'synthetic-connection-output-key'
  for (const [name, value] of [['BABEL_STATE_DIR', profile], ['BABEL_CONFIG_DIR', profile], ['OPENROUTER_API_KEY', key]]) {
    const previous = process.env[name!]
    process.env[name!] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name!]
      else process.env[name!] = previous
    })
  }
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  writeFileSync(join(profile, 'preferences.json'), JSON.stringify({
    schemaVersion: 1,
    connections: { mock: { id: 'mock', provider: 'openrouter', model: 'fixture/custom' } },
    defaults: { connection: 'mock' },
  }))
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url: Parameters<typeof fetch>[0], request?: RequestInit) => {
    assert.equal(request?.method, 'GET')
    assert.equal(new Headers(request?.headers).get('authorization'), `Bearer ${key}`)
    return new Response(key, { status: 401 })
  })

  const run = async (args: string[], interactive = false) => {
    const program = new Command().exitOverride()
    const output: string[] = []
    registerConnectionCommands(program, { projectRoot: profile, interactive,
      emit: line => output.push(line), ...(interactive ? { structuredEvidence: () => ({ lastInvocation: null }) } : {}) })
    await program.parseAsync(args, { from: 'user' })
    assert.equal(output.length, 1)
    assert.ok(!output[0]!.includes(key))
    return output[0]!
  }

  const status = await run(['provider', 'status'])
  assert.match(status, /Connection: mock \(openrouter, user\)/)
  assert.match(status, /fixture\/custom/)
  assert.equal(JSON.parse(await run(['provider', 'status', '--json'])).connectivity, 'unverified')
  assert.equal(fetchMock.mock.callCount(), 0)
  assert.match(await run(['provider', 'check'], true), /provider rejected the credential/)
  const rejected = JSON.parse(await run(['provider', 'check', '--json'], true))
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.authentication, 'rejected')
  assert.equal(rejected.inference, 'unverified')
  assert.equal(rejected.lastInvocation, null)
  assert.equal(fetchMock.mock.callCount(), 2)

  assert.match(await run(['model', 'use', 'fixture/exact', '--save', 'user']), /fixture\/exact on mock \(user scope\)/)
  await assert.rejects(run(['model', 'use', 'fixture/exact']), /Use --save/)
  assert.equal(JSON.parse(await run(['model', 'show', '--json'])).model, 'fixture/exact')
  assert.deepEqual(JSON.parse(await run(['settings', 'set', 'budgetUsd', '0.5', '--json'])),
    { saved: 'budgetUsd', value: '0.5', scope: 'user' })
  assert.match(await run(['settings', 'show']), /Budget: USD 0.5 \(user\)/)
})

test('hosted credential option conflicts survive restoration without entering key input', async () => {
  const program = new Command().exitOverride()
  const events: string[] = []
  registerConnectionCommands(program, {
    interactive: true,
    editCredential: async edit => {
      await edit()
      events.push('released')
    },
    reportCredential: text => events.push(text.trim()),
  })
  await program.parseAsync(['node', 'babel', 'provider', 'key', '--session', '--remove'])
  assert.deepEqual(events, ['Choose either --session or --remove.', 'released'])
})
