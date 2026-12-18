import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { editProviderCredential, maybePromptForMissingProviderCredential, promptForProviderCredential, readMaskedLine } from './interactiveCredential.js';
import { getCredentialSource, loadBabelCliEnv } from './envBootstrap.js'
import { VirtualTerminal } from '../interactive/testing/ptyHarness.js';

const fixtureTemp = realpathSync.native(tmpdir())

test('credential setup ignores absent unused providers and unauthenticated routes', async t => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-selected-credential-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { BABEL_CONFIG_DIR: root, BABEL_STATE_DIR: root, OPENROUTER_API_KEY: 'fixture-selected' }
  for (const credentialEnvVar of [undefined, 'OPENROUTER_API_KEY']) {
    const terminal = new VirtualTerminal({ isTTY: true })
    await maybePromptForMissingProviderCredential(env, ['node', 'babel', 'run', 'task'], {
      input: terminal.stdin, output: terminal.stderr, ...(credentialEnvVar ? { credentialEnvVar } : {}) })
    assert.equal(terminal.getRawOutput(), '')
  }
  assert.equal(existsSync(join(root, '.env')), false)
})

test('maybePromptForMissingProviderCredential is a no-op for machine output', async () => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-interactive-cred-'));
  const env: NodeJS.ProcessEnv = {
    BABEL_CONFIG_DIR: join(root, 'config'),
    BABEL_STATE_DIR: join(root, 'state'),
    OPENROUTER_API_KEY: '',
  };
  delete env.OPENROUTER_API_KEY;
  await maybePromptForMissingProviderCredential(env, ['node', 'babel', 'run', 'hello', '--json']);
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  rmSync(root, { recursive: true, force: true });
});

test('explicit replacement updates just one private credential and retains environment precedence', async t => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-credential-rotation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, '.env')
  const before = '\uFEFFexport OPENROUTER_API_KEY="fixture-superseded"\r\n# another provider\r\nCOMMAND_CODE_API_KEY=fixture-other\r\n'
  writeFileSync(file, before, { mode: 0o600 })
  const env = { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root, OPENROUTER_API_KEY: 'fixture-from-shell' }
  const terminal = new VirtualTerminal({ isTTY: true })
  const key = 'fixture-replacement'
  const saved = promptForProviderCredential('OPENROUTER_API_KEY', env, { replace: true, input: terminal.stdin, output: terminal.stderr })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine(key)
  assert.equal(await saved, true)
  assert.equal(env.OPENROUTER_API_KEY === 'fixture-from-shell', true)
  assert.equal(readFileSync(file, 'utf8') === before.replace('export OPENROUTER_API_KEY="fixture-superseded"', `OPENROUTER_API_KEY=${key}`), true)
  const fresh: NodeJS.ProcessEnv = { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root }
  loadBabelCliEnv(fresh)
  assert.equal(fresh.OPENROUTER_API_KEY === key, true)
  const inherited = { ...fresh, OPENROUTER_API_KEY: 'fixture-from-shell' }
  loadBabelCliEnv(inherited)
  assert.equal(inherited.OPENROUTER_API_KEY === 'fixture-from-shell', true)
  assert.equal(terminal.getRawOutput().includes(key), false)
  assert.equal(terminal.isRaw, false)
})

test('ordinary setup fills an empty placeholder without requiring replacement mode', async t => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-credential-placeholder-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, '.env')
  writeFileSync(file, 'COMMAND_CODE_API_KEY=""\n', { mode: 0o600 })
  const env: NodeJS.ProcessEnv = { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root, COMMAND_CODE_API_KEY: '' }
  const terminal = new VirtualTerminal({ isTTY: true })
  const saved = promptForProviderCredential('COMMAND_CODE_API_KEY', env, { input: terminal.stdin, output: terminal.stderr })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine('fixture-new-key')
  assert.equal(await saved, true)
  assert.equal(readFileSync(file, 'utf8') === 'COMMAND_CODE_API_KEY=fixture-new-key\n', true)
  assert.equal(terminal.getRawOutput().includes('fixture-new-key'), false)
})

