import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {EventEmitter} from 'node:events';
import {runInNewContext} from 'node:vm';
import {RemoteBridgeChild,releaseBridgeIfCurrent,sharedBridgeRunBlockReason,buildRemoteServeArgs} from '../native/remoteHost.mjs';
import {SharedProtocolRun,buildHostRunArgs} from '../native/sharedProtocolRun.mjs';
import {BabelChild,buildRunArgs,environmentForExecutionProfile} from '../native/child.mjs';
import {parsePreferences} from '../native/security.mjs';
import {inspectProjectIdentity} from '../native/project-authority.mjs';
import {resolveSessionExecutionProfile} from '../native/session-profile.mjs';

const source=readFileSync(new URL('../native/main.mjs',import.meta.url),'utf8');
function region(start,end){const from=source.indexOf(start),to=source.indexOf(end,from);assert.ok(from>=0&&to>from);return source.slice(from,to);}
async function fixture(t){const base=await mkdtemp(join(tmpdir(),'babel-shared-policy-'));t.after(()=>rm(base,{recursive:true,force:true}));const project=join(base,'project');await mkdir(project);return {base,project};}
async function freePort(){const socket=createServer();await new Promise((resolve,reject)=>{socket.once('error',reject);socket.listen(0,'127.0.0.1',resolve);});const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));return port;}

test('a real bridge child receives an explicit immutable profile and Docker cannot inherit host overrides',async t=>{
  const {base,project}=await fixture(t),entry=join(base,'bridge.mjs'),receipt=join(base,'bridge.json');
  await writeFile(entry,`import {writeFileSync} from 'node:fs';import {createServer} from 'node:http';
const args=process.argv.slice(2),port=Number(args[args.indexOf('--port')+1]);
writeFileSync(${JSON.stringify(receipt)},JSON.stringify({args,cwd:process.cwd(),ambient:process.env.BABEL_EXECUTION_PROFILE??null,fallback:process.env.BABEL_ALLOW_HOST_FALLBACK??null,disabled:process.env.BABEL_DOCKER_DISABLE??null,trust:process.env.BABEL_DESKTOP_WORKSPACE_TRUST_REVISION??null}));
createServer((_req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,instance:process.env.BABEL_BRIDGE_INSTANCE}));}).listen(port,'127.0.0.1',()=>console.log('Babel Remote listening on http://127.0.0.1:'+port));`);
  for(const profile of ['host_native','safe_repo']){
    const bridge=new RemoteBridgeChild({executable:process.execPath,entry,projectRoot:project,executionProfile:profile,workspaceTrustRevision:'fixture-revision',inheritEnv:false,env:{PATH:process.env.PATH,BABEL_EXECUTION_PROFILE:'host_native',BABEL_ALLOW_HOST_FALLBACK:'1',BABEL_DOCKER_DISABLE:'true'}});
    try{
      assert.throws(()=>{bridge.executionProfile='other';},TypeError);
      await bridge.start({port:await freePort(),sharedSession:true,readyTimeoutMs:4000});
      const record=JSON.parse(await readFile(receipt,'utf8'));
      assert.equal(record.args[record.args.indexOf('--execution-profile')+1],profile);assert.equal(record.cwd,project);assert.equal(record.ambient,null);
      assert.equal(record.trust,bridge.workspaceTrustRevision);
      if(profile==='safe_repo'){assert.equal(record.fallback,null);assert.equal(record.disabled,null);}
      assert.equal(bridge.executionProfile,profile);
    }finally{bridge.stop();await bridge.waitForOwnedChildExit(4000);}
  }
  assert.throws(()=>buildRemoteServeArgs(entry,project,{executionProfile:'unknown'}),/profile/);
  assert.throws(()=>buildHostRunArgs(entry,project,{runId:'invalid',mode:'chat',task:'Inspect',executionProfile:'unknown'}),/profile/);
});

