/** Task-text intent policy, separate from submission and completion authority. */
import type { TaskIntent } from './chatEngineContracts.js'
import { conditionalArtifactObject, hasExplicitEditDenial, isReadOnlyTaskFrame, opensWithTrivialFactRequest, resolveTaskShape, stripFencedCodeBodies, stripQuotedTaskEvidence, stripTaskRequestPrefix } from '../config/chatTaskClass.js'

const PUNCTUATION_ONLY_TURN_RE = /^[\s\p{P}\p{S}\p{C}]*$/u

// ─── Conversational-turn detection ────────────────────────────────────────
// Pure greetings / acknowledgements / punctuation-only turns ('?', 'hello',
// 'thanks') carry no task content. They must not take the execute path:
// execute-intent classification makes the zero-write completion refusal
// re-query trivial turns until the turn budget is exhausted. Whole-input
// match keeps action-bearing requests ('hi — fix the bug') on execute via
// the verb checks in classifyChatTaskIntent.
const SALUTATION = String.raw`你好|您好|こんにちは|مرحبا|hola|bonjour|hi+|hello+|hey+|yo|sup|howdy|greetings|good\s*(?:morning|afternoon|evening|day)|hi\s+there|hello\s+there|thanks|thank\s*you|thx`
const SEPARATOR = String.raw`[！。？!,.?;:\s]`
const STANDALONE = new RegExp('^(?:' + SALUTATION + ')' + SEPARATOR + '*$', 'iu')
const CONVERSATIONAL_TURN_RE = new RegExp(
  '^(?:(?:' + SALUTATION + String.raw`|ty|ok(?:ay)?|cool|nice|great|awesome|perfect|got\s*it|sounds\s+good|bye|goodbye|see\s*ya)(?:` +
  SEPARATOR + '+|$))+$', 'iu')

/** Pure greetings/acknowledgements: no repository inspection can be expected. */
export function isConversationalTurnText(task: string): boolean {
  const t = task.trim()
  if (!t || t.length > 32) return false
  return PUNCTUATION_ONLY_TURN_RE.test(t) || CONVERSATIONAL_TURN_RE.test(t)
}

/** Acknowledgements and punctuation may refer to a pending decision. */
export function isStandaloneSalutation(text: string): boolean {
  const input = text.trim()
  return input.length <= 32 && STANDALONE.test(input)
}

// A self-contained question about the assistant needs no project evidence.
// Require the whole question. Qualifiers such as "in this repo", objects,
// references to a prior task and requests for actions stay on the normal path.
const ABOUT_ASSISTANT = /^(?:what can (?:you|babel) (?:do(?: for me)?|help(?: me)? with)|how can (?:you|babel) help(?: me)?|what are (?:your|babel['’]s) capabilities|who are you)[?!.]*$/i

export function isIndependentReplyRequest(text: string): boolean {
  return isStandaloneSalutation(text) ||
    (text.length <= 96 && ABOUT_ASSISTANT.test(text.trim().replace(/\s+/g, ' ')))
}

/** Narrow only a newly admitted read-only turn. Project binding stays intact. */
export function isSocialTurn(turn?: import('./turnRuntime.js').TurnRuntimeSnapshot | null): boolean {
  return turn?.effectiveOperation === 'READ_ONLY' && !turn.continuedTask &&
    !turn.presentationOnly && isIndependentReplyRequest(turn.taskText)
}

/**
 * A UI hint for callers without an accepted submission. The live operation
 * and tools come from admission. Preserve legacy command/defect hints for
 * callers that use this API to present a request before admission.
 */
export function classifyChatTaskIntent(task: string, scopeAppSelection = false): TaskIntent {
  return classifyTaskIntent(task, scopeAppSelection, false)
}

/** Restrict only affirmative inspection or advice, not an inferred presentation verb. */
export function isInspectionRequest(task: string): boolean {
  const direct = stripTaskRequestPrefix(task)
  return (direct === task.trimStart() && task.trimEnd().endsWith('?')) || classifyTaskIntent(task, true, true) === 'explain'
}

function classifyTaskIntent(task: string, scopeAppSelection: boolean, inspectionOnly: boolean): TaskIntent {
  if (isConversationalTurnText(task)) return 'explain'
  const shape = resolveTaskShape(task, 'AUTO', true, undefined, undefined, scopeAppSelection)
  if (shape.operation !== 'READ_ONLY') return 'execute'
  if (shape.advisory || hasExplicitEditDenial(task, scopeAppSelection) || isReadOnlyTaskFrame(task)) return 'explain'

  // Legacy callers distinguish ambiguous issue descriptions from inspection
  // requests. Ordinary admission uses only the inspection boundaries below.
  const prose = stripFencedCodeBodies(task)
  if (!prose.trim() || stripQuotedTaskEvidence(prose) !== prose) return 'explain'
  const request = stripTaskRequestPrefix(prose)
  if (/^(?:let|allow|enable|preserve|keep|maintain|leave|no|without|never|do\s+not|don['’]t)\b/i.test(request) && !(inspectionOnly && conditionalArtifactObject(request))) return 'explain'
  // An introductory scope ("For src, ...") is not the action. Inspect
  // clause boundaries rather than every noun in the requested output.
  const atBoundary = (match: RegExpExecArray): boolean => !inspectionOnly || match.index === 0 ||
    (/[,;:]\s*$/.test(request.slice(0, match.index)) && !/[.!?]\s/.test(request.slice(0, match.index)))
  const inspection = /\b(?:review|audit|analyze|diagnose|inspect|investigate|research|check|find|locate|search|look\s+for|compare|contrast|evaluate|assess|explain|describe|document|summarize|report\s+(?:tradeoffs|findings|back|on))\b/i.exec(request)
  if (inspection && atBoundary(inspection)) return 'explain'
  const lookup = /\b(?:read|list|show|cat|head|tail|display|print|output)\b/i.exec(request)
  if (lookup && atBoundary(lookup)) return 'explain'
  if (inspectionOnly && opensWithTrivialFactRequest(request)) return 'explain'
  return 'execute'
}
