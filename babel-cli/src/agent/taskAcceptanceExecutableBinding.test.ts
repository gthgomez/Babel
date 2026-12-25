import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveHonestyRequiredVerifiers } from './completionGatePolicy.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  bindExecutableVerifiersToTaskAcceptance,
  canonicalCommandFromFrozenVerification,
  commandsMatchForExecutableBinding,
  criterionExplicitlyNamesTrustedCommand,
  frozenVerificationMatchesTrustedCommand,
  explicitCriterionVerifierCommands,
  extractPositiveCommandSuccessCriterion,
  mergeTrustedVerifierCommands,
} from './taskAcceptanceExecutableBinding.js'
import { inferTaskAcceptance, inferTaskAcceptanceV2, inferTaskAcceptanceV3, inferTaskAcceptanceV4 } from './taskAcceptanceMeaning.js'
import { nodePointExecuted, pointVerifierCaseRef, pointVerifierWitness, POINT_TARGET_PREFIX, retainCurrentPointReceipts, settledNodePointReport, snapshotPointVerifierInputs } from './pointVerifierWitness.js'
import { computeVerifierDependencyHashes, hasVerifierDependencyTamper } from './verifierIntegrity.js'
import { taskProhibitsCommand, taskProhibitsForegroundCommand } from './taskCommandProhibitions.js'
import { applyWorkingStateEvent, createWorkingState, formatWorkingStateBlock } from './codingLoop/workingState.js'

test('plain-text npm test passes binds with suffix-anchored grammar', () => {
  assert.equal(criterionExplicitlyNamesTrustedCommand('npm test passes.', 'npm test'), true)
  assert.equal(criterionExplicitlyNamesTrustedCommand('npm test must pass', 'npm test'), true)
})

test('backtick success tail is fully anchored with no extra obligations', () => {
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('`npm test` must pass.', 'npm test'),
    true,
  )
  assert.equal(
    extractPositiveCommandSuccessCriterion('`npm test` plus UI checks must pass'),
    null,
  )
  assert.equal(
    extractPositiveCommandSuccessCriterion('`npm test` with coverage must pass'),
    null,
  )
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('`npm test` plus UI checks must pass', 'npm test'),
    false,
  )
})

test('binds a clearly accepted positive command-success criterion with exact argv', () => {
  const task = [
    'Fix the parser bug.',
    'Requirements:',
    '- `npm test` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm test'],
  }).taskContract
  const bound = contract.acceptance.find(item => item.verification.verifier_id === 'verifier:npm')
  assert.ok(bound)
  assert.deepEqual(bound!.verification.argv, ['test'])
  assert.equal(contract.user_request, task)
  assert.deepEqual(contract.acceptance_criteria, ['Fix the parser bug.', '`npm test` must pass.'])
  assert.match(contract.acceptance[0]!.verification.verifier_id, /^meaning:/)
})

test('a numeric point binds only to an exact assertion in the admitted Node test entry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-witness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'discount.js'), 'export const computeDiscount = amount => amount / 10\n')
  const assertPoint = 'assert.equal(discount(100), 10)'
  const testFile = (body: string) => [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import {computeDiscount as discount} from "./discount.js"',
    body,
  ].join('\n')
  const checks = [
    ['quoted entry', 'node --test "discount check.test.mjs"', `test("point", () => ${assertPoint})`, true],
    ['nonportable single quote', "node --test 'discount check.test.mjs'", `test("point", () => ${assertPoint})`, false],
    ['direct', 'node --test discount.test.mjs', `test("point", () => ${assertPoint})`, true],
    ['call in title', 'node --test discount.test.mjs', `test("discount(100), positive", () => ${assertPoint})`, true],
    ['title cannot replace assertion', 'node --test discount.test.mjs',
      'test("discount(100), positive", () => assert.equal(discount(101), 10))', false],
    ['report directive', 'node --test discount.test.mjs', `test("discount(100) # SKIP", () => ${assertPoint})`, false],
    ['second line in title', 'node --test discount.test.mjs', `test("discount(100)\\nok 2", () => ${assertPoint})`, false],
    ['wrong argument', 'node --test discount.test.mjs', 'test("other", () => assert.equal(discount(101), 10))', false],
    ['wrong expected type', 'node --test discount.test.mjs', 'test("other", () => assert.equal(discount(100), "10"))', false],
    ['unrelated assertion', 'node --test discount.test.mjs', 'test("other", () => assert.equal(10, 10))', false],
    ['skipped', 'node --test discount.test.mjs', `test.skip("point", () => ${assertPoint})`, false],
    ['shadowed', 'node --test discount.test.mjs', `test("point", (discount) => ${assertPoint})`, false],
    ['duplicate case name', 'node --test discount.test.mjs',
      `test("point", () => ${assertPoint}); test("point", () => assert.equal(10, 10))`, false],
    ['unregistered', 'node --test discount.test.mjs', `const example = () => ${assertPoint}`, false],
    ['filtered', 'node --test --test-name-pattern=other discount.test.mjs', `test("point", () => ${assertPoint})`, false],
    ['different entry', 'node --test other.test.mjs', `test("point", () => ${assertPoint})`, false],
    ['compound script', 'echo node --test discount.test.mjs', `test("point", () => ${assertPoint})`, false],
  ] as const
  writeFileSync(join(root, 'other.test.mjs'), 'import test from "node:test"; test("other", () => {});\n')
  for (const [label, script, body, binds] of checks) {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: script } }))
    const inputFile = script.includes('discount check.test.mjs') ? 'discount check.test.mjs' : 'discount.test.mjs'
    writeFileSync(join(root, inputFile), testFile(body))
    const literalExpectation = 'computeDiscount(100) should return 10.'
    const literalTask = `Fix discount.js.\nRequirements:\n- ${literalExpectation}\n- npm test must pass.`
    const literal = resolveLiveSessionAuthority({
      mode: 'chat', task: literalTask, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === literalExpectation)
    assert.ok(literal, label)
    assert.equal(literal.verification.executable_id, binds ? 'npm' : undefined, label)
    assert.equal(literal.verification.target?.startsWith(POINT_TARGET_PREFIX) ?? false, binds, label)
    for (const goal of [
      'Fix computeDiscount so it returns 10 for a total of 100.',
      'We need computeDiscount to return 10 for a total of 100.',
      'We need computeDiscount to return 10 for a total of 100. Implement this change.',
      'Goal: We need the `computeDiscount` function to return 10 when the total is 100.',
    ]) {
      const task = `${goal}\nRequirements:\n- npm test must pass.`
      const { taskContract } = resolveLiveSessionAuthority({
        mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
      })
      const [behavior, command] = taskContract.acceptance
      assert.equal(taskContract.user_request, task)
      assert.equal(taskContract.acceptance.length, 2, `${label}: ${goal}`)
      assert.ok(behavior)
      assert.match(behavior.description, /computeDiscount/)
      assert.equal(behavior.verification.executable_id, binds ? 'npm' : undefined, label)
      assert.equal(command?.verification.executable_id, 'npm', label)
      if (binds) {
        assert.ok(taskContract.protected_paths.includes(inputFile))
        assert.ok(behavior.verification.target?.startsWith(POINT_TARGET_PREFIX))
      }
    }
    if (inputFile === 'discount check.test.mjs') rmSync(join(root, inputFile))
  }

  const goal = 'We need computeDiscount to return 10 for a total of 100.'
  const contract = (task: string) => resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test discount.test.mjs' } }))
  writeFileSync(join(root, 'discount.test.mjs'), testFile(`test("point", () => ${assertPoint})`))
  assert.equal(contract(goal).acceptance[0]?.verification.executable_id, 'npm')
  for (const description of [
    'computeDiscount(100) should not return 10.',
    'computeDiscount(100) should return 10 for all amounts.',
    'computeDiscount(100) should return 10 if the tier is silver.',
    'computeDiscount(100) should return 10 or report an error.',
  ]) {
    const behavior = contract(`Fix discount.js.\nRequirements:\n- ${description}\n- npm test must pass.`)
      .acceptance.find(item => item.description === description)
    assert.match(behavior?.verification.verifier_id ?? '', /^meaning:/, description)
  }
  const linked = 'Requirements:\n- Fix computeDiscount so it returns 10 for a total of 100; verified by: npm test must pass.\n- npm test must pass.'
  assert.ok(contract(linked).acceptance[0]?.verification.target?.startsWith(POINT_TARGET_PREFIX))
  assert.equal(contract(linked).acceptance[1]?.verification.target, undefined)
  writeFileSync(join(root, 'discount.test.mjs'), testFile('test("other", () => assert.equal(1, 1))'))
  assert.equal(contract(linked).acceptance[0]?.verification.executable_id, undefined)
  assert.equal(contract(linked).acceptance[1]?.verification.executable_id, 'npm')
  writeFileSync(join(root, 'discount.test.mjs'), testFile(`test("point", () => ${assertPoint})`))
  assert.equal(contract(`${goal}\nDo not run npm.`).acceptance[0]?.verification.executable_id, undefined)
  assert.deepEqual(contract(`${goal}\nDo not run npm.`).verifier_requirements, [])
  writeFileSync(join(root, '.npmrc'), '# fixture configuration\n')
  assert.equal(contract(goal).acceptance[0]?.verification.executable_id, undefined)
  rmSync(join(root, '.npmrc'))
  writeFileSync(join(root, 'example.mjs'), 'export function computeDiscount() { return 5; }\n')
  assert.equal(contract(goal).acceptance[0]?.verification.executable_id, undefined)
  assert.equal(contract('Fix example.mjs so computeDiscount(100) returns 10.').acceptance[0]?.verification.executable_id, undefined)
  rmSync(join(root, 'example.mjs'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    type: 'module', exports: './production.mjs', scripts: { test: 'node --test discount.test.mjs' },
  }))
  writeFileSync(join(root, 'production.mjs'), 'export default function (total) { return total * 0.05; }\n')
  assert.equal(contract(goal).acceptance[0]?.verification.executable_id, undefined)
})