for (const [label, original] of [
  ['duplicate assignment', 'OPENROUTER_API_KEY=fixture-first\nOPENROUTER_API_KEY=fixture-other\n'],
  ['multiline key', 'OPENROUTER_API_KEY="fixture-first\nfixture-other"\n'],
  ['assignment inside another variable', 'EXAMPLE="start\nOPENROUTER_API_KEY=fixture-other\nend"\n'],
]) {
  test(`replacement rejects ${label} without writing credentials`, async t => {
    const root = mkdtempSync(join(fixtureTemp, 'babel-credential-conflict-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const file = join(root, '.env')
    writeFileSync(file, original!, { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root }
    const terminal = new VirtualTerminal({ isTTY: true })
    const saved = promptForProviderCredential('OPENROUTER_API_KEY', env, { replace: true, input: terminal.stdin, output: terminal.stderr })
    const rejected = assert.rejects(saved, /ambiguous credential assignment|Could not safely update/)
    await terminal.waitForOutput('Paste API key (masked):', 2000)
    terminal.sendLine('fixture-replacement')
    await rejected
    assert.equal(readFileSync(file, 'utf8') === original, true)
    assert.equal(env.OPENROUTER_API_KEY, undefined)
    assert.equal(terminal.getRawOutput().includes('fixture-replacement'), false)
  })
}

test('credential entry follows the platform’s environment name casing', async t => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-credential-case-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, '.env')
  const initial = 'openrouter_api_key=fixture-existing\n'
  writeFileSync(file, initial, { mode: 0o600 })
  const terminal = new VirtualTerminal({ isTTY: true })
  const saved = promptForProviderCredential('OPENROUTER_API_KEY', { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root }, { replace: true, input: terminal.stdin, output: terminal.stderr })
  const result = process.platform === 'win32'
    ? assert.rejects(saved, /canonical credential variable name/)
    : saved
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine('fixture-replacement')
  if (process.platform === 'win32') {
    await result
    assert.equal(readFileSync(file, 'utf8') === initial, true)
  } else {
    assert.equal(await result, true)
    assert.equal(readFileSync(file, 'utf8') === `${initial}OPENROUTER_API_KEY=fixture-replacement\n`, true)
  }
  assert.equal(terminal.getRawOutput().includes('fixture-replacement'), false)
})

test('credential entry rejects a profile through a linked ancestor', async t => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-credential-link-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const physical = join(root, 'physical')
  const alias = join(root, 'alias')
  mkdirSync(join(physical, 'config'), { recursive: true })
  symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const terminal = new VirtualTerminal({ isTTY: true })
  const saved = promptForProviderCredential('OPENROUTER_API_KEY', { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: join(alias, 'config') }, { input: terminal.stdin, output: terminal.stderr })
  const rejected = assert.rejects(saved, /directory path without symbolic links/)
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine('fixture-replacement')
  await rejected
  assert.equal(existsSync(join(physical, 'config', '.env')), false)
  assert.equal(terminal.getRawOutput().includes('fixture-replacement'), false)
})

test('interactive credential entry masks API key and restores terminal mode', async () => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-interactive-cred-'));
  const env: NodeJS.ProcessEnv = {
    BABEL_CONFIG_DIR: join(root, 'config'),
    BABEL_STATE_DIR: join(root, 'state'),
    CI: '0',
  };
  const term = new VirtualTerminal({ isTTY: true });
  const secret = 'sk-or-test-NEVER-PRINT-MASKED-INPUT';

  const promptPromise = maybePromptForMissingProviderCredential(env, ['node', 'babel', 'run', 'hello'], {
    credentialEnvVar: 'OPENROUTER_API_KEY',
    input: term.stdin,
    output: term.stderr,
  });

  // Wait for the variable prompt, then answer OPENROUTER_API_KEY
  await term.waitForOutput('Provider env variable to set', 2000);
  term.sendLine('OPENROUTER_API_KEY');

  // Wait for masked key prompt, then paste synthetic key
  await term.waitForOutput('Paste API key (masked):', 2000);
  term.sendLine(secret);

  await promptPromise;

  // The credential must be set in env
  assert.equal(env['OPENROUTER_API_KEY'], secret);

  // The raw output must NOT contain the secret API key anywhere
  const rawOutput = term.getRawOutput();
  assert.equal(rawOutput.includes(secret), false, 'Synthetic API key was echoed to terminal output!');

  // Terminal mode must be restored to not raw
  assert.equal(term.isRaw, false, 'Terminal was left in raw mode!');

  rmSync(root, { recursive: true, force: true });
});

