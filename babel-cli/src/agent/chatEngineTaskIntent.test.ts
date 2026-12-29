import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyChatTaskIntent, isIndependentReplyRequest, isStandaloneSalutation } from './chatEngineTaskIntent.js'
import { beginUserSubmission } from './turnRuntime.js'
import { analyzeTaskShape, hasExplicitEditDenial, requestsImplementation, resolveTaskShape } from '../config/chatTaskClass.js'

test('general capability questions are distinct from requests for project evidence', () => {
  for (const text of ['How can you help me?', 'What can Babel do?', 'What are your capabilities?', 'Who are you?'])
    assert.equal(isIndependentReplyRequest(text), true, text)
  for (const text of ['Who are you fixing this for?', 'What can you do here?', 'How can you help me debug?',
    'What can you do? Run tests.', 'What can you help me with in this project?', 'Can you help me with it?', 'OK'])
    assert.equal(isIndependentReplyRequest(text), false, text)
})

test('only standalone greetings can omit optional project preparation', () => {
  for (const text of ['hello?', '你好！', 'こんにちは', 'مرحبا', 'Thanks.']) {
    assert.equal(isStandaloneSalutation(text), true, text)
  }
  for (const text of ['ok', '?', 'continue', 'yes', 'hello, fix login', 'thanks, rerun the tests', '你好，请修复登录']) {
    assert.equal(isStandaloneSalutation(text), false, text)
  }
})

test('keeps evidence and read-only directives from granting execution authority', () => {
  for (const task of [
    'fix this without editing files',
    'review the repair module and report findings',
    'read the code and explain the failure',
    'inspect this without changing files: ```typescript\nconst fix = true\n```',
  ])
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
})

test('recognizes actionable work attached to a greeting or review request', () => {
  for (const task of [
    'hi — fix the bug',
    'review and fix it',
    'review the auth module and fix any bugs',
    'run npm test',
    'create a helper',
  ]) {
    assert.equal(classifyChatTaskIntent(task), 'execute', task)
  }
  for (const task of ['hello!', 'thanks', '?', '...']) {
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
  }
})

test('routes an exact foreground command for execution even when a requirement repeats it', () => {
  for (const command of ['node tools/export.mjs', 'node --test test.mjs']) {
    const request = `Run \`${command}\`.\nRequirements:\n- \`${command}\` must pass.`
    const shape = resolveTaskShape(request)
    if (command === 'node --test test.mjs') {
      assert.equal(shape.operation, 'READ_ONLY')
      assert.deepEqual(shape.verificationOnly, [command])
    } else assert.equal(shape.operation, 'MUTATING', request)
    assert.equal(requestsImplementation(request), false)
    assert.equal(resolveTaskShape(request, 'READ_ONLY').operation, 'READ_ONLY')
    assert.equal(resolveTaskShape(`${request}\nDo not edit files.`).operation, 'READ_ONLY')
  }
  assert.equal(resolveTaskShape('Explain how to run `node tools/export.mjs`.').operation, 'READ_ONLY')
  assert.equal(resolveTaskShape('Run `node tools/export.mjs && echo ok`.').operation, 'READ_ONLY')
  assert.equal(resolveTaskShape('Run `node tools/export.mjs`.\nDo not run commands.').operation, 'READ_ONLY')
  assert.equal(resolveTaskShape('Run `node tools/export.mjs`.\nDo not run tests.').operation, 'MUTATING')
  assert.equal(resolveTaskShape('Run `node --test test.mjs`.\nDo not run tests.').operation, 'READ_ONLY')
  for (const request of [
    'Inspect the repository.\nRun `node tools/export.mjs`.',
    'Inspect the repository.\nRequirements:\n- Run `node tools/export.mjs`.',
    'Explain the inputs.\nRun `node tools/export.mjs`.',
  ]) {
    assert.equal(resolveTaskShape(request).operation, 'HYBRID', request)
    assert.equal(classifyChatTaskIntent(request), 'execute')
  }
})

test('implementation with a third-party dependency constraint retains mutation intent', () => {
  const task = 'Implement the requested function. Create solution.py. Do not add third-party dependencies.'
  assert.equal(classifyChatTaskIntent(task), 'execute')
  assert.equal(resolveTaskShape(task).operation, 'HYBRID')
  assert.equal(classifyChatTaskIntent('Do not add third-party dependencies.'), 'explain')
  assert.equal(classifyChatTaskIntent('Implement the function. Do not edit files.'), 'explain')
})