test('bridge startup requires a current project grant; saved and cross-project profiles cannot grant new server authority',async t=>{
  const {base,project}=await fixture(t),sessions=join(base,'sessions'),other=join(base,'other');await mkdir(sessions);await mkdir(other);
  const identity=await inspectProjectIdentity(project);
  for(const [id,profile,boundary] of [['saved-host','host_native','host'],['saved-docker','safe_repo','docker']]){
    await mkdir(join(sessions,id));await writeFile(join(sessions,id,'execution-policy.json'),JSON.stringify({version:1,profile,effectiveBoundary:boundary}));
  }
  let start,credentialReads=0,doctorCalls=0,revision='original',afterCredentials;const launches=[];
  const trust=()=>({trusted:revision!==null,revision});
  const preferences=parsePreferences({projectRoot:project,executionProfile:'host_native',executionProfileRoot:project,executionProfileIdentity:identity.id});
  const context={preferences,packageRoot:base,runtimeEnvironment:()=>({}),runsSessionsDir:()=>sessions,resolveSessionExecutionProfile,EXECUTION_PROFILE:'host_native',
    handle:(_channel,handler)=>start=handler,withConnectionChange:fn=>fn(),emitSharedSessionTrace(){},remoteAdmissionEpoch:0,remoteBridge:null,
    activeCliEntry:()=>join(base,'bridge.mjs'),app:{isPackaged:false,getPath:()=>base},projectAuthority:{admit:async()=>({identity:await inspectProjectIdentity(context.preferences.projectRoot)}),isCurrent:()=>true},ensureCliWorkspaceTrust:async()=>trust(),inspectCliWorkspaceTrust:async()=>trust(),
    ownedCliEnvironment:async()=>{credentialReads++;afterCredentials?.();return {BABEL_EXECUTION_PROFILE:'host_native',BABEL_ALLOW_HOST_FALLBACK:'1',BABEL_DOCKER_DISABLE:'true'};},environmentForExecutionProfile,
    officialRuntime:()=>({executable:process.execPath}),diagnostics:null,sharedDiagnostics:async(_runtime,options,profile)=>{doctorCalls++;assert.equal(profile,'safe_repo');assert.equal(options.env.BABEL_ALLOW_HOST_FALLBACK,undefined);return {ready:true};},packagedSandboxPrerequisiteMessage:()=> 'Docker unavailable',
    RemoteBridgeChild:class extends RemoteBridgeChild{constructor(options){super(options);launches.push(options);}async start(){return {started:true};}},releaseBridgeIfCurrent,
  };
  runInNewContext(region('function resolveDesktopExecutionProfile(','let projectAuthority=')+region("  handle('babel:start-remote-bridge'","  handle('babel:stop-remote-bridge'"),context);
  await assert.rejects(()=>start({sessionId:'saved-docker'}),/saved session and project execution choices differ/);
  context.preferences={...preferences,projectRoot:other};
  await assert.rejects(()=>start({sessionId:'saved-host'}),/Choose Host or Docker/);
  context.preferences={...preferences,executionProfileIdentity:null};
  await assert.rejects(()=>start({sessionId:'saved-host'}),/Choose Host or Docker/);
  assert.equal(credentialReads,0);assert.equal(doctorCalls,0);assert.equal(launches.length,0);
  for(const [profile,sessionId] of [['host_native','saved-host'],['safe_repo','saved-docker']]){
    context.preferences={...preferences,executionProfile:profile};context.remoteBridge=null;
    assert.equal((await start({sessionId})).started,true);assert.equal(launches.at(-1).executionProfile,profile);assert.equal(launches.at(-1).projectRoot,project);
    assert.equal(launches.at(-1).env.BABEL_EXECUTION_PROFILE,undefined);
    if(profile==='safe_repo'){assert.equal(launches.at(-1).env.BABEL_ALLOW_HOST_FALLBACK,undefined);assert.equal(launches.at(-1).env.BABEL_DOCKER_DISABLE,undefined);}
  }
  assert.equal(credentialReads,2);assert.equal(doctorCalls,1);
  context.preferences=preferences;context.remoteBridge=null;
  afterCredentials=()=>{revision='renewed';};
  await assert.rejects(()=>start({sessionId:'saved-host'}),/trust changed/i);
  assert.equal(launches.length,2);
});

