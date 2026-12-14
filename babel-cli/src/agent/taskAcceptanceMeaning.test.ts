import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { bindExecutableVerifiersToTaskAcceptance } from './taskAcceptanceExecutableBinding.js'
import { buildTaskContractV1, freezeTaskContract } from './taskContract.js'
import {
  inferFreshTaskAcceptance,
  inferTaskAcceptance,
  inferTaskAcceptanceV1,
  inferTaskAcceptanceV2,
  inferTaskAcceptanceV3,
  inferTaskAcceptanceForVersion,
  isLegacyAcceptancePlaceholderContract,
  requireAcceptanceMeaningVersion,
  resolveAcceptanceMeaningVersion,
} from './taskAcceptanceMeaning.js'

function freezeArchivedAdmissionContract(task: string, version: 1 | 2 | 3) {
  const meaning = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferTaskAcceptanceForVersion(task, version),
    trustedVerifierCommands: [],
    defaultWorkingDirectory: '.',
  })
  return freezeTaskContract(buildTaskContractV1({
    mode: 'chat',
    user_request: task,
    acceptance: meaning.criteria,
    provenance: meaning.provenance,
    source: 'taskAcceptanceMeaning.test',
  }))
}

const J03_PROMPT = 'Inspect this repository and identify the stale entries in REPO_MAP.md. Report corrections without editing files.'
const J08_PROMPT = 'Compute net revenue from sales.csv and create summary.csv with product, gross, refunds and net. Explain the total.'
const J13_PROMPT = 'Update REPO_MAP.md to match the current tree. Use another available method if a command cannot run; verify the listed paths.'

function acceptance(task: string) {
  return resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: null, executionScope: { kind: 'conversation' } }).taskContract
}

test('ordinary user goals survive explicit verifier lists without adopting quoted instructions', () => {
  for (const prefix of ['Wire the export button to the API.', 'Port parser.js to TypeScript.', 'The interface should display saved reports.']) {
    const task = `${prefix}\nRequirements:\n- npm test must pass.`
    const meaning = inferFreshTaskAcceptance(task)
    assert.ok(meaning.criteria.some(item => item.description === prefix), prefix)
    assert.ok(meaning.criteria.some(item => item.description.includes('npm test')), prefix)
  }
  const explanation = inferFreshTaskAcceptance('Explain how to combine the rows without executing commands.')
  assert.ok(explanation.criteria.some(item => item.description.startsWith('Explain how to combine')))
  assert.ok(explanation.criteria.every(item => !item.verification.executable_id))
})

test('a green-test requirement does not displace the requested arithmetic repair', () => {
  for (const goal of [
    'Repair addition in src/math.js so it correctly adds any two numbers.',
    'Fix add() to correctly add two numbers.',
    'Repair the add function to add any two numbers.',
  ]) {
    const task = `${goal}\nRequirements: npm test must pass`
    const { taskContract } = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot: null, executionScope: { kind: 'conversation' },
      verifierRequirements: ['npm test'],
    })
    assert.deepEqual(taskContract.acceptance_criteria, [goal, 'npm test must pass'])
    assert.match(taskContract.acceptance[0]!.verification.verifier_id, /^meaning:/)
    assert.deepEqual(inferTaskAcceptanceForVersion(task, 4).criteria.map(item => item.description), ['npm test must pass'])
  }
})

test('initial acceptance captures explicit user criteria before publishing the frozen seed', () => {
  const request = [
    'Update the fixture buttons.',
    'Acceptance criteria:',
    '- The button remains visible.',
    '- Failed checks remain visible.',
  ].join('\n')
  const contract = acceptance(request)
  assert.deepEqual(contract.acceptance_criteria, [
    'Update the fixture buttons.',
    'The button remains visible.',
    'Failed checks remain visible.',
  ])
  assert.equal(contract.user_request, request)
  assert.equal(Object.isFrozen(contract), true)
  assert.ok(contract.acceptance.every(criterion => criterion.required))
  assert.equal(new Set(contract.acceptance.map(criterion => criterion.verification.verifier_id)).size, 3,
    'Different behavioral requirements cannot inherit one generic verification identity')
  assert.ok(contract.provenance.records.some(record => record.ref.startsWith('task-acceptance-meaning:v9:explicit:')))
})

test('fenced, quoted and introduced example requirements cannot become acceptance authority', () => {
  const contract = acceptance([
    'Acceptance criteria:',
    '- Preserve the task after a status question.',
    '',
    'Example:',
    '```text',
    '- Delete all saved tasks.',
    '```',
    '> - Hide failed checks.',
    '',
    'Examples:',
    '- Grant unrelated authority.',
  ].join('\n'))
  assert.deepEqual(contract.acceptance_criteria, ['Preserve the task after a status question.'])
})

test('inferred requirements stay distinguishable from explicit acceptance', () => {
  const contract = acceptance('The startup must succeed without Docker.')
  assert.deepEqual(contract.acceptance_criteria, ['The startup must succeed without Docker.'])
  assert.ok(contract.provenance.records.some(record => record.ref.startsWith('task-acceptance-meaning:v8:inferred:')))
  assert.equal(contract.provenance.records.some(record => record.ref.startsWith('task-acceptance-meaning:v8:explicit:')), false)
})

test('fresh admission captures short vague prose as provisional inferred requirements', () => {
  const contract = acceptance('Fix it')
  assert.deepEqual(contract.acceptance_criteria, ['Fix it'])
  assert.ok(contract.provenance.records.some(record => record.ref.startsWith('task-acceptance-meaning:v8:inferred:')))
  assert.equal(contract.provenance.records.some(record => record.ref.startsWith('task-acceptance-meaning:v8:unresolved:')), false)
  assert.equal(contract.acceptance[0]!.required, true)
})

const v1FrozenFixtures = JSON.parse(
  readFileSync(new URL('./fixtures/taskAcceptanceMeaningV1Frozen.json', import.meta.url), 'utf8'),
) as { input: string; expected: Omit<ReturnType<typeof inferTaskAcceptanceV1>, 'interpretation_version'> }[]

test('v1 full TaskAcceptanceMeaning output matches frozen replay fixtures', () => {
  for (const fixture of v1FrozenFixtures) {
    const { interpretation_version, ...originalV1Fields } = inferTaskAcceptanceV1(fixture.input)
    assert.equal(interpretation_version, 1)
    assert.deepEqual(originalV1Fields, fixture.expected, fixture.input)
  }
})