test('point witnesses bind only exact const observations and finite numeric expectations', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-equivalence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entry = 'node --test math.test.mjs'
  const point = { modulePath: 'math.mjs', symbol: 'increment', args: [5], expected: 6 }
  writeFileSync(join(root, point.modulePath), 'export const increment = n => n + 1\n')
  const write = (body: string, title = 'increment') => writeFileSync(join(root, 'math.test.mjs'), [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import { increment as inc } from "./math.mjs"',
    `test("${title}", () => { ${body} })`,
  ].join('\n'))
  const bind = () => pointVerifierWitness(root, entry, point, {})
  const targets = new Set<string>()
  for (const body of [
    'assert.equal(inc(5), 6)',
    'const actual = inc(5); assert.equal(actual, 6)',
    'assert.equal(inc(5), 3 + 3)',
    'const value = inc(5); assert.strictEqual(value, (10 - 2) * 3 / 4)',
  ]) {
    write(body)
    const witness = bind()
    assert.ok(witness, body)
    targets.add(witness.target)
    const snapshot = snapshotPointVerifierInputs(root, entry, new Set(['math.test.mjs']))
    assert.ok(snapshot)
    assert.deepEqual(snapshot.caseRefs, [pointVerifierCaseRef(snapshot.inputRef(witness.case), witness.target)])
  }
  assert.equal(targets.size, 4)
  for (const body of [
    'let actual = inc(5); assert.equal(actual, 6)',
    'const actual = inc(5); actual = 6; assert.equal(actual, 6)',
    'const actual = inc(5), other = 6; assert.equal(actual, 6)',
    'const actual = inc(5); assert.equal(6, 6)',
    'const actual = inc(5); assert.equal(actual, 7)',
    'const actual = inc(4); assert.equal(actual, 6)',
    'const actual = inc?.(5); assert.equal(actual, 6)',
    'const actual = inc(5); assert.equal?.(actual, 6)',
    'const actual = inc(5); if (false) assert.equal(actual, 6)',
    'const actual = inc(5)',
    'const assert = inc(5); assert.equal(assert, 6)',
    'const inc = inc(5); assert.equal(inc, 6)',
    'const test = inc(5); assert.equal(test, 6)',
    'assert.equal(inc(5), 3 + 4)',
    'assert.equal(inc(5), "3" + 3)',
    'assert.equal(inc(5), 6 + 1 / (1 / 0))',
    'assert.equal(inc(5), 6 + 1 / 1e400)',
    'assert.equal(inc(5), Math.abs(-6))',
    'assert.equal(inc(5), 6 + 0 + 0 + 0 + 0 + 0 + 0 + 0 + 0 + 0)',
    'const actual = inc(5); assert.equal(actual, 6) }); test("other", () => { assert.equal(setup(), 6)',
    'assert.equal(inc(5), 3 + 3) }); test("other", () => { assert.equal(setup(), 6)',
    'assert.equal(inc(5), 6) }); test("also", () => { assert.equal(inc(5), 3 + 3)',
  ]) {
    write(body)
    assert.equal(bind(), undefined, body)
  }
  write('const actual = inc(5); assert.equal(actual, 6)')
  // Node resolves relative imports against the real test file, so a lexical
  // alias to another directory could silently load a different implementation.
  assert.equal(pointVerifierWitness(root, entry, point, {
    realpath: path => path === join(root, 'math.test.mjs') ? join(root, 'other', 'math.test.mjs') : path,
  }), undefined)
  write('assert.equal(inc(5), 6)', 'math.test.mjs')
  assert.equal(bind(), undefined)
  write('assert.equal(inc(5), -1 * 0)')
  assert.ok(pointVerifierWitness(root, entry, { ...point, expected: -0 }, {}))
  assert.equal(pointVerifierWitness(root, entry, { ...point, expected: 0 }, {}), undefined)
})

test('explicit Node file lists bind a unique point over the whole frozen invocation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-witness-multiple-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const main = 'discount.test.mjs'
  const companion = 'other.test.mjs'
  const entry = `node --test ${main} ${companion}`
  const deps = ['package.json', main, companion]
  const manifest = (script: string) => JSON.stringify({ type: 'module', scripts: { test: script } })
  const fixture = (name: string, expr: string, imports = '') => [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    imports,
    `test(${JSON.stringify(name)}, () => ${expr})`,
  ].join('\n')
  const primary = `import { discount } from "./discount.js"`
  const exact = 'assert.equal(discount(100), 10)'
  const other = fixture('independent check', 'assert.equal(5 * 7, 35)')
  writeFileSync(join(root, 'discount.js'), 'export const discount = amount => Math.floor(amount / 10)\n')
  writeFileSync(join(root, 'package.json'), manifest(entry))
  writeFileSync(join(root, main), fixture('discount at 100', exact, primary))
  writeFileSync(join(root, companion), other)
  const point = { symbol: 'discount', args: [100], expected: 10 }
  const bind = (command: string) => pointVerifierWitness(root, command, point, {})
  const direct = bind(entry)
  const wrapped = bind('npm test')
  assert.ok(direct)
  assert.equal(wrapped?.target, direct.target)
  assert.deepEqual(direct.testNames, ['discount at 100', 'independent check'])
  const contract = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'],
    task: 'Fix the discount calculation.\nRequirements:\n- discount(100) should return 10.\n- npm test must pass.',
  }).taskContract
  assert.equal(contract.acceptance[0]?.description, 'Fix the discount calculation.')
  assert.match(contract.acceptance[0]!.verification.verifier_id, /^meaning:/)
  assert.equal(contract.acceptance[1]?.verification.target, direct.target)
  assert.ok(deps.every(path => contract.protected_paths.includes(path)))
  const snapshot = snapshotPointVerifierInputs(root, 'npm test', new Set(deps))
  assert.ok(snapshot)
  assert.equal(snapshot.caseRefs.length, 1)
  assert.equal(snapshotPointVerifierInputs(root, 'npm test', new Set(['package.json', main])), undefined)
  const candidate = pointVerifierWitness(root, 'npm test', { ...point, modulePath: 'discount.js' }, snapshot.fs)
  assert.ok(candidate)
  assert.ok(snapshot.caseRefs.includes(pointVerifierCaseRef(snapshot.inputRef(candidate.case), candidate.target)))

  writeFileSync(join(root, main), fixture('discount at 100',
    '{ const result = discount(100); assert.equal(result, 5 + 5) }', primary))
  const equivalent = bind('npm test')
  assert.ok(equivalent)
  assert.notEqual(equivalent.target, direct.target)
  writeFileSync(join(root, main), fixture('discount at 100', exact, primary))

  const before = computeVerifierDependencyHashes(root, ['npm test', entry])
  assert.deepEqual(Object.keys(before).sort(), [...deps].sort())
  writeFileSync(join(root, companion), other + '\n// edited unrelated verifier file\n')
  assert.notEqual(bind(entry)?.target, direct.target)
  assert.equal(hasVerifierDependencyTamper(before, computeVerifierDependencyHashes(root, ['npm test', entry])), true)
  rmSync(join(root, companion))
  assert.equal(bind(entry), undefined)
  assert.equal(hasVerifierDependencyTamper(before, computeVerifierDependencyHashes(root, ['npm test', entry])), true)
  writeFileSync(join(root, companion), other)
  for (const script of [
    `node --test ${main} ./${main}`,
    `node --test ${main} --test-only ${companion}`,
    `node --test ${main} ${companion} && node --test ${main}`,
    'node --test *.test.mjs',
    'node --test',
  ]) {
    assert.equal(bind(script), undefined, script)
    writeFileSync(join(root, 'package.json'), manifest(script))
    assert.equal(bind('npm test'), undefined, script)
  }
  for (const source of [
    fixture('discount at 100', 'assert.equal(35, 35)'),
    fixture('same assertion elsewhere', exact, primary),
    fixture('aliased duplicate', exact, `${primary}\nimport { discount as alias } from "./discount.js"`),
    other.replace('test(', 'test.skip('),
    other.replace('independent check', companion),
    other + '\nimport "./discount.test.mjs"',
    other + '\nimport "./helper.mjs"',
    'import "node:test"',
  ]) {
    writeFileSync(join(root, companion), source)
    assert.equal(bind(entry), undefined, source)
  }
  writeFileSync(join(root, 'helper.mjs'), 'export { discount } from "./discount.js"\n')
  writeFileSync(join(root, companion), other)
  writeFileSync(join(root, main), fixture('discount at 100', exact, primary.replace('discount.js', 'helper.mjs')))
  assert.equal(pointVerifierWitness(root, entry, { ...point, modulePath: 'discount.js' }, {}), undefined)
  writeFileSync(join(root, main), fixture('discount at 100', 'assert.equal(discount(101), 10)', primary))
  assert.equal(bind(entry), undefined)
})

test('a task-named Node invocation takes precedence over a discovered multi-file npm point witness', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-verifier-preference-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const direct = 'node --test discount.test.mjs extra.test.mjs'
  const single = 'node --test discount.test.mjs'
  const missing = 'node --test discount.test.mjs absent.test.mjs'
  const point = 'discount(100) should return 10.'
  const manifest = (test: string) => writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test } }))
  manifest(direct)
  writeFileSync(join(root, 'discount.js'), 'export const discount = n => n / 10\n')
  writeFileSync(join(root, 'discount.test.mjs'), [
    'import test from "node:test"', 'import assert from "node:assert/strict"',
    'import { discount } from "./discount.js"', 'test("discount at 100", () => assert.equal(discount(100), 10))',
  ].join('\n'))
  writeFileSync(join(root, 'extra.test.mjs'), [
    'import test from "node:test"', 'import assert from "node:assert/strict"',
    'test("independent check", () => assert.equal(2 + 2, 4))',
  ].join('\n'))
  const admission = (command: string, trusted: string[] = []) => {
    const success = `\`${command}\` must pass.`
    const contract = resolveLiveSessionAuthority({
      mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'], verifierRequirements: trusted,
      task: `Fix the discount calculation.\nRequirements:\n- ${point}\n- ${success}`,
    }).taskContract
    return {
      contract,
      behavior: contract.acceptance.find(item => item.description === point)?.verification,
      result: contract.acceptance.find(item => item.description === success)?.verification,
    }
  }
  const requested = admission(direct)
  assert.deepEqual(requested.contract.verifier_requirements, [direct])
  assert.equal(canonicalCommandFromFrozenVerification(requested.behavior!), direct)
  assert.equal(canonicalCommandFromFrozenVerification(requested.result!), direct)
  assert.ok(requested.behavior?.target?.startsWith(POINT_TARGET_PREFIX))
  assert.equal(requested.result?.target, undefined)
  assert.ok(requested.contract.protected_paths.includes('discount.test.mjs'))
  assert.ok(requested.contract.protected_paths.includes('extra.test.mjs'))
  // A discovered single-file script still cannot replace the exact file list.
  manifest(single)
  assert.equal(canonicalCommandFromFrozenVerification(admission(direct).behavior!), direct)
  manifest(direct)
  assert.equal(canonicalCommandFromFrozenVerification(admission('npm test').behavior!), 'npm test')
  assert.equal(canonicalCommandFromFrozenVerification(admission(single).behavior!), single)
  for (const command of [missing, 'node --test', 'node --test --test-only discount.test.mjs extra.test.mjs']) {
    const unsupported = admission(command)
    assert.ok(unsupported.behavior?.verifier_id.startsWith('meaning:'), command)
    assert.equal(unsupported.behavior?.target, undefined, command)
    assert.ok(!unsupported.contract.verifier_requirements.includes('npm test'), command)
  }
  const fresh = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'],
    task: 'Fix the discount calculation.\nRequirements:\n- discount(100) should return 10.\n- npm test must pass.',
  }).taskContract
  assert.equal(fresh.acceptance[0]?.description, 'Fix the discount calculation.')
  assert.equal(fresh.acceptance[1]?.verification.executable_id, 'npm')
  const priorDirectSingle = admission(single, [single])
  assert.equal(canonicalCommandFromFrozenVerification(priorDirectSingle.behavior!), single)
})

