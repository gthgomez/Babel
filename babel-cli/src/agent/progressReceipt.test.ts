import assert from 'node:assert/strict'
import test from 'node:test'
import { createProgressLedger, recordProgressCycle, scoreProgressIntervention } from './progressReceipt.js'

test('identical child delegations obey recovery and terminal limits', () => {
  const ledger = createProgressLedger()
  let recoveryTried = false
  const actions: string[] = []
  for (let turn = 1; turn <= 12; turn++) {
    recordProgressCycle(ledger, { at_turn: turn, delegationFingerprint: 'same-child-with-no-change' })
    const result = scoreProgressIntervention(ledger, { recoveryAlreadyTried: recoveryTried })
    actions.push(result.action)
    if (result.action === 'recover') recoveryTried = true
    if (result.action === 'terminal') break
  }
  assert.ok(actions.includes('nudge'))
  assert.ok(actions.includes('recover'))
  assert.equal(actions.at(-1), 'terminal')
  const changed = recordProgressCycle(ledger, { at_turn: 13, patchChanged: true })
  assert.equal(changed.hasDelta, true)
  assert.equal(scoreProgressIntervention(ledger).action, 'continue')
})
