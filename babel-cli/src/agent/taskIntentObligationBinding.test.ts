/**
 * W01 (#522): an inferred behavioral goal may bind a discovered verifier only
 * when its own text, the verifier input contents, and the frozen input set
 * establish relevance; unfrozen or unrelated evidence stays fail-closed.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import {
  admissionVerifierFreezeCommands,
  contractVerifierCommands,
  seedChatVerifierDependencyHashes,
} from './verifierDependencyAdmission.js'
import { bindExecutableVerifiersToTaskAcceptance, contractMeaningVerifierCommands } from './taskAcceptanceExecutableBinding.js'
import { inferTaskAcceptanceForVersion } from './taskAcceptanceMeaning.js'
import { POINT_TARGET_PREFIX } from './pointVerifierWitness.js'
import { chatReceiptMatchesRequirement } from '../authority/criterionVerifierDispatch.js'

function parserProject(input: {
  testFile: string
  testSource: string
  extraScripts?: Record<string, string>
  secondTestFile?: string
  secondTestSource?: string
}): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-w01-relevance-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'src', 'parser.js'), 'export function parseSum(a, b) { return a - b; }\nexport function parseMinus(a, b) { return a - b; }\n')
  writeFileSync(join(root, 'test', input.testFile), input.testSource)
  if (input.secondTestFile && input.secondTestSource) {
    writeFileSync(join(root, 'test', input.secondTestFile), input.secondTestSource)
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'w01-relevance',
    private: true,
    type: 'module',
    scripts: {
      test: `node --test test/${input.testFile}`,
      ...(input.extraScripts ?? {}),
    },
  }))
  return root
}

const RELEVANT_TEST = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'import { parseSum } from "../src/parser.js";',
  'test("parseSum", () => assert.equal(parseSum(2, 3), 5));',
].join('\n') + '\n'

const UNRELATED_TEST = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'test("unrelated", () => assert.equal(2 + 2, 4));',
].join('\n') + '\n'

const TASK = 'Fix src/parser.js so parseSum(2, 3) returns 5.'

function legacyGoal(projectRoot: string, task = TASK) {
  return bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptanceForVersion(task, 5),
    trustedVerifierCommands: ['npm test'],
    projectRoot,
  }).criteria.find(item => item.description === task)
}

test('TF-03: a relevant frozen project verifier binds the inferred behavioral goal', t => {
  const root = parserProject({ testFile: 'parser.test.mjs', testSource: RELEVANT_TEST })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description === TASK)
  assert.ok(goal)
  assert.equal(goal.verification.verifier_id, 'verifier:npm')
  assert.ok(goal.verification.target)
  assert.deepEqual(goal.verification.argv, ['test'])
  assert.equal(goal.type, 'unit_test')
  assert.ok(contract.protected_paths.includes('test/parser.test.mjs'),
    'the verifier input must be frozen before the candidate can edit it')
  assert.ok(contract.protected_paths.includes('package.json'))
})

test('TF-04: an unrelated green suite does not bind the behavioral goal', t => {
  const root = parserProject({ testFile: 'unrelated.test.mjs', testSource: UNRELATED_TEST })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description === TASK)
  assert.ok(goal)
  assert.ok(goal.verification.verifier_id.startsWith('meaning:'),
    'a suite that does not exercise parseSum cannot prove the goal')
})

test('TF-04: a same-named test that does not reference the goal stays unbound', t => {
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseMinus } from "../src/parser.js";',
      'test("minus", () => assert.equal(parseMinus(2, 3), -1));',
    ].join('\n') + '\n',
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description === TASK)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'))
})

test('TF-04: ambiguous relevant verifiers stay unbound', t => {
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: RELEVANT_TEST,
    extraScripts: { verify: 'node --test test/parser-extra.test.mjs' },
    secondTestFile: 'parser-extra.test.mjs',
    secondTestSource: RELEVANT_TEST,
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test', 'npm run verify'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description === TASK)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'))
})

test('TF-27: an admitted witness is seeded into the tamper guard even without discovery', t => {
  const root = parserProject({ testFile: 'parser.test.mjs', testSource: RELEVANT_TEST })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  const bound = contractVerifierCommands(contract.acceptance)
  assert.deepEqual(bound, ['npm test'])
  assert.deepEqual(admissionVerifierFreezeCommands({
    task: TASK,
    resolvedVerifierCommands: [],
    discoveredTestCommands: [],
  }), [])
  const hashes = new Map<string, string>()
  const unfrozen = seedChatVerifierDependencyHashes({
    task: TASK,
    projectRoot: root,
    hashes,
    resolvedVerifierCommands: [],
    discoveredTestCommands: [],
    meaningVerifierCommands: contractMeaningVerifierCommands(contract.acceptance),
  })
  assert.equal(unfrozen, false)
  assert.ok(hashes.has('test/parser.test.mjs'),
    'the witness input is watched for tampering from admission')
  assert.ok([...hashes.keys()].includes('package.json'))
})

test('TF-03 dispatch: only the bound command receipt covers the inferred goal', t => {
  const root = parserProject({ testFile: 'parser.test.mjs', testSource: RELEVANT_TEST })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description === TASK)!
  assert.equal(goal.verification.verifier_id, 'verifier:npm')
  const receipt = {
    verifierId: 'verifier:npm',
    verifier_id: 'verifier:npm',
    command: 'npm test',
    argv: ['npm', 'test'],
    summary: '# tests 1\n# fail 0',
    exit_code: 0,
    stale: false,
    working_directory: '.',
    environment_policy: 'host-process',
  }
  assert.equal(chatReceiptMatchesRequirement(receipt, goal), false,
    'the exact command without the executed case cannot prove the goal')
  assert.equal(chatReceiptMatchesRequirement({ ...receipt, target: goal.verification.target! }, goal), true,
    'a green run with the expected case identity covers the goal')
  const unrelated = {
    ...receipt,
    verifierId: 'verifier:node',
    verifier_id: 'verifier:node',
    command: 'node --test test/unrelated.test.mjs',
    argv: ['node', '--test', 'test/unrelated.test.mjs'],
  }
  assert.equal(chatReceiptMatchesRequirement(unrelated, goal), false,
    'a different green command cannot dispatch to the behavioral requirement')
})

test('P1-1: weak inputs never bind the behavioral goal', t => {
  const weakSources = [
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      '// TODO: parseSum(2, 3) should return 5',
      'test("unrelated arithmetic", () => assert.equal(2 + 3, 5));',
    ].join('\n') + '\n',
    [
      'import test from "node:test";',
      'test.skip("parseSum(2, 3) returns 5", () => {',
      '  // parseSum(2, 3) returns 5',
      '});',
    ].join('\n') + '\n',
    [
      'import test from "node:test";',
      'describe.skip("parser", () => {',
      '  test("sum", () => assert.equal(parseSum(2, 3), 5));',
      '});',
    ].join('\n') + '\n',
    [
      'import test from "node:test";',
      'test("negated", () => assert.notEqual(parseSum(2, 3), 5));',
    ].join('\n') + '\n',
    [
      'import test from "node:test";',
      'test("parseSum(2, 3) returns 5", () => { assert.ok(true); });',
    ].join('\n') + '\n',
    [
      'import test from "node:test";',
      '// assert.equal(parseSum(2, 3), 5);',
      'test("comment only", () => {});',
    ].join('\n') + '\n',
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'const dead = () => assert.equal(parseSum(2, 3), 5);',
      'test("does not exercise the goal", () => assert.ok(true));',
    ].join('\n') + '\n',
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'test("dead helper inside a live test", () => {',
      '  const dead = () => assert.equal(parseSum(2, 3), 5);',
      '  assert.ok(true);',
      '});',
    ].join('\n') + '\n',
  ]
  for (const [index, testSource] of weakSources.entries()) {
    const root = parserProject({ testFile: 'parser.test.mjs', testSource })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const contract = resolveLiveSessionAuthority({
      mode: 'chat',
      task: TASK,
      projectRoot: root,
      projectTestCommands: ['npm test'],
    }).taskContract
    const goal = contract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'),
      `weak evidence case ${index} must not bind the goal`)
  }
})

test('P1-1: a real assertion still binds the behavioral goal', t => {
  const root = parserProject({ testFile: 'parser.test.mjs', testSource: RELEVANT_TEST })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task: TASK,
    projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description === TASK)
  assert.equal(goal?.verification.verifier_id, 'verifier:npm')
})

test('P3-1: a bound verifier whose inputs cannot be frozen fails closed', t => {
  const root = parserProject({ testFile: 'parser.test.mjs', testSource: RELEVANT_TEST })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const packagePath = join(root, 'package.json')
  writeFileSync(packagePath, JSON.stringify({
    name: 'w01-relevance',
    private: true,
    type: 'module',
    scripts: { test: 'node --test test/*.test.mjs' },
  }))
  const hashes = new Map<string, string>()
  const unfrozen = seedChatVerifierDependencyHashes({
    task: TASK,
    projectRoot: root,
    hashes,
    resolvedVerifierCommands: [],
    discoveredTestCommands: [],
    meaningVerifierCommands: ['npm test'],
  })
  assert.equal(unfrozen, true,
    'a glob script hides the executed test file and must not certify')
  assert.equal(hashes.has('test/parser.test.mjs'), false)
  assert.equal(hashes.has('package.json'), true, 'package.json alone is not sufficient evidence')

  const explicit = parserProject({ testFile: 'parser.test.mjs', testSource: RELEVANT_TEST })
  t.after(() => rmSync(explicit, { recursive: true, force: true }))
  const command = 'node --test test/parser.test.mjs'
  const frozen = new Map<string, string>()
  assert.equal(seedChatVerifierDependencyHashes({
    task: TASK,
    projectRoot: explicit,
    hashes: frozen,
    resolvedVerifierCommands: [],
    discoveredTestCommands: [],
    meaningVerifierCommands: [command],
  }), false)
  assert.equal(frozen.has('test/parser.test.mjs'), true)
})

test('P1 no-call goal: HTML result must match the exact literal in an assertion', t => {
  const htmlGoal = 'Fix parser.js so output is <pre>A  B</pre>.'
  const matching = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { render } from "../src/parser.js";',
      'test("render preserves pre content", () => assert.equal(render("A  B"), "<pre>A  B</pre>"));',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(matching, { recursive: true, force: true }))
  const bound = resolveLiveSessionAuthority({
    mode: 'chat', task: htmlGoal, projectRoot: matching, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === htmlGoal)
  assert.equal(bound?.verification.verifier_id, 'verifier:npm')

  const singleSpace = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { render } from "../src/parser.js";',
      'test("render preserves pre content", () => assert.equal(render("A B"), "<pre>A B</pre>"));',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(singleSpace, { recursive: true, force: true }))
  const unbound = resolveLiveSessionAuthority({
    mode: 'chat', task: htmlGoal, projectRoot: singleSpace, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === htmlGoal)
  assert.ok(unbound?.verification.verifier_id.startsWith('meaning:'),
    'a single-space witness or a title containing "pre" cannot bind a double-space goal')
})

test('P1 dead guard: a falsy literal block is not assertion evidence', t => {
  for (const guard of ['if (false)', 'if (0)', 'while (false)']) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("looks like a check", () => {',
        `  ${guard} { assert.equal(parseSum(2, 3), 5); }`,
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), guard)
  }
})

test('V5 recognizes const and computed values while a recorded V6 goal cannot acquire a witness on replay', t => {
  const sources = [
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'const five = 5;',
      'test("sum", () => assert.equal(parseSum(2, 3), five));',
      '',
    ].join('\n'),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'test("sum", () => assert.equal(parseSum(2, 3), 2 + 3));',
      '',
    ].join('\n'),
  ]
  for (const [index, testSource] of sources.entries()) {
    const root = parserProject({ testFile: 'parser.test.mjs', testSource })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const recorded = bindExecutableVerifiersToTaskAcceptance({
      meaning: inferTaskAcceptanceForVersion(TASK, 6),
      trustedVerifierCommands: ['npm test'],
    }).criteria.find(item => item.description === TASK)
    assert.ok(recorded?.verification.verifier_id.startsWith('meaning:'), `V6 replay ${index}`)
    assert.equal(legacyGoal(root)?.verification.verifier_id, 'verifier:npm', `V5 literal idiom ${index}`)

    const liveGoal = () => resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    const goal = liveGoal()
    assert.ok(goal)
    if (index === 0) {
      assert.ok(goal.verification.verifier_id.startsWith('meaning:'), 'an external const cannot identify a point')
      continue
    }
    // Live admission supports finite arithmetic on literal operands, but
    // still requires a witnessed case and the exact requested result.
    assert.equal(goal.verification.verifier_id, 'verifier:npm')
    assert.ok(goal.verification.target?.startsWith(POINT_TARGET_PREFIX))
    assert.equal(chatReceiptMatchesRequirement({
      verifierId: 'verifier:npm', command: 'npm test', argv: ['npm', 'test'],
      summary: '# tests 1\n# fail 0', exit_code: 0, stale: false, working_directory: '.', environment_policy: 'host-process',
    }, goal), false)
    writeFileSync(join(root, 'test', 'parser.test.mjs'), testSource.replace('2 + 3', '2 + 4'))
    assert.ok(liveGoal()?.verification.verifier_id.startsWith('meaning:'), 'a different result must stay unbound')
  }
})

test('P1 let reassignment is not resolved as a const literal', t => {
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'let five = 5;',
      'five = 6;',
      'test("reassigned", () => assert.equal(parseSum(2, 3), five));',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = resolveLiveSessionAuthority({
    mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === TASK)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'),
    'a mutable let must stay unbound rather than resolve its stale declaration')
})

test('V5 binds live synchronous callbacks; V6 requires a direct assertion', t => {
  for (const method of ['forEach', 'map', 'filter']) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'test("live", () => {',
        `  [1].${method}(value => assert.equal(parseSum(2, 3), 5));`,
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), method)
    assert.equal(legacyGoal(root)?.verification.verifier_id, 'verifier:npm', method)
  }
})

test('P2 an un-invoked callback stays unbound', t => {
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'test("dead", () => {',
      '  const never = () => assert.equal(parseSum(2, 3), 5);',
      '  assert.ok(true);',
      '});',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = resolveLiveSessionAuthority({
    mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === TASK)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'))
})

test('P2 no-call goal requires the target module symbol in the assertion', t => {
  const htmlGoal = 'Fix parser.js so output is <pre>A  B</pre>.'
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { render } from "../src/parser.js";',
      'const other = "<pre>A  B</pre>";',
      'test("unrelated operand", () => assert.equal(other, "<pre>A  B</pre>"));',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = resolveLiveSessionAuthority({
    mode: 'chat', task: htmlGoal, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === htmlGoal)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'),
    'an unrelated value equal to the fragment cannot bind a no-call goal')
})

test('V5 scope-aware consts resolve transitively and do not leak across tests', t => {
  const transitive = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'test("sum", () => {',
      '  const base = 4;',
      '  const expected = base + 1;',
      '  assert.equal(parseSum(2, 3), expected);',
      '});',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(transitive, { recursive: true, force: true }))
  const bound = legacyGoal(transitive)
  assert.equal(bound?.verification.verifier_id, 'verifier:npm')

  const shadowed = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'test("wrong five", () => {',
      '  const five = 6;',
      '  assert.equal(parseSum(2, 3), five);',
      '});',
      'test("right five but no assertion", () => {',
      '  const five = 5;',
      '  assert.ok(five === 5);',
      '});',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(shadowed, { recursive: true, force: true }))
  const unbound = legacyGoal(shadowed)
  assert.ok(unbound?.verification.verifier_id.startsWith('meaning:'),
    'a later test const cannot rewrite an earlier assertion operand')
})

test('P3 NaN, bigint zero, void 0 and negative zero guards are dead', t => {
  for (const guard of ['if (NaN)', 'if (0n)', 'if (void 0)', 'if (-0)']) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'test("dead guard", () => {',
        `  ${guard} { assert.equal(parseSum(2, 3), 5); }`,
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), guard)
  }
})

test('P1 shadowing: a local let/var drops the outer const binding', t => {
  for (const declaration of ['let five = 6;', 'var five = 6;']) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'const five = 5;',
        'test("shadow", () => {',
        `  ${declaration}`,
        '  assert.equal(parseSum(2, 3), five);',
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), declaration)
  }
})

test('V5 shadowing: a local const overrides the outer const', t => {
  const goalLine = 'Fix src/parser.js so parseSum(2, 3) returns 6.'
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'const five = 5;',
      'test("shadow", () => {',
      '  const five = 6;',
      '  assert.equal(parseSum(2, 3), five);',
      '});',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = legacyGoal(root, goalLine)
  assert.equal(goal?.verification.verifier_id, 'verifier:npm')
})

test('V5 resolves a top-level const declared after the test', t => {
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'test("later", () => assert.equal(parseSum(2, 3), five));',
      'const five = 5;',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = legacyGoal(root)
  assert.equal(goal?.verification.verifier_id, 'verifier:npm')
})

test('P2 no-call data-file goal binds the path assertion, unrelated operand does not', t => {
  const dataGoal = 'Fix data/metric.txt so answer=42.'
  const boundRoot = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { readFileSync } from "node:fs";',
      'test("metric", () => assert.equal(readFileSync("data/metric.txt", "utf8").trim(), "42"));',
      '',
    ].join('\n'),
  })
  mkdirSync(join(boundRoot, 'data'), { recursive: true })
  writeFileSync(join(boundRoot, 'data', 'metric.txt'), 'answer=42\n')
  t.after(() => rmSync(boundRoot, { recursive: true, force: true }))
  const bound = resolveLiveSessionAuthority({
    mode: 'chat', task: dataGoal, projectRoot: boundRoot, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === dataGoal)
  assert.equal(bound?.verification.verifier_id, 'verifier:npm')

  const unrelatedRoot = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'const other = "42";',
      'test("unrelated", () => assert.equal(other, "42"));',
      '',
    ].join('\n'),
  })
  mkdirSync(join(unrelatedRoot, 'data'), { recursive: true })
  writeFileSync(join(unrelatedRoot, 'data', 'metric.txt'), 'answer=42\n')
  t.after(() => rmSync(unrelatedRoot, { recursive: true, force: true }))
  const unbound = resolveLiveSessionAuthority({
    mode: 'chat', task: dataGoal, projectRoot: unrelatedRoot, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === dataGoal)
  assert.ok(unbound?.verification.verifier_id.startsWith('meaning:'))
})

test('P3 literal empty receiver and extra numeric falsy guards are dead', t => {
  const cases = [
    ['[].forEach(value => assert.equal(parseSum(2, 3), 5));', false],
    ['if (+0) { assert.equal(parseSum(2, 3), 5); }', false],
    ['if (0x0) { assert.equal(parseSum(2, 3), 5); }', false],
    ['if (0b0) { assert.equal(parseSum(2, 3), 5); }', false],
    ['if (0.0) { assert.equal(parseSum(2, 3), 5); }', false],
  ] as const
  for (const [body] of cases) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'test("dead", () => {',
        `  ${body}`,
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), body)
  }
})

test('P3 never-reassigned let/var stay unbound (documented tradeoff)', t => {
  for (const declaration of ['let five = 5;', 'var five = 5;']) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'test("mutable", () => {',
        `  ${declaration}`,
        '  assert.equal(parseSum(2, 3), five);',
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), declaration)
  }
})

test('P3 block-scoped const shadow is unbound (documented lexer limit)', t => {
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { parseSum } from "../src/parser.js";',
      'const five = 5;',
      'test("block", () => {',
      '  { const five = 6; }',
      '  assert.equal(parseSum(2, 3), five);',
      '});',
      '',
    ].join('\n'),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = resolveLiveSessionAuthority({
    mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === TASK)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'))
})

test('P1 uninitialized and destructured let/var shadows drop the outer const', t => {
  const shadows = [
    ['let five;', 'five = 6;'],
    ['var five;', 'five = 6;'],
    ['let { five } = { five: 6 };'],
    ['var { five } = { five: 6 };'],
    ['let [five] = [6];'],
    ['var [five] = [6];'],
    ['for (let five of [6]) { void five; }'],
  ]
  for (const lines of shadows) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'const five = 5;',
        'test("shadow", () => {',
        ...lines.map(line => `  ${line}`),
        '  assert.equal(parseSum(2, 3), five);',
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), lines.join(' '))
  }
})

test('P2 const path operand binds the data-file goal', t => {
  const dataGoal = 'Fix data/metric.txt so answer=42.'
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { readFileSync } from "node:fs";',
      'const file = "data/metric.txt";',
      'test("metric", () => assert.equal(readFileSync(file, "utf8").trim().split("=")[1], "42"));',
      '',
    ].join('\n'),
  })
  mkdirSync(join(root, 'data'), { recursive: true })
  writeFileSync(join(root, 'data', 'metric.txt'), 'answer=42\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = resolveLiveSessionAuthority({
    mode: 'chat', task: dataGoal, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === dataGoal)
  assert.equal(goal?.verification.verifier_id, 'verifier:npm')
})

test('P2 same-basename different-directory data goal stays unbound', t => {
  const dataGoal = 'Fix metrics/metric.txt so answer=42.'
  const root = parserProject({
    testFile: 'parser.test.mjs',
    testSource: [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { readFileSync } from "node:fs";',
      'test("metric", () => assert.equal(readFileSync("data/metric.txt", "utf8").trim().split("=")[1], "42"));',
      '',
    ].join('\n'),
  })
  mkdirSync(join(root, 'data'), { recursive: true })
  mkdirSync(join(root, 'metrics'), { recursive: true })
  writeFileSync(join(root, 'data', 'metric.txt'), 'answer=42\n')
  writeFileSync(join(root, 'metrics', 'metric.txt'), 'answer=42\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const goal = resolveLiveSessionAuthority({
    mode: 'chat', task: dataGoal, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract.acceptance.find(item => item.description === dataGoal)
  assert.ok(goal?.verification.verifier_id.startsWith('meaning:'))
})

test('P3 const empty-array receiver and octal/exponent falsy literals are dead', t => {
  const cases = [
    'const arr = []; arr.forEach(value => assert.equal(parseSum(2, 3), 5));',
    'if (0o0) { assert.equal(parseSum(2, 3), 5); }',
    'if (0e0) { assert.equal(parseSum(2, 3), 5); }',
    'if (-0.0) { assert.equal(parseSum(2, 3), 5); }',
  ]
  for (const body of cases) {
    const root = parserProject({
      testFile: 'parser.test.mjs',
      testSource: [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { parseSum } from "../src/parser.js";',
        'test("dead", () => {',
        `  ${body}`,
        '});',
        '',
      ].join('\n'),
    })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const goal = resolveLiveSessionAuthority({
      mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'],
    }).taskContract.acceptance.find(item => item.description === TASK)
    assert.ok(goal?.verification.verifier_id.startsWith('meaning:'), body)
  }
})