test('task command restrictions are exact and do not turn quoted evidence into a denial', () => {
  const active = ['Repair the parser. Do not run `npm test`.']
  assert.equal(taskProhibitsCommand(active, 'npm run test'), true)
  assert.equal(taskProhibitsCommand(active, 'node --test other.mjs'), false)
  assert.equal(taskProhibitsCommand(['Please don’t run npm. Repair the parser.'], 'npm test'), true)
  assert.equal(taskProhibitsCommand(['The log said "Skipped. Do not run npm." Repair the parser.'], 'npm test'), false)
  assert.equal(taskProhibitsCommand(['Do not run npm or yarn.'], 'npm test'), true)
  assert.equal(taskProhibitsCommand(['Do not run npm or yarn.'], 'yarn test'), true)
  assert.equal(taskProhibitsCommand(['You must not run npm.'], 'npm test'), true)
  assert.equal(taskProhibitsCommand(['Do not run npm during this task.'], 'npm test'), true)
  assert.equal(taskProhibitsCommand(['Do not run npm and do not run yarn.'], 'yarn test'), true)
  assert.equal(taskProhibitsCommand(['Do not run `npm test` or `yarn build`.'], 'yarn test'), false)
  assert.equal(taskProhibitsCommand(['Do not edit files or run any tests or shell commands.'], 'node file.mjs'), true)
  assert.equal(taskProhibitsCommand(['The issue said "Do not run npm".'], 'npm test'), false)
})

test('a script named in a no-run constraint stays off limits through its interpreter', () => {
  const exportCommand = 'python3 export_warehouse.py warehouse.json warehouse.csv'
  const request = 'Add export_warehouse.py, a Python CLI. Run the exporter to create warehouse.csv from warehouse.json.'
  for (const constraint of [
    'Do not run the exporter or generate warehouse.csv.',
    'Do not execute `export_warehouse.py`.',
    'Do not actually run it.',
  ]) {
    const prose = [request, constraint]
    assert.equal(taskProhibitsForegroundCommand(prose, exportCommand), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3.12 -B ./export_warehouse.py warehouse.json warehouse.csv'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -B jobs/../export_warehouse.py'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -X dev export_warehouse.py'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -m export_warehouse'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -m doctest export_warehouse.py'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -m unittest export_warehouse'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -m pytest export_warehouse.py'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'pytest export_warehouse.py::test_selected'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -m doctest other.py'), false, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, './export_warehouse.py warehouse.json warehouse.csv'), true, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 -m unittest check_export'), false, constraint)
    assert.equal(taskProhibitsForegroundCommand(prose, 'python3 other.py export_warehouse.py'), false, constraint)
  }
  assert.equal(taskProhibitsForegroundCommand(['Fix export_warehouse.py but do not run it.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand([request, 'The logs said "Do not run the exporter".'], exportCommand), false)
  assert.equal(taskProhibitsForegroundCommand(['Fix the exporter but do not run it.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Fix the exporter but do not run it.'], 'git status'), false)
  assert.equal(taskProhibitsForegroundCommand(['Fix export_warehouse.py. Add other.py. Do not run it.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Fix export_warehouse.py. Add other.py. Do not run it.'], 'python3 other.py'), true)
  assert.equal(taskProhibitsForegroundCommand(['Fix export_warehouse.py. Add other.py. Do not run it.'], 'python3 -m unittest check_export'), false)
  assert.equal(taskProhibitsForegroundCommand(['Fix export_warehouse.py. Add other.py. Do not run it.'], 'git status'), false)
  assert.equal(taskProhibitsForegroundCommand([request, 'Also do not run the exporter.'], exportCommand), true)
  const job = 'Execute export_warehouse.py using warehouse.json and save the resulting CSV as warehouse.csv. Do not run it.'
  assert.equal(taskProhibitsForegroundCommand([job], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand([job], 'git status'), false)
  assert.equal(taskProhibitsForegroundCommand(['Fix the exporter but do not run it. Add lint.py.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Add lint.py. Fix the exporter but do not run it.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Fix the exporter. Add lint.py. Do not run the exporter.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Also do not run any shell commands.'], 'git status'), true)
  assert.equal(taskProhibitsForegroundCommand(['Also do not run `python3 export_warehouse.py`.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run export.py or execute gen.py.'], 'python3 gen.py'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not generate warehouse.csv or execute export_warehouse.py.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not edit or run export_warehouse.py.'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], exportCommand), false)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], 'python3 old/export_warehouse.py'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], 'python3 export_warehouse.py', process.cwd(), 'old'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], 'python3 export_warehouse.py', process.cwd(), ' old '), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], 'python3 export_warehouse.py', process.cwd(), '/project/old'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], 'python3 export_warehouse.py', process.cwd(), '/app/old'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], './export_warehouse.py'), false)
  assert.equal(taskProhibitsForegroundCommand(['Do not run "old\\export_warehouse.py".'], 'python3 old/export_warehouse.py'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run "export_warehouse.py".'], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run "warehouse exporter.py".'], 'python3 "warehouse exporter.py"'), true)
  const namedAbsolute = join(process.cwd(), 'export_warehouse.py')
  assert.equal(taskProhibitsForegroundCommand([`Do not run "${namedAbsolute}".`], exportCommand), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `old/export_warehouse.py`.'], './export_warehouse.py', process.cwd(), 'old'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export.mjs`.'], 'node --no-warnings export.mjs'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export.mjs`.'], 'nodejs export.mjs'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export.mjs`.'], 'bun run export.mjs'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export.mjs`.'], 'deno run export.mjs'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export.mjs`.'], 'node --test other.test.mjs'), false)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export.mjs`.'], 'node --no-warnings --test export.mjs'), true)
  assert.equal(taskProhibitsForegroundCommand(['Do not run `export_warehouse.py`.'], 'python3 EXPORT_WAREHOUSE.PY'), process.platform === 'win32')
})

test('a qualified call with value phrasing cannot bind a different module’s function', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-module-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'math.mjs'), 'export const add = () => 0\n')
  writeFileSync(join(root, 'other.mjs'), 'export const add = (a, b) => a + b\n')
  const run = 'node --test test.mjs'
  const goal = 'Fix math.mjs so add(2, 3) returns the value 5.'
  const binding = () => resolveLiveSessionAuthority({
    mode: 'chat', task: `${goal}\nRequirements: ${run} must pass.`,
    projectRoot: root, projectTestCommands: [run],
  }).taskContract.acceptance.find(item => item.description === goal)?.verification
  const testFile = (target: string) => [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import "./math.mjs"',
    `import { add } from "./${target}"`,
    'test("addition", () => assert.equal(add(2, 3), 5))',
  ].join('\n')
  writeFileSync(join(root, 'test.mjs'), testFile('other.mjs'))
  assert.match(binding()?.verifier_id ?? '', /^meaning:/)
  writeFileSync(join(root, 'test.mjs'), testFile('math.mjs'))
  assert.ok(binding()?.target?.startsWith(POINT_TARGET_PREFIX))
})

test('a point needs the complete frozen runner report and newer same-scope checks supersede it', () => {
  const witness = { entry: 'node --test point.test.mjs', npmScript: false, testNames: ['discount point'] }
  const summary = (prefix: string, count = 1) => [
    `tests ${count}`, 'suites 0', `pass ${count}`, 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0', 'duration_ms 10.9',
  ].map(line => `${prefix} ${line}`).join('\n')
  const tap = `TAP version 13\nok 1 - discount point\n1..1\n${summary('#')}\n`
  const spec = `✔ discount point (3.245ms)\n${summary('ℹ')}\n`
  assert.equal(nodePointExecuted(tap, witness), true)
  assert.equal(nodePointExecuted(spec, witness), true)
  const label = 'discount(100), positive'
  for (const report of [tap, spec]) {
    const titled = { ...witness, testNames: [label] }
    assert.equal(nodePointExecuted(report.replace('discount point', label), titled), true)
    assert.equal(nodePointExecuted(report.replace('discount point', 'discount(101), positive'), titled), false)
  }
  assert.equal(nodePointExecuted(`\n> project@1.0.0 test\n> ${witness.entry}\n\n${spec}`, { ...witness, npmScript: true }), true)
  assert.equal(nodePointExecuted(`\n> project@1.0.0 test\n> node --test other.test.mjs\n\n${spec}`, { ...witness, npmScript: true }), false)
  assert.equal(nodePointExecuted(`${tap}\n✔ other (1ms)\n${summary('ℹ')}`, witness), false)
  for (const result of ['ok 1 - other', 'ok 1 - discount point # SKIP', 'not ok 1 - discount point', '# ok 1 - discount point']) {
    assert.equal(nodePointExecuted(tap.replace('ok 1 - discount point', result), witness), false)
  }
  const multi = { entry: 'node --test point.test.mjs other.test.mjs', npmScript: true,
    testNames: ['discount point', 'independent check'] }
  const wrappedTap = (rows: string) => `> project@1.0.0 test\n> ${multi.entry}\n\nTAP version 13\n${rows}\n1..2\n${summary('#', 2)}`
  const twoCases = wrappedTap('ok 1 - discount point\nok 2 - independent check')
  assert.equal(nodePointExecuted(twoCases, multi), true)
  assert.equal(settledNodePointReport(twoCases)?.length, 2)
  for (const rows of [
    'ok 1 - point.test.mjs\nok 2 - other.test.mjs',
    'ok 1 - discount point\nok 2 - other.test.mjs',
    'ok 1 - discount point\nok 2 - independent check # SKIP',
    'ok 1 - discount point\nok 2 - discount point',
  ]) assert.equal(nodePointExecuted(wrappedTap(rows), multi), false)
  const green = { command: 'npm test', exit_code: 0, summary: 'pass', target: POINT_TARGET_PREFIX + 'frozen',
    order: { sessionId: 'current', seq: 3 }, working_directory: '.', environment_policy: 'host-process' }
  const later = { command: 'npm  test', exit_code: 0, summary: 'different test passed',
    order: { sessionId: 'current', seq: 4 }, working_directory: '.', environment_policy: 'host-process' }
  assert.deepEqual(retainCurrentPointReceipts([green, later]), [later])
  assert.deepEqual(retainCurrentPointReceipts([{ ...green, target: 'node-test-point:v1:legacy' }]), [])
  assert.deepEqual(retainCurrentPointReceipts([green, { ...later, working_directory: 'other' }]),
    [green, { ...later, working_directory: 'other' }])
  const secondPoint = POINT_TARGET_PREFIX + 'a'.repeat(64)
  const multiple = { ...green, additionalPointTargets: [secondPoint, secondPoint, 'not-a-point'] }
  assert.deepEqual(retainCurrentPointReceipts([multiple]),
    [multiple, { ...multiple, target: secondPoint }])
  assert.deepEqual(retainCurrentPointReceipts([multiple, later]), [later])
})

