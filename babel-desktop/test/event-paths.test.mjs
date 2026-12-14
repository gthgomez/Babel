import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {projectPacketPaths} from '../native/event-paths.mjs';
import {projectRelativeEventPath,readProjectFile} from '../native/workspace.mjs';
import {workerEventToDesktop} from '../native/private-worker-run.mjs';
import {normalizeEvent,rememberChange,safeProjectPath} from '../src/core.mjs';

test('child, worker and terminal-only changes share the admitted project path projection', async t=>{
  const fixture=mkdtempSync(join(tmpdir(),'babel-event-paths-'));
  t.after(()=>rmSync(fixture,{recursive:true,force:true}));
  const root=join(fixture,'project');mkdirSync(join(root,'src'),{recursive:true});
  const absolute=join(root,'src','changed.txt');writeFileSync(absolute,'changed\n');
  const child={type:'file.changed',item:{path:absolute,additions:1,deletions:0}};
  const worker=workerEventToDesktop({type:'file_changed',path:absolute,additions:1,deletions:0});
  let rows=[];
  for(const event of [child,worker,{type:'file.changed',item:{path:'src/changed.txt'}}]){
    const projected=projectPacketPaths({runId:'fixture',kind:'event',event},root);
    assert.equal(projected.event.item.path,'src/changed.txt');
    assert.equal(projected.event.item.raw_path,event.item.path);
    rows=rememberChange(rows,projected.event.item.path,1,0);
  }
  assert.equal(rows.length,1);
  assert.equal((await readProjectFile(root,rows[0].path)).text,'changed\n');
  for(const type of ['run_complete','turn.completed']){
    const original={kind:'event',event:{type,result:{terminal_outcome:'UNVERIFIED_PATCH',changed_files:[absolute,'src/changed.txt']}}};
    const projected=projectPacketPaths(original,root);
    const terminal=normalizeEvent(projected.event);
    assert.deepEqual(terminal.raw.changed_files,['src/changed.txt']);
    assert.deepEqual(terminal.raw.raw_changed_files,[absolute,'src/changed.txt']);
    assert.equal(terminal.status,'unverified');
    assert.deepEqual(original.event.result.changed_files,[absolute,'src/changed.txt'],'audit input is not mutated');
  }
});

test('display normalization preserves the physical scope and renderer rejection fence', t=>{
  const fixture=mkdtempSync(join(tmpdir(),'babel-event-scope-'));
  t.after(()=>rmSync(fixture,{recursive:true,force:true}));
  const root=join(fixture,'project'),other=join(fixture,'other');mkdirSync(root);mkdirSync(other);
  writeFileSync(join(other,'outside.txt'),'outside');
  symlinkSync(other,join(root,'linked'),process.platform==='win32'?'junction':'dir');
  for(const value of [join(other,'outside.txt'),'../other/outside.txt','linked/outside.txt',
    'credentials.json','.env','C:\\outside\\file.txt','src/../other.txt','bad\0path']){
    assert.equal(projectRelativeEventPath(root,value),null,value);
    const packet=projectPacketPaths({kind:'event',event:{type:'file.changed',item:{path:value}}},root);
    assert.equal(rememberChange([],packet.event.item.path,0,0).length,0,value);
    assert.equal(packet.event.item.raw_path,value);
  }
  assert.equal(projectRelativeEventPath(root,join(root,'new.txt')),'new.txt','untracked or deleted files retain a safe display path');
  assert.equal(projectRelativeEventPath(root,'folder\\deleted.txt'),'folder/deleted.txt');
  assert.equal(projectRelativeEventPath(null,'new.txt'),null,'conversation has no project');
  assert.equal(safeProjectPath(join(root,'new.txt')),'','renderer still rejects absolute paths');
  assert.equal(safeProjectPath('../other/outside.txt'),'');
});