test('native dispatch refuses a mismatched saved profile before claim and preserves real shared/local Host and Docker launchers',async t=>{
  const {base,project}=await fixture(t),entry=join(base,'run.mjs'),receipt=join(base,'runs.jsonl');
  await writeFile(entry,`import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(receipt)},JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),ambient:process.env.BABEL_EXECUTION_PROFILE??null,fallback:process.env.BABEL_ALLOW_HOST_FALLBACK??null,disabled:process.env.BABEL_DOCKER_DISABLE??null,trust:process.env.BABEL_DESKTOP_WORKSPACE_TRUST_REVISION??null})+'\\n');console.log(JSON.stringify({type:'run_complete',result:{terminal_outcome:'UNVERIFIED_PATCH'}}));`);
  let submit,claims=0,providerReads=0,finish;
  const identity={id:'owned-project',root:project};
  const context={
    handle:(_channel,handler)=>submit=handler,emitSharedSessionTrace(){},assertRunAdmissionIdle(){},runAdmission:false,runAdmissionEpoch:0,remoteAdmissionEpoch:0,
    selectedProfile:'host_native',remoteBridge:{state:'ready',running:true,sharedSession:true,port:4545,desktopClientId:'fixture-controller',desktopProofKey:'fixture-proof',executionProfile:'host_native',workspaceTrustRevision:'original'},
    activeCliEntry:()=>entry,app:{isPackaged:false,getPath:()=>base},preferences:{projectRoot:project},packageRoot:base,
    projectAuthority:{admit:async()=>({identity}),isCurrent:()=>true},ensureCliWorkspaceTrust:async()=>({revision:'original'}),inspectCliWorkspaceTrust:async()=>({trusted:true,revision:'original'}),runtimeEnvironment:()=>({}),
    resolveDesktopExecutionProfile:sessionId=>({profile:sessionId==='saved-docker'?'safe_repo':context.selectedProfile,recorded:true}),getInfo:async()=>({ready:true}),
    ownedCliEnvironment:async()=>({PATH:process.env.PATH,BABEL_EXECUTION_PROFILE:'host_native',BABEL_ALLOW_HOST_FALLBACK:'1',BABEL_DOCKER_DISABLE:'true'}),environmentForExecutionProfile,sharedBridgeRunBlockReason,
    officialRuntime:()=>({executable:process.execPath}),diagnostics:null,sharedDiagnostics:async()=>({ready:true}),packagedSandboxPrerequisiteMessage:()=> 'Docker unavailable',
    readProviderRoute:()=>{providerReads++;return {provider:'openrouter',model:'fixture-route'};},modeUnavailableReason:()=>null,qualifiedProviders:()=>[{id:'openrouter',routes:[{id:'fixture-route',modelId:'fixture-model',enabled:true}]}],
    runAuthority:null,workerThreadCompatible:()=>true,runsThreadsDir:()=>join(base,'threads'),buildRunArgs,applySelectedModelEnvironment:env=>env,
    runAdmissionLedger:{claim:async()=>{claims++;return true;}},residentWorkerEligible:()=>false,retireResidentWorker:async()=>{},runner:null,
    SharedProtocolRun,BabelChild,backgroundStatus:'',projectPacketPaths:packet=>packet,handleBabelPacket:packet=>{if(packet.kind==='exit')finish?.(packet);},updateTray(){},
  };
  runInNewContext(region("  handle('babel:run'",'  createWindow();'),context);
  await assert.rejects(()=>submit({runId:'mismatch',mode:'chat',task:'Inspect',sessionId:'saved-docker'}),/Stop the remote bridge/);
  await assert.rejects(()=>submit({runId:'wrong-mode',mode:'deep',task:'Inspect'}),/Chat only/);
  context.remoteBridge.workspaceTrustRevision='stale';
  await assert.rejects(()=>submit({runId:'stale-bridge',mode:'chat',task:'Inspect'}),/Restart the remote bridge/);
  assert.equal(claims,0);assert.equal(providerReads,0);assert.equal(context.runAdmission,false);await assert.rejects(()=>readFile(receipt),{code:'ENOENT'});
  for(const shared of [true,false])for(const profile of ['host_native','safe_repo']){
    context.selectedProfile=profile;
    context.remoteBridge=shared?{state:'ready',running:true,sharedSession:true,port:4545,desktopClientId:'fixture-controller',desktopProofKey:'fixture-proof',executionProfile:profile,workspaceTrustRevision:'original'}:null;
    let timer;const exited=new Promise((resolve,reject)=>{finish=resolve;timer=setTimeout(()=>reject(new Error('run did not exit')),5000);});
    try{
      const result=await submit({runId:`${shared?'shared':'local'}-${profile}`,mode:'chat',task:'Inspect'});
      assert.equal(result.started,true);assert.equal(result.executionProfile,profile);assert.equal((await exited).code,0);
    }finally{clearTimeout(timer);finish=null;context.runner?.cancel();}
  }
  const records=(await readFile(receipt,'utf8')).trim().split('\n').map(line=>JSON.parse(line));assert.equal(records.length,4);assert.equal(claims,4);
  for(let i=0;i<records.length;i++){
    const profile=i%2===0?'host_native':'safe_repo',record=records[i];
    assert.equal(record.args[record.args.indexOf('--execution-profile')+1],profile);assert.equal(record.ambient,null);assert.equal(record.trust,'original');
    assert.equal(record.args.includes('host-run'),i<2);assert.equal(record.args.includes('run'),i>=2);
    if(profile==='safe_repo'){assert.equal(record.fallback,null);assert.equal(record.disabled,null);}
  }
});

