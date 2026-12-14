import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test,{type TestContext} from 'node:test';
import {buildCheckpointPayload,buildRunResultPayload,formatRunResultHuman} from './structuredOutput.js';
import {stripAnsi} from '../ui/theme.js';
import type {PipelineResult} from '../pipeline.js';
import {createPreMutationCheckpoint,finalizeCheckpointAfterToolCall,findCheckpoint,restoreCheckpoint} from '../services/checkpoints.js';
import {buildLiteContinueAssessment,formatLiteContinueAssessmentHuman} from '../services/liteRecovery.js';

for(const outcome of ['VERIFIED_COMPLETE','UNVERIFIED_PATCH','AGENT_FAILURE','BLOCKED_POLICY','CANCELLED']){
  test(`terminal card preserves ${outcome} and does not replay the streamed answer`,()=>{
    const answer='Fixture final sentence.';
    const payload={command:'run',mode:'chat',status:outcome,terminal_outcome:outcome,answer:{answer},
      changed_files:['src/main.js'],run_dir:'/tmp/fixture-run',
      verification:{status:outcome==='AGENT_FAILURE'?'failed':'passed',commands:['node --test']},
      verifier_receipt:{command:'node --test',exit_code:outcome==='AGENT_FAILURE'?1:0,tests_total:4,
        tests_passed:outcome==='AGENT_FAILURE'?3:4,tests_failed:outcome==='AGENT_FAILURE'?1:0,tests_skipped:0},
      completion_verification:{reason:outcome==='UNVERIFIED_PATCH'?'The required behavior remains unproven.':'Recorded terminal outcome.'},
      next:['Inspect /tmp/fixture-run for the retained evidence.'],
      delivery:{schema_version:1,ready_for_review:outcome==='UNVERIFIED_PATCH'||outcome==='VERIFIED_COMPLETE',
        behavior_verified:outcome==='VERIFIED_COMPLETE',revision:'a'.repeat(64),review_reason:'current_settled_patch',
        verification_reason:outcome==='VERIFIED_COMPLETE'?'accepted':'not_established'}};
    const before=JSON.stringify(payload);
    const tty=stripAnsi(formatRunResultHuman(payload,{answerAlreadyRendered:true}));
    const redirected=stripAnsi(formatRunResultHuman(payload));
    assert.equal(tty.split(`Outcome: ${outcome}`).length-1,1);
    assert.equal(redirected.split(`Outcome: ${outcome}`).length-1,1);
    assert.equal((`${answer}\n${tty}`).split(answer).length-1,1);
    assert.equal(redirected.split(answer).length-1,1);
    assert.match(tty,/src\/main\.js/);
    assert.match(tty,/node --test/);
    assert.match(tty,/4 total/);
    assert.match(tty,/Behavior verified: (Yes|Not established)/);
    assert.match(tty,/\/tmp\/fixture-run/);
    if(outcome==='UNVERIFIED_PATCH')assert.match(tty,/required behavior remains unproven/);
    assert.equal(JSON.stringify(payload),before,'rendering is not a new outcome decision');
  });
}

