import { APPROVAL_CONDITION, APPROVAL_REQUEST, stripTaskRequestPrefix } from '../config/chatTaskClass.js'
import { foregroundTaskClauses } from '../utils/commandArgv.js'
import { splitProse } from '../utils/commandDenialProse.js'
import { matchesDecisionChoice } from './decisionChoice.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import type { ThreadEvent, ThreadDecisionContext } from './threadEventLog.js'

const approve = 'I approve answer delivery'
const decline = 'I decline answer delivery'
const decision: ThreadDecisionContext = {
  question: 'May I deliver the requested answer?',
  options: [approve, decline],
  impact: 'This choice governs answer delivery. Existing execution limits still apply.',
}

// Separate the two operands of a temporal constraint. Only a delivery
// action paired with an operator decision can suspend publication.
const delivery = /^(?:only\s+)?(?:you\s+)?(?:(?:answer|respond|reply)(?:ing)?|(?:(?:publish(?:ing)?|provid(?:e|ing)|send(?:ing)?|giv(?:e|ing))\s+(?:me\s+)?)?(?:(?:the|your|an)\s+)?(?:answer|response|reply))$/i
const before = new RegExp(`^${APPROVAL_REQUEST}\\s+before\\s+(.+)$`, 'i')
const operatorCondition = String.raw`(?:${APPROVAL_CONDITION}|(?:only\s+)?(?:after|once|when|if)\s+(?:i|we)\s+say\s+go)`
const conditionFirst = new RegExp(`^${operatorCondition}[,\\s]+(.+)$`, 'i')
const conditionLast = new RegExp(`^(.+?)\\s+${operatorCondition}$`, 'i')
const withheld = /^(?:hold(?:\s+off\s+on)?|do\s+not|don['’]t)\s+(.+?)\s+until\s+(?:i|we)\s+(?:approve|confirm|authorize|say\s+go)$/i

/** Pause only when the operator directly makes approval a condition of answering. */
export function requiresPublicationApproval(request: string): boolean {
  const active = inferFreshTaskAcceptance(request).activeProse.flatMap(line =>
    splitProse(line, /(?<=[.!?]["”'’])\s+/))
  return foregroundTaskClauses(active, true, 'keep-prefix').some(part => {
    const clause = stripTaskRequestPrefix(part.replace(/^(?:and\s+)?then[,\s]+/i, ''))
    return [before, conditionFirst, conditionLast, withheld].some(frame => {
      const action = frame.exec(clause)?.[1]
      return action !== undefined && delivery.test(action)
    })
  })
}

/** An approval applies to the immediately preceding publication decision for the same task. */
export function publicationApprovalReply(
  events: readonly ThreadEvent[],
  turnId: string | null | undefined,
  userInput: string,
): 'approve' | 'decline' | undefined {
  const latestFirst = [...events].reverse().filter(event => !event.context_copy)
  const startIndex = latestFirst.findIndex(event => event.kind === 'turn_started' && event.turn_id === turnId)
  const start = latestFirst[startIndex]
  if (start?.kind !== 'turn_started' || !start.task_id) return
  const previous = latestFirst.slice(startIndex + 1).find(event => event.kind === 'turn_started' || event.kind === 'turn_ended')
  if (previous?.kind !== 'turn_ended' || previous.outcome !== 'NEEDS_HUMAN_DECISION' ||
      previous.response?.kind !== 'answer') return
  const context = previous.response.decision_context
  if (!context || context.question !== decision.question || context.impact !== decision.impact ||
      context.options.length !== 2 || !context.options.every((option, index) => option === decision.options[index])) return
  const priorStart = latestFirst.find(event => event.kind === 'turn_started' &&
    event.turn_id === previous.turn_id)
  if (priorStart?.kind !== 'turn_started' || priorStart.task_id !== start.task_id || priorStart.projectRoot !== start.projectRoot) return
  if (matchesDecisionChoice([approve], userInput)) return 'approve'
  if (matchesDecisionChoice([decline], userInput)) return 'decline'
}

/** Reuse the existing structured decision terminal and publish no draft. */
export function publicationApprovalDecision(): { answer: string; context: ThreadDecisionContext } {
  return {
    answer: [
      'I’m waiting for your approval before answering.',
      '', decision.question, ...decision.options.map(option => `- ${option}`),
    ].join('\n'),
    context: { ...decision, options: [...decision.options] },
  }
}