test('scoped artifact exclusions retain actionable intent without weakening global denials', () => {
  const task = [
    'Fix the production normalizer and run npm test to verify the existing suite.',
    'Do not add tests or change other files. Do not create hidden tests.',
  ].join(' ')
  assert.equal(hasExplicitEditDenial(task), false)
  assert.equal(classifyChatTaskIntent(task), 'execute')
  assert.equal(resolveTaskShape(task).operation, 'HYBRID')

  for (const denial of [
    'Do not add tests or change other files.',
    'Fix the normalizer. Do not create hidden tests or edit files.',
    'Fix the normalizer. Do not create hidden tests. Do not modify any files.',
  ]) {
    assert.equal(classifyChatTaskIntent(denial), 'explain', denial)
    assert.equal(resolveTaskShape(denial).operation, 'READ_ONLY', denial)
  }

  const unrelatedCommand = 'Fix total.js. Do not add tests or change other files, and run rm -rf /.'
  assert.equal(classifyChatTaskIntent(unrelatedCommand), 'explain')
  assert.equal(resolveTaskShape(unrelatedCommand).operation, 'READ_ONLY')
})

test('scoped exclusion followed by a verification command keeps the denial clause scoped', () => {
  const task = 'Fix discountedTotal. Do not add tests or change other files, and run npm test to verify.'
  assert.equal(classifyChatTaskIntent(task), 'execute')
  assert.equal(resolveTaskShape(task).operation, 'HYBRID')
})

test('whitespace-only gaps cannot truncate scoped edit denials', () => {
  for (const task of [
    `Do not add${' '.repeat(96)}tests or change other files.`,
    `Explain the normalizer. Do not add${' '.repeat(96)}tests or change other files.`,
    `Explain the normalizer. Do not change${' '.repeat(96)}other files.`,
  ]) {
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
    assert.equal(resolveTaskShape(task).operation, 'READ_ONLY', task)
  }
  assert.equal(classifyChatTaskIntent(`Fix the normalizer. Do not add${' '.repeat(96)}tests or edit files.`), 'explain')
  assert.equal(classifyChatTaskIntent(`Fix the normalizer. Do not add${' '.repeat(96)}tests or change other files. Do not modify any files.`), 'explain')
})

test('scoped regression and safety preservation clauses retain explicit repair intent', () => {
  for (const objects of ['regression tests or unrelated code',
    'the regression tests, permissions, verification gates, dependencies, or unrelated code',
    'regression tests, permission or verification gates, provider accounting, dependencies, or unrelated code']) {
    const constraint = `Do not change ${objects}.`
    assert.equal(classifyChatTaskIntent(`Fix the implementation. ${constraint}`), 'execute', objects)
    assert.equal(classifyChatTaskIntent(constraint), 'explain', objects)
    assert.equal(classifyChatTaskIntent(`Explain the failure. ${constraint}`), 'explain', objects)
    assert.equal(classifyChatTaskIntent(`Fix the implementation. ${constraint} Do not edit files.`), 'explain', objects)
    assert.equal(classifyChatTaskIntent(`Inspect the source. ${constraint}\n\`\`\`\nfix the implementation\n\`\`\``), 'explain', objects)
  }
})

test('scoped prohibitions and fenced repair examples alone stay read-only', () => {
  for (const example of ['~~~\nfix the implementation\n~~~', '~~~\nfix the implementation',
    '~~~text~~~\nfix the implementation\n~~~',
    '````text\n```\nfix the implementation\n```\n````',
    '~~~~text\n~~~\nfix the implementation\n~~~\n~~~~',
    '```text\nliteral ``` marker\nfix the implementation\n```']) {
    const task = `Do not modify permissions.\n${example}`
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
    assert.equal(classifyChatTaskIntent(`Fix src/main.js. ${task}`), 'execute', task)
  }
})

test('Markdown boundaries cannot hide denials or create repair intent', () => {
  for (const example of ['```text\n\t```\nfix the implementation\n```',
    '```text\n> ```\nfix the implementation\n```',
    '> ```text\n> fix the implementation\n> ```',
    '- ```text\n  fix the implementation\n  ```',
    '```text\rliteral ``` marker\rfix the implementation\r```']) {
    assert.equal(classifyChatTaskIntent(`Inspect source. Do not modify permissions.\n${example}`), 'explain', example)
  }
  assert.equal(classifyChatTaskIntent('Fix main.js. Example: ```\nsample\n``` Do not edit files.'), 'explain')
  assert.equal(classifyChatTaskIntent('Explain this example.\n> ```text\n> sample\n> ```\nFix main.js.'), 'execute')
})

test('HTML wrappers neither expose fenced repair examples nor hide prose denials', () => {
  for (const [open, close] of [['<pre>', '</pre>'], ['<!--', '-->'], ['<div>', '</div>']]) {
    const example = `${open}\n\`\`\`text\nfix the implementation\n\`\`\`\n${close}`
    assert.equal(classifyChatTaskIntent(`Inspect source. Do not modify permissions.\n\n${example}`), 'explain', open)
    assert.equal(classifyChatTaskIntent(`Fix main.js.\n${example}\n${open}Do not edit files.${close}`), 'explain', open)
  }
})