test('negated command-success assertions do not bind', () => {
  assert.equal(extractPositiveCommandSuccessCriterion('npm test must FAIL for invalid input'), null)
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('npm test must FAIL for invalid input', 'npm test'),
    false,
  )
})

test('compound obligations do not bind on command mention alone', () => {
  assert.equal(
    criterionExplicitlyNamesTrustedCommand(
      'npm test must pass AND UI show new button',
      'npm test',
    ),
    false,
  )
})

test('backtick criteria reject extra obligations before a trailing success tail', () => {
  assert.equal(
    extractPositiveCommandSuccessCriterion('`npm test` plus UI checks must pass'),
    null,
  )
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('`npm test` plus UI checks must pass', 'npm test'),
    false,
  )
  assert.equal(
    extractPositiveCommandSuccessCriterion('`npm test` with coverage must pass'),
    null,
  )
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('`npm test` with coverage must pass', 'npm test'),
    false,
  )
})

test('canonical frozen verification preserves npm argv after run script name', () => {
  const canonical = canonicalCommandFromFrozenVerification({
    executable_id: 'npm',
    argv: ['run', 'test:unit', '--', '--filter', 'critical'],
  })
  assert.equal(canonical, 'npm run test:unit -- --filter critical')
  assert.equal(
    frozenVerificationMatchesTrustedCommand(
      { executable_id: 'npm', argv: ['run', 'test:unit', '--', '--filter', 'critical'] },
      'npm run test:unit',
    ),
    false,
  )
  assert.equal(
    frozenVerificationMatchesTrustedCommand(
      { executable_id: 'npm', argv: ['run', 'test:unit', '--', '--filter', 'critical'] },
      'npm run test:unit -- --filter critical',
    ),
    true,
  )
})

test('canonical frozen verification requires executable_id with argv (no argv-only lossy join)', () => {
  assert.equal(
    canonicalCommandFromFrozenVerification({ argv: ['node', 'verify.mjs'] }),
    null,
  )
  const canonical = canonicalCommandFromFrozenVerification({
    executable_id: 'node',
    argv: ['verify.mjs', '--mode', 'strict'],
  })
  assert.equal(canonical, 'node verify.mjs --mode strict')
  assert.equal(
    frozenVerificationMatchesTrustedCommand(
      { executable_id: 'node', argv: ['verify.mjs', '--mode', 'strict'] },
      'node verify.mjs',
    ),
    false,
  )
})

test('quoted argument whitespace is not collapsed into a false argv match', () => {
  const withDoubleSpace = 'node --test "test  files/foo.test.mjs"'
  const withSingleSpace = 'node --test "test files/foo.test.mjs"'
  assert.equal(commandsMatchForExecutableBinding(withDoubleSpace, withSingleSpace), false)
  assert.equal(
    frozenVerificationMatchesTrustedCommand(
      { executable_id: 'node', argv: ['--test', 'test  files/foo.test.mjs'] },
      withSingleSpace,
    ),
    false,
  )
  assert.equal(
    frozenVerificationMatchesTrustedCommand(
      { executable_id: 'node', argv: ['--test', 'test  files/foo.test.mjs'] },
      withDoubleSpace,
    ),
    true,
  )
})

test('coverage argv weakening does not bind to trusted npm test', () => {
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('npm test -- --coverage passes', 'npm test'),
    false,
  )
  assert.equal(commandsMatchForExecutableBinding('npm test -- --coverage', 'npm test'), false)
})

test('script-prefix alias does not bind to npm test', () => {
  assert.equal(commandsMatchForExecutableBinding('npm run test', 'npm test'), false)
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('npm run test must pass', 'npm test'),
    false,
  )
})

test('substring command mention without positive-success grammar does not bind', () => {
  assert.equal(extractPositiveCommandSuccessCriterion('parser tests must pass'), null)
  assert.equal(
    criterionExplicitlyNamesTrustedCommand('fix the parser and run tests', 'npm test'),
    false,
  )
})

test('vague acceptance prose does not bind to a discovered project test command', () => {
  const meaning = inferTaskAcceptance([
    'Fix the parser.',
    'Requirements:',
    '- The project test suite passes.',
  ].join('\n'))
  assert.equal(meaning.unresolved, false)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['npm test'],
    defaultWorkingDirectory: '.',
  })
  assert.ok(bound.criteria[0]!.verification.verifier_id.startsWith('meaning:'))
})

test('a criterion binds only to its own explicit exact verifier designation', () => {
  const command = 'node --test test/parser.test.mjs'
  const linkedCriterion = `Fix parser.js so parseSum(2, 3) returns 5; verified by: \`${command}\` must pass.`
  const meaning = inferTaskAcceptanceV3(`Requirements:\n- ${linkedCriterion}`)
  assert.equal(meaning.unresolved, false)
  assert.equal(meaning.sources[0]?.status, 'explicit')
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: [command],
    defaultWorkingDirectory: '.',
  })
  assert.deepEqual(bound.criteria[0]?.verification.argv, ['--test', 'test/parser.test.mjs'])
  assert.equal(bound.criteria[0]?.verification.verifier_id, 'verifier:node')
  assert.equal(bound.provenance.some(item => item.ref.startsWith('babel:criterion-verifier-link:v1:')), true)
})

test('an assertion-specific frozen verifier target is emitted only when its existing assertion matches', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-assertion-witness-target-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/count.test.mjs' } }))
  writeFileSync(join(root, 'src/count.js'), 'export const parseCount = value => value\n')
  const testPath = join(root, 'test/count.test.mjs')
  const writeTest = (expected: string) => writeFileSync(testPath, [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "import { parseCount } from '../src/count.js'",
    `const value = 3; test('parses the count', () => assert.equal(parseCount(value), ${expected}))`,
    '',
  ].join('\n'))
  const task = [
    'Requirements:',
    '- parseCount(value) returns 3; verified by: `npm test` must pass.',
  ].join('\n')
  const bind = () => bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptanceV4(task),
    trustedVerifierCommands: ['npm test'],
    projectRoot: root,
    defaultWorkingDirectory: '.',
  }).criteria[0]!

  writeTest('3')
  const matched = bind()
  assert.equal(matched.verification.verifier_id, 'verifier:npm')
  assert.match(matched.verification.target ?? '', new RegExp(`^${ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX}[0-9a-f]{64}$`))

  writeTest('BLUE')
  const unrelated = bind()
  assert.equal(unrelated.verification.verifier_id, 'verifier:npm',
    'the explicit command link may remain frozen for execution reporting')
  assert.equal(unrelated.verification.target, undefined)
})

test('a verifier named in a separate requirement cannot bind the behavioral goal', () => {
  const task = [
    'Fix parser.js so parseSum(2, 3) returns 5.',
    'Requirements:',
    '- `npm test` must pass.',
  ].join('\n')
  const bound = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: '/tmp/project', projectTestCommands: ['npm test'],
  }).taskContract
  const goal = bound.acceptance.find(item => item.description === 'Fix parser.js so parseSum(2, 3) returns 5.')
  const genericTest = bound.acceptance.find(item => item.description === '`npm test` must pass.')
  assert.ok(goal)
  assert.ok(genericTest)
  assert.ok(goal!.verification.verifier_id.startsWith('meaning:'), 'unrelated test remains unable to prove the goal')
  assert.deepEqual(genericTest!.verification.argv, ['test'])
})

test('a frozen single-case verifier cannot cover a broader arithmetic goal', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-arithmetic-criterion-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test math.test.mjs' } }))
  writeFileSync(join(root, 'math.js'), 'export const add = (a, b) => 5\n')
  writeFileSync(join(root, 'math.test.mjs'), [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import { add } from "./math.js"',
    'test("one case", () => assert.equal(add(2, 3), 5))',
  ].join('\n'))
  for (const [goal, verifier] of [
    ['Fix math.js so add(2, 3) returns 5.', /^verifier:npm$/],
    ['Fix math.js so add returns the correct sum for any two integers, for example add(2, 3) returns 5.', /^meaning:/],
    ['Fix math.js so addition works for all signed integers, e.g. add(2, 3) returns 5.', /^meaning:/],
    ['Fix math.js so add returns the sum of its two operands for all integer inputs, e.g. add(2, 3) returns 5.', /^meaning:/],
    ['Fix math.js so add always returns the sum of its two inputs, e.g. add(2, 3) returns 5.', /^meaning:/],
    ['Fix math.js so add always returns the sum of its two inputs. As a quick check, add(2, 3) returns 5.', /^meaning:/],
  ] as const) {
    const { taskContract } = resolveLiveSessionAuthority({
      mode: 'chat', task: `${goal}\nRequirements: npm test must pass`, projectRoot: root,
      projectTestCommands: ['npm test'], verifierRequirements: ['npm test'],
    })
    const [behavior, testCommand] = taskContract.acceptance
    assert.equal(behavior?.description, goal)
    assert.match(behavior!.verification.verifier_id, verifier)
    assert.equal(testCommand?.verification.verifier_id, 'verifier:npm')
  }
})