test('readMaskedLine restores terminal mode on Ctrl+C cancellation', async () => {
  const term = new VirtualTerminal({ isTTY: true });
  const readPromise = readMaskedLine(term.stdin, term.stderr);

  await term.waitForOutput('Paste API key (masked):', 2000);
  assert.equal(term.isRaw, true);

  term.sendCtrlC();

  await assert.rejects(readPromise, /Credential setup cancelled/);
  assert.equal(term.isRaw, false, 'Terminal raw mode was not restored after cancellation!');
});


function requireSettlement<T>(read: Promise<T>): Promise<T> {
  return Promise.race([read, delay(300).then(() => { throw new Error('Masked prompt did not settle') })])
}

test('masked key input consumes successive chunks before Enter without echoing them', async () => {
  const terminal = new VirtualTerminal({ isTTY: true })
  const read = readMaskedLine(terminal.stdin, terminal.stderr)
  const parts = ['synthetic-', 'masked-input-canary']
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  const running = requireSettlement(read)
  for (const chunk of [...parts, '\r']) terminal.stdin.emit('data', Buffer.from(chunk))
  assert.equal(await running === parts.join(''), true, 'The masked reader lost part of the fixture key')
  assert.equal(parts.some(part => terminal.getRawOutput().includes(part)), false)
  assert.equal(terminal.isRaw, false)
})

for (const end of ['Ctrl+D', 'EOF', 'close'] as const) {
  test(`masked key entry cancels on ${end} and releases terminal ownership`, async () => {
    const terminal = new VirtualTerminal({ isTTY: true })
    const stream = terminal.stdin
    const read = readMaskedLine(stream, terminal.stderr)
    await terminal.waitForOutput('Paste API key (masked):', 2000)
    const settled = assert.rejects(requireSettlement(read), /Credential setup cancelled/)
    terminal.sendInput('synthetic-interrupted-input')
    if (end === 'Ctrl+D') terminal.sendInput('\x04')
    else if (end === 'EOF') stream.push(null)
    else stream.destroy()
    await settled
    assert.equal(terminal.isRaw, false)
    assert.equal(stream.listenerCount('data'), 0)
    assert.equal(terminal.getRawOutput().includes('synthetic-interrupted-input'), false)
  })
}