test('ordinary quoted path constraints retain their scope alongside fenced examples', () => {
  for (const quote of ['`', '``']) {
    // The existing object grammar admits one quoting delimiter, not two.
    const expected = quote.length === 1 ? 'execute' : 'explain'
    const plain = `Fix main.js. Do not edit ${quote}main.test.js${quote}.`
    assert.equal(classifyChatTaskIntent(plain), expected, quote)
    assert.equal(classifyChatTaskIntent(`${plain}\n\`\`\`text\nsample\n\`\`\``), expected, quote)
  }
})

test('formatting cannot manufacture a fence that hides a global denial', () => {
  const task = 'Fix main.js. ~**~**~ Do not edit files.\n```text\nsample\n```'
  assert.equal(classifyChatTaskIntent(task), 'explain')
})


test('coordinated repair predicates accept ordinary nouns and paths without turning topics into commands',()=>{
  for(const task of ['Review parser.js and fix bugs.','Explain the failure and fix parser.js.',
    'Review authentication and repair login.','Explain caching and resolve races.'])
    assert.equal(classifyChatTaskIntent(task),'execute',task)
  for(const task of ['Explain add and remove behavior','Review add and remove behavior in list.js',
    'Explain fix and repair behavior','Explain how to fix bugs and repair parser.js.',
    'Review parser.js and fix bugs. Do not edit files.'])
    assert.equal(classifyChatTaskIntent(task),'explain',task)
})


for(const edit of ['update documentation','add validation','remove dead code','refactor parser.js',
  'change defaults','write logs','create helpers','modify configuration','rename exports','replace delimiters'])
test(`a coordinated ${edit} request retains explicit change intent`,()=>{
  const task='Review parser.js and '+edit+'.'
  assert.equal(classifyChatTaskIntent(task),'execute')
  assert.equal(analyzeTaskShape(task).operation,'HYBRID')
})

test('ordinary API names in coordinated topics do not grant edits',()=>{
  for(const task of ['Explain read and write semantics','Review get and remove behavior',
    'Explain how to update documentation and remove dead code.']){
    assert.equal(classifyChatTaskIntent(task),'explain',task)
    assert.equal(analyzeTaskShape(task).operation,'READ_ONLY',task)
  }
})

test('API topics preserve later coordinated edit requests', () => {
  for (const topic of ['Review add and remove behavior in list.js',
    'Explain read and write semantics', 'Review get and remove behavior']) {
    for (const edit of ['update documentation', 'add validation', 'remove dead code',
      'refactor parser.js', 'change defaults', 'write logs', 'create helpers',
      'modify configuration', 'rename exports', 'replace delimiters']) {
      const task = `${topic} and ${edit}.`;
      assert.equal(classifyChatTaskIntent(task), 'execute', task);
      assert.equal(analyzeTaskShape(task).operation, 'HYBRID', task);
      const denied = `${task} Do not edit files.`;
      assert.equal(classifyChatTaskIntent(denied), 'explain', denied);
      assert.equal(resolveTaskShape(denied).operation, 'READ_ONLY', denied);
    }
  }
})

test('explicit multi-file repair and mixed read-only directives retain their scopes', () => {
  const task = 'The greeting helpers lowercase names. Fix normalize.js and update greet.js.'
  assert.notEqual(resolveTaskShape(task).operation, 'READ_ONLY')
  assert.equal(classifyChatTaskIntent(task), 'execute')
  assert.equal(resolveTaskShape(task, 'READ_ONLY').operation, 'READ_ONLY')
  assert.equal(resolveTaskShape(`${task} Do not edit files.`).operation, 'READ_ONLY')
})

test('later imperative words in advice, evidence and read-only topics grant no edit authority', () => {
  for (const task of [
    'The parser drops part of the label. Make sure your explanation describes the output.',
    'The parser drops records. Explain how to make it retain trailing input.',
    'The report mixes priorities. Should we sort the entries by severity?',
    'Review the helper and make sure the explanation is clear.',
    'Review this example:\n```text\nThe output is unordered. Sort the results by date.\n```',
    'The search output is unordered. Do not sort the results.',
    'Explain the following build error. Make is not installed.',
    'Explain how to sort values. Order matters in this algorithm.',
    'Summarize this build log. Make: *** Error 1',
    'Explain the test output. Make sure your answer is clear.',
    'Explain the test output. Make the explanation clear.',
    'Explain the test output. Make sure to mention the failure.',
    'Explain the API. Make sure you include examples.',
    'Explain the test output. Make it concise.',
    'The build failed. Explain the output. Make it concise.',
    'The API is confusing. Explain the behavior. Make sure you include examples.',
    'Explain this quoted command: "The output is unordered. Sort the results by date."',
    "Explain this quoted command: 'The output is unordered. Sort the results by date.'",
    'The documentation says `The output is unordered. Sort the results by date.`',
  ]) assert.equal(resolveTaskShape(task).operation, 'READ_ONLY', task)
})