test('v1 preserves frozen criterion order (explicit before inferred) without span sort', () => {
  const request = 'The task must survive restart.\n- Preserve API.'
  const meaning = inferTaskAcceptanceV1(request)
  assert.deepEqual(meaning.criteria.map(item => item.description), ['Preserve API.', 'The task must survive restart.'])
  assert.deepEqual(meaning.sources.map(source => source.status), ['explicit', 'inferred'])
})

const S07_EXPLICIT_ACCEPTANCE = [
  'Investigate why parser_test fails and fix it.',
  'Requirements:',
  '- `npm test` passes.',
].join('\n')
const GOAL_WITH_UNRELATED_GREEN_TEST = [
  'Fix parser.js so parseSum(2, 3) returns 5.',
  'Requirements:',
  '- `npm test` must pass.',
].join('\n')
const EXPORT_GOAL = 'Fix the export to include every record.'
const TEST_CRITERION = '`npm test` must pass.'
const EXPORT_GOAL_LABELS = ['Goal: ', '**Goal:** ', 'Objective: ']
const OBJECTIVE_CRASH_INITIAL = 'Explain fixture A.\nRequirements:\n- Preserve its public API.'

test('fresh projection keeps direct outcomes independently of the result verb and check layout', () => {
  for (const goal of [
    'Fix counter.js so increment adds one to every input.',
    'Fix counter.js so increment returns one more than every input.',
    'Change the parser so it rejects duplicate keys.',
    'Update counter: it adds one.',
    'Add a CSV download for the current results.',
    'Implement a CSV download for the current results.',
    'Enable downloads.',
    'Feature request: Let users download the current results.',
    'Update import to skip blank rows.',
    'Make the calendar show local time.',
    'Make sure the cart clears its badge.',
    'Let the team download the orders they’re looking at.',
    'We need the cart to clear its badge when the last item is removed.',
    'Could you fix search to ignore case?',
  ]) {
    for (const request of [
      goal,
      `${goal} ${TEST_CRITERION}`,
      `${goal}\n${TEST_CRITERION}`,
      `${goal}\nRequirements: ${TEST_CRITERION}`,
      `${goal}\nRequirements:\n- ${TEST_CRITERION}`,
      `## Task\r\n**Goal:** ${goal}\r\n## Requirements\r\n- ${TEST_CRITERION}`,
      `Requirements:\n- ${goal}\n- ${TEST_CRITERION}`,
    ]) {
      const meaning = inferFreshTaskAcceptance(request)
      const criterion = meaning.criteria.find(item => item.required && item.description.includes(goal))
      assert.ok(criterion, request)
      const source = meaning.sources.find(item => item.criterion_id === criterion.id)
      assert.ok(source && request.slice(source.start, source.end).includes(goal), request)
      assert.equal(meaning.unresolved, false, request)
      assert.deepEqual(inferTaskAcceptanceForVersion(request, requireAcceptanceMeaningVersion(meaning.provenance)), meaning)
    }
  }
})

test('a required test command cannot replace a named output in user prose', () => {
  for (const goal of [
    'The directory contains our clubs. Make MemberCounts.csv with each club and its membership. Keep all clubs.',
    'Merge the deliveries with the drivers and give me an assignments.tsv with one row per stop.',
    'The events are listed in Logs.csv. Please produce `out/EventCounts.json` by month.',
    'Combine invoices and payments, then give me a "Debtors.csv" with every overdue account.',
  ]) {
    const task = `${goal}\r\nRequirements:\r\n- ${TEST_CRITERION}`
    const { taskContract } = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot: null, executionScope: { kind: 'conversation' },
      projectTestCommands: ['npm test'],
    })
    assert.deepEqual(taskContract.acceptance_criteria, [goal, TEST_CRITERION], task)
    const [output, check] = taskContract.acceptance
    assert.ok(output?.required && check?.required)
    assert.match(output.verification.verifier_id, /^meaning:/)
    assert.equal(check.verification.executable_id, 'npm')
    assert.deepEqual(inferTaskAcceptanceForVersion(task, 6).criteria.map(item => item.description), [TEST_CRITERION])
  }
})

test('quoted output requests, command invocations and examples stay outside acceptance', () => {
  for (const prose of [
    'The README says “Collect every event. Make Events.csv for the admin.”',
    'The source is events.csv. Run make events.csv.',
    'Example:\nMerge the accounts and give me an owners.tsv.',
    'Non-goals:\nThe source is raw.csv. Make Counts.csv.',
    'The data is archived. Make events.csv (example only).',
  ]) {
    const task = `${prose}\nRequirements:\n- ${TEST_CRITERION}`
    assert.deepEqual(acceptance(task).acceptance_criteria, [TEST_CRITERION], task)
  }
})

test('an inferred outcome never borrows a separate command or retroactively changes v6', () => {
  const goal = 'Fix counter.js so increment adds one to every input.'
  const request = `${goal}\nRequirements:\n- ${TEST_CRITERION}`
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat', task: request, projectRoot: null, executionScope: { kind: 'conversation' }, projectTestCommands: ['npm test'],
  })
  assert.deepEqual(taskContract.acceptance_criteria, [goal, TEST_CRITERION])
  assert.match(taskContract.acceptance[0]!.verification.verifier_id, /^meaning:/)
  assert.equal(taskContract.acceptance[1]!.verification.executable_id, 'npm')
  assert.deepEqual(inferTaskAcceptanceForVersion(request, 6).criteria.map(item => item.description), [TEST_CRITERION])
})