test('explicit session repair leaves the profile intact and profile removal leaves the session active', async t => {
  const root = mkdtempSync(join(fixtureTemp, 'babel-credential-session-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const name = 'OPENROUTER_API_KEY'
  const env = { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root, [name]: 'fixture-inherited' }
  const file = join(root, '.env')
  const original = 'OPENROUTER_API_KEY=fixture-inherited\nCOMMAND_CODE_API_KEY=fixture-other\n'
  writeFileSync(file, original, { mode: 0o600 })
  loadBabelCliEnv(env)
  assert.equal(getCredentialSource(env, name), 'environment', 'Identical values do not make a shell key profile-owned')
  const terminal = new VirtualTerminal({ isTTY: true })
  const pending = editProviderCredential(name, env, { destination: 'session', input: terminal.stdin, output: terminal.stderr })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine('fixture-session-only')
  const edited = await pending
  assert.deepEqual(edited, { kind: 'saved', destination: 'session', source: 'session', activeChanged: true, profileChanged: false })
  assert.equal(readFileSync(file, 'utf8') === original, true)
  const removal = await editProviderCredential(name, env, { destination: 'private_profile', remove: true, input: terminal.stdin, output: terminal.stderr })
  assert.deepEqual(removal, { kind: 'removed', destination: 'private_profile', source: 'session', activeChanged: false, profileChanged: true })
  assert.equal(env[name] === 'fixture-session-only', true)
  assert.match(readFileSync(file, 'utf8'), /COMMAND_CODE_API_KEY=/)
  assert.equal(readFileSync(file, 'utf8').includes(name), false)
  assert.equal(terminal.getRawOutput().includes('fixture-session-only'), false)
})

test('credential repair cannot change process control variables', async () => {
  const env = { PATH: '/usr/bin' }
  const terminal = new VirtualTerminal({ isTTY: true })
  const edited = await editProviderCredential('PATH', env, { destination: 'session', input: terminal.stdin, output: terminal.stderr })
  assert.deepEqual(edited, { kind: 'unavailable' })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(terminal.getRawOutput(), '')
})

test('masked bracketed paste waits for deliberate Enter and keeps edits private', async t => {
  const oldTerm = process.env.TERM
  t.after(() => { if (oldTerm === undefined) delete process.env.TERM; else process.env.TERM = oldTerm })
  process.env.TERM = 'xterm-256color'
  const terminal = new VirtualTerminal({ isTTY: true })
  const read = readMaskedLine(Object.assign(terminal.stdin, { isRaw: true }), terminal.stderr, true)
  const send = (text: string) => terminal.stdin.emit('data', Buffer.from(text))
  send('demo-\x1b[2')
  await delay(80)
  for (const char of '00~fixtureX\r\n\x1b[201~') send(char)
  await delay(60)
  assert.equal(terminal.isRaw, true)
  assert.match(terminal.getRawOutput(), /\*{13}$/)
  assert.ok(terminal.getRawOutput().includes('\x1b[?2004h'))
  send('\x7f!\r')
  assert.ok(await requireSettlement(read) === 'demo-fixture!')
  assert.ok(terminal.getRawOutput().endsWith('\x1b[?2004l'))
  assert.equal(terminal.getRawOutput().includes('fixture'), false)
  assert.equal(terminal.isRaw, true)
  assert.equal(terminal.stdin.listenerCount('data'), 0)
})

test('raw terminal owner retains its paste settings through masked entry', async () => {
  const terminal = new VirtualTerminal({ isTTY: true })
  const read = readMaskedLine(Object.assign(terminal.stdin, { isRaw: true }), terminal.stderr)
  terminal.sendLine('fixture-edited')
  await requireSettlement(read)
  assert.equal(terminal.getRawOutput().includes('?2004'), false)
  assert.equal(terminal.isRaw, true)
})

test('an interrupted bracketed paste remains cancellable without a closing marker', async () => {
  const terminal = new VirtualTerminal({ isTTY: true })
  const read = readMaskedLine(terminal.stdin, terminal.stderr)
  terminal.stdin.emit('data', Buffer.from('\x1b[200~fixture-interrupted'))
  terminal.sendCtrlC()
  await assert.rejects(requireSettlement(read), /cancelled/)
  assert.equal(terminal.getRawOutput().includes('fixture'), false)
  assert.equal(terminal.isRaw, false)
  assert.equal(terminal.stdin.listenerCount('data'), 0)
})

test('pasted controls cannot submit a partial key or edit it as keystrokes', async () => {
  for (const paste of ['fixture-one\nfixture-two', 'fixture-\x7fextra', 'x'.repeat(4097)]) {
    const terminal = new VirtualTerminal({ isTTY: true })
    const read = readMaskedLine(terminal.stdin, terminal.stderr)
    terminal.stdin.emit('data', Buffer.from('\x1b[200~' + paste))
    assert.equal(terminal.isRaw, true)
    terminal.stdin.emit('data', Buffer.from('\x1b[201~\r'))
    assert.equal(await requireSettlement(read), '')
    assert.equal(terminal.getRawOutput().includes('fixture'), false)
    assert.equal(terminal.isRaw, false)
  }
})

test('masked key input ignores complete and split terminal focus reports', async () => {
  const terminal = new VirtualTerminal({ isTTY: true })
  const read = readMaskedLine(terminal.stdin, terminal.stderr)
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  const running = requireSettlement(read)
  for (const chunk of ['\x1b[O', 'fixture-', '\x1b', '[', 'I', 'masked', '\r']) terminal.stdin.emit('data', Buffer.from(chunk))
  assert.equal(await running === 'fixture-masked', true)
  assert.equal(terminal.getRawOutput().includes('fixture-masked'), false)
  assert.equal(terminal.isRaw, false)
})

test('credential edits require the exact shared scope before the prompt and again at commit', async t => {
  const { updateUserSettings } = await import('./userSettings.js')
  const root = mkdtempSync(join(fixtureTemp, 'babel-credential-shared-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const name = 'OPENROUTER_API_KEY'
  const env = { BABEL_STATE_DIR: root, BABEL_CONFIG_DIR: root, [name]: 'fixture-shared-original' }
  const account = (id: string) => ({ id, provider: 'openrouter' as const })
  updateUserSettings({ connections: { personal: account('personal'), work: account('work') } }, { env })
  const terminal = new VirtualTerminal({ isTTY: true })
  const options = { destination: 'session' as const, input: terminal.stdin, output: terminal.stderr }

  assert.deepEqual(await editProviderCredential(name, env, options), { kind: 'scope_changed', accounts: ['personal', 'work'] })
  assert.match(terminal.getRawOutput(), /^$/)
  const pending = editProviderCredential(name, env, { ...options, approvedAccounts: ['personal', 'work'] })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  updateUserSettings({ connections: { newAccount: account('newAccount') } }, { env })
  terminal.sendLine('fixture-unapproved-replacement')
  assert.deepEqual(await pending, { kind: 'scope_changed', accounts: ['newAccount', 'personal', 'work'] })
  assert.equal(env[name] === 'fixture-shared-original', true)
  assert.equal(existsSync(join(root, '.env')), false)
})

test('masked feedback follows edits and bounds long pastes without truncating input', async () => {
  for (const columns of [12, 80]) {
    const terminal = new VirtualTerminal({ isTTY: true, columns })
    const read = readMaskedLine(terminal.stdin, terminal.stderr)
    const send = (chunk: string) => terminal.stdin.emit('data', Buffer.from(chunk))
    send('\b')
    send('a')
    assert.ok(terminal.getRawOutput().endsWith('*'))
    send('bc')
    assert.ok(terminal.getRawOutput().endsWith('***'))
    send('\x7f\b')
    assert.ok(terminal.getRawOutput().endsWith('\b \b\b \b'))
    const tail = 'x'.repeat(4095)
    send(tail + '\r')
    assert.ok(await requireSettlement(read) === 'a' + tail)
    assert.ok(!terminal.getRawOutput().includes('xxxx'))
    assert.ok(terminal.getRawOutput().length < 180)
    assert.equal(terminal.isRaw, false)
  }
})

test('a failed mask write releases input and restores terminal state', async t => {
  const terminal = new VirtualTerminal({ isTTY: true })
  const read = readMaskedLine(terminal.stdin, terminal.stderr)
  t.mock.method(terminal.stderr, 'write', () => { throw new Error('unavailable') })
  terminal.stdin.emit('data', Buffer.from('x'))
  await assert.rejects(requireSettlement(read), /Could not display masked input/)
  assert.equal(terminal.isRaw, false)
  assert.equal(terminal.stdin.listenerCount('data'), 0)
})

test('asynchronous output errors cancel masked entry and detach both streams', async () => {
  const terminal = new VirtualTerminal({ isTTY: true })
  const listeners = terminal.stderr.listenerCount('error')
  const read = readMaskedLine(terminal.stdin, terminal.stderr)
  terminal.stdin.emit('data', Buffer.from('x'))
  queueMicrotask(() => terminal.stderr.emit('error', new Error('output closed')))
  await assert.rejects(requireSettlement(read), /Could not display masked input/)
  assert.equal(terminal.isRaw, false)
  assert.equal(terminal.stdin.listenerCount('data'), 0)
  assert.equal(terminal.stderr.listenerCount('error'), listeners)
})