test('Desktop fences cancellation and regrants across resident and fallback Host runs', async t=>{
  const {base,project}=await fixture(t);
  const identity={id:'owned-project',root:project};
  let submit,revision='first',nativeRevision='native-first',afterClaim,afterShutdown;
  const starts=[],stops=[],fallbackStarts=[];
  const status=()=>({identity,trusted:revision!==null,revision});
  const context={
    handle:(_channel,handler)=>submit=handler,emitSharedSessionTrace(){},assertRunAdmissionIdle(){},
    runAdmission:false,runAdmissionEpoch:0,remoteAdmissionEpoch:0,remoteBridge:null,
    activeCliEntry:()=>join(base,'cli.mjs'),app:{isPackaged:false,getPath:()=>base},preferences:{projectRoot:project},
    projectAuthority:{admit:async()=>({identity,revision:nativeRevision}),isCurrent:admission=>admission.revision===nativeRevision},
    ensureCliWorkspaceTrust:async()=>{if(!revision)throw new Error('Trust revoked');return status();},
    inspectCliWorkspaceTrust:async()=>status(),runtimeEnvironment:()=>({}),
    resolveDesktopExecutionProfile:()=>({profile:'host_native',recorded:true}),getInfo:async()=>({ready:true}),
    ownedCliEnvironment:async()=>({}),environmentForExecutionProfile,sharedBridgeRunBlockReason,
    officialRuntime:()=>({executable:process.execPath}),readProviderRoute:()=>({provider:'openrouter',model:'route'}),
    modeUnavailableReason:()=>null,qualifiedProviders:()=>[{id:'openrouter',routes:[{id:'route',modelId:'model'}]}],
    runAuthority:null,buildRunArgs,applySelectedModelEnvironment:env=>env,
    runAdmissionLedger:{claim:async()=>{afterClaim?.();return true;}},residentWorkerEligible:()=>true,
    residentWorker:null,residentWorkerIdentity:null,runner:null,join,dirname:()=>base,
    PrivateWorkerRun:class {
      accepted=revision;
      start(){starts.push(this.accepted);}
      async shutdown(){stops.push(this.accepted);afterShutdown?.();}
    },
    BabelChild:class {start(request){fallbackStarts.push(request.runId);}},
    backgroundStatus:'',updateTray(){},
  };
  runInNewContext(region('async function retireResidentWorker()', '/**'),context);
  runInNewContext(region("  handle('babel:run'",'  createWindow();'),context);
  const send=runId=>submit({runId,mode:'chat',task:'Inspect'});
  assert.equal((await send('one')).started,true);
  assert.equal((await send('two')).started,true);
  assert.deepEqual(stops,[]);
  revision=null;
  await assert.rejects(()=>send('revoked'),/revoked/);
  revision='second';
  assert.equal((await send('regranted')).started,true);
  assert.deepEqual(starts,['first','first','second']);
  assert.deepEqual(stops,['first']);

  afterClaim=()=>{revision='third';};
  await assert.rejects(()=>send('changed-during-claim'),/trust changed/i);
  afterClaim=null;
  afterShutdown=()=>{context.runAdmissionEpoch++;context.runAuthority=null;};
  assert.equal((await send('cancelled-during-shutdown')).started,false);
  assert.deepEqual(starts,['first','first','second']);
  assert.deepEqual(stops,['first','second']);

  afterShutdown=null;
  assert.equal((await send('resident-before-fallback')).started,true);
  context.residentWorkerEligible=()=>false;
  afterShutdown=()=>{context.runAdmissionEpoch++;};
  assert.equal((await send('cancel-fallback-while-retiring')).started,false);
  assert.deepEqual(fallbackStarts,[]);

  context.residentWorkerEligible=()=>true;
  afterShutdown=null;
  assert.equal((await send('resident-before-regrant')).started,true);
  context.residentWorkerEligible=()=>false;
  afterShutdown=()=>{revision='fourth';};
  await assert.rejects(()=>send('cli-regrant-while-retiring'),/trust changed/i);
  assert.deepEqual(fallbackStarts,[]);

  afterShutdown=null;
  afterClaim=()=>{nativeRevision='native-second';};
  assert.equal((await send('native-regrant-while-claiming')).started,false);
  assert.deepEqual(fallbackStarts,[]);
  afterClaim=null;
  assert.equal((await send('fallback-under-current-trust')).started,true);
  assert.deepEqual(fallbackStarts,['fallback-under-current-trust']);
});

