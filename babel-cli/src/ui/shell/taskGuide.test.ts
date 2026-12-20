import assert from 'node:assert/strict'
import test from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import { measureDisplayWidth } from '../textLayout.js'
import { guideChoices, guideHint, welcomeRows } from './taskGuide.js'

test('the guide offers editable starters only without a draft and never defaults to enabling sends', () => {
  const ready = guideChoices('', true)
  assert.deepEqual(ready.slice(1, 4).map(c => c.command), ['Build', 'Fix', 'Understand'])
  assert.ok(ready.some(c => c.value === 'resume'))
  assert.ok(ready.slice(1, 4).every(c => c.value?.endsWith(' ') && !c.value.startsWith('/')))
  assert.equal(ready[0]?.value, '/setup')
  assert.equal(guideChoices('draft', true, undefined, false, true)[1]?.value, 'inspection')
  const returning = guideChoices('', false, undefined, true)
  assert.deepEqual(returning.map(c => c.value), ['back', 'continue', '/setup', 'resume'])
  assert.match(returning.at(-1)?.description ?? '', /without sending/)
  assert.equal(returning[0]?.value, 'back')
  const uncertain = guideChoices('draft', false, undefined, true)
  assert.deepEqual(uncertain.map(c => c.value), ['back', 'continue', '/setup'])
  const rejected = guideChoices('draft', false, '/provider key')
  assert.equal(rejected[0]?.value, '/provider key')
  assert.ok(!rejected.some(c => c.value === 'continue'))
})

test('guide keeps the action visible and fits without wrapping on resize', () => {
  for (const width of [0, 2, 24, 44, 65, 66, 80, 120]) {
    for (const height of [0, 1, 6, 9, 24]) {
      for (const ready of [true, false]) {
        const rows = welcomeRows(width, height, ready, '界'.repeat(100)).map(stripVTControlCharacters)
        assert.ok(rows.length <= height)
        assert.ok(rows.every(row => measureDisplayWidth(row) <= width))
        if (height && width >= 24) assert.match(rows.join(' '), /F2  (Account and model|Connection options)/)
      }
    }
  }
})

test('an unsent draft remains marked across connection changes', () => {
  assert.match(guideHint(false, true), /^Not sent.*F2/)
  assert.match(guideHint(false, true, true), /^Not sent.*F2  Repair provider key/)
  assert.match(guideHint(true, true), /^Not sent.*Enter/)
  assert.doesNotMatch(guideHint(true, false), /Not sent/)
  assert.doesNotMatch(guideHint(false, false), /Not sent/)
})