test('v4 binds equivalent labeled verifier links without rewriting their source text', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-labeled-criterion-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test exporter.test.mjs' } }))
  writeFileSync(join(root, 'exporter.mjs'), 'export const exportRows = rows => [...rows]\n')
  writeFileSync(join(root, 'exporter.test.mjs'), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { exportRows } from "./exporter.mjs";',
    'test("exports every record", () => assert.deepEqual(exportRows([1, 2]), [1, 2]));',
  ].join('\n') + '\n')
  const behavior = 'Fix the export to include every record'
  for (const prefix of ['Goal: ', '**Goal:** ', 'Objective: ', '']) {
    const criterion = `${prefix}${behavior}; verified by: \`npm test\` must pass.`
    const task = `Goal: ${behavior}.\r\nRequirements:\r\n- ${criterion}`
    const contract = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract
    assert.deepEqual(contract.acceptance_criteria, [`${behavior}.`, criterion])
    assert.deepEqual(contract.acceptance.map(item => item.verification.verifier_id), ['verifier:npm', 'verifier:npm'])
    assert.ok(contract.acceptance.every(item => item.verification.argv?.join(' ') === 'test'))
  }
})

test('v4 binds every equivalent explicit verifier link and retains both source spans', () => {
  const behavior = 'Fix the export to include every record'
  const link = `${behavior}; verified by: npm test must pass.`
  const bullets = [`- Goal: ${link}`, `- Objective: ${link}`]
  const task = [`Goal: ${behavior}.`, 'Requirements:', ...bullets].join('\r\n')
  const meaning = inferTaskAcceptanceV4(task)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning, trustedVerifierCommands: ['npm test'],
  })
  assert.deepEqual(bound.criteria.slice(1).map(item => `- ${item.description}`), bullets)
  assert.deepEqual(bound.sources.slice(1).map(source => task.slice(source.start, source.end)), bullets)
  assert.deepEqual(bound.criteria.map(item => item.verification.argv), [['test'], ['test'], ['test']])
})

test('labeled verifier comparisons are v4-only and keep distinct literals unbound', () => {
  const behavior = "Fix parser.js so echo('A  B') returns 'A  B'"
  const task = (linked: string) =>
    `${behavior}.\nRequirements:\n- Goal: ${linked}; verified by: \`npm test\` must pass.`
  const bound = (meaning: ReturnType<typeof inferTaskAcceptance>) => bindExecutableVerifiersToTaskAcceptance({
    meaning, trustedVerifierCommands: ['npm test'],
  }).criteria
  assert.match(bound(inferTaskAcceptanceV3(task(behavior)))[0]!.verification.verifier_id, /^meaning:/)
  assert.equal(bound(inferTaskAcceptanceV4(task(behavior)))[0]!.verification.verifier_id, 'verifier:npm')
  for (const variant of [behavior.replaceAll('A  B', 'A B'), behavior.replaceAll('A  B', 'a  b')]) {
    const [goal, link] = bound(inferTaskAcceptanceV4(task(variant)))
    assert.match(goal!.verification.verifier_id, /^meaning:/)
    assert.equal(link!.verification.verifier_id, 'verifier:npm')
  }
})

test('verifier binding preserves exact whitespace inside string literals', () => {
  const task = [
    "Fix parser.js so echo('A  B') returns 'A  B'.",
    'Requirements:',
    "- Fix parser.js so echo('A B') returns 'A B'; verified by: `node --test test/parser.test.mjs` must pass.",
  ].join('\n')
  const meaning = inferTaskAcceptanceV3(task)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['node --test test/parser.test.mjs'],
    defaultWorkingDirectory: '.',
  })
  const exactLiteralGoal = bound.criteria.find(item => item.description.includes("echo('A  B')"))
  const singleSpaceRequirement = bound.criteria.find(item => item.description.includes("echo('A B')"))
  assert.ok(exactLiteralGoal && singleSpaceRequirement)
  assert.ok(exactLiteralGoal.verification.verifier_id.startsWith('meaning:'), 'single-space verifier cannot certify a two-space literal')
  assert.equal(singleSpaceRequirement.verification.verifier_id, 'verifier:node')
})

test('verifier binding preserves exact whitespace inside regex literals', () => {
  const task = [
    'Fix parser.js so accepts(/A  B/) returns true.',
    'Requirements:',
    '- Fix parser.js so accepts(/A B/) returns true; verified by: `node --test test/parser.test.mjs` must pass.',
  ].join('\n')
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptanceV3(task),
    trustedVerifierCommands: ['node --test test/parser.test.mjs'],
    defaultWorkingDirectory: '.',
  })
  const exactLiteralGoal = bound.criteria.find(item => item.description.includes('accepts(/A  B/)'))
  const singleSpaceRequirement = bound.criteria.find(item => item.description.includes('accepts(/A B/)'))
  assert.ok(exactLiteralGoal && singleSpaceRequirement)
  assert.ok(exactLiteralGoal.verification.verifier_id.startsWith('meaning:'), 'single-space regex verifier cannot certify a two-space regex goal')
  assert.equal(singleSpaceRequirement.verification.verifier_id, 'verifier:node')
})

test('criterion verifier-link syntax does not change archived v2 meaning', () => {
  const task = [
    'Requirements:',
    '- parseSum(2, 3) returns 5; verified by: `node --test test/parser.test.mjs` must pass.',
  ].join('\n')
  const meaning = inferTaskAcceptanceV2(task)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['node --test test/parser.test.mjs'],
  })
  assert.ok(bound.criteria[0]!.verification.verifier_id.startsWith('meaning:'))
})

test('a verifier designation outside the trusted command set stays unbound', () => {
  const meaning = inferTaskAcceptance([
    'Requirements:',
    '- parseSum(2, 3) returns 5; verified by: `node --test test/parser.test.mjs` must pass.',
  ].join('\n'))
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['npm test'],
  })
  assert.ok(bound.criteria[0]!.verification.verifier_id.startsWith('meaning:'))
})

test('conflicting verifier links for the same behavior do not bind the goal', () => {
  const behavior = 'Fix parser.js so parseSum(2, 3) returns 5'
  const task = [
    `${behavior}.`,
    'Requirements:',
    `- ${behavior}; verified by: \`npm test\` must pass.`,
    `- ${behavior}; verified by: \`node --test test/parser.test.mjs\` must pass.`,
  ].join('\n')
  const commands = ['npm test', 'node --test test/parser.test.mjs']
  const bound = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: '/tmp/project', projectTestCommands: commands,
  }).taskContract
  const behaviorCriteria = bound.acceptance.filter(item => item.description.startsWith(behavior))
  assert.ok(behaviorCriteria.length >= 2)
  assert.ok(behaviorCriteria.every(item => item.verification.verifier_id.startsWith('meaning:')))
})

test('v4 keeps equivalent labels with conflicting verifier commands unbound', () => {
  const behavior = 'Fix the export to include every record'
  const task = [
    `Goal: ${behavior}.`,
    'Requirements:',
    `- Goal: ${behavior}; verified by: npm test must pass.`,
    `- Objective: ${behavior}; verified by: npm run test:export must pass.`,
  ].join('\n')
  const { criteria } = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptanceV4(task),
    trustedVerifierCommands: ['npm test', 'npm run test:export'],
  })
  assert.equal(criteria.length, 3)
  assert.ok(criteria.every(item => item.verification.verifier_id.startsWith('meaning:')))
})

test('an untrusted conflicting verifier declaration also keeps the behavior unbound', () => {
  const behavior = 'Fix parser.js so parseSum(2, 3) returns 5'
  const task = [
    `${behavior}.`,
    'Requirements:',
    `- ${behavior}; verified by: \`npm test\` must pass.`,
    `- ${behavior}; verified by: \`node --test test/parser.test.mjs\` must pass.`,
  ].join('\n')
  const bound = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: '/tmp/project', projectTestCommands: ['npm test'],
  }).taskContract
  const behaviorCriteria = bound.acceptance.filter(item => item.description.startsWith(behavior))
  assert.ok(behaviorCriteria.length >= 2)
  assert.ok(behaviorCriteria.every(item => item.verification.verifier_id.startsWith('meaning:')))
})

test('ambiguous, negated, or trailing verifier clauses stay unbound', () => {
  const cases = [
    'parseSum(2, 3) returns 5; verified by: `npm test` must pass or `node --test test/parser.test.mjs` must pass.',
    'parseSum(2, 3) returns 5; verified by: `npm test` must fail.',
    'parseSum(2, 3) returns 5; verified by: `npm test` must pass and the UI must change.',
  ]
  for (const statement of cases) {
    const meaning = inferTaskAcceptance(`Requirements:\n- ${statement}`)
    const bound = bindExecutableVerifiersToTaskAcceptance({
      meaning,
      trustedVerifierCommands: ['npm test', 'node --test test/parser.test.mjs'],
    })
    assert.ok(bound.criteria[0]!.verification.verifier_id.startsWith('meaning:'), statement)
  }
})

test('inferred-only acceptance stays meaning-bound without trusted executable commands', () => {
  const meaning = inferTaskAcceptance('The startup must succeed without Docker.')
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: mergeTrustedVerifierCommands({ projectTestCommands: ['npm test'] }),
    defaultWorkingDirectory: '.',
  })
  assert.ok(bound.criteria[0]!.verification.verifier_id.startsWith('meaning:'))
})

test('unresolved acceptance is not upgraded by trusted verifiers alone', () => {
  const meaning = inferTaskAcceptance('Investigate why parser_test fails and fix it.')
  assert.equal(meaning.unresolved, true)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['npm test'],
    defaultWorkingDirectory: '.',
  })
  assert.equal(bound.criteria[0]!.verification.verifier_id.startsWith('meaning:'), true)
})

