import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { readLocalNodeCheck } from './safe-node-check.js'
import { hasHostCheckToolchain, pinHostCheckRoot, stageHostCheck, withHostCheck } from '../sandboxHostCheck.js'
import { withWorkspaceTrust } from '../config/workspaceTrust.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { SafeExecutor } from '../sandbox.js'
import { resolveCommandExecutable } from '../authority/commandResolver.js'

test('a project-controlled interpreter cannot be used for automatic verification', () => {
  for (const command of ['node --test case.mjs', 'npm test']) {
    assert.equal(hasHostCheckToolchain(dirname(process.execPath), command), false)
  }
})

function project(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'babel-check-graph-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (name: string, value: string) => writeFileSync(join(root, name), value)
  const manifest = (test: string, extra: Record<string, string> = {}) =>
    put('package.json', JSON.stringify({ private: true, type: 'module', scripts: { test, ...extra } }))
  const spec = (body: string) => put('examples.test.mjs', `
    import { test as example } from 'node:test'
    import assert from 'node:assert/strict'
    import { list } from './src/list.js'
    example('rows', () => { ${body} })
  `)
  mkdirSync(join(root, 'src'))
  put('src/list.js', `import { format } from './format.js'
    export function list(rows) { return format(rows.filter(row => row.open)) }`)
  put('src/format.js', `export function format(rows) { return rows.map(row => String(row.id)).join(',') }`)
  spec("assert.equal(list([{open:true,id:1}]), '1')")
  manifest('node --test examples.test.mjs')
  return { root, put, manifest, spec, read: (command = 'npm test') => readLocalNodeCheck(root, command) }
}

test('the closed Node graph includes every local import, excludes unrelated user files and supports direct commands', t => {
  const { put, read } = project(t)
  put('notes.txt', 'uncommitted')
  for (const command of ['npm test', 'npm run test', 'node --test ./examples.test.mjs']) {
    assert.deepEqual([...read(command)!.files.keys()].sort(), ['examples.test.mjs', 'package.json', 'src/format.js', 'src/list.js'])
  }
})

test('direct checks run the pinned Node against the private import graph without a shell', t => {
  const { root, put, read } = project(t)
  put('notes.txt', 'unrelated')
  const command = 'node --test examples.test.mjs'
  const files = read(command)!.files
  let current = true
  const check = { root, command, id: 'owned-check', files, current: () => current }
  const prepared = {
    cwd: root, canonicalHostCwd: root, env: process.env, nativeHostExecutable: process.execPath,
    commandArgv: command.split(' '), executable: process.execPath, args: command.split(' ').slice(1),
    validateExecutable: () => true,
  }
  assert.equal(stageHostCheck(check, prepared, 'other-check'), undefined)
  assert.equal(stageHostCheck(check, { ...prepared, validateExecutable: () => false }, check.id), undefined)
  assert.equal(stageHostCheck(check, { ...prepared, commandArgv: ['node', '--version'] }, check.id), undefined)
  assert.equal(stageHostCheck(check, { ...prepared, nativeHostExecutable: join(root, 'node') }, check.id), undefined)
  const staged = stageHostCheck(check, prepared, check.id)
  assert.ok(staged)
  const { executable, args, cwd, env, validateExecutable } = staged.invocation
  try {
    assert.notEqual(cwd, root)
    assert.equal(existsSync(join(cwd, 'notes.txt')), false)
    const resolved = resolveCommandExecutable('node', { cwd: root, env: prepared.env, controlledRoots: [root] })
    assert.equal(executable, resolved?.path)
    assert.deepEqual(args, ['--test', 'examples.test.mjs'])
    assert.equal(validateExecutable?.(), true)
    const output = execFileSync(executable, args, { cwd, env, windowsHide: true, encoding: 'utf8' })
    assert.match(output, /rows/)
    current = false
    assert.equal(validateExecutable?.(), false)
    assert.equal(stageHostCheck(check, prepared, check.id), undefined)
  } finally {
    staged.remove()
  }
  assert.equal(existsSync(cwd), false)
})

