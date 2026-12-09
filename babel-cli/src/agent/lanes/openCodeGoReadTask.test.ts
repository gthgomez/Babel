import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { updateUserSettings } from '../../config/userSettings.js'
import { resolveModelByKey } from '../../modelPolicy.js'
import { runWithExecutionContext } from '../executionContext.js'
import { withOpenCodeGoReadTask } from './openCodeGoReadTask.js'

test('a fresh Go read grant is route-bound and revoked at exit, cancellation or a new cap', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-go-read-task-'))
  const previousState = process.env['BABEL_STATE_DIR']
  const previousCap = process.env['BABEL_CHAT_MAX_COST']
  process.env['BABEL_STATE_DIR'] = root
  delete process.env['BABEL_CHAT_MAX_COST']
  t.after(() => {
    if (previousState === undefined) delete process.env['BABEL_STATE_DIR']
    else process.env['BABEL_STATE_DIR'] = previousState
    if (previousCap === undefined) delete process.env['BABEL_CHAT_MAX_COST']
    else process.env['BABEL_CHAT_MAX_COST'] = previousCap
    rmSync(root, { recursive: true, force: true })
  })
  const modelId = 'deepseek-v4.1-flash'
  updateUserSettings({ connections: {
    a: { id: 'a', provider: 'opencode-go', model: modelId },
    b: { id: 'b', provider: 'opencode-go', model: modelId },
  } })
  const model = `connection/a/${modelId}`
  const route = resolveModelByKey({ key: model })
  const other = resolveModelByKey({ key: `connection/b/${modelId}` })
  const controller = new AbortController()
  const input = { task: 'Inspect', model, projectRoot: root, signal: controller.signal, freshOpenCodeGoReadTask: true }

  await withOpenCodeGoReadTask('Plan', { ...input, freshOpenCodeGoReadTask: false }, async task => {
    assert.equal(task, undefined)
  })
  await runWithExecutionContext({ threadId: 'parent', turnId: null, root, indexWritePolicy: 'deny' }, async () =>
    withOpenCodeGoReadTask('Plan', input, async task => { assert.equal(task, undefined) }))
  const budget = await withOpenCodeGoReadTask('Plan', input, async task => {
    assert.ok(task)
    assert.throws(() => task.runnerOptions(other), /budget denied/i)
    const { budget, sessionId } = task.runnerOptions(route)
    assert.equal(task.runnerOptions(route).budget, budget)
    assert.equal(sessionId, task.ownerId)
    await budget.reserve(5, 1)
    process.env['BABEL_CHAT_MAX_COST'] = '0.25'
    assert.throws(() => budget.assertCurrentAuthority(), /BUDGET_UNSUPPORTED/)
    delete process.env['BABEL_CHAT_MAX_COST']
    controller.abort()
    assert.throws(() => budget.assertCurrentAuthority(), /aborted/i)
    return budget
  })
  assert.throws(() => budget.assertCurrentAuthority(), /budget denied/i)
})