test('green verifier guidance distinguishes explicit executable checks from inferred semantic meaning', t => {
  const verifierResult = applyWorkingStateEvent(createWorkingState('Normalize decimal separators.'), {
    type: 'verifier', identity: 'npm test', exitCode: 0, summary: '2/2 tests passed',
    testCounts: { tests_total: 2, tests_passed: 2, tests_failed: 0, tests_skipped: 0 },
  })
  const explicit = resolveLiveSessionAuthority({
    mode: 'chat', task: 'Requirements:\n- `npm test` passes.', projectRoot: null, executionScope: { kind: 'conversation' },
    projectTestCommands: ['npm test'],
  }).taskContract
  const explicitReview = formatWorkingStateBlock(verifierResult, explicit)
  assert.match(explicitReview, /source: explicit/)
  assert.match(explicitReview, /verifier_binding: exact_executable/)
  assert.match(explicitReview, /executable_id: "npm"/)
  assert.match(explicitReview, /argv: \["test"\]/)
  assert.match(explicitReview, /environment_policy: "host-process"/)
  assert.match(explicitReview, /criterion_evidence_status: awaiting_host_evaluation/)
  assert.match(explicitReview, /proof_plan: run_or_review_the_exact_frozen_verifier/)
  assert.match(explicitReview, /proof_plan_authority: advisory_only/)
  assert.doesNotMatch(explicitReview, /working_directory:/,
    'an absent frozen cwd stays absent in the advisory contract projection')

  const spacedCommand = 'node --test "test files/foo.test.mjs"'
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-explicit-node-check-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  mkdirSync(join(projectRoot, 'test files'), { recursive: true })
  writeFileSync(join(projectRoot, 'test files', 'foo.test.mjs'), 'assert.ok(true)\n')
  const spaced = resolveLiveSessionAuthority({
    mode: 'chat', task: `Requirements:\n- \`${spacedCommand}\` passes.`, projectRoot,
    projectTestCommands: [spacedCommand],
  }).taskContract
  const spacedReview = formatWorkingStateBlock(verifierResult, spaced)
  assert.match(spacedReview, /argv: \["--test","test files\/foo\.test\.mjs"\]/,
    'argument boundaries and paths containing spaces are preserved')
  assert.match(spacedReview, /command_hash: "[0-9a-f]{64}"/)
  assert.match(spacedReview, /working_directory: "\."/)

  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ scripts: { test: 'node --test fixture.test.mjs' } }))
  writeFileSync(join(projectRoot, 'math.js'), "export function add() { return 'OLD' }\n")
  writeFileSync(join(projectRoot, 'fixture.test.mjs'), [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "import { add } from './math.js'",
    "test('red result', () => assert.equal(add(), 'RED'))",
    '',
  ].join('\n'))
  const mixed = resolveLiveSessionAuthority({
    mode: 'chat', task: "Fix math.js so add() returns 'RED'.\nRequirements:\n- npm test must pass",
    projectRoot, projectTestCommands: ['npm test'],
  }).taskContract
  const mixedReview = formatWorkingStateBlock(verifierResult, mixed)
  const behavior = mixedReview.split('    - criterion_id:').find(block => block.includes("add() returns 'RED'"))!
  assert.match(behavior, /verifier_binding: exact_executable/)
  assert.match(behavior, /proof_plan: run_or_review_the_exact_frozen_verifier/)
  assert.doesNotMatch(behavior, /unsupported_witness|frozen_command_cannot_produce_this_assertion_witness/)
  assert.match(mixedReview, /run_or_review_the_exact_frozen_verifier/, 'the command-only criterion is still runnable')

  const semanticTask = 'Normalize decimal separators and preserve the original scale.'
  const semantic = resolveLiveSessionAuthority({
    mode: 'chat', task: semanticTask, projectRoot: null, executionScope: { kind: 'conversation' },
    projectTestCommands: ['npm test'],
  }).taskContract
  const semanticReview = formatWorkingStateBlock(verifierResult, semantic)
  assert.match(semanticReview, /source: inferred/)
  assert.match(semanticReview, /verifier_binding: none/)
  assert.match(semanticReview, /Review the cases it reported before adding another check/)
  assert.match(semanticReview, /An unchanged rerun leaves the acceptance binding missing/)
  assert.match(semanticReview, /Do not mark the requirement satisfied/)
  assert.match(semanticReview, /proof_plan: propose_a_focused_check_for_this_requirement/)
  assert.match(semanticReview, /proof_plan_next: review_current_check_cases_before_adding_a_check/)
  assert.match(semanticReview, /proof_plan_basis: \{"requirement":"Normalize decimal separators and preserve the original scale\.","strategy":.*"verifier_id":"meaning:/)
  assert.match(semanticReview, /proof_plan_authority: advisory_only/)
  assert.match(semanticReview, /2\/2 tests passed/)
  assert.match(semanticReview, /The receipt records 2 passed, 0 failed, 0 skipped/)
  assert.doesNotMatch(explicitReview, /proof_plan_next: review_current_check_cases_before_adding_a_check/)

  const staleReview = formatWorkingStateBlock({
    ...verifierResult, lastVerifier: { ...verifierResult.lastVerifier!, fresh: false },
  }, semantic)
  assert.match(staleReview, /The previous verifier result is stale/)
  assert.doesNotMatch(staleReview, /proof_plan_next: review_current_check_cases_before_adding_a_check/)
})

test('model-facing acceptance advice distinguishes zero passes from an unknown pass count', () => {
  const task = 'Normalize decimal separators and preserve the original scale.'
  const contract = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: null, executionScope: { kind: 'conversation' },
  }).taskContract
  const cases = [
    { label: 'all skipped', counts: { tests_total: 1, tests_passed: 0, tests_skipped: 1, tests_failed: 0 }, zero: true },
    { label: 'all TODO', counts: { tests_total: 1, tests_passed: 0, tests_skipped: 0, tests_failed: 0 }, zero: true },
    { label: 'zero tests', counts: { tests_total: 0 }, zero: true },
    { label: 'count-free exit 0', zero: false },
    { label: 'totals without a pass count', counts: { tests_total: 4, tests_skipped: 1 }, zero: false },
    { label: 'inconsistent totals', counts: { tests_total: 1, tests_passed: 1, tests_skipped: 1 }, zero: false },
  ]
  for (const { label, counts, zero } of cases) {
    const state = applyWorkingStateEvent(createWorkingState(task), {
      type: 'verifier', identity: 'npm test', exitCode: 0, summary: 'External output claims success',
      ...(counts ? { testCounts: counts } : {}),
    })
    for (const review of [formatWorkingStateBlock(state, contract), formatWorkingStateBlock(state)]) {
      assert.match(review, zero ? /reported zero passing tests/ : /did not establish a passing test count/, label)
      assert.doesNotMatch(review, /review_current_check_cases_before_adding_a_check|which reported passing cases/, label)
    }
  }
})

test('each preservation criterion binds only its own designated command', () => {
  const task = [
    'Preserve alpha. Tests are already present. Run both tests using: npm run test:alpha.',
    'Preserve beta. Tests are already present. Run both tests using: npm run test:beta.',
    'Acceptance criteria:',
    '- `npm run test:alpha` must pass.',
  ].join('\n')
  const meaning = inferTaskAcceptance(task)
  assert.equal(meaning.unresolved, false)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['npm run test:alpha', 'npm run test:beta'],
    defaultWorkingDirectory: '.',
  })
  const alpha = bound.criteria.find(item => item.description.includes('alpha'))!
  const beta = bound.criteria.find(item => item.description.includes('beta'))!
  assert.ok(alpha && beta)
  // Alpha's own designation was explicitly frozen, so it re-freezes that exact argv.
  assert.deepEqual(alpha.verification.argv, ['run', 'test:alpha'])
  // Beta's designated command was never explicitly frozen: fail-closed, and
  // alpha's receipt must never satisfy it.
  assert.ok(beta.verification.verifier_id.startsWith('meaning:'))
})

test('per-criterion binding is order-invariant when both designations are frozen', () => {
  for (const criteriaOrder of [
    ['- `npm run test:alpha` must pass.', '- `npm run test:beta` must pass.'],
    ['- `npm run test:beta` must pass.', '- `npm run test:alpha` must pass.'],
  ]) {
    const task = [
      'Preserve alpha. Tests are already present. Run both tests using: npm run test:alpha.',
      'Preserve beta. Tests are already present. Run both tests using: npm run test:beta.',
      'Acceptance criteria:',
      ...criteriaOrder,
    ].join('\n')
    const bound = bindExecutableVerifiersToTaskAcceptance({
      meaning: inferTaskAcceptance(task),
      trustedVerifierCommands: ['npm run test:alpha', 'npm run test:beta'],
      defaultWorkingDirectory: '.',
    })
    const alpha = bound.criteria.find(item => item.description.includes('alpha'))!
    const beta = bound.criteria.find(item => item.description.includes('beta'))!
    assert.deepEqual(alpha.verification.argv, ['run', 'test:alpha'], criteriaOrder.join(';'))
    assert.deepEqual(beta.verification.argv, ['run', 'test:beta'], criteriaOrder.join(';'))
  }
})

test('criterion link matching preserves behavior-literal case', () => {
  const command = 'node --test parser.test.mjs'
  const task = [
    "Fix parser.js so echo('ABC') returns 'ABC'.",
    'Requirements:',
    `- Fix parser.js so echo('abc') returns 'abc'; verified by: \`${command}\` must pass.`,
  ].join('\n')
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptanceV3(task),
    trustedVerifierCommands: [command],
    defaultWorkingDirectory: '.',
  })
  const uppercaseGoal = bound.criteria.find(item => item.description === "Fix parser.js so echo('ABC') returns 'ABC'.")!
  const lowercaseRequirement = bound.criteria.find(item => item.description.includes("echo('abc')"))!
  assert.ok(uppercaseGoal.verification.verifier_id.startsWith('meaning:'))
  assert.ok(lowercaseRequirement.verification.verifier_id.startsWith('verifier:'))
})

test('bare node --test cannot bind an acceptance criterion without a frozen input set', () => {
  const task = [
    'Fix parser.js so parseSum(2, 3) returns 5.',
    'Requirements:',
    '- parseSum(2, 3) returns 5; verified by: `node --test` must pass.',
  ].join('\n')
  const meaning = inferTaskAcceptanceV3(task)
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning,
    trustedVerifierCommands: ['node --test'],
    defaultWorkingDirectory: '.',
  })
  assert.equal(bound.criteria.some(item => !item.verification.verifier_id.startsWith('meaning:')), false)
  assert.deepEqual(explicitCriterionVerifierCommands(meaning), [])
})