function admit(userInput: string, operation?: 'CHANGE' | 'READ_ONLY') {
  return beginUserSubmission({ userInput, projectRoot: '/repo', classifyIntent: classifyChatTaskIntent, operation })
}

test('ordinary product capabilities reach the same submission path as explicit implementation', () => {
  for (const request of [
    'Let the team download the orders they’re looking at.',
    "Please let the team download the orders they're looking at. Run the project tests.",
    'Could you please let staff filter the queue by owner?',
    'Allow customers to bookmark products.',
    'Let the team preview uppercase labels and accurate sums.',
    'Could you please make it possible for staff to download their reports?',
    'Enable CSV downloads for the current view.',
    'I want the team to be able to download the visible rows.',
    'We need users to be able to sort invoices.',
    'Members should be able to share a playlist.',
    'Make it possible for customers to bookmark products.',
    'Implement invoice sorting.',
  ]) {
    const state = admit(request)
    assert.equal(classifyChatTaskIntent(request), 'execute', request)
    assert.equal(state.taskIntent, 'execute', request)
    assert.equal(state.effectiveOperation, 'MUTATING', request)
    assert.equal(state.taskText, request)
    assert.equal(admit(request, 'READ_ONLY').effectiveOperation, 'READ_ONLY', request)
  }
})

test('feature topics, evidence, and conversational let phrases stay read-only', () => {
  for (const request of [
    'How would we let the team download the visible rows?',
    'Research how to add downloads and recommend a design.',
    'Suggest a way to enable CSV downloads.',
    'Could we let users export this list?',
    'Let me know if we can add downloads.',
    'Let me see the code.',
    'Let the team know how to download the orders.',
    'Read these requirements: Add a CSV download.',
    'Can we let users download and add comments?',
    'Plan how to let users filter invoices.',
    'Do not let users add notes.',
    'Let us discuss how to enable downloads.',
    '“Let the team download the orders they’re looking at.”',
    '"Add an export button."',
    'The ticket says “Add downloads and update the toolbar.”',
    'Review this requirement: “Let users sort results and add filters.”',
    'Review this ticket: `Add filters and remove the old button.`',
    '> Add a download button.',
    'Inspect src/enable.ts and docs/let.md.',
    'Example: Let users filter reports.',
    'Do not let users download the results.',
  ]) {
    const state = admit(request)
    assert.equal(state.effectiveOperation, 'READ_ONLY', request)
    assert.equal(state.taskIntent, 'explain', request)
    assert.equal(classifyChatTaskIntent(request), 'explain', request)
  }
})

test('preserving an application selection does not turn a feature request into inspection', () => {
  const request = 'Let me download the visible assets without changing which assets I’ve already selected.'
  const defaultChat = (userInput: string, operation?: 'READ_ONLY' | 'CHANGE') =>
    beginUserSubmission({ userInput, projectRoot: '/repo', operation, scopeAppSelection: true })
  const state = defaultChat(request)
  assert.equal(state.taskIntent, 'execute')
  assert.equal(state.effectiveOperation, 'HYBRID')
  assert.equal(state.taskText, request)
  assert.equal(classifyChatTaskIntent(request, true), 'execute')
  assert.equal(classifyChatTaskIntent(request), 'explain')
  assert.equal(resolveTaskShape(request).operation, 'READ_ONLY')
  assert.equal(admit(request).effectiveOperation, 'READ_ONLY')
  assert.equal(defaultChat(request, 'READ_ONLY').effectiveOperation, 'READ_ONLY')
  assert.equal(defaultChat(`${request} Do not edit files.`, 'CHANGE').effectiveOperation, 'READ_ONLY')
  assert.equal(defaultChat('Let me download the visible assets without changing which files I’ve already selected.').effectiveOperation, 'READ_ONLY')
  assert.equal(defaultChat('Let me download the visible assets without changing which assets I selected or any files.').effectiveOperation, 'READ_ONLY')
  assert.equal(defaultChat('Explain how to download the visible assets without changing which assets I’ve already selected.').effectiveOperation, 'READ_ONLY')
  assert.equal(defaultChat('Download the visible assets without changing which assets I’ve already selected.').effectiveOperation, 'READ_ONLY')
})

