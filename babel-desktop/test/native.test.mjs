import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const load = (name) => import(`../native/${name}.mjs`).catch(() => ({}));

test('child environment marks only a legacy resume as an explicit profile migration',async()=>{
 const {buildChildEnvironment}=await load('child');
 const base={PATH:'x',BABEL_PROJECT_ROOT:'ambient',BABEL_ALLOWED_ROOTS:'ambient',BABEL_EXECUTION_PROFILE:'read_only_audit'};
 const fresh=buildChildEnvironment(base,{runId:'run-1',executionScope:{kind:'project',projectRoot:'C:/p'}});
 assert.equal(fresh.BABEL_DESKTOP_IPC,'1');
 assert.equal(fresh.BABEL_DESKTOP_RESUME_PROFILE_SELECTION,undefined);
 assert.equal(fresh.BABEL_PROJECT_ROOT,'ambient');
 assert.equal(fresh.BABEL_EXECUTION_PROFILE,undefined,'desktop passes the effective profile explicitly');
 const legacy=buildChildEnvironment(base,{runId:'run-2',executionScope:{kind:'project',projectRoot:'C:/p'},resumeProfileSelection:true});
 assert.equal(legacy.BABEL_DESKTOP_RESUME_PROFILE_SELECTION,'explicit');
 const conversation=buildChildEnvironment(base,{runId:'run-3',executionScope:{kind:'conversation'}});
 assert.equal(conversation.BABEL_PROJECT_ROOT,undefined);
 assert.equal(conversation.BABEL_ALLOWED_ROOTS,undefined);
});
test('closing an idle window quits while a busy window requires a choice',async()=>{
 const {decideWindowClose,decideLastWindow,CLOSE_GRACE_MS}=await load('lifecycle');
 assert.equal(decideWindowClose({busy:false,closing:false}),'close');
 assert.equal(decideWindowClose({busy:true,closing:false}),'ask');
 assert.equal(decideWindowClose({busy:true,closing:true}),'wait');
 assert.equal(decideLastWindow(),'quit');
 assert.equal(CLOSE_GRACE_MS>1500,true);
});
test('decoder preserves fragmented UTF-8 and fragmented JSON lines',async()=>{
 const {JsonlDecoder}=await load('stream');assert.equal(typeof JsonlDecoder,'function');
 const events=[],errors=[];const d=new JsonlDecoder(v=>events.push(v),v=>errors.push(v));
 const b=Buffer.from('{"type":"assistant_chunk","chunk":"café 🧪"}\n');
 for(let i=0;i<b.length;i++)d.push(b.subarray(i,i+1));d.end();
 assert.equal(events[0].chunk,'café 🧪');assert.deepEqual(errors,[]);
});
test('decoder bounds oversized lines and recovers for following events',async()=>{
 const {JsonlDecoder}=await load('stream');assert.equal(typeof JsonlDecoder,'function');
 const events=[],errors=[];const d=new JsonlDecoder(v=>events.push(v),v=>errors.push(v),{maxLineBytes:64});
 d.push(Buffer.from('x'.repeat(100)));d.push(Buffer.from('more\n{"type":"run_start"}\n'));d.end();
 assert.equal(errors.length,1);assert.equal(events[0].type,'run_start');
});
test('decoder reports malformed data without treating it as successful output',async()=>{
 const {JsonlDecoder}=await load('stream');assert.equal(typeof JsonlDecoder,'function');
 const events=[],errors=[];const d=new JsonlDecoder(v=>events.push(v),v=>errors.push(v));
 d.push(Buffer.from('not json\n[]\n{"type":"run_start"}'));d.end();
 assert.equal(errors.length,2);assert.deepEqual(events,[{type:'run_start'}]);
});
test('remote serve arguments stay absolute and loopback-scoped',async()=>{
 const {buildRemoteServeArgs}=await load('remoteHost');assert.equal(typeof buildRemoteServeArgs,'function');
 const entry=join(tmpdir(),'Babel Space','index.js');const root=join(tmpdir(),'project space');
 const args=buildRemoteServeArgs(entry,root,{port:4545});
  assert.deepEqual(args,[entry,'remote','serve','--port','4545','--project',root,'--execution-profile','safe_repo']);
  assert.deepEqual(buildRemoteServeArgs(entry,root,{port:4545,sharedSession:true}),[entry,'remote','serve','--port','4545','--project',root,'--execution-profile','safe_repo','--shared-session']);
 assert.throws(()=>buildRemoteServeArgs('relative',root));
});
test('a superseded start cannot clear a newer remote bridge reference',async()=>{
 const {releaseBridgeIfCurrent}=await load('remoteHost');assert.equal(typeof releaseBridgeIfCurrent,'function');
 const obsolete={id:'obsolete'};const successor={id:'successor'};
 assert.equal(releaseBridgeIfCurrent(obsolete,obsolete),null);
 assert.equal(releaseBridgeIfCurrent(successor,obsolete),successor);
 assert.equal(releaseBridgeIfCurrent(null,obsolete),null);
});
test('child arguments cannot turn task text into options or shell commands',async()=>{
 const {buildRunArgs}=await load('child');assert.equal(typeof buildRunArgs,'function');
 const entry=join(tmpdir(),'Babel Space','index.js');const root=join(tmpdir(),'project space');
 const task='--yes; echo unsafe && exit';const args=buildRunArgs(entry,root,{task,mode:'chat'});
 assert.deepEqual(args.slice(-2),['--',task]);
 assert.ok(args.includes('--execution-profile')&&args.includes('host_native'));
 assert.ok(!args.includes('--read-only'));
 assert.ok(!args.includes('--resume-chat'));
 assert.ok(!args.slice(0,-1).includes('--yes'));
 const resumed=buildRunArgs(entry,root,{task:'hello',mode:'chat',sessionId:'chat-abc123'});
 assert.ok(resumed.indexOf('--resume-chat')<resumed.lastIndexOf('--'));
 assert.equal(resumed[resumed.indexOf('--resume-chat')+1],'chat-abc123');
 assert.throws(()=>buildRunArgs(entry,root,{task:'hello',mode:'chat',sessionId:'../chat'}));
 assert.throws(()=>buildRunArgs(entry,root,{task:'hello',mode:'invented'}));
 assert.throws(()=>buildRunArgs(entry,root,{task:'',mode:'chat'}));
});