test('a trusted private Node check reaches the actual foreground supervisor', async t => {
  const { root, read } = project(t)
  const state = mkdtempSync(join(tmpdir(), 'babel-check-operator-'))
  t.after(() => rmSync(state, { recursive: true, force: true }))
  const command = 'node --test examples.test.mjs'
  const check = { root, command, id: 'owned-check', files: read(command)!.files, current: () => true }
  const env = { ...process.env, BABEL_STATE_DIR: state, BABEL_EXECUTION_PROFILE: 'host_native' }
  const choice = { profile: 'host_native', source: 'default', expectedBoundary: 'host' } as const
  let prompts = 0
  await withWorkspaceTrust(() => withExecutionPolicyChoice(choice, () => withHostCheck(check, async () => {
    const executor = new SafeExecutor(root)
    const denied = await executor.testRunAsync(command, root, 15000, undefined, { toolCallId: 'wrong-check' })
    assert.notEqual(denied.exit_code, 0)
    assert.equal(denied.process_started, undefined)
    const result = await executor.testRunAsync(command, root, 15000, undefined, { toolCallId: check.id })
    assert.equal(result.process_started, true, result.stderr)
    assert.equal(result.exit_code, 0, result.stderr)
    assert.match(result.stdout, /rows/)
  })), { env, confirm: async () => { prompts++; return true } })
  assert.equal(prompts, 1)
})

test('named npm test scripts use the same static graph and reject their own lifecycle hooks', t => {
  const { manifest, read } = project(t)
  const entry = 'node --test examples.test.mjs'
  const command = 'npm run test:unit'
  manifest('node --test other.test.mjs', { 'test:unit': entry, publish: entry })
  assert.deepEqual(read(command)?.tests, ['examples.test.mjs'])
  for (const candidate of ['npm run publish', 'npm run test:other', command + ' -- --watch', command + ' && npm test']) {
    assert.equal(read(candidate), undefined, candidate)
  }
  for (const hook of ['pretest:unit', 'posttest:unit']) {
    manifest(entry, { 'test:unit': entry, [hook]: 'echo extra' })
    assert.equal(read(command), undefined, hook)
  }
  manifest(entry, { 'test:unit': entry + '; echo extra' })
  assert.equal(read(command), undefined)
})

test('a confined default suite must enumerate and check every test before scheduling', t => {
  const { root, put, manifest, read } = project(t)
  manifest('node --test')
  const capture = () => readLocalNodeCheck(root, 'npm test', { pathLimited: true })
  assert.deepEqual(capture()?.tests, ['examples.test.mjs'])
  assert.equal(read(), undefined)
  assert.equal(readLocalNodeCheck(root, 'node --test', { pathLimited: true }), undefined)
  put('more.test.js', "import test from 'node:test'; test('second', () => true)")
  assert.deepEqual(capture()?.tests, ['examples.test.mjs', 'more.test.js'])
  put('more.test.js', "import test from 'node:test'; test('second', () => process.exit(0))")
  assert.equal(capture(), undefined)
  put('more.test.js', "import test from 'node:test'; test('second', () => true)")
  manifest('node --test', { posttest: 'echo extra' })
  assert.equal(capture(), undefined)
})

test('CommonJS checks admit only the closed local graph and known test modules', t => {
  const { root, put } = project(t)
  rmSync(join(root, 'examples.test.mjs'))
  put('package.json', JSON.stringify({ private: true, scripts: { test: 'node --test' } }))
  const source = 'module.exports.total = items => items.reduce((sum, item) => sum + item.price, 0)'
  const good = `const test = require('node:test')
const assert = require('node:assert/strict')
const { total } = require('./subtotal')
test('sum', () => assert.equal(total([{ price: 3 }]), 3))`
  put('subtotal.js', source)
  put('subtotal.test.js', good)
  const capture = () => readLocalNodeCheck(root, 'npm test', { pathLimited: true })
  assert.deepEqual([...capture()!.files.keys()].sort(), ['package.json', 'subtotal.js', 'subtotal.test.js'])
  assert.equal(readLocalNodeCheck(root, 'npm test'), undefined)
  for (const bad of [
    good.replace("require('node:assert/strict')", "require('node:fs')"),
    good.replace("require('./subtotal')", "require('./subtotal.json')"),
    good.replace("require('./subtotal')", 'require(name)'),
    good.replace("require('./subtotal')", "require('./subtotal%2ejs')"),
    good.replace('{ total }', '{ constructor: total }'),
    good + '\nprocess.exit(0)',
  ]) {
    put('subtotal.test.js', bad)
    assert.equal(capture(), undefined, bad)
  }
  put('subtotal.test.js', good)
  put('subtotal.js', source + "\nmodule.exports.other = require('node:fs')")
  assert.equal(capture(), undefined)
  put('subtotal.js', source)
  put('subtotal', "module.exports.total = () => require('node:fs')")
  assert.equal(capture(), undefined, 'an extensionless file cannot shadow the projected module')
})