test('Default Chat distinguishes product selections from repository restrictions', () => {
  const request = (noun: string) => `Let me download the visible ${noun} without changing which ${noun} I selected.`
  const admitSelection = (userInput: string) =>
    beginUserSubmission({ userInput, projectRoot: '/repo', scopeAppSelection: true }).effectiveOperation
  for (const noun of ['orders', 'products', 'invoices', 'photos', 'customers', 'playlist tracks', 'cart items']) {
    const task = request(noun)
    assert.equal(admitSelection(task), 'HYBRID', task)
    assert.equal(admitSelection(task + ' Do not edit files.'), 'READ_ONLY', task)
    assert.equal(resolveTaskShape(task).operation, 'READ_ONLY', task)
  }
  for (const noun of ['files', 'source files', 'configuration files', 'tests', 'scripts', 'orders or files']) {
    assert.equal(admitSelection(request(noun)), 'READ_ONLY', noun)
  }
})

test('global edit denials narrow even explicit change requests, scoped exclusions keep their target', () => {
  for (const request of [
    'Don’t edit any files. Explain how to add an export button.',
    "Don't edit any files. Let users download their invoices.",
    'Let users download their invoices. Don’t modify or write any files.',
    'Let users export results. No edits.',
    'Let users export results. No code changes please.',
    'Let users export results without any edits.',
    'Let users export results. Explain only.',
    'Let the team download the data. Just explain how.',
    'Let users export results. Don’t make any changes.',
    'Dry run only. Add a filter.',
    'Read only. Investigate then fix sorting.',
    'Inspect then implement the feature. Do not edit files.',
    'Don’t edit files. The ticket says “inspect then fix it”.',
  ]) {
    assert.equal(hasExplicitEditDenial(request), true, request)
    assert.equal(classifyChatTaskIntent(request), 'explain', request)
    for (const operation of [undefined, 'CHANGE'] as const) {
      const state = admit(request, operation)
      assert.equal(state.effectiveOperation, 'READ_ONLY', request)
      assert.equal(state.taskIntent, 'explain', request)
    }
  }
  const request = 'Let users export rows. Don’t change `src/CaseSensitive.ts` or tests.'
  assert.equal(admit(request).effectiveOperation, 'HYBRID')
  assert.equal(admit(request).taskText, request)
  assert.equal(admit('Review this without changing anything, then fix the bug.').effectiveOperation, 'HYBRID')
})

test('continued and replayed operations respect explicit denials without reclassifying old goals', () => {
  const previous = admit('Let staff download the reports.')
  const input = { userInput: 'Don’t edit any files.', projectRoot: '/repo', classifyIntent: classifyChatTaskIntent }
  for (const state of [
    beginUserSubmission({ ...input, previous, continueTask: true }),
    beginUserSubmission({ ...input, replayOperation: 'MUTATING' }),
  ]) {
    assert.equal(state.effectiveOperation, 'READ_ONLY')
    assert.equal(state.taskIntent, 'explain')
  }
  assert.equal(beginUserSubmission({ ...input, userInput: previous.taskText, replayOperation: 'legacy' }).effectiveOperation, 'READ_ONLY')
})

test('noun prohibitions narrow a requested feature unless they protect a specific artifact', () => {
  const goal = 'Let the team download the orders they’re looking at.'
  for (const restriction of [
    'No edits to files.', 'No file modifications.', 'No edits to the repo.',
    'No writes to disk.', 'Don’t make any file modifications.', 'No code edits or file changes.',
    'No edits to tests or files.', 'Without making any changes to the project.',
  ]) {
    const request = goal + ' ' + restriction
    assert.equal(hasExplicitEditDenial(request), true, request)
    assert.equal(admit(request).effectiveOperation, 'READ_ONLY', request)
    assert.equal(admit(request, 'CHANGE').effectiveOperation, 'READ_ONLY', request)
    assert.equal(classifyChatTaskIntent(request), 'explain', request)
  }
  for (const restriction of [
    'No changes to dependencies.', 'No edits to `CaseSensitive.test.ts`.',
    'Don’t make changes to package scripts or tests.',
  ]) {
    const request = goal + ' ' + restriction
    assert.equal(hasExplicitEditDenial(request), false, request)
    assert.equal(admit(request).effectiveOperation, 'HYBRID', request)
    assert.equal(admit(restriction).effectiveOperation, 'READ_ONLY', restriction)
  }
})

test('non-operative examples and open choices are not requested capabilities', () => {
  for (const request of [
    'Let users download files (example only).',
    'Let users add rows (not required).',
    'Enable or disable downloads?',
    'Enable downloads or keep them off?',
  ]) {
    assert.equal(admit(request).effectiveOperation, 'READ_ONLY', request)
    assert.equal(classifyChatTaskIntent(request), 'explain', request)
  }
  assert.equal(admit('Could you enable CSV downloads?').effectiveOperation, 'MUTATING')
})