test('multiple designated commands inside one criterion stay fail-closed', () => {
  const task = [
    'Preserve alpha. Tests are already present. Run both tests using: npm run test:alpha. Then run both tests using: npm run test:beta.',
    'Acceptance criteria:',
    '- `npm run test:alpha` must pass.',
    '- `npm run test:beta` must pass.',
  ].join('\n')
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptance(task),
    trustedVerifierCommands: ['npm run test:alpha', 'npm run test:beta'],
    defaultWorkingDirectory: '.',
  })
  const preserved = bound.criteria.find(item => item.description.includes('Preserve alpha'))!
  assert.ok(preserved.verification.verifier_id.startsWith('meaning:'))
})

test('quoted designation text never binds a witness command', () => {
  const task = [
    "Preserve alpha. Tests are already present. Run both tests using: 'npm run test:alpha'.",
    'Acceptance criteria:',
    '- `npm run test:alpha` must pass.',
  ].join('\n')
  const bound = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptance(task),
    trustedVerifierCommands: ['npm run test:alpha'],
    defaultWorkingDirectory: '.',
  })
  const preserved = bound.criteria.find(item => item.description.includes('Preserve alpha'))!
  assert.ok(preserved.verification.verifier_id.startsWith('meaning:'))
})

test('task-designated regression witness binds a preservation criterion to the frozen command', () => {
  const task = [
    'Fix the parser regression in src/parser.ts: the request drops the governed header. Preserve Accept and the existing safe transport, diagnostics and authorization behavior. The default-transport regression tests are already present. Make the smallest production fix and run both tests using: npm run test:parser. Do not modify regression tests or unrelated code.',
    'Acceptance criteria:',
    '- `npm run test:parser` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm run test:parser'],
  }).taskContract
  const explicit = contract.acceptance.find(item => item.description.includes('must pass'))
  const preserved = contract.acceptance.find(item => item.description.startsWith('Fix the parser'))
  assert.ok(explicit && preserved)
  assert.equal(explicit.verification.verifier_id, 'verifier:npm')
  assert.ok(!preserved.verification.verifier_id.startsWith('meaning:'))
  assert.deepEqual(preserved.verification.argv, explicit.verification.argv)
  assert.equal(preserved.verification.executable_id, explicit.verification.executable_id)
  assert.equal(preserved.verification.command_hash, explicit.verification.command_hash)
})

test('a designated preservation witness receives assertion evidence only from its matching existing test', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-preservation-assertion-witness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/name.test.mjs' } }))
  writeFileSync(join(root, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")
  writeFileSync(join(root, 'test/name.test.mjs'), [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "import { formatName } from '../src/name.js'",
    "const input = 'maya'",
    "test('formats the preserved display name', () => assert.equal(formatName(input), 'Maya'))",
    '',
  ].join('\n'))
  const task = [
    'Fix src/name.js.',
    "Preserve formatName(input) so it returns 'Maya'. The default regression tests are already present; run both tests using: npm test.",
    'Acceptance criteria:',
    '- `npm test` must pass.',
  ].join('\n')
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  })
  const preserved = taskContract.acceptance.find(item => item.description.includes('Preserve formatName'))
  assert.ok(preserved)
  assert.equal(preserved.verification.verifier_id, 'verifier:npm')
  assert.match(preserved.verification.target ?? '', /^babel:assertion-witness:v1:[0-9a-f]{64}$/)

  const compoundTask = [
    'Fix src/name.js.',
    "Preserve formatName(input) so it returns 'Maya'. Also preserve parseLegacyName(input) so it returns 'LEGACY'. The default regression tests are already present; run both tests using: npm test.",
    'Acceptance criteria:',
    '- `npm test` must pass.',
  ].join('\n')
  const compoundPreservation = resolveLiveSessionAuthority({
    mode: 'chat', task: compoundTask, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description.includes('Preserve formatName'))
  assert.ok(compoundPreservation)
  assert.equal(compoundPreservation.verification.target, undefined,
    'a second independent behavior in the same sentence cannot be covered by one assertion witness')

  writeFileSync(join(root, 'test/name.test.mjs'), [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('unrelated green assertion', () => assert.equal(2 + 2, 4))",
    '',
  ].join('\n'))
  const withoutWitness = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description.includes('Preserve formatName'))
  assert.ok(withoutWitness)
  assert.equal(withoutWitness.verification.target, undefined)
})

test('designation without a preservation claim stays fail-closed', () => {
  const task = [
    'Fix the parser regression in src/parser.ts. The response must include the governed header. The default-transport regression tests are already present. Make the smallest production fix and run both tests using: npm run test:parser. Do not modify regression tests or unrelated code.',
    'Acceptance criteria:',
    '- `npm run test:parser` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm run test:parser'],
  }).taskContract
  const inferred = contract.acceptance.find(item => item.description.startsWith('Fix the parser'))
  assert.ok(inferred)
  assert.ok(inferred.verification.verifier_id.startsWith('meaning:'))
})

test('witness naming a command other than the frozen explicit check does not bind', () => {
  const task = [
    'Fix the parser regression in src/parser.ts. Preserve Accept and the existing safe transport behavior. The default-transport regression tests are already present. Make the smallest production fix and run both tests using: npm run test:other. Do not modify regression tests or unrelated code.',
    'Acceptance criteria:',
    '- `npm run test:parser` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm run test:parser', 'npm run test:other'],
  }).taskContract
  const preserved = contract.acceptance.find(item => item.description.startsWith('Fix the parser'))
  assert.ok(preserved)
  assert.ok(preserved.verification.verifier_id.startsWith('meaning:'))
})

test('witness with a weakened or untrusted command does not bind', () => {
  const task = [
    'Fix the parser regression in src/parser.ts. Preserve Accept and the existing safe transport behavior. The default-transport regression tests are already present. Make the smallest production fix and run both tests using: node -e "process.exit(0)". Do not modify regression tests or unrelated code.',
    'Acceptance criteria:',
    '- `npm run test:parser` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm run test:parser'],
  }).taskContract
  const preserved = contract.acceptance.find(item => item.description.startsWith('Fix the parser'))
  assert.ok(preserved)
  assert.ok(preserved.verification.verifier_id.startsWith('meaning:'))
})

test('witness designation inside a fenced example stays fail-closed', () => {
  const task = [
    'Fix the parser regression in src/parser.ts. Preserve Accept and the existing safe transport behavior.',
    'Example request text:',
    '```',
    'The default-transport regression tests are already present. Make the smallest production fix and run both tests using: npm run test:parser.',
    '```',
    'Acceptance criteria:',
    '- `npm run test:parser` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm run test:parser'],
  }).taskContract
  const preserved = contract.acceptance.find(item => item.description.startsWith('Fix the parser'))
  assert.ok(preserved)
  assert.ok(preserved.verification.verifier_id.startsWith('meaning:'))
})

test('preservation claim without the tests-already-present designation does not bind', () => {
  const task = [
    'Fix the parser regression in src/parser.ts. Preserve Accept and the existing safe transport behavior, and run both tests using: npm run test:parser. Do not modify regression tests or unrelated code.',
    'Acceptance criteria:',
    '- `npm run test:parser` must pass.',
  ].join('\n')
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: '/tmp/project',
    projectTestCommands: ['npm run test:parser'],
  }).taskContract
  const preserved = contract.acceptance.find(item => item.description.startsWith('Fix the parser'))
  assert.ok(preserved)
  assert.ok(preserved.verification.verifier_id.startsWith('meaning:'))
})

test('single-file Node and npm run test freeze the requested argv without a second project runner', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-runner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const direct = 'node --test math.test.mjs'
  const alias = 'npm run test'
  const goal = 'Fix math.mjs so increment(5) returns 6.'
  const manifest = (scripts: Record<string, string>) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts }))
  manifest({ test: direct })
  writeFileSync(join(root, 'math.mjs'), 'export const increment = n => n + 1\n')
  writeFileSync(join(root, 'math.test.mjs'), [
    'import test from "node:test"', 'import assert from "node:assert/strict"',
    'import { increment } from "./math.mjs"', 'test("increment", () => assert.equal(increment(5), 6))',
  ].join('\n'))
  const admit = (command: string, required: string[] = [], extra = '', defaults = ['npm test']) =>
    resolveLiveSessionAuthority({
      mode: 'chat', projectRoot: root, verifierRequirements: required, projectTestCommands: defaults,
      task: goal + '\nRequirements:\n- `' + command + '` must pass.' + extra,
    }).taskContract
  for (const command of [direct, alias]) {
    for (const required of [[], [command]]) {
      const contract = admit(command, required)
      assert.deepEqual(contract.verifier_requirements, [command])
      assert.deepEqual(contract.acceptance.map(item => canonicalCommandFromFrozenVerification(item.verification)), [command, command])
      assert.ok(contract.acceptance[0]?.verification.target?.startsWith(POINT_TARGET_PREFIX))
      assert.equal(contract.acceptance[1]?.verification.target, undefined)
      assert.ok(contract.protected_paths.includes('math.test.mjs'))
      assert.equal(contract.protected_paths.includes('package.json'), command === alias)
    }
    for (const blocked of [
      admit(command, ['npm test']),
      admit(command, [], '\n- `npm test` must pass.'),
      admit(command, [], '\n- Do not run `' + command + '`.'),
    ]) assert.equal(blocked.acceptance[0]?.verification.target, undefined)
  }
  for (const command of [direct, alias, 'npm test']) {
    const task = goal + ' Run `' + command + '` and make sure it passes.'
    const contract = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task, projectTestCommands: ['npm test'] }), [command])
    assert.deepEqual(contract.verifier_requirements, [command])
    assert.deepEqual(contract.acceptance.map(row => canonicalCommandFromFrozenVerification(row.verification)), [command, command])
    assert.ok(contract.acceptance[0]?.verification.target?.startsWith(POINT_TARGET_PREFIX))
  }
  for (const tail of [
    'Do not run `node --test math.test.mjs` and make sure it passes.',
    'Run `node --test math.test.mjs` and make sure it passes if possible.',
    'Run `node --test math.test.mjs && npm test` and make sure it passes.',
    'Run `node --test ../math.test.mjs` and make sure it passes.',
  ]) {
    const task = goal + ' ' + tail
    const contract = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'] }).taskContract
    assert.ok(contract.acceptance.some(row => row.required && row.verification.verifier_id.startsWith('meaning:')))
    assert.ok(!resolveHonestyRequiredVerifiers({ task }).some(item => item.startsWith('node --test')))
  }
  assert.deepEqual(admit(direct, [], '', []).verifier_requirements, [direct])
  for (const command of ['node --test missing.mjs', 'node --test --test-only math.test.mjs']) {
    assert.equal(admit(command).acceptance[0]?.verification.target, undefined)
  }
  for (const hook of ['pretest', 'posttest']) {
    manifest({ test: direct, [hook]: 'node unrelated.mjs' })
    assert.equal(admit(alias).acceptance[0]?.verification.target, undefined)
    assert.deepEqual(admit(direct).verifier_requirements, [direct])
  }
})

