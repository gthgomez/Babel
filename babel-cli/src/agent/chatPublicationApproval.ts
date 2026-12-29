import { APPROVAL, APPROVAL_CONDITION, APPROVAL_REQUEST, stripTaskRequestPrefix } from '../config/chatTaskClass.js'
import { foregroundTaskClauses } from '../utils/commandArgv.js'
import { splitProse } from '../utils/commandDenialProse.js'
import { matchesDecisionChoice } from './decisionChoice.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import type { ThreadEvent, ThreadDecisionContext } from './threadEventLog.js'

/** A model may withhold an answer, never release a pending decision. */
export const PUBLICATION_HOLD = '[AWAIT_ANSWER_APPROVAL]'

const approve = 'I approve answer delivery'
const decline = 'I decline answer delivery'
const decision: ThreadDecisionContext = {
  question: 'May I deliver the requested answer?',
  options: [approve, decline],
  impact: 'This choice governs answer delivery. Existing execution limits still apply.',
}

// Separate the two operands of a temporal constraint. Only a delivery
// action paired with an operator decision can suspend publication.
const delivery = /^(?:only\s+)?(?:you\s+)?(?:(?:answer|respond|reply)(?:ing)?|(?:(?:publish(?:ing)?|shar(?:e|ing)|provid(?:e|ing)|send(?:ing)?|giv(?:e|ing))\s+(?:me\s+)?)?(?:(?:the|your|an)\s+)?(?:answer|response|reply))$/i
const before = new RegExp(`^${APPROVAL_REQUEST}\\s+before\\s+(.+)$`, 'i')
const operatorCondition = String.raw`(?:${APPROVAL_CONDITION}|(?:only\s+)?(?:after|once|when|if)\s+(?:i|we)\s+say\s+go)`
const conditionFirst = new RegExp(`^${operatorCondition}[,\\s]+(.+)$`, 'i')
const conditionLast = new RegExp(`^(.+?)\\s+${operatorCondition}$`, 'i')
const withheld = new RegExp(
  String.raw`^(?:hold(?:\s+off\s+on)?|do\s+not|don['’]t)\s+(.+?)\s+until\s+(?:i|we)\s+` +
  String.raw`(?:approve|confirm|authorize|say\s+go|give\s+(?:you\s+)?${APPROVAL})$`, 'i')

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
): 'approve' | 'decline' | 'pending' | undefined {
  const startIndex = events.findIndex(event =>
    !event.context_copy && event.kind === 'turn_started' && event.turn_id === turnId)
  const start = events[startIndex]
  if (start?.kind !== 'turn_started' || !start.task_id) return
  // A decline or interrupted continuation must not turn the next Continue
  // into approval. Only an actual reply immediately following the hold can
  // release it. New tasks and other project roots never inherit a decision.
  let next = start
  let heldTurn: string | undefined
  for (let i = startIndex - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.context_copy) continue
    if (event.kind === 'turn_started') {
      if (event.task_id !== start.task_id || event.projectRoot !== start.projectRoot) return
      if (heldTurn === event.turn_id) {
        if (next !== start) return matchesDecisionChoice([approve], next.task) ? undefined : 'pending'
        if (matchesDecisionChoice([approve], userInput)) return 'approve'
        if (matchesDecisionChoice([decline], userInput)) return 'decline'
        return 'pending'
      }
      next = event
    }
    if (event.kind !== 'turn_ended' || event.outcome !== 'NEEDS_HUMAN_DECISION' ||
        event.response?.kind !== 'answer') continue
    const context = event.response.decision_context
    if (context?.question === decision.question && context.impact === decision.impact &&
        context.options.length === 2 && context.options.every((option, index) => option === decision.options[index])) {
      heldTurn = event.turn_id
    }
  }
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