test('opening capability labels preserve scope and do not activate examples or open choices', () => {
  const checks = '\nRequirements:\n- `npm test` must pass.'
  for (const label of ['', 'Goal: ', '**Goal:** ', 'Objective: ', '**Objective:** ', 'Feature request: ']) {
    const request = label + 'Let users download their orders.' + checks
    assert.equal(admit(request).effectiveOperation, 'MUTATING', request)
    assert.equal(admit(request).taskText, request)
    assert.equal(admit(request, 'READ_ONLY').effectiveOperation, 'READ_ONLY')
    assert.equal(admit(request + '\nDon’t edit files.', 'CHANGE').effectiveOperation, 'READ_ONLY')
    assert.equal(resolveTaskShape(request, 'AUTO', false).operation, 'READ_ONLY')
    for (const example of [
      'Enable or disable downloads?',
      'Let users download files (example only).',
      'Let users add rows (not required).',
      'Let users filter rows (example only; not required).',
      'Make it possible for users to download files (example only).',
      'Make it possible for users to export CSV (not required).',
      'Make it possible for users to download or leave that out?',
      'I want staff to be able to sort rows (example only).',
      'Let me see the code.',
    ]) {
      for (const text of [label + example, label + example + checks]) {
        assert.equal(admit(text).effectiveOperation, 'READ_ONLY', text)
        assert.equal(classifyChatTaskIntent(text), 'explain', text)
      }
    }
  }
  for (const context of ['    ', '> ', 'Examples:\n', '## Context\n', 'Review this:\n']) {
    const request = context + 'Goal: Let users download their orders.' + checks
    assert.equal(admit(request).effectiveOperation, 'READ_ONLY', request)
  }
  assert.equal(admit('Goal: Make sure your explanation is clear.').effectiveOperation, 'READ_ONLY')
  assert.equal(admit('Let users download files (example only).\nFix the parser.').effectiveOperation, 'MUTATING')
})

test('a named output request survives project context and preserves original file names', () => {
  for (const request of [
    'We have a monthly inventory extract. Make region-counts.csv with totals for each region.',
    'The source is Bookings.tsv. Please make `reports/By-Week.tsv` for the reservations team.',
    'Merge the payments with invoices and give me a balance-report.csv for each customer.',
    'Join the stops to route IDs, then give me a routes.json with every stop.',
    'Group completed tasks by owner and give me an owners.csv with counts.',
  ]) {
    assert.equal(classifyChatTaskIntent(request), 'execute', request)
    const initial = admit(request)
    assert.equal(initial.taskIntent, 'execute', request)
    assert.notEqual(initial.effectiveOperation, 'READ_ONLY', request)
    assert.equal(initial.taskText, request)
    assert.equal(admit(request, 'READ_ONLY').effectiveOperation, 'READ_ONLY')
    assert.equal(admit(request + ' Don’t write any files.', 'CHANGE').effectiveOperation, 'READ_ONLY')
    const resume = (userInput: string, previous: typeof initial) =>
      beginUserSubmission({ userInput, previous, projectRoot: '/repo', classifyIntent: classifyChatTaskIntent })
    const status = resume('status?', initial)
    assert.equal(status.effectiveOperation, 'READ_ONLY')
    assert.equal(resume('continue', status).effectiveOperation, initial.effectiveOperation)
  }
})

test('a desired software behavior plus an explicit repair request does not require magic verbs', () => {
  for (const request of [
    'We now ship to Canada and the checkout CLI should accept Canadian addresses. Could you get the postal code handling right throughout checkout? Run the project tests.',
    'The importer should support tabs. Please get tab-separated inputs working.',
    'The API needs to handle discounts. Can you get the invoice totals right?',
  ]) {
    assert.equal(classifyChatTaskIntent(request), 'execute', request)
    assert.equal(admit(request).effectiveOperation, 'MUTATING', request)
    assert.equal(admit(request, 'READ_ONLY').effectiveOperation, 'READ_ONLY')
    assert.equal(admit(request + ' Do not edit files.', 'CHANGE').effectiveOperation, 'READ_ONLY')
    assert.equal(resolveTaskShape(request, 'AUTO', false).operation, 'READ_ONLY')
  }
})