test('complete finite conjunctions require an exact test case for every point', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-list-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const command = 'node --test math.test.mjs'
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: command } }))
  writeFileSync(join(root, 'math.mjs'), 'export const increment = n => n + 1\n')
  const cases = [
    'import test from "node:test"', 'import assert from "node:assert/strict"',
    'import { increment } from "./math.mjs"',
    'test("positive", () => assert.equal(increment(5), 6))',
    'test("negative", () => assert.equal(increment(-1), 0))',
    'test("zero", () => assert.equal(increment(0), 1))',
  ]
  const write = (rows: string[]) => writeFileSync(join(root, 'math.test.mjs'), rows.join('\n'))
  write(cases)
  const [a, b, c] = ['increment(5) returns 6', 'increment(-1) returns 0', 'increment(0) returns 1'] as const
  const prefix = 'Fix math.mjs so '
  const bullet = 'Fix math.mjs.\nRequirements:\n- '
  const admit = (request: string) => resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'],
    task: request + (request.includes('Requirements:') ? '' : '\nRequirements:') + '\n- `npm test` must pass.',
  }).taskContract
  for (const [request, count] of [
    [prefix + a + ' and ' + b + '.', 2],
    [bullet + a + ' and ' + b + '.', 2],
    [bullet + a + '.\n- ' + b + '.', 2],
    [prefix + a + ', ' + b + ' and ' + c + '.', 3],
  ] as const) {
    const contract = admit(request)
    const points = contract.acceptance.slice(0, -1)
    assert.equal(points.length, count, request)
    assert.equal(new Set(points.map(row => row.id)).size, count)
    assert.equal(new Set(points.map(row => row.verification.target)).size, count)
    assert.ok(points.every(row => row.required && row.verification.target?.startsWith(POINT_TARGET_PREFIX)))
    assert.deepEqual(contract.verifier_requirements, ['npm test'])
  }
  for (const text of [
    a + ' or ' + b, a + ' and ' + b + ' for every input', 'increment adds one for every input, e.g. ' + a + ' and ' + b,
    a + ' and ' + b + ' if enabled', a + ' and ' + b + ' without logging', a + ' and ' + b + ' and handles errors',
  ]) {
    const contract = admit(prefix + text + '.')
    assert.ok(contract.acceptance.some(row => row.required && row.verification.verifier_id.startsWith('meaning:')), text)
  }
  const link = '; verified by: `npm test` must pass.'
  const joined = admit(bullet + a + ' and ' + b + link)
  assert.equal(joined.acceptance.length, 3)
  assert.ok(joined.acceptance.slice(0, 2).every(row => row.verification.target?.startsWith(POINT_TARGET_PREFIX)))
  // A bare module directive can frame its own points only. Matching cases
  // from a different module must leave the requested file unverified.
  const wrongModule = admit('Fix other.mjs.\nRequirements:\n- ' + a + ' and ' + b + link)
  assert.equal(wrongModule.acceptance[0]?.description, 'Fix other.mjs.')
  assert.match(wrongModule.acceptance[0]!.verification.verifier_id, /^meaning:/)
  for (const unsupported of [
    a + ' and ' + b + ' for every input', a + ' without logging', a + ' and ' + b + ' if enabled',
    a + ' or ' + b, a + ' for every input', 'increment adds one to every input, e.g. ' + a + ' and ' + b,
    a + ' and increment(5) returns 7', 'increment adds one to every input',
    'increment (5) returns 6 and increment (0) returns 1', 'increment (5) returns 6 without logging',
    'increment should return 6 for an input of 5 and 1 for zero',
  ]) {
    const contract = admit(bullet + unsupported + link)
    assert.ok(contract.acceptance[0]?.required && contract.acceptance[0].verification.verifier_id.startsWith('meaning:'), unsupported)
  }
  const conflict = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test', command],
    task: bullet + a + link + '\n- ' + a + '; verified by: `' + command + '` must pass.',
  }).taskContract
  assert.ok(conflict.acceptance.every(row => row.required && row.verification.verifier_id.startsWith('meaning:')))
  const bin = join(root, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  for (const shim of ['node', 'node.cmd']) {
    writeFileSync(join(bin, shim), 'inert fixture')
    const shadowed = admit(prefix + a + '.')
    assert.ok(shadowed.acceptance.every(row => !row.verification.target?.startsWith(POINT_TARGET_PREFIX)), shim)
    rmSync(join(bin, shim))
  }
  write(cases.slice(0, -2))
  const missing = admit(prefix + a + ' and ' + b + '.')
  assert.ok(missing.acceptance[0]?.verification.target?.startsWith(POINT_TARGET_PREFIX))
  assert.ok(missing.acceptance[1]?.required && missing.acceptance[1].verification.verifier_id.startsWith('meaning:'))
})

test('a located export requirement binds only an exact named import and assertion from that module', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-export-requirement-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'export-requirement-fixture', private: true, type: 'module',
    scripts: { test: 'node --test test/api.test.mjs' },
  }))
  writeFileSync(join(root, 'src/math.mjs'), 'export function add(a, b) { return a + b }\nexport function multiply(a, b) { return a * b }\n')
  writeFileSync(join(root, 'src/index.mjs'), "export { add } from './math.mjs'\nexport { multiply } from './math.mjs'\n")
  writeFileSync(join(root, 'src/other.mjs'), "export { add } from './math.mjs'\n")
  const testSource = (importer: string, expected = '12') => [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    `import { add, multiply } from '${importer}'`,
    '',
    "test('multiply', () => { assert.equal(multiply(3, 4), " + expected + ') })',
    "test('add', () => { assert.equal(add(2, 3), 5) })",
    '',
  ].join('\n')
  const task = [
    'Fix src/math.mjs so multiply(3, 4) returns 12. Also export multiply from src/index.mjs.',
    'Requirements:',
    '- `npm test` must pass.',
  ].join('\n')
  writeFileSync(join(root, 'test/api.test.mjs'), testSource('../src/index.mjs', '12'))
  const contract = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'] }).taskContract
  const exported = contract.acceptance.find(item => item.description.startsWith('Also export multiply'))
  const goal = contract.acceptance.find(item => item.description.startsWith('Fix src/math.mjs'))
  assert.ok(exported && goal)
  assert.equal(goal.verification.verifier_id.startsWith('meaning:'), true)
  assert.equal(exported.verification.verifier_id, 'verifier:npm')
  assert.ok(exported.verification.target?.startsWith(POINT_TARGET_PREFIX))
  assert.ok(contract.protected_paths.includes('test/api.test.mjs'))

  const contractFor = (source: string, destination = 'src/index.mjs') => {
    writeFileSync(join(root, 'test/api.test.mjs'), source)
    return resolveLiveSessionAuthority({
      mode: 'chat', task: task.replace('src/index.mjs', destination), projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract
  }
  const exportOf = (next: ReturnType<typeof contractFor>) =>
    next.acceptance.find(item => item.description.startsWith('Also export multiply'))!
  const goalOf = (next: ReturnType<typeof contractFor>) =>
    next.acceptance.find(item => item.description.startsWith('Fix src/math.mjs'))!

  const mathOnly = contractFor(testSource('../src/math.mjs'))
  assert.match(exportOf(mathOnly).verification.verifier_id, /^meaning:/)
  assert.equal(goalOf(mathOnly).verification.verifier_id, 'verifier:npm')

  // The export obligation observes only that the located binding is exercised;
  // it must not absorb the separate value goal or certify a wrong result.
  const wrongValue = contractFor(testSource('../src/index.mjs', '9'))
  assert.equal(exportOf(wrongValue).verification.verifier_id, 'verifier:npm')
  assert.match(goalOf(wrongValue).verification.verifier_id, /^meaning:/)

  assert.match(exportOf(contractFor(testSource('../src/index.mjs'), 'src/other.mjs')).verification.verifier_id, /^meaning:/)
  assert.match(exportOf(contractFor(testSource('../src/index.mjs').replace('assert.equal(multiply(3, 4), 12)', 'assert.equal(12, 12)'))).verification.verifier_id, /^meaning:/)
  assert.match(exportOf(contractFor(testSource('../src/index.mjs').replace('assert.equal(multiply(3, 4), 12)', 'test.skip(\'skip\', () => assert.equal(multiply(3, 4), 12))'))).verification.verifier_id, /^meaning:/)

  const linkedTask = [
    'Fix src/math.mjs so multiply(3, 4) returns 12.',
    'Requirements:',
    '- Also export multiply from src/index.mjs; verified by: `npm test` must pass.',
    '- `npm test` must pass.',
  ].join('\n')
  const linked = (source: string) => {
    writeFileSync(join(root, 'test/api.test.mjs'), source)
    return resolveLiveSessionAuthority({ mode: 'chat', task: linkedTask, projectRoot: root, projectTestCommands: ['npm test'] })
      .taskContract
  }
  const linkedExport = linked(testSource('../src/index.mjs')).acceptance.find(item => item.description.startsWith('Also export multiply'))!
  assert.equal(linkedExport.verification.verifier_id, 'verifier:npm')
  assert.ok(linkedExport.verification.target?.startsWith(POINT_TARGET_PREFIX))
  const linkedMissing = linked(testSource('../src/math.mjs')).acceptance.find(item => item.description.startsWith('Also export multiply'))!
  assert.match(linkedMissing.verification.verifier_id, /^meaning:/)
})
