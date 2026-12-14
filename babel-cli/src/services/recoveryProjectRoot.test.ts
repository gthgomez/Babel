import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,renameSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test,{type TestContext} from 'node:test';
import {findLatestRunPointer} from '../pipeline/runPointers.js';
import {latestEvidenceRun,resolveRecoveryProjectRoot} from './recovery.js';
import {createSessionEventLog,recordUserSubmitted,serializeSessionEventLog} from '../agent/sessionEvents.js';
import {createThreadEventLog,startTurn,serializeThreadEventLog,THREAD_EVENT_LOG_FILENAME,loadThreadEventLogFromDir} from '../agent/threadEventLog.js';
import {readDurableTerminalTruth} from './durableTerminalTruth.js';

function fixture(t:TestContext){
  const base=mkdtempSync(join(tmpdir(),'babel-root-recovery-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const selected=join(base,'selected'),foreign=join(base,'foreign'),runs=join(base,'runs');
  for(const directory of [selected,foreign,runs])mkdirSync(directory);
  return {base,selected,foreign,runs};
}
function savedChat(runs:string,id:string,root:string,date:string){
  const run=join(runs,'chat-sessions',id);mkdirSync(run,{recursive:true});
  const thread=createThreadEventLog(id);
  const turn=startTurn(thread,{task:'Read the project',model:'fixture',provider:'fixture',projectRoot:root,policyPreset:'read-only'});
  const session=createSessionEventLog(id);
  recordUserSubmitted(session,{task:'Read the project',projectRoot:root,turn_id:turn});
  const sessionPath=join(run,'session-events.jsonl');
  writeFileSync(sessionPath,serializeSessionEventLog(session));
  const threadPath=join(run,THREAD_EVENT_LOG_FILENAME);writeFileSync(threadPath,serializeThreadEventLog(thread));
  for(const path of [sessionPath,threadPath])utimesSync(path,new Date(date),new Date(date));
  return run;
}

test('physical project scope is honored without requiring a named project',t=>{
  const {selected,foreign,runs}=fixture(t);
  const selectedRun=join(runs,'selected-run'),foreignRun=join(runs,'foreign-run');
  for(const [run,root] of [[selectedRun,selected],[foreignRun,foreign]]){
    mkdirSync(run!);writeFileSync(join(run!,'manifest.json'),JSON.stringify({project_root:root}));
    writeFileSync(join(run!,'terminal_status_summary.json'),JSON.stringify({terminal_outcome:'UNVERIFIED_PATCH'}));
  }
  writeFileSync(join(runs,'.latest-run.json'),JSON.stringify({run_dir:foreignRun,project:'other',target_root:foreign,created_at:'2099-01-01T00:00:00Z'}));
  assert.equal(resolveRecoveryProjectRoot(undefined,selected),selected);
  assert.equal(findLatestRunPointer(runs,undefined,selected),null);
  assert.equal(latestEvidenceRun(runs,undefined,selected)?.runDir,selectedRun);
  assert.equal(latestEvidenceRun(runs)?.runDir,foreignRun,'explicitly unscoped inspection keeps global behavior');
  writeFileSync(join(selectedRun,'request.json'),JSON.stringify({project_root:foreign}));
  assert.equal(latestEvidenceRun(runs,undefined,selected),null,'contradictory run-owned roots cannot establish scope');
});

test('latest Chat selection ignores a newer foreign project but retains a bound corrupt run',t=>{
  const {selected,foreign,runs}=fixture(t);
  const mine=savedChat(runs,'mine',selected,'2026-01-01T00:00:00Z');
  const other=savedChat(runs,'other',foreign,'2026-02-01T00:00:00Z');
  assert.equal(latestEvidenceRun(runs,undefined,selected)?.runDir,mine);
  assert.equal(latestEvidenceRun(runs)?.runDir,other);
  const corrupt=savedChat(runs,'corrupt',selected,'2026-03-01T00:00:00Z');
  writeFileSync(join(corrupt,THREAD_EVENT_LOG_FILENAME),'{corrupt');
  assert.equal(latestEvidenceRun(runs,undefined,selected)?.runDir,corrupt,'a valid project-bound journal retains the failure for inspection');
  assert.equal(readDurableTerminalTruth(corrupt).corrupt,true);
  assert.equal(readDurableTerminalTruth(corrupt).success,false);
});

test('a replaced physical root or contradictory Chat journals never adopt another project',t=>{
  const {base,selected,foreign,runs}=fixture(t);
  const mine=savedChat(runs,'mine',selected,'2026-01-01T00:00:00Z');
  const recordedTurn=loadThreadEventLogFromDir(mine)?.events.find(event=>event.kind==='turn_started');
  assert.equal(recordedTurn?.kind,'turn_started');
  if(!recordedTurn||recordedTurn.kind!=='turn_started')throw new Error('The fixture must retain its original thread turn');
  const session=createSessionEventLog('mine');recordUserSubmitted(session,{task:'foreign',projectRoot:foreign,turn_id:recordedTurn.turn_id});
  writeFileSync(join(mine,'session-events.jsonl'),serializeSessionEventLog(session));
  assert.equal(latestEvidenceRun(runs,undefined,selected),null);
  assert.equal(latestEvidenceRun(runs,undefined,foreign),null);
  const stable=savedChat(runs,'stable',selected,'2026-02-01T00:00:00Z');
  assert.equal(latestEvidenceRun(runs,undefined,selected)?.runDir,stable);
  renameSync(selected,join(base,'old-selected'));mkdirSync(selected);
  assert.equal(latestEvidenceRun(runs,undefined,selected),null,'the recorded device/inode mismatch is retained');
});