test('conversation child requires an explicit empty project binding and administrative launch directory',async()=>{
 const {buildRunArgs,BabelChild}=await load('child');
 const entry=fileURLToPath(new URL('./fixture-cli.mjs',import.meta.url));
 const request={runId:'conversation-fixture',task:'Hello',mode:'chat',executionScope:{kind:'conversation'}};
 const args=buildRunArgs(entry,null,request);
 assert.equal(args[args.indexOf('--execution-scope')+1],'conversation');
 assert.equal(args.includes('--project-root'),false);
 assert.throws(()=>buildRunArgs(entry,null,{...request,executionScope:undefined}));
 assert.throws(()=>buildRunArgs(entry,tmpdir(),request));
 assert.throws(()=>buildRunArgs(entry,null,{...request,mode:'deep'}));
 assert.throws(()=>new BabelChild({executable:process.execPath,entry,projectRoot:null}));
 const packets=[];
 const child=new BabelChild({executable:process.execPath,entry,projectRoot:null,launchDirectory:tmpdir(),env:{BABEL_PROJECT_ROOT:'ambient',BABEL_ALLOWED_ROOTS:'ambient',BABEL_PROJECT_CREDENTIALS_DIR:'ambient',BABEL_LEGACY_CLI_ENV:'1'},inheritEnv:false});
 await new Promise((resolve,reject)=>{child.start(request,packet=>{packets.push(packet);if(packet.kind==='exit')resolve();});setTimeout(()=>reject(new Error('fixture did not settle')),5000).unref();});
 assert.ok(packets.some(packet=>packet.kind==='event'));
 assert.equal(packets.find(packet=>packet.event?.type==='fixture_scope')?.event.projectAuthorityPresent,false);
});
test('workspace reader rejects traversal, secrets, binary files and symlink escape',async()=>{
 const {listDirectory,readProjectFile}=await load('workspace');assert.equal(typeof readProjectFile,'function');
 const dir=await mkdtemp(join(tmpdir(),'babel-workspace-'));
 try{
  await writeFile(join(dir,'README.md'),'hello');await writeFile(join(dir,'.env'),'secret');await writeFile(join(dir,'binary.bin'),Buffer.from([0,1,2]));
  await assert.rejects(()=>readProjectFile(dir,'../elsewhere'));
  await assert.rejects(()=>readProjectFile(dir,'.env'));
  await assert.rejects(()=>readProjectFile(dir,'C:\\Windows\\file'));
  await assert.rejects(()=>readProjectFile(dir,'binary.bin'));
  const text=await readProjectFile(dir,'README.md');assert.equal(text.text,'hello');
  const files=await listDirectory(dir,'.');assert.ok(!files.some(f=>f.name==='.env'));
  if(process.platform!=='win32'){await symlink(tmpdir(),join(dir,'outside'));await assert.rejects(()=>readProjectFile(dir,'outside/anything'));}
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('read-only child transport emits fixture events and rejects concurrent execution',async()=>{
 const {BabelChild}=await load('child');assert.equal(typeof BabelChild,'function');
 const events=[];const entry=fileURLToPath(new URL('./fixture-cli.mjs',import.meta.url));
 const child=new BabelChild({executable:process.execPath,entry,projectRoot:tmpdir(),env:(await load('childEnv')).applySelectedModelEnvironment({BABEL_COMPACTION_MODEL:'saved-default',BABEL_DIFF_CRITIC_MODEL:'saved-default'},{modelId:'deepseek/deepseek-v4-flash-0731'})});
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('Fixture child failed to finish')),4000);
  child.start({runId:'test-run',task:'Read a fixture',mode:'chat',model:'selected-model'},packet=>{events.push(packet);if(packet.kind==='exit'){clearTimeout(timer);resolve();}});
  assert.throws(()=>child.start({runId:'two',task:'another',mode:'chat'},()=>{}),/already running/);
 });
 assert.equal(child.busy,false);
 assert.ok(events.some(p=>p.kind==='event'&&p.event.type==='assistant_chunk'));
 assert.equal(events.find(p=>p.event?.type==='fixture_environment')?.event.daemonEnabled,'false');
 assert.equal(events.find(p=>p.event?.type==='fixture_route')?.event.compactionModel,'deepseek/deepseek-v4-flash-0731');
 assert.equal(events.find(p=>p.event?.type==='fixture_route')?.event.criticModel,'deepseek/deepseek-v4-flash-0731');
 assert.ok(events.every(p=>p.runId==='test-run'));
 assert.equal(events.at(-1).code,0);
});

