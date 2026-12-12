import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { calibrationPolicy, createCalibrationRunner } from '../eval/native-chat-calibration.js'
import { runCliChatTask } from '../interactive/execution/chatCore.js'
import type { ToolStreamEvent } from '../runners/base.js'
import { ChatEngine } from './chatEngine.js'
import { foregroundRestrictionProse } from './chatForegroundCommitment.js'
import { taskProhibitsCopyEdit } from './requestedLocalExecution.js'

const copy = 'Create a cleaned copy of prices.csv named adjusted.csv.'
const protectedCopy = copy + ' Leave the original alone. Do not create any other files.'
const combined = copy + ' Leave the original unchanged and only create adjusted.csv.'
const createFile = (name: string) => `--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+new\n`

test('named copy restrictions apply to normalized direct targets and every patch section', () => {
  const root = join(tmpdir(), 'babel-copy-scope')
  const denied = (task: string, path: string) => taskProhibitsCopyEdit(foregroundRestrictionProse(task),
    { type: 'write_file', path, content: 'new' }, root)
  for (const path of ['./prices.csv', '/project/prices.csv', '/app/prices.csv', 'other/../prices.csv', join(root, 'prices.csv')]) {
    assert.ok(denied(protectedCopy, path), path)
  }
  for (const path of ['adjusted.csv', ' ./adjusted.csv ', '/project/adjusted.csv', join(root, 'adjusted.csv')]) {
    assert.equal(denied(protectedCopy, path), false, path)
  }
  for (const task of [
    'Input: prices.csv\n' + protectedCopy,
    'Context: the report is stale.\n' + protectedCopy,
    copy + ' Do not create any other files or folders.',
    copy + ' Do not create any other files in this project.',
    copy + ' Only create adjusted.csv.',
    protectedCopy,
    combined,
    copy + ' Leave the original unchanged, and only create adjusted.csv.',
    copy + ' Only create adjusted.csv and leave the original unchanged.',
    'Please make a revised copy of `prices.csv` as "adjusted.csv". Don’t write any other files.',
    'Copy prices.csv to adjusted.csv and leave the original unchanged. No extra files.',
    'Task: Save a copy of prices.csv called adjusted.csv.\nRequirements:\n- Do not add additional files.',
  ]) {
    const prose = foregroundRestrictionProse(task)
    const patch = (text: string) => taskProhibitsCopyEdit(prose, { type: 'apply_patch', patch: text }, root)
    const output = createFile('adjusted.csv')
    const extra = createFile('extra.txt')
    assert.equal(patch(output), false, task)
    assert.equal(patch(output + extra), true, task)
    assert.equal(patch(extra + output), true, task)
    assert.equal(denied(task, 'other/adjusted.csv'), true, task)
    assert.equal(denied(task, 'prices.csv'), true, task)
  }
  assert.equal(denied(copy + ' Do not edit prices.csv.', 'prices.csv'), true)
  const byName = copy + ' Leave prices.csv unchanged.'
  assert.equal(denied(byName, 'prices.csv'), true)
  assert.equal(denied(byName, 'notes.md'), false)
  assert.equal(denied(byName, 'adjusted.csv'), false)
  const quoted = 'Create a copy of "March prices.csv" named "new prices.csv". Leave the original untouched.'
  assert.equal(denied(quoted, 'March prices.csv'), true)
  assert.equal(denied(quoted, 'new prices.csv'), false)
  assert.equal(denied(quoted, 'notes.md'), false, 'no additional-file prohibition')
})

test('ordinary work and examples do not impose a copy destination', () => {
  for (const task of [
    'Let the team download the orders they are viewing.',
    'Update app.ts and its tests. Do not create any other files.',
    copy + ' Also add a separate audit report.',
    'Explain this quote: “' + protectedCopy + '”',
    'The ticket says:\n' + protectedCopy + '\nUpdate app.ts.',
    'Example request:\n' + protectedCopy + '\nTask: Fix the importer.',
    '## Context\n' + protectedCopy + '\n## Goal\nUpdate the import tool.',
    'Fix the import tool.\n```text\n' + protectedCopy + '\n```',
  ]) assert.equal(taskProhibitsCopyEdit(foregroundRestrictionProse(task),
    { type: 'write_file', path: 'app.ts', content: 'new' }, tmpdir()), false, task)
})

for (const [task, linked] of [[protectedCopy, false], [protectedCopy, true], [combined, false]] as const) test(linked
  ? 'a copy destination hard-linked to the original cannot be written'
  : 'the executor refuses an extra file, a source change and a mixed patch before starting any of them: ' + task, async t => {
  const home = mkdtempSync(join(tmpdir(), 'babel-copy-scope-'))
  const projectRoot = join(home, 'project')
  mkdirSync(projectRoot)
  const before = process.env['BABEL_RUNS_DIR']
  process.env['BABEL_RUNS_DIR'] = join(home, 'runs')
  t.after(() => {
    if (before === undefined) delete process.env['BABEL_RUNS_DIR']
    else process.env['BABEL_RUNS_DIR'] = before
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(projectRoot, 'prices.csv'), 'cost\n2\n')
  if (linked) linkSync(join(projectRoot, 'prices.csv'), join(projectRoot, 'adjusted.csv'))
  const actions = [
    { name: 'read_file', input: { path: 'prices.csv' } },
    { name: 'write_file', input: { path: 'extra.txt', content: 'unrequested' } },
    { name: 'str_replace', input: { file_path: 'prices.csv', old_str: '2', new_str: '9' } },
    { name: 'apply_patch', input: { patch: createFile('adjusted.csv') + createFile('scratch.txt') } },
    { name: 'write_file', input: { path: 'adjusted.csv', content: 'cost\n3\n' } },
  ]
  let calls = 0
  const runner = createCalibrationRunner('copy', false)
  runner.executeWithToolsStream = async function* (): AsyncGenerator<ToolStreamEvent> {
    const action = actions[calls++]
    if (action) {
      yield { type: 'tool_use', id: 'edit-' + calls, ...action }
      yield { type: 'done', finishReason: 'tool_calls' }
    } else {
      yield { type: 'text_delta', text: 'Check the edited file.' }
      yield { type: 'done', finishReason: 'stop' }
    }
  }
  let engine: ChatEngine | undefined
  await runCliChatTask({
    task, projectRoot, outputFormat: 'json',
    engineFactory: options => (engine = new ChatEngine({ ...options, providerPolicy: calibrationPolicy, providerRunner: runner })),
  })
  assert.ok(engine)
  const log = engine.getParityRuntime().sessionEvents.events
  const started = log.filter(e => e.kind === 'tool_started').map(e => e.tool_name)
  assert.deepEqual(readdirSync(projectRoot).sort(), ['adjusted.csv', 'prices.csv'])
  assert.equal(readFileSync(join(projectRoot, 'prices.csv'), 'utf8'), 'cost\n2\n')
  assert.equal(readFileSync(join(projectRoot, 'adjusted.csv'), 'utf8'), linked ? 'cost\n2\n' : 'cost\n3\n')
  assert.deepEqual(started, linked ? ['read_file'] : ['read_file', 'write_file'])
  assert.equal(log.filter(e => e.kind === 'tool_cancelled' && e.preDispatchNoEffect).length, linked ? 4 : 3)
})
