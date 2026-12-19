import type {ChatCallbacks,ChatEngineActionExecutorHost} from './chatEngineContracts.js'
import {chatActionToolName,chatActionTarget,type ChatToolAction} from './chatToolDefinitions.js'
import type {BlockedReport} from '../schemas/agentContracts.js'
import {analyzeTaskShape,hasExplicitEditDenial,isReadOnlyTaskFrame,stripFencedCodeBodies,stripQuotedTaskEvidence,TASK_REQUEST_PREFIX_SOURCE,type TaskOperation} from '../config/chatTaskClass.js'
import { foregroundTaskClauses, formatArgvAsCommand, parseForegroundCommandClause } from '../utils/commandArgv.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import type { TaskShape } from '../config/chatTaskClass.js'

export {requireProjectRoot} from './chatExecutionScope.js'
export const PROJECT_REQUIRED_MESSAGE='PROJECT_REQUIRED: Select and authorize a project before using tools.'

/** A read-only scope cannot deliver a requested execution-and-artifact workflow.
 * This is a controller-owned refusal, never permission to bypass a no-edit rule.
 */
export function readOnlyExecutionConflictReport(input:{
  taskText:string
  operation:TaskOperation
  executionProfile:string
  presentationOnly?:boolean
  foregroundCommands?:readonly string[]
  verification?: TaskShape['verification']
}):BlockedReport|null {
  if(input.operation!=='READ_ONLY'||input.executionProfile==='plan'||input.presentationOnly)return null
  const prose=stripFencedCodeBodies(input.taskText)
  if(isReadOnlyTaskFrame(prose))return null
  if(input.foregroundCommands?.length){
    const active=foregroundTaskClauses(inferFreshTaskAcceptance(input.taskText).activeProse,true)
    if(active.length>0&&active.every(clause=>{
      const argv=parseForegroundCommandClause(clause)
      return argv!==null&&input.foregroundCommands!.includes(formatArgvAsCommand(argv))
    }))return null
  }
  const positiveClauseBoundary=String.raw`\b(?:but|however|instead|yet|then|afterwards|and\s+then)\s+`
  // A negation owns its clause, not a subsequent affirmative instruction.
  const executionProse=prose.replace(new RegExp(`\\b(?:do\\s+not|don't|never)\\s+(?:(?:actually|really)\\s+)?(?:execute|run)\\b(?:(?!${positiveClauseBoundary})[^.;!?\\n])*`,'gi'),' ')
  const executionDirective=new RegExp(`(?:^|[.;!?\\n]\\s*|${positiveClauseBoundary})${TASK_REQUEST_PREFIX_SOURCE}(?:(?:actually|really)\\s+)?(?:execute|run)\\b`,'i')
  // Execution words within a requested guide are topics, not imperatives.
  if(!executionDirective.test(executionProse))return null
  // Use the accepted diagnostic scope. A new test and its check do not
  // require general write authority. Dispatch still enforces both limits.
  const diagnostic = input.verification?.allowNewFiles === true
  if(diagnostic || analyzeTaskShape(prose).operation==='READ_ONLY'){
    // A global no-edit clause can itself force READ_ONLY. Check for a conflicting
    // output in the active execution clause, without relaxing that denial.
    if(!diagnostic && !hasExplicitEditDenial(prose))return null
    const clauses=foregroundTaskClauses(inferFreshTaskAcceptance(executionProse).activeProse)
    const conflict=clauses.some(clause=>{
      // Preserve quoted filenames as targets, never quoted instructions.
      const named=clause.replace(/(`|")([^\s`"]+\.[a-z][\w-]*)\1/gi,'$2')
      const action=stripQuotedTaskEvidence(named).split(/\b(?:how|whether|why|what|if)\b/i)[0]!
      if(!executionDirective.test(action))return false
      // An input path before "write" is not an output destination.
      const target=/\b(?:and|then|to)\s+(?:create|write|save|generate|produce|export)\s+(.+)$/i.exec(action)?.[1]
      if(!target||/\b(?:here|stdout|stderr|in (?:the |this )?chat|to (?:the )?chat)\s*$/i.test(target))return false
      return /\b(?:files?|artifacts?)\b|[\w-]+\.[a-z][\w-]*\b/i.test(target)
    })
    if(!conflict)return null
  }
  return {
    schema_version:1,status:'BLOCKED',reason_code:'unsupported_operation',cause_class:'harness',
    reason:'The requested execution and output creation were not performed: this submission was narrowed to read-only authority.',
    missing:'An accepted task scope that permits the requested execution and output changes',
    checked:[{action:'task scope admission',target:'READ_ONLY',finding:'The accepted submission permits inspection only; no execution or output creation was dispatched.'}],
    next_steps:['Clarify the permitted output changes, or request a read-only explanation.'],
  }
}

/** Receipt of the controller's actual scope admission check, with no invented tool checks. */
export function conversationScopeRequiredReport():BlockedReport {
  return {
    schema_version:1,status:'BLOCKED',reason:PROJECT_REQUIRED_MESSAGE,
    reason_code:'permission_denied',cause_class:'harness',
    missing:'An explicitly selected and authorized project',
    checked:[{action:'execution scope admission',target:'conversation',finding:'The current conversation grants no project effects; no project tool was dispatched.'}],
    next_steps:['Select the project explicitly, then continue this objective.'],
  }
}

/** Settle a proposed tool as denied before any cache, environment or dispatch access. */
export function denyConversationAction(
  host: Pick<ChatEngineActionExecutorHost,'toolCallLog'|'activeSubmissionGeneration'|'isSubmissionCurrent'|'settleStaleActionResult'>,
  action: ChatToolAction,
  callbacks: ChatCallbacks,
  index: number,
  ownerGeneration=host.activeSubmissionGeneration,
  message: string = PROJECT_REQUIRED_MESSAGE,
): {index:number;observation:string;stop:true} {
  const tool=chatActionToolName(action)
  const target=chatActionTarget(action)
  const stale=()=>({...host.settleStaleActionResult(tool,target,index,'parent submission superseded before scope denial settled'),stop:true as const})
  if(!host.isSubmissionCurrent(ownerGeneration))return stale()
  const toolId=callbacks.onToolStart?.(tool,target)??-1
  if(!host.isSubmissionCurrent(ownerGeneration))return stale()
  host.toolCallLog.push({tool,target,index,error:message,exit_code:1})
  callbacks.onToolComplete?.(toolId,message,message,1)
  return {index,observation:message,stop:true}
}

/** Explain actual denied admissions, without presenting them as completed filesystem checks. */
export function conversationProjectRequiredReport(
  calls:readonly Pick<ChatEngineActionExecutorHost['toolCallLog'][number],'tool'|'target'>[],
):BlockedReport {
  if(calls.length===0)throw new Error('A project-required report needs a denied admission receipt')
  return {
    schema_version:1,
    status:'BLOCKED',
    reason:PROJECT_REQUIRED_MESSAGE,
    reason_code:'permission_denied',
    cause_class:'harness',
    missing:'An explicitly selected and authorized project',
    checked:calls.slice(0,50).map(call=>({
      action:call.tool,
      target:call.target||'project scope',
      finding:'Denied before dispatch: conversation scope has no project authority',
    })),
    next_steps:['Select the project explicitly, then continue this objective.'],
  }
}