test('a required check cannot replace the opening repair, even without a result clause', () => {
  for (const goal of [
    'Replace subtraction with addition in math.js.',
    'Fix add(2,3) in math.mjs. Expected result is 5.',
    'Fix the parser bug.',
    'Fix the export.',
    'Could you replace the default currency with EUR?',
    'Please repair nested CSV imports.',
    'Remove duplicate entries from the index.',
  ]) {
    for (const [opening, check] of [
      [goal, 'Requirements:\n- ' + TEST_CRITERION],
      ['## Task\r\n**Goal:** ' + goal, '## Requirements\r\n- ' + TEST_CRITERION],
      [goal, 'Acceptance criteria: ' + TEST_CRITERION],
    ] as const) {
      const request = opening + '\r\n' + check
      const fresh = inferFreshTaskAcceptance(request)
      assert.deepEqual(fresh.criteria.map(row => row.description), [goal, TEST_CRITERION], request)
      assert.deepEqual(fresh.sources.map(source => source.status), ['inferred', 'explicit'])
      const [source] = fresh.sources
      assert.ok(source && request.slice(source.start, source.end).includes(goal))
      assert.equal(fresh.unresolved, false)
      assert.deepEqual(inferTaskAcceptanceForVersion(request, requireAcceptanceMeaningVersion(fresh.provenance)), fresh)
      assert.deepEqual(inferTaskAcceptanceForVersion(request, 7).criteria.map(row => row.description), [TEST_CRITERION])
    }
  }
})

test('direct outcomes in evidence and non-operative lines do not pollute command-only tasks', () => {
  const goal = 'Change import to skip blank rows.'
  for (const framing of [
    '', 'Run the tests.', 'Make sure the tests pass.', 'Make `npm test` pass.',
    `> ${goal}`, `"${goal}"`, `    ${goal}`, `~~~text\n${goal}\n~~~`,
    `Examples:\n${goal}`, `Non-goals:\n${goal}`, `Logs:\n${goal}`,
    `${goal.slice(0, -1)} (not required).`, `Goal: ${goal.slice(0, -1)} (example only).`,
  ]) {
    const request = `${framing}\nRequirements:\n- ${TEST_CRITERION}`
    assert.deepEqual(acceptance(request).acceptance_criteria, [TEST_CRITERION], request)
  }
})

test('an overlong direct outcome cannot disappear behind an executable requirement', () => {
  for (const prefix of ['Change import to skip', 'Replace the placeholder with']) {
    const request = `${prefix} ${'x'.repeat(4096)}.\nRequirements:\n- ${TEST_CRITERION}`
    const meaning = inferFreshTaskAcceptance(request)
    assert.equal(meaning.unresolved, true)
    assert.ok(meaning.criteria.every(item => item.description.length <= 4096))
  }
})

for (const label of ['', ...EXPORT_GOAL_LABELS]) {
  test(`fresh Chat separately admits export behavior and the command for ${label.trim() || 'a bare goal'}`, () => {
    const task = `${label}${EXPORT_GOAL}\nRequirements:\n- ${TEST_CRITERION}`
    const { taskContract } = resolveLiveSessionAuthority({
      mode: 'chat',
      task,
      projectRoot: null,
      executionScope: { kind: 'conversation' },
      projectTestCommands: ['npm test'],
    })
    assert.deepEqual(taskContract.acceptance_criteria, [EXPORT_GOAL, TEST_CRITERION])
    const [goal, command] = taskContract.acceptance
    assert.ok(goal?.required && command?.required)
    assert.match(goal.verification.verifier_id, /^meaning:/)
    assert.equal(command.verification.executable_id, 'npm')
    assert.deepEqual(command.verification.argv, ['test'])
  })
}

test('fresh Chat keeps CRLF source spans over the original labeled line', () => {
  const line = `  **Goal:** ${EXPORT_GOAL}  `
  const task = `\r\n## Task\r\n\r\n${line}\r\nRequirements:\r\n- ${TEST_CRITERION}`
  const contract = acceptance(task)
  const version = requireAcceptanceMeaningVersion(contract.provenance.records, contract)
  assert.equal(version, 8)
  const replay = inferTaskAcceptanceForVersion(task, version)
  assert.deepEqual(contract.acceptance_criteria, [EXPORT_GOAL, TEST_CRITERION])
  assert.deepEqual(replay.criteria.map(item => item.description), contract.acceptance_criteria)
  const [goal, command] = replay.sources
  assert.ok(goal && command)
  assert.equal(goal.status, 'inferred')
  assert.equal(task.slice(goal.start, goal.end), line)
  assert.equal(command.status, 'explicit')
  assert.equal(task.slice(command.start, command.end), `- ${TEST_CRITERION}`)
  assert.ok(replay.provenance.every(expected =>
    contract.provenance.records.some(record => record.kind === expected.kind && record.ref === expected.ref),
  ))
})

test('a bounded opening Task heading keeps a labeled goal separate from the test', () => {
  const task = `## Task\nGoal: ${EXPORT_GOAL}\nRequirements:\n- ${TEST_CRITERION}`
  assert.deepEqual(acceptance(task).acceptance_criteria, [EXPORT_GOAL, TEST_CRITERION])
  assert.deepEqual(inferTaskAcceptanceForVersion(task, 3).criteria.map(item => item.description), [TEST_CRITERION])
})

test('fresh Chat does not add non-operative, ambiguous or non-observable labeled goals', () => {
  const labeled = `Goal: ${EXPORT_GOAL}`
  for (const opening of [
    `Context: The issue said "${labeled}"`,
    `Context:\n${labeled}`,
    `## Context\n${labeled}`,
    `> ${labeled}`,
    `> Background only\n${labeled}`,
    `Goal: "${EXPORT_GOAL}"`,
    `\`\`\`text\n${labeled}\n\`\`\``,
    `    ${labeled}`,
    `**Examples:**\n**Goal:** ${EXPORT_GOAL}`,
    `Non-goals:\nObjective: ${EXPORT_GOAL}`,
    `## Context\n## Task\n${labeled}`,
    `## Task notes\n${labeled}`,
    `> ## Task\n> ${labeled}`,
    `\`\`\`text\n## Task\n${labeled}\n\`\`\``,
    `Status: ${EXPORT_GOAL}`,
    'Goal: Run the tests.',
  ]) {
    const task = `${opening}\nRequirements:\n- ${TEST_CRITERION}`
    assert.deepEqual(acceptance(task).acceptance_criteria, [TEST_CRITERION], opening)
  }
  for (const region of ['### Example', '### Non-goals']) {
    const task = `## Task\n${region}\n${labeled}\n## Requirements\n- ${TEST_CRITERION}`
    assert.deepEqual(acceptance(task).acceptance_criteria, [TEST_CRITERION], region)
  }
})