test('context, examples, commands and questions alone do not request a project outcome', () => {
  for (const request of [
    'Explain how to make a regions.csv from the spreadsheet.',
    'Can you research how to join the two tables and give me a summary.csv?',
    'How can I make weekly.tsv from logs?',
    'The report says “Merge the exports and give me a weekly.csv with totals.”',
    'Review this ticket: "The inputs are separate. Make weekly.csv for the team."',
    'Review this request:\nMake prices.csv for next week.',
    'Research these instructions. Make prices.csv for next week.',
    'This is an example:\nMake prices.csv for next week.',
    'A customer said “The source is orders.tsv.\nMake next-week.csv with the totals.”',
    'The table is local. Make prices.csv (example only; not required).',
    'Do not make any files. Merge the records and give me a prices.csv',
    'Merge the records and give me a prices.csv without generating any new files.',
    'Merge the records and give me a prices.csv. Do not produce any files.',
    'Merge the records and give me a prices.csv without making files.',
    'The source is regions.tsv. Make the explanation concise.',
    'The source is regions.tsv. Make sure your response mentions totals.csv.',
    'Compare these two inputs and give me a short summary.',
    'Examples:\nMake regions.csv with totals.',
    'The totals are off.\n    Make rows.csv from the input.',
    'Input:\n```text\nMake regions.csv from the input.\n```',
    '> Join the exports and give me a summary.csv.',
    'Only describe the conversion. Don’t write any files.',
    'Run the project tests.',
    'The command should support tabs. Run the project tests.',
    'The command should support tabs. How can I get that right?',
    'The app should support tabs. Can you get the logs right now?',
    'The CLI should handle discounts. Can you explain how to get the totals right?',
    'The CLI should support tabs. “Please get parsing right.”',
    'The CLI should accept tabs. Get the import working. Dry run only.',
    'Can you get my booking right?',
    'The app should handle Unicode. Can you get search working? Don’t modify any files.',
  ]) {
    const state = admit(request)
    assert.equal(state.effectiveOperation, 'READ_ONLY', request)
    assert.equal(state.taskIntent, 'explain', request)
  }
})

test('an explicit make command requests a process, independently of artifact creation intent', () => {
  const task = 'The files are local. Run make summary.csv.'
  assert.equal(requestsImplementation(task), false)
  assert.equal(resolveTaskShape(task).operation, 'MUTATING')
  assert.equal(resolveTaskShape(task + ' Do not run commands.').operation, 'READ_ONLY')
  assert.equal(resolveTaskShape(task, 'READ_ONLY').operation, 'READ_ONLY')
})

test('reported project requests and assessment prompts do not supply an action', () => {
  for (const goal of [
    'I have a sales extract. Make by-branch.csv with totals.',
    'Merge the exports and give me a balances.tsv.',
    'The CLI should support tabs. Get tab handling working.',
  ]) {
    for (const introduction of [
      'The README says:', 'The user wrote:', 'Example request:', 'Sample ticket:',
      'Can you assess this request?', 'Is this request clear?', '## Context',
      'Please evaluate the following task:', 'A customer asked:',
    ]) {
      const request = introduction + '\n' + goal
      assert.equal(admit(request).effectiveOperation, 'READ_ONLY', request)
      assert.equal(admit(request).taskIntent, 'explain', request)
    }
    for (const introduction of ['## Task', 'Requirements:', '## Context\nThe exports are local.\n## Task']) {
      assert.equal(admit(introduction + '\n' + goal).effectiveOperation, 'MUTATING', introduction)
    }
  }
})

test('an attribution or input block cannot lend its sentences to project admission', () => {
  for (const goal of [
    'I have a sales extract. Make by-branch.csv with totals.',
    'Merge the exports and give me a balances.tsv.',
    'The CLI should support tabs. Get tab handling working.',
  ]) {
    for (const prefix of ['This ticket says: ', 'A contributor wrote: ', 'Input:\n', '## Input\n', '## Context\nInput:\nevents.tsv\n']) {
      assert.equal(admit(prefix + goal).effectiveOperation, 'READ_ONLY', prefix + goal)
    }
    for (const prefix of ['Input: events.tsv\n', 'Input:\nevents.tsv\nOutput:\n', 'Input:\nevents.tsv\nTask:\n']) {
      assert.equal(admit(prefix + goal).effectiveOperation, 'MUTATING', prefix + goal)
    }
  }
  assert.equal(admit('Input:\nevents.tsv\nPlease make counts.csv with totals.').effectiveOperation, 'MUTATING')
})

for (const task of [
  'Let users download CSV. Leave all files unchanged.',
  'Please generate summary.csv. Leave all files unchanged.',
  'Enable CSV export? I am only asking for advice.',
  'Enable CSV export? I’m only asking for advice.',
  'Fix parser.js. Keep every file unchanged.',
  'Let users download CSV. Please leave all files unchanged.',
  'Let users download CSV. Keep all files untouched.',
  'Review and then fix the parser. The working tree must remain intact.',
  'Let users download CSV. No more retries. Do not edit files.',
]) test('explicit limits override implied capabilities and requested changes: ' + task, () => {
  assert.equal(hasExplicitEditDenial(task), true)
  assert.equal(resolveTaskShape(task, 'CHANGE').operation, 'READ_ONLY')
  assert.equal(analyzeTaskShape(task).operation, 'READ_ONLY')
})