test('saved chats are read from Babel session transcripts only',async()=>{
 const {listSavedChats,readSavedChat,messagesFromTranscript}=await load('sessions');
 assert.equal(typeof listSavedChats,'function');
 assert.equal(messagesFromTranscript('{"role":"system","content":"hidden"}\n{"role":"user","content":"Fix the timeout"}\n{"role":"tool","content":"skip"}\n{"role":"assistant","content":"Done."}\n').messages.map(m=>m.role).join(','), 'user,assistant');
 const root=await mkdtemp(join(tmpdir(),'babel-desktop-sessions-'));
 const desktop=join(root,'babel-desktop');
 const session=join(root,'runs','chat-sessions','chat-abc123');
 await mkdir(session,{recursive:true});
 await mkdir(desktop);
 await writeFile(join(session,'transcript.jsonl'),'{"role":"user","content":"Fix the timeout"}\n{"role":"assistant","content":"I updated the controller."}\n{"role":"user","content":"finish"}\n');
 await writeFile(join(root,'runs','chat-sessions','..bad','transcript.jsonl'),'{"role":"user","content":"no"}\n').catch(()=>{});
 const listed=await listSavedChats(desktop);
 assert.equal(listed.sessions.length,1);
 assert.equal(listed.sessions[0].id,'chat-abc123');
 assert.equal(listed.sessions[0].title,'Fix the timeout');
 assert.equal(listed.sessions[0].title.includes('finish'),false);
 const opened=await readSavedChat(desktop,'chat-abc123');
 assert.equal(opened.messages[1].text,'I updated the controller.');
 assert.equal(opened.messages[1].status,'unverified');
 await writeFile(join(session,'session-events.jsonl'),`${JSON.stringify({kind:'turn_ended',turn_id:'1',outcome:'VERIFIED_COMPLETE',status:'ok'})}\n${JSON.stringify({kind:'turn_ended',turn_id:'2',outcome:'AGENT_FAILURE',status:'failed'})}\n`);
 const withOutcomes=await readSavedChat(desktop,'chat-abc123');
 assert.equal(withOutcomes.messages[1].status,'unverified');
 assert.equal(withOutcomes.messages.length,3);
 await assert.rejects(()=>readSavedChat(desktop,'../chat-abc123'));
 await rm(root,{recursive:true,force:true});
});
test('official runtime resolves the sibling babel-cli build',async()=>{
 const {resolveOfficialCli}=await load('runtime');assert.equal(typeof resolveOfficialCli,'function');
 const dir=await mkdtemp(join(tmpdir(),'babel-desktop-runtime-'));
 try{
  const desktop=join(dir,'babel-desktop');
  const cli=join(dir,'babel-cli','dist','index.js');
  await mkdir(desktop);
  const missing=resolveOfficialCli(desktop);
  assert.equal(missing.ready,false);
  assert.equal(missing.label,'babel-cli/dist/index.js');
  await mkdir(join(dir,'babel-cli','dist'),{recursive:true});
  await writeFile(cli,'');
  const found=resolveOfficialCli(desktop);
  assert.equal(found.ready,true);
  assert.equal(found.path,cli);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('native origin admits only the packaged application document',async()=>{
 const {isAppUrl}=await load('security');assert.equal(typeof isAppUrl,'function');
 assert.equal(isAppUrl('babel://app/index.html'),true);
 for(const url of ['https://app/index.html','babel://evil/index.html','babel://app/index.html?x=1','babel://app/index.html#x','babel://app/../other','file:///tmp/index.html']) assert.equal(isAppUrl(url),false,url);
});
test('native preferences contain only absolute UI connection paths',async()=>{
 const {parsePreferences}=await load('security');assert.equal(typeof parsePreferences,'function');
 assert.deepEqual(parsePreferences({cliEntry:join(tmpdir(),'index.js'),projectRoot:tmpdir(),apiKey:'never persisted'}),{cliEntry:join(tmpdir(),'index.js'),projectRoot:tmpdir(),projectCredentialRoot:null,executionProfile:null,executionProfileRoot:null,executionProfileIdentity:null,sandboxImage:null,sandboxImageReference:null});
 assert.deepEqual(parsePreferences({cliEntry:'relative.js',projectRoot:[],projectCredentialRoot:'relative'}),{cliEntry:null,projectRoot:null,projectCredentialRoot:null,executionProfile:null,executionProfileRoot:null,executionProfileIdentity:null,sandboxImage:null,sandboxImageReference:null});
 assert.equal(parsePreferences({projectRoot:tmpdir(),projectCredentialRoot:tmpdir()}).projectCredentialRoot,tmpdir());
});