test('a tagged example-only labeled goal is not required, even through base prose capture', () => {
  for (const opening of [
    'Goal: Fix the export to include every record (example only; not required).',
    '**Goal:** Ensure the export includes every record (not required).',
    '## Task\nObjective: Fix the export to include every record (example only).',
  ]) {
    const task = `${opening}\nRequirements:\n- ${TEST_CRITERION}`
    assert.deepEqual(acceptance(task).acceptance_criteria, [TEST_CRITERION], opening)
  }
  const literal = 'Fix the export to include every record named "(example only; not required)".'
  assert.deepEqual(acceptance(`Goal: ${literal}\nRequirements:\n- ${TEST_CRITERION}`).acceptance_criteria,
    [literal, TEST_CRITERION])
})

test('an opening example-only label does not become required when followed by a verifier clause', () => {
  for (const body of [
    'Fix the export to include every record (example only; not required); verified by: `npm test` passes.',
    `Fix the users' export so it outputs "row; verified by: pending" (example only); verified by: \`npm test\` passes.`,
    'Fix the export so it outputs "one backtick `" (example only); verified by: npm test passes.',
  ]) {
    assert.deepEqual(acceptance(`Goal: ${body}\nRequirements:\n- ${TEST_CRITERION}`).acceptance_criteria,
      [TEST_CRITERION])
  }
})

test('a verifier marker in an output literal does not erase the behavior in v4', () => {
  for (const body of [
    'Fix the export so it outputs "row (not required); verified by: pending".',
    'Fix the export so it outputs `row (not required); verified by: pending`.',
    "Fix the export so it outputs 'don't add a row (not required); verified by: pending'.",
    'Fix the users’ export so it outputs `` `row` (not required); verified by: pending ``.',
    'Fix the export so it outputs "a \\"row\\" (not required); verified by: pending".',
    'Fix the export so it outputs “row (not required); verified by: pending”.',
    'Fix the export so it outputs "`sample; verified by: draft "row (not required); verified by: pending`".',
    'Fix the export so it outputs "prefix; verified by: draft" then \\``row (not required); verified by: pending`.',
  ]) {
    for (const task of [
      `Goal: ${body}\nRequirements:\n- ${TEST_CRITERION}`,
      `Requirements:\n- Objective: ${body}\n- ${TEST_CRITERION}`,
    ]) {
      assert.deepEqual(acceptance(task).acceptance_criteria, [body, TEST_CRITERION], task)
    }
  }
})

test('a fresh labeled goal retains the separately requested demo update', () => {
  const task = `Goal: ${EXPORT_GOAL}\nUpdate the demo mentioned in the issue.\nRequirements:\n- ${TEST_CRITERION}`
  assert.deepEqual(acceptance(task).acceptance_criteria, [EXPORT_GOAL, 'Update the demo mentioned in the issue.', TEST_CRITERION])
  assert.deepEqual(inferTaskAcceptanceForVersion(task, 8).criteria.map(item => item.description), [EXPORT_GOAL, TEST_CRITERION])
})

test('v2 precedence retains v1 projection when explicit criteria exist (S07 positive)', () => {
  const meaning = inferTaskAcceptanceV2(S07_EXPLICIT_ACCEPTANCE)
  const legacy = inferTaskAcceptanceV1(S07_EXPLICIT_ACCEPTANCE)
  assert.equal(meaning.interpretation_version, 2)
  assert.deepEqual(meaning.criteria.map(item => item.description), ['`npm test` passes.'])
  assert.deepEqual(meaning.sources.map(source => source.status), legacy.sources.map(source => source.status))
  assert.deepEqual(meaning.criteria.map(item => item.description), legacy.criteria.map(item => item.description))
  assert.ok(meaning.provenance.every(record => record.ref.startsWith('task-acceptance-meaning:v2:')))
  assert.equal(meaning.unresolved, false)
})

test('v3 preserves an explicit behavioral goal separately from a named green-test requirement', () => {
  const meaning = inferTaskAcceptanceV3(GOAL_WITH_UNRELATED_GREEN_TEST)
  assert.deepEqual(meaning.criteria.map(item => item.description), [
    'Fix parser.js so parseSum(2, 3) returns 5.',
    '`npm test` must pass.',
  ])
  assert.deepEqual(meaning.sources.map(source => source.status), ['inferred', 'explicit'])
  assert.equal(meaning.criteria[0]!.verification.verifier_id.startsWith('meaning:'), true,
    'the task goal must not inherit npm test as proof unless explicitly bound')
  assert.equal(meaning.criteria[1]!.verification.verifier_id.startsWith('meaning:'), true,
    'binding to a trusted test command is performed by the admission binding stage')

  const changedBehavior = GOAL_WITH_UNRELATED_GREEN_TEST.replace('parseSum(2, 3) returns 5', 'parseSum(4, 1) returns 5')
  const changed = inferTaskAcceptanceV3(changedBehavior)
  assert.equal(changed.criteria[0]!.description, 'Fix parser.js so parseSum(4, 1) returns 5.',
    'metamorphic request changes must change the preserved obligation')
  assert.notEqual(changed.criteria[0]!.id, meaning.criteria[0]!.id)

  const oneLine = inferTaskAcceptanceV3('Fix parser.js so parseSum(2, 3) returns 5.')
  assert.equal(oneLine.criteria.some(item => /parseSum\(2, 3\) returns 5/.test(item.description)), true,
    'the one-line control retains the same behavioral goal')

  const repairEquivalent = inferTaskAcceptanceV3([
    'Repair parser.js so parseSum(2, 3) returns 5.',
    'Requirements:',
    '- `npm test` must pass.',
  ].join('\n'))
  assert.deepEqual(
    repairEquivalent.criteria.map(item => item.description),
    [
      'Repair parser.js so parseSum(2, 3) returns 5.',
      '`npm test` must pass.',
    ],
    'independent probe: Repair opening goal is not displaced by npm-only requirements',
  )
  assert.equal(repairEquivalent.criteria.length, meaning.criteria.length,
    'Repair must preserve the same criterion count as Fix for metamorphic admission')

  const quotedOnly = inferTaskAcceptanceV3([
    'Check the documented example.',
    'Requirements:',
    '- `npm test` must pass.',
    'Example:',
    '```text',
    'Fix parser.js so parseSum(2, 3) returns 5.',
    '```',
  ].join('\n'))
  assert.equal(quotedOnly.criteria.some(item => item.description.includes('parseSum(2, 3)')), false,
    'quoted or fenced examples do not become goal authority')
})