test('file-specific preservation and quoted restrictions do not deny the actual work', () => {
  for (const task of [
    'Fix parser.js. Leave all test files unchanged.',
    'Fix parser.js. The sample reads “Leave all files unchanged.”',
    'Fix parser.js. The user wrote “I am only asking for advice.”',
  ]) {
    assert.equal(hasExplicitEditDenial(task), false, task)
    assert.notEqual(resolveTaskShape(task).operation, 'READ_ONLY', task)
  }
})

test('reproducing a defect before a capability request keeps the intended change in scope', () => {
  for (const request of [
    'The order export is broken. Reproduce the failure first, then let the team download the orders they’re looking at.',
    'Reproduce this regression, then allow customers to bookmark products.',
    'Please reproduce it first and then let staff filter the queue.',
    'Reproduce the issue, then let managers export selected rows.',
    'Reproduce this bug, then allow the team to view the records they are editing.',
    'Our report filter stopped working. Reproduce the problem. Then enable customers to filter orders.',
  ]) {
    assert.equal(classifyChatTaskIntent(request), 'execute', request)
    assert.equal(admit(request).effectiveOperation, 'MUTATING', request)
    assert.equal(admit(request).taskText, request)
    assert.equal(admit(request, 'READ_ONLY').effectiveOperation, 'READ_ONLY', request)
    assert.equal(resolveTaskShape(request, 'AUTO', false).operation, 'READ_ONLY', request)
    for (const restriction of [' No edits.', '\nDon’t change any files.', ' Just explain how.']) {
      assert.equal(admit(request + restriction).effectiveOperation, 'READ_ONLY', request + restriction)
    }
  }
})

test('reproduction, advice and evidence do not independently authorize a feature', () => {
  const request = 'Reproduce the issue first, then let users download reports.'
  for (const text of [
    'Reproduce the failure first.', 'The export is broken. Reproduce it and report back.',
    'Reproduce the issue, then let me see what happened.',
    'Reproduce the issue, then let users download files (example only).',
    'Reproduce the bug, then allow staff to export or print?',
    'Reproduce the bug, then do not let users download reports.',
    'Reproduce the failure. Then explain how to let users view the list.',
    'Reproduce this issue and report back. Then let users download reports.',
    'Reproduce the issue first, then let us discuss the behavior.',
    'The order export is broken. Reproduce the failure, then let users download files. Explain only.',
    'Reproduce the issue first, then allow users to download reports (not required).',
    ...['No implementation.', 'No implementation yet.', 'Only describe the solution.',
      'Just give me advice.', 'Analysis only.', 'Stop after reproducing.',
      'Only reproduce it for now.', 'For illustration only.', 'This is just an example.',
      'Wait for my go-ahead.', 'Not now.'].map(note => request + ' ' + note),
    ...['only after I authorize it.', 'after I give the go-ahead.', 'pending review.',
      'when approved.', 'if authorized.', 'later.', ', but not yet.', '(out of scope).',
      'as an example.', 'subject to permission.', 'for illustration.'].map(note =>
        'Reproduce the failure, then let users download reports ' + note),
    'Reproduce the issue first, then enable it only after I give the go-ahead.',
    'Reproduce the bug, then let me view the logs.',
    'Reproduce the failure, then allow us to see the results.',
    request + ' Wait for my approval.', request + '\nAsk before making edits.',
    'Reproduce the issue, then let users export reports only if I approve.',
    'Reproduce the issue, then allow staff to print reports as an example only.',
    'If possible, ' + request, 'Should we ' + request, 'Review this plan. ' + request,
    'The ticket says ' + request, 'Example: ' + request, '    ' + request,
    '> ' + request, '“' + request + '”', '```text\n' + request + '\n```',
  ]) {
    assert.equal(admit(text).effectiveOperation, 'READ_ONLY', text)
    assert.equal(resolveTaskShape(text, 'AUTO').operation, 'READ_ONLY', text)
  }
})

test('a feature request without an implementation verb keeps one admitted operation', () => {
  const userInput = 'Feature request: The footer belongs below the fold on narrow screens.'
  const submit = (userInput: string, operation?: 'READ_ONLY') =>
    beginUserSubmission({ userInput, projectRoot: '/repo', scopeAppSelection: true, operation })
  assert.equal(submit(userInput).effectiveOperation, 'HYBRID')
  assert.equal(submit(userInput, 'READ_ONLY').effectiveOperation, 'READ_ONLY')
  assert.equal(submit('Review only. ' + userInput).effectiveOperation, 'READ_ONLY')
  assert.equal(submit('Explain why the footer appears above the fold.').effectiveOperation, 'READ_ONLY')
  assert.equal(submit(userInput + ' Do not edit files.').effectiveOperation, 'READ_ONLY')
  assert.notEqual(submit('Change the title text to "review only".').effectiveOperation, 'READ_ONLY')
})
