import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chooseProjectFolder } from './projectPicker.js'

test('folder picker preserves scope and requires a distinct selection to retarget', async t => {
  const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), 'babel-folders-')))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  const root = join(fixture, 'workspace')
  const app = join(root, 'Example App')
  mkdirSync(app, { recursive: true })
  mkdirSync(join(root, 'node_modules'))
  mkdirSync(join(root, '.git'))
  if (process.platform !== 'win32') mkdirSync(join(root, 'Example App '))
  const outside = join(fixture, 'other')
  mkdirSync(outside)
  symlinkSync(outside, join(root, 'linked'), 'junction')
  const choices = ['Example App', 'Back', 'Example App', 'Use this folder']
  assert.equal(await chooseProjectFolder(root, async rows => {
    assert.ok(!rows.some(row => ['linked', '.git', 'node_modules'].includes(row.command)))
    assert.ok(rows.filter(row => row.command === 'Example App').length <= 1)
    const command = choices.shift()
    const row = rows.find(entry => entry.command === command)
    assert.ok(row?.value)
    return row.value
  }), app)
  assert.equal(choices.length, 0)
  const back = ['parent', 'use']
  assert.equal(await chooseProjectFolder(root, async () => back.shift() ?? null, app), root)
  assert.equal(await chooseProjectFolder(root, async () => null), undefined)
  await assert.rejects(chooseProjectFolder(root, async rows => {
    const open = rows.find(row => row.command === 'Example App')
    if (open) return open.value!
    renameSync(app, join(root, 'renamed'))
    symlinkSync(outside, app, 'junction')
    return 'use'
  }), /Folder changed/)
})