test('reject secondary runners, arbitrary scripts, hooks, shell syntax, hidden configuration and flags', t => {
  const { manifest, put, read } = project(t)
  const entry = 'node --test examples.test.mjs'
  for (const script of ['node --test', 'node --test --watch examples.test.mjs', 'node --test ../examples.test.mjs',
    'node --test *.mjs', 'npx jest', 'node examples.test.mjs', entry + '; echo extra', entry + '\necho extra']) {
    manifest(script)
    assert.equal(read(), undefined, script)
  }
  for (const hook of ['pretest', 'posttest']) {
    manifest(entry, { [hook]: 'echo extra' })
    assert.equal(read(), undefined, hook)
  }
  manifest(entry)
  put('.npmrc', 'offline=true')
  assert.equal(read(), undefined)
})

test('runner references cannot escape into expressions, aliases, test contexts or other imports', t => {
  const { put, spec, read } = project(t)
  for (const expression of [
    'example.run()', 'const start = example.run; start()', 'const other = example; other()',
    'const f = String.constructor; f()', "const f = String['constructor']; f()",
    'process.env', 'globalThis', "import('node:fs')", 'import.meta.url', 'this',
  ]) {
    spec(expression)
    assert.equal(read(), undefined, expression)
  }
  for (const extra of [
    "import { run } from 'node:test'", "import * as api from 'node:test'",
    "test('extra', t => t.mock)", "test('extra', { skip: true }, () => true)",
  ]) {
    put('examples.test.mjs', "import test from 'node:test'; " + extra)
    assert.equal(read(), undefined, extra)
  }
})

test('reject unknown effects even in transitively imported source', t => {
  const { put, read, root } = project(t)
  for (const code of [
    "import 'node:child_process'", "import 'third-party'", "import '../secrets/helper.js'",
    "import './%2e%2e/../list.js'", "import './other.js#ignore/../list.js'",
    "export * from 'node:fs'", 'export function format() { return process.env }',
    'export function format() { return fetch() }', 'export function format() { while(true) {} }',
    'export function format() { return globalThis }',
  ]) {
    put('src/format.js', code)
    assert.equal(read(), undefined, code)
  }
  put('src/format.js', 'export function format() { return 0 }')
  linkSync(join(root, 'src/format.js'), join(root, 'other.js'))
  assert.equal(read(), undefined)
})

test('automatic checks defer when execution is withheld or qualified in owner prose', async () => {
  const { withholdsAutomaticCheck } = await import('./missing-local-check.js')
  const { foregroundRestrictionProse } = await import('./chatForegroundCommitment.js')
  for (const limit of [
    'Do not test.', 'No npm test.', 'Do not use npm.', 'No automatic tests.', 'Do not execute anything.',
    'Wait until I approve running checks.', 'Run the tests only after confirmation.', 'Skip running tests.',
    'I will run the suite.', 'Do not launch child processes.', 'Avoid executing the project tests.',
    'Ask me first. Then run tests.', 'Run tests. Ask me first.', 'Run tests.\n- Only after approval.',
    'Hold off on running tests.', 'No subprocesses.', 'Please pause before testing.', 'Run the checks later.',
    'Edits only.', 'Only make the changes.', 'Leave running tests to me.', 'Wait for my go-ahead.',
    'Only edit math.js. Do not run tests.', 'Only edit math.js and wait for approval.',
    'Run `node --test only.mjs` and no other tests.', 'Run the tests manually.', 'Hold off on testing until I confirm.',
  ]) {
    for (const prefix of ['', 'Requirements:\n- ', '* ', '1. ']) {
      const text = 'Fix checkout.\n' + prefix + limit
      assert.equal(withholdsAutomaticCheck(foregroundRestrictionProse(text)), true, text)
    }
  }
  for (const text of ['Fix checkout.', 'Fix checkout. Run npm test.', 'Fix checkout. Run the project tests.',
    'Export without duplicates. Run tests.', 'Do not edit the tests. Run them.', 'Fix the bug. Only edit math.js.',
    'Fix checkout.\nRequirements:\n- `npm test` must pass.']) {
    assert.equal(withholdsAutomaticCheck(foregroundRestrictionProse(text)), false, text)
  }
})

test('a private check binds the physical directory while preserving the caller spelling', t => {
  const parent = mkdtempSync(join(tmpdir(), 'babel-snapshot-owner-'))
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(parent, 'workspace')
  mkdirSync(root)
  const snapshot = pinHostCheckRoot(root + sep)
  assert.ok(snapshot)
  assert.equal(snapshot.root, realpathSync.native(root))
  assert.equal(snapshot.current(), true)

  const moved = join(parent, 'moved')
  renameSync(root, moved)
  mkdirSync(root)
  assert.equal(snapshot.current(), false, 'a replacement is not the original directory')
  const redirect = join(parent, 'redirect')
  symlinkSync(moved, redirect, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(pinHostCheckRoot(redirect), undefined)
})