function fixture(t: TestContext) {
  const base=mkdtempSync(join(tmpdir(),'babel-checkpoint-projection-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const root=join(base,'project'),run=join(base,'runs','run-one');
  mkdirSync(root);mkdirSync(run,{recursive:true});
  const context={runId:'run-one',runDir:run,babelRoot:base};
  const payload=()=>buildRunResultPayload({runDir:run,status:'COMPLETE',manifest:{},
    terminalSummary:{status:'COMPLETE',changed_files:['first.txt','second.txt']}} as PipelineResult,
    {task:'Edit two files',mode:'chat',projectRoot:root});
  return {root,run,context,payload};
}

test('advertised recovery selects file coverage before a metadata-only tail and binds the run',t=>{
  const {root,run,context,payload}=fixture(t);
  writeFileSync(join(root,'first.txt'),'first before');writeFileSync(join(root,'second.txt'),'second before');
  writeFileSync(join(root,'unrelated.txt'),'unrelated');
  const first=createPreMutationCheckpoint({tool:'file_write',path:'first.txt',content:'first after'},context,{dryRun:false,projectRoot:root});
  assert.ok(first);writeFileSync(join(root,'first.txt'),'first after');finalizeCheckpointAfterToolCall(first.id,context);
  const second=createPreMutationCheckpoint({tool:'file_write',path:'second.txt',content:'second after'},context,{dryRun:false,projectRoot:root});
  assert.ok(second);writeFileSync(join(root,'second.txt'),'second after');finalizeCheckpointAfterToolCall(second.id,context);
  const tail=createPreMutationCheckpoint({tool:'shell_exec',command:'node --version'},context,{dryRun:false,projectRoot:root});
  assert.equal(tail?.restore_status,'metadata_only');
  const shown=payload();
  const checkpoint=shown['checkpoint'] as Record<string,unknown>;
  assert.equal(checkpoint['available'],true);
  const quoted=process.platform==='win32'?`'${run}'`:`"${run}"`;
  assert.equal(checkpoint['restore_command'],`babel checkpoint restore ${second.id} --run ${quoted}`);
  assert.match(stripAnsi(formatRunResultHuman(shown)),/inspect its file coverage/);
  const found=findCheckpoint(second.id,{runDir:run});
  assert.equal(restoreCheckpoint(found.record).status,'restored');
  assert.equal(readFileSync(join(root,'second.txt'),'utf8'),'second before');
  assert.equal(readFileSync(join(root,'first.txt'),'utf8'),'first after','one checkpoint never claims whole-run undo');
  assert.equal(readFileSync(join(root,'unrelated.txt'),'utf8'),'unrelated');
  writeFileSync(join(root,'first.txt'),'later user edit');
  assert.equal(restoreCheckpoint(findCheckpoint(first.id,{runDir:run}).record).status,'refused');
  assert.equal(readFileSync(join(root,'first.txt'),'utf8'),'later user edit');
});

test('recovery commands quote shell metacharacters as literal paths',()=>{
  const run=process.platform==='win32'?"C:\\runs\\O'Neil $(quoted)":'/tmp/runs/$HOME/`quoted`/"double"';
  const command=buildCheckpointPayload(run,[]).inspect_command;
  assert.equal(command,process.platform==='win32'
    ? "babel checkpoint list --run 'C:\\runs\\O''Neil $(quoted)'"
    : 'babel checkpoint list --run "/tmp/runs/\\$HOME/\\`quoted\\`/\\"double\\""');
});

test('metadata-only or stale checkpoint hints never advertise a restorable checkpoint',t=>{
  const {root,run,context,payload}=fixture(t);
  createPreMutationCheckpoint({tool:'shell_exec',command:'node --version'},context,{dryRun:false,projectRoot:root});
  writeFileSync(join(run,'small_fix_checkpoint.json'),JSON.stringify({checkpoint_id:'missing-checkpoint'}));
  const shown=payload();
  const checkpoint=shown['checkpoint'] as Record<string,unknown>;
  assert.equal(checkpoint['available'],false);
  assert.equal(checkpoint['restore_command'],null);
  assert.match(String(checkpoint['inspect_command']),/checkpoint list --run/);
  assert.match(stripAnsi(formatRunResultHuman(shown)),/Restorable checkpoint: not established/);
});

for(const outcome of ['VERIFIED_COMPLETE','UNVERIFIED_PATCH','BLOCKED_POLICY']){
  test(`continue inspection preserves ${outcome} without replaying work`,t=>{
    const {root,run}=fixture(t);
    const file=join(run,'terminal_status_summary.json');
    const bytes=JSON.stringify({schema_version:1,artifact_type:'babel_terminal_status_summary',status:outcome,
      terminal_outcome:outcome,changed_files:['first.txt'],condition_summary:'Inspect recorded evidence.'});
    writeFileSync(file,bytes);
    const result=buildLiteContinueAssessment({projectRoot:root,run});
    assert.equal(result.terminal_outcome,outcome);
    assert.equal(result.status==='CHAIN_COMPLETE',outcome==='VERIFIED_COMPLETE');
    assert.match(formatLiteContinueAssessmentHuman(result),new RegExp(`Outcome: ${outcome}`));
    if(outcome==='UNVERIFIED_PATCH'){
      assert.equal(result.user_status,'not_verified');
      assert.match(result.next_command??'',/--inspect-only$/);
      assert.match(formatLiteContinueAssessmentHuman(result),/without authoritative verification/);
    }
    assert.equal(readFileSync(file,'utf8'),bytes);
  });
}