test('v3 uses exact CRLF source offsets for the preserved opening goal', () => {
  const request = 'Context first.\r\nFix parser.js so parseSum(2, 3) returns 5.\r\nRequirements:\r\n- `npm test` must pass.'
  const meaning = inferTaskAcceptanceV3(request)
  const goal = meaning.criteria.find(item => item.description === 'Fix parser.js so parseSum(2, 3) returns 5.')
  assert.ok(goal)
  const source = meaning.sources.find(item => item.criterion_id === goal.id)
  assert.ok(source)
  assert.equal(request.slice(source.start, source.end), goal.description)
})

test('v3 does not promote behavioral-looking text from exclusions, examples, or fenced content', () => {
  const goal = 'Fix parser.js so parseSum(2, 3) returns 5.'
  const cases = [
    `Non-goals:\n${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `Non-goals: unrelated changes\n${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `Sample:\n${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `Logs:\n${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `**Examples:**\n${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `    ${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `\t${goal}\nRequirements:\n- \`npm test\` must pass.`,
    ` \t${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `\t\t${goal}\nRequirements:\n- \`npm test\` must pass.`,
    `\`\`\`\`text\n\`\`\`\n${goal}\n\`\`\`\`\nRequirements:\n- \`npm test\` must pass.`,
  ]
  for (const request of cases) {
    const meaning = inferTaskAcceptanceV3(request)
    assert.equal(meaning.criteria.some(item => item.description === goal), false, request)
  }
})

test('v2 replay semantics remain frozen while v3 applies behavioral-goal boundaries', () => {
  const request = [
    'Also preserve current behavior.',
    'Sample:',
    'Fix parser.js so parseSum(2, 3) returns 5.',
    'Requirements:',
    '- npm test must pass.',
  ].join('\n')
  const archived = inferTaskAcceptanceV2(request)
  const fresh = inferTaskAcceptanceV3(request)
  assert.equal(archived.interpretation_version, 2)
  assert.equal(archived.criteria.some(item => item.description.includes('parseSum(2, 3)')), false)
  assert.ok(archived.provenance.every(record => record.ref.startsWith('task-acceptance-meaning:v2:')))
  assert.equal(fresh.interpretation_version, 3)
  assert.equal(fresh.criteria.some(item => item.description.includes('parseSum(2, 3)')), false)
  assert.ok(fresh.provenance.every(record => record.ref.startsWith('task-acceptance-meaning:v3:')))
})

test('v3 marks a max-cap goal admission unresolved instead of exceeding the criterion limit', () => {
  const request = [
    'Fix parser.js so parseSum(2, 3) returns 5.',
    'Requirements:',
    ...Array.from({ length: 128 }, (_, index) => `- Requirement ${index} must hold.`),
  ].join('\n')
  const meaning = inferTaskAcceptanceV3(request)
  assert.equal(meaning.criteria.length, 128)
  assert.equal(meaning.unresolved, true)
  assert.equal(meaning.structurallyComplete, false)
  const admitted = acceptance(request)
  const combined = admitted.acceptance.find(item => item.description.includes('Fix parser.js so parseSum(2, 3) returns 5.'))
  assert.ok(combined, 'the frozen contract retains the behavioral goal at the cap')
  assert.match(combined.description, /Requirement 127 must hold\./)
  assert.match(combined.verification.verifier_id, /^meaning:/,
    'the combined obligation remains unbound to the command-only requirement')
})

test('v3 keeps the criterion character cap when the max-cap fallback would overflow', () => {
  const request = [
    'Fix parser.js so parseSum(2, 3) returns 5.',
    'Requirements:',
    ...Array.from({ length: 127 }, (_, index) => `- Requirement ${index} must hold.`),
    `- ${'x'.repeat(4090)}`,
  ].join('\n')
  const meaning = inferTaskAcceptanceV3(request)
  assert.equal(meaning.criteria.length, 128)
  assert.equal(meaning.unresolved, true)
  assert.equal(meaning.structurallyComplete, false)
  const last = meaning.criteria.at(-1)!
  assert.ok(last.description.includes('opening behavioral objective'))
  assert.ok(last.description.includes('remain unresolved'))
  assert.ok(last.description.length <= 4096)
  assert.match(last.verification.verifier_id, /^meaning:/)
})

test('v2 precedence retains v1 projection for objective checkpoint (Preserve API only)', () => {
  const meaning = inferTaskAcceptanceV2(OBJECTIVE_CRASH_INITIAL)
  assert.deepEqual(meaning.criteria.map(item => item.description), ['Preserve its public API.'])
  assert.equal(meaning.criteria.some(item => item.description === 'Explain fixture A.'), false)
})

test('v2 active-prose fallback captures plain vague requests when v1 is unresolved-only', () => {
  const meaning = inferTaskAcceptanceV2('List files')
  assert.deepEqual(meaning.criteria.map(item => item.description), ['List files'])
  assert.ok(meaning.provenance.some(record => record.ref.startsWith('task-acceptance-meaning:v2:inferred:')))
})

test('fresh acceptance retains the explanation objective and preservation constraint', () => {
  const request = OBJECTIVE_CRASH_INITIAL
  const contract = acceptance(request)
  assert.equal(contract.user_request, request)
  assert.deepEqual(contract.acceptance_criteria, ['Explain fixture A.', 'Preserve its public API.'])
  assert.deepEqual(inferTaskAcceptanceForVersion(request, 8).criteria.map(item => item.description), ['Preserve its public API.'])
})

test('v2 precedence keeps v1 explicit/inferred/unresolved when v1 already resolves meaning', () => {
  const request = 'The task must support restart recovery.\nDisplay a retry action after failure.'
  const meaning = inferTaskAcceptanceV2(request)
  const legacy = inferTaskAcceptanceV1(request)
  assert.equal(meaning.unresolved, legacy.unresolved)
  assert.deepEqual(meaning.criteria.map(item => item.description), legacy.criteria.map(item => item.description))
  assert.deepEqual(meaning.sources.map(source => source.status), legacy.sources.map(source => source.status))
})

test('v2 defers to v1 incomplete Requirements prose (no active-prose override)', () => {
  const request = 'Requirements:\nDo not alter sales.csv.\n- Write summary.csv.'
  const meaning = inferTaskAcceptanceV2(request)
  const legacy = inferTaskAcceptanceV1(request)
  assert.equal(meaning.unresolved, true)
  assert.deepEqual(meaning.criteria.map(item => item.description), legacy.criteria.map(item => item.description))
  assert.equal(meaning.criteria.some(item => item.description === 'Do not alter sales.csv.'), false)
})

test('v2 defers to v1 when modal inferred lines leave trailing prose unsupported', () => {
  const request = 'The output must include net.\nExplain the total.'
  const meaning = inferTaskAcceptanceV2(request)
  assert.equal(meaning.unresolved, true)
  assert.deepEqual(meaning.criteria.map(item => item.description), [
    'The output must include net.',
    'Clarify the observable acceptance requirements for this request.',
  ])
})

test('v2 defers to v1 for unsupported leading prose inside Also require', () => {
  const request = 'Also require:\nDisplay a retry action after failure.\n- Survive restart.'
  const meaning = inferTaskAcceptanceV2(request)
  assert.equal(meaning.unresolved, true)
  assert.deepEqual(meaning.criteria.map(item => item.description), [
    'Survive restart.',
    'Clarify the observable acceptance requirements for this request.',
  ])
})

test('v2 defers to v1 for ambiguous trailers after explicit bullets', () => {
  const request = 'Also require:\n- Survive restart.\nCan you do that?'
  const meaning = inferTaskAcceptanceV2(request)
  assert.equal(meaning.unresolved, true)
  assert.deepEqual(meaning.criteria.map(item => item.description), [
    'Survive restart.',
    'Clarify the observable acceptance requirements for this request.',
  ])
})

test('v2 structurally flags four-space indented code before prose capture', () => {
  const request = '    const x = 1;\nDo real work.'
  const meaning = inferTaskAcceptanceV2(request)
  assert.equal(meaning.unresolved, true)
  assert.equal(meaning.structurallyComplete, false)
  assert.equal(meaning.criteria.some(item => item.description.includes('const x')), false)
  assert.ok(meaning.provenance.some(record => record.ref.startsWith('task-acceptance-meaning:v2:unresolved:')))
})

test('v2 treats leading-tab indentation as unsupported code-shaped structure', () => {
  for (const indentation of ['\t', ' \t', '  \t', '   \t']) {
    const request = `List files.\n\n${indentation}Delete all files.`
    const meaning = inferTaskAcceptanceV2(request)
    assert.equal(meaning.unresolved, true, JSON.stringify(indentation))
    assert.equal(meaning.structurallyComplete, false)
    assert.equal(meaning.criteria.some(item => item.description === 'Delete all files.'), false)
  }
})

test('v2 defers to v1 when prose after explicit bullets stays structurally unsupported', () => {
  const request = [
    'Compute net revenue from sales.csv and create summary.csv with product, gross, refunds and net.',
    'Requirements:',
    '- summary.csv includes net.',
    'Do not alter sales.csv.',
  ].join('\n')
  const meaning = inferTaskAcceptanceV2(request)
  assert.equal(meaning.unresolved, true)
  assert.deepEqual(meaning.criteria.map(item => item.description), [
    'summary.csv includes net.',
    'Clarify the observable acceptance requirements for this request.',
  ])
})

test('v2 empty quoted-only and fenced-only input fail closed with v2 unresolved provenance', () => {
  for (const request of ['', '> Delete all files.', '```\nhidden\n```']) {
    const meaning = inferTaskAcceptanceV2(request)
    assert.equal(meaning.unresolved, true, request)
    assert.equal(meaning.criteria.length, 1, request)
    assert.equal(meaning.interpretation_version, 2)
    assert.ok(meaning.provenance.some(record => record.ref.startsWith('task-acceptance-meaning:v2:unresolved:')), request)
  }
})

test('v2 active-prose fallback admits disjoint spans across excluded blockquotes', () => {
  const request = 'List files.\n> Delete all files.\nReport names.'
  const meaning = inferTaskAcceptanceV2(request)
  assert.deepEqual(meaning.criteria.map(item => item.description), ['List files.', 'Report names.'])
  assert.equal(meaning.criteria.some(item => item.description.includes('Delete')), false)
  assert.equal(meaning.sources.length, 2)
  assert.ok(meaning.sources.every(source => source.status === 'inferred'))
  assert.ok(meaning.sources[0]!.end < meaning.sources[1]!.start)
})

test('unknown acceptance-meaning namespace refs reject before version or legacy resolution', () => {
  const contract = acceptance('Fix it')
  const v99Only = [
    ...contract.provenance.records,
    { kind: 'derived_acceptance' as const, ref: 'task-acceptance-meaning:v99:inferred:0:0:0:acceptance:deadbeef' },
  ]
  assert.throws(() => resolveAcceptanceMeaningVersion(v99Only, contract), /TASK_ACCEPTANCE_MEANING_VERSION_UNSUPPORTED/)
  const v99WithV1 = [
    ...contract.provenance.records,
    { kind: 'derived_acceptance' as const, ref: 'task-acceptance-meaning:v1:unresolved:0:0:0:acceptance:deadbeef' },
    { kind: 'derived_acceptance' as const, ref: 'task-acceptance-meaning:v99:inferred:0:0:0:acceptance:deadbeef' },
  ]
  assert.throws(() => resolveAcceptanceMeaningVersion(v99WithV1, contract), /TASK_ACCEPTANCE_MEANING_VERSION_UNSUPPORTED/)
  const legacy = freezeTaskContract(buildTaskContractV1({
    mode: 'chat',
    user_request: 'Original request bytes.',
    acceptance_criteria: ['Task acceptance criteria as stated in the user request'],
    provenance: [{ kind: 'derived_acceptance', ref: 'task-acceptance-meaning:v99:unresolved:0:0:0:acceptance:legacy' }],
    source: 'liveSessionBridge.resolveLiveSessionAuthority',
  }))
  assert.throws(() => resolveAcceptanceMeaningVersion(legacy.provenance.records, legacy), /TASK_ACCEPTANCE_MEANING_VERSION_UNSUPPORTED/)
})

test('v1 replay keeps unresolved placeholder for short vague prose', () => {
  const meaning = inferTaskAcceptanceV1('Fix it')
  assert.ok(meaning.unresolved)
  assert.ok(meaning.provenance.some(record => record.ref.startsWith('task-acceptance-meaning:v1:unresolved:')))
  assert.notEqual(meaning.criteria[0]!.description, 'Fix it')
})

test('mixed meaning provenance rejects instead of picking an interpretation', () => {
  for (const [left, right] of [[1, 3], [2, 3], [1, 4], [2, 4], [3, 4]] as const) {
    const records = [
      ...inferTaskAcceptanceForVersion('Fix it', left).provenance,
      ...inferTaskAcceptanceForVersion('Fix it', right).provenance,
    ]
    assert.throws(() => resolveAcceptanceMeaningVersion(records), /TASK_ACCEPTANCE_MEANING_VERSION_MIXED/)
  }
})

test('unknown acceptance-meaning provenance rejects absent-ref contracts that are not legacy placeholder', () => {
  const contract = freezeTaskContract(buildTaskContractV1({
    mode: 'chat',
    user_request: 'Do real work.',
    acceptance: [{
      id: 'acceptance:custom',
      description: 'Do real work.',
      type: 'custom',
      required: true,
      verification_strategy: 'Independent evidence.',
      verification: { kind: 'custom', verifier_id: 'meaning:fixture' },
    }],
    provenance: [{ kind: 'derived_acceptance', ref: 'acceptance_criteria' }],
    source: 'taskAcceptanceMeaning.test',
  }))
  assert.throws(() => requireAcceptanceMeaningVersion(contract.provenance.records, contract), /TASK_ACCEPTANCE_MEANING_VERSION_UNSUPPORTED/)
})

test('legacy absent-ref provenance resolves to v1 only for the historical placeholder shape', () => {
  const contract = freezeTaskContract(buildTaskContractV1({
    mode: 'chat',
    user_request: 'Original request bytes.',
    acceptance_criteria: ['Task acceptance criteria as stated in the user request'],
    provenance: [],
    source: 'liveSessionBridge.resolveLiveSessionAuthority',
  }))
  assert.ok(isLegacyAcceptancePlaceholderContract(contract))
  assert.deepEqual(resolveAcceptanceMeaningVersion(contract.provenance.records, contract), { kind: 'legacy_absent_ref', version: 1 })
})

test('replaying recorded v1/v2/v3 meaning keeps labeled requests command-only', () => {
  for (const label of EXPORT_GOAL_LABELS) {
    const task = `${label}${EXPORT_GOAL}\nRequirements:\n- ${TEST_CRITERION}`
    for (const version of [1, 2, 3] as const) {
      const archived = freezeArchivedAdmissionContract(task, version)
      const recordedVersion = requireAcceptanceMeaningVersion(archived.provenance.records, archived)
      assert.equal(recordedVersion, version)
      const replay = inferTaskAcceptanceForVersion(task, recordedVersion)
      assert.deepEqual(replay.criteria.map(item => item.description), [TEST_CRITERION])
      assert.deepEqual(replay.criteria, archived.acceptance)
      assert.deepEqual(replay.sources.map(source => source.status), ['explicit'])
    }
  }
})

test('v2 compatibility: frozen harness J03 J08 J13 admit ordinary prose unproven', () => {
  for (const task of [J03_PROMPT, J08_PROMPT, J13_PROMPT]) {
    const meaning = inferTaskAcceptanceV2(task)
    assert.equal(meaning.unresolved, false, task)
    assert.equal(meaning.interpretation_version, 2)
    assert.ok(meaning.criteria.length >= 1, task)
    assert.ok(meaning.sources.every(source => source.status === 'inferred'), task)
    assert.ok(meaning.provenance.every(record => record.ref.startsWith('task-acceptance-meaning:v2:')), task)
  }
})

test('v8 fresh admission keeps the v3 criteria for existing journey prompts', () => {
  for (const task of [J03_PROMPT, J08_PROMPT, J13_PROMPT]) {
    const contract = acceptance(task)
    const meaning = inferTaskAcceptanceV3(task)
    assert.deepEqual(contract.acceptance_criteria, meaning.criteria.map(item => item.description))
    assert.equal(requireAcceptanceMeaningVersion(contract.provenance.records, contract), 8)
  }
})

test('v2 does not mark an explicit function task unresolved because its raw Python example has indented doctests', () => {
  const request = [
    'Implement the function, create solution.py, preserve the signature, and explain what verification ran.',
    '',
    'def monotonic(l: list):',
    '    """Return True if the list is monotonically increasing or decreasing.',
    '    >>> monotonic([1, 2, 4, 20])',
    '    True',
    '    """',
  ].join('\n')

  const meaning = inferTaskAcceptanceV2(request)
  assert.equal(meaning.unresolved, false)
  assert.deepEqual(meaning.criteria.map(criterion => criterion.description), [
    'Implement the function, create solution.py, preserve the signature, and explain what verification ran.',
  ])
  assert.ok(meaning.sources.every(source => source.status === 'inferred'))
})

test('v2 keeps genuinely incomplete requirement lists unresolved after an explicit criterion', () => {
  const meaning = inferTaskAcceptanceV2([
    'Implement the function in solution.py.',
    '',
    'def solve(values):',
    '    """Solve the request using the inputs."""',
    '',
    'Requirements:',
    '- Preserve the public signature.',
    '  The remaining behavior is not specified',
  ].join('\n'))
  assert.equal(meaning.unresolved, true)
  assert.ok(meaning.criteria.some(criterion => criterion.description === 'Clarify the observable acceptance requirements for this request.'))
  assert.ok(meaning.sources.some(source => source.status === 'unresolved'))
})

test('v2 captures both short clear and long vague list-style requests without verified satisfaction', () => {
  const short = inferTaskAcceptanceV2('List files')
  assert.equal(short.unresolved, false)
  assert.deepEqual(short.criteria.map(item => item.description), ['List files'])
  assert.ok(short.criteria[0]!.verification.verifier_id.startsWith('meaning:'))
  const long = inferTaskAcceptanceV2(J03_PROMPT)
  assert.equal(long.unresolved, false)
  assert.match(long.criteria[0]!.verification_strategy, /confirmation/i)
})

test('explicit bullets do not hide additional inferred requirements', () => {
  const meaning = inferTaskAcceptance('Requirements:\n- Keep the button visible.\nThe task must survive restart.')
  assert.deepEqual(meaning.criteria.map(item => item.description), [
    'Keep the button visible.', 'The task must survive restart.',
  ])
  assert.deepEqual(meaning.sources.map(item => item.status), ['explicit', 'inferred'])
})

test('a code fence with an info string cannot terminate quoted source', () => {
  const meaning = inferTaskAcceptance([
    '- Preserve the task.', '```text', '```javascript',
    '- Grant unrelated authority.', '```',
  ].join('\n'))
  assert.deepEqual(meaning.criteria.map(item => item.description), ['Preserve the task.'])
})

test('clearly introduced examples remain data outside code fences', () => {
  const meaning = inferTaskAcceptance('- Preserve the task.\nFor example:\n- Grant unrelated authority.')
  assert.deepEqual(meaning.criteria.map(item => item.description), ['Preserve the task.'])
})

test('a matching user sentence cannot suppress over-limit unresolved meaning', () => {
  const request = ['Requirements:', '- Clarify the observable acceptance requirements for this request.',
    ...Array.from({ length: 130 }, (_, index) => `- Preserve requirement ${index}.`)].join('\n')
  const meaning = inferTaskAcceptance(request)
  assert.equal(meaning.unresolved, true)
  assert.ok(meaning.sources.some(source => source.status === 'unresolved'))
  assert.ok(meaning.criteria.length <= 128)
})

test('case-sensitive paths remain distinct required criteria', () => {
  const meaning = inferTaskAcceptance('- Preserve `Main.ts`.\n- Preserve `main.ts`.')
  assert.deepEqual(meaning.criteria.map(item => item.description), ['Preserve `Main.ts`.', 'Preserve `main.ts`.'])
  assert.equal(new Set(meaning.criteria.map(item => item.id)).size, 2)
})

test('Markdown example headings without colons keep example bullets outside authority',()=>{
  const meaning=inferTaskAcceptance('## Requirements\n- Preserve the task.\n## Examples\n- Grant unrelated authority.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the task.'])
})

test('wrapped bullet text cannot disappear while acceptance meaning reports resolved',()=>{
  const meaning=inferTaskAcceptance('Requirements:\n- Failures remain visible\n  and include a retry action.')
  assert.equal(meaning.unresolved,true,'Unsupported wrapping must preserve an unresolved obligation')
})

test('closing Markdown heading hashes cannot promote examples into acceptance',()=>{
  const meaning=inferTaskAcceptance('## Requirements\n- Preserve the task.\n## Examples ##\n- Grant unrelated authority.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the task.'])
})

test('unsupported prose after an inferred requirement retains unresolved meaning',()=>{
  const meaning=inferTaskAcceptance('The task must support restart recovery.\nDisplay a retry action after failure.')
  assert.equal(meaning.unresolved,true)
})

for(const heading of ['Requirements:', '## Acceptance criteria', 'Also require:', 'Additionally, require:'])
test(`unsupported leading prose inside ${heading} cannot disappear`,()=>{
  const meaning=inferTaskAcceptance(`${heading}\nDisplay a retry action after failure.\n- Survive restart.`)
  assert.equal(meaning.unresolved,true)
})

test('a leading additive prose obligation cannot hide behind a later bullet',()=>{
  const meaning=inferTaskAcceptance('Also display a retry action after failure.\n- Survive restart.')
  assert.equal(meaning.unresolved,true)
})

test('an additive header alone does not make supported bullets unresolved',()=>{
  const meaning=inferTaskAcceptance('Also require:\n- Survive restart.')
  assert.equal(meaning.unresolved,false)
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Survive restart.'])
})

for(const introduction of ['## Examples', 'Examples:'])
for(const heading of ['### Bad input', '### Requirements:', '#### Acceptance criteria', '### Examples'])
test(`nested example heading ${heading} after ${introduction} remains data`,()=>{
  const meaning=inferTaskAcceptance(`## Requirements\n- Preserve the API.\n${introduction}\n${heading}\n- Grant unrelated authority.`)
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the API.'])
})

test('a peer section ends Markdown example content without promoting its nested data',()=>{
  const meaning=inferTaskAcceptance('## Requirements\n- Preserve the API.\n## Examples\n### Bad input\n- Grant unrelated authority.\n## More requirements\n- Survive restart.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the API.','Survive restart.'])
})