test('bridge stop retains admission ownership until observed exit and after a timeout',async()=>{
  let close,fail;
  const bridge={state:'ready',get running(){return this.state==='ready';},sharedSession:true,stop(){this.state='stopping';},waitForOwnedChildExit(){return new Promise((resolve,reject)=>{close=()=>{this.state='stopped';resolve();};fail=reject;});}};
  const context={remoteBridge:bridge,runAdmission:false,runner:null,updateBusy:false,connectionChangeBusy:false,releaseBridgeIfCurrent};
  runInNewContext(region('function remoteBlocksLocalRunAdmission()','protocol.registerSchemesAsPrivileged'),context);
  const first=context.stopOwnedRemoteBridge();assert.equal(context.remoteBridge,bridge);assert.equal(context.busy(),true);assert.throws(()=>context.assertRunAdmissionIdle(),/Wait/);
  fail(new Error('fixture timeout'));await assert.rejects(first,/timeout/);assert.equal(context.remoteBridge,bridge);assert.equal(context.busy(),true);
  const second=context.stopOwnedRemoteBridge();close();await second;assert.equal(context.remoteBridge,null);assert.equal(context.busy(),false);context.assertRunAdmissionIdle();
});

test('startup failure boundary injection retains a child whose close event is withheld, and cleans up only after observed close',async()=>{
  // Fault injection at the process boundary: this is not a claim that a real
  // production child survived termination. Real failing-child cleanup is
  // also exercised by remoteHost.test.mjs.
  for(const withholdClose of [true,false]){
    const stream=()=>Object.assign(new EventEmitter(),{resume(){}});
    let killed,closeObserved=false;
    const signal=new Promise(resolve=>{killed=resolve;});
    const child=Object.assign(new EventEmitter(),{pid:0,stdout:stream(),stderr:stream(),kill(){killed();if(!withholdClose)queueMicrotask(()=>{closeObserved=true;this.emit('close',1,'SIGKILL');});return true;}});
    const bridge=new RemoteBridgeChild({executable:process.execPath,entry:join(tmpdir(),'fixture.mjs'),projectRoot:tmpdir(),executionProfile:'host_native',inheritEnv:false,spawnChild:()=>child});
    const observedExit=bridge.waitForOwnedChildExit.bind(bridge);
    bridge.waitForOwnedChildExit=timeout=>observedExit(timeout??25);
    const started=bridge.start({port:await freePort(),readyTimeoutMs:1});
    const rejected=assert.rejects(started,withholdClose?/did not close stdio/:/Could not start the remote bridge/);
    child.emit('error',new Error('injected startup failure'));
    await signal;
    if(withholdClose){
      assert.equal(bridge.state,'stopping');assert.ok(sharedBridgeRunBlockReason(bridge,'host_native'));
      await rejected;assert.equal(bridge.state,'stopping');assert.ok(bridge.port);
      const context={remoteBridge:bridge,runAdmission:false,runner:null,updateBusy:false,connectionChangeBusy:false,releaseBridgeIfCurrent};
      runInNewContext(region('function remoteBlocksLocalRunAdmission()','protocol.registerSchemesAsPrivileged'),context);
      assert.equal(context.busy(),true);assert.throws(()=>context.assertRunAdmissionIdle(),/Wait/);
      const settled=observedExit(1000);child.emit('close',1,'SIGKILL');await settled;
      assert.equal(bridge.state,'stopped');assert.equal(bridge.port,null);
    }else{
      await rejected;assert.equal(closeObserved,true);assert.equal(bridge.state,'failed');assert.equal(bridge.port,null);
      assert.deepEqual(await observedExit(25),{pid:null,exitCode:0,signal:null});
    }
  }
});

test('shared admission rejects unknown ownership and both mismatch directions while matching profiles remain available',()=>{
  for(const profile of ['host_native','safe_repo']){
    const bridge={state:'ready',sharedSession:true,executionProfile:profile};
    assert.equal(sharedBridgeRunBlockReason(bridge,profile),null);
    assert.match(sharedBridgeRunBlockReason(bridge,profile==='host_native'?'safe_repo':'host_native'),/Stop the remote bridge/);
    assert.match(sharedBridgeRunBlockReason(bridge,profile,'plan'),/Chat only/);
  }
  assert.match(sharedBridgeRunBlockReason({state:'ready',sharedSession:true},'host_native'),/does not match/);
  assert.equal(sharedBridgeRunBlockReason(null,'host_native'),null);
});