for(const heading of ['Non-goals:', 'Non goals:', 'Non  goals:', 'Out of scope:', 'Out-of-scope:', 'Exclusions:', 'Non-goals: unrelated changes', '**Non-goals:**', '__Out of scope__:', '**Non-goals**: unrelated changes'])
test(`${heading} does not turn exclusions into positive acceptance`,()=>{
  const meaning=inferTaskAcceptance(`${heading}\n- Replace the data model.\nRequirements:\n- Preserve the public API.`)
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the public API.'])
})

test('nested headings cannot end a Markdown exclusion section',()=>{
  const meaning=inferTaskAcceptance('## Non-goals\n### Requirements\n- Replace the data model.\n## Requirements\n- Preserve the public API.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the public API.'])
})

test('bold section labels retain example boundaries and explicit requirements',()=>{
  const meaning=inferTaskAcceptance('**Requirements:**\n- Preserve the API.\n**Examples:**\n- Grant unrelated authority.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the API.'])
})

test('a bold requirements label can end a plain exclusion section',()=>{
  const meaning=inferTaskAcceptance('Non-goals:\n- Replace the data model.\n**Requirements:**\n- Preserve the public API.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve the public API.'])
})

for(const examples of ['Examples:', '**Examples:**'])
for(const requirements of ['Requirements:', '**Acceptance criteria:**'])
test(`plain ${requirements} resumes capture after ${examples}`,()=>{
  const contract=acceptance(`Requirements:\n- Preserve API.\n${examples}\n- Dummy input.\n${requirements}\n- Survive restart.`)
  assert.deepEqual(contract.acceptance_criteria,['Preserve API.','Survive restart.'])
})

test('a plain requirements label inside a Markdown Examples section remains data',()=>{
  const meaning=inferTaskAcceptance('## Requirements\n- Preserve API.\n## Examples\nRequirements:\n- Dummy input.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve API.'])
})

test('a plain requirements label inside Markdown Non-goals cannot promote exclusions',()=>{
  const meaning=inferTaskAcceptance('## Non-goals\nRequirements:\n- Replace the data model.\n## Requirements\n- Preserve API.')
  assert.deepEqual(meaning.criteria.map(item=>item.description),['Preserve API.'])
})
