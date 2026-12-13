import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, writeFile, rename, realpath, rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {parsePreferences,APP_URL,isAppUrl} from '../native/security.mjs';
import {inspectProjectIdentity} from '../native/project-authority.mjs';
import {resolveSessionExecutionProfile} from '../native/session-profile.mjs';
import {BabelChild,environmentForExecutionProfile} from '../native/child.mjs';
import {sharedBridgeRunBlockReason} from '../native/remoteHost.mjs';
import {resolveEngineIdentity} from '../native/identity.mjs';
import {extractBusyBinding} from './main-busy-source.mjs';

const source=readFileSync(new URL('../native/main.mjs',import.meta.url),'utf8');
function region(start,end){const from=source.indexOf(start),to=source.indexOf(end,from);assert.ok(from>=0&&to>from);return source.slice(from,to);}
const resolver=region('function resolveDesktopExecutionProfile(','let projectAuthority=');
async function fixture(t){const base=await mkdtemp(join(tmpdir(),'babel-profile-choice-'));t.after(()=>rm(base,{recursive:true,force:true}));const root=join(base,'project'),sessions=join(base,'sessions');await mkdir(root);await mkdir(sessions);return {base,root,sessions};}
function profileContext(root,sessions){
  const context={preferences:parsePreferences({projectRoot:root}),packageRoot:root,runtimeEnvironment:()=>({}),runsSessionsDir:()=>sessions,EXECUTION_PROFILE:'host_native',resolveSessionExecutionProfile};
  runInNewContext(resolver,context);return context;
}
function profileHandler(context,overrides={}){
  const webContents={mainFrame:{url:APP_URL}};let registered;
  Object.assign(context,{window:{isDestroyed:()=>false,webContents},isAppUrl,ipcMain:{handle:(_name,fn)=>registered=fn},
    runner:null,remoteBridge:null,runAdmission:false,updateBusy:false,connectionChangeBusy:false,runAdmissionEpoch:0,
    diagnostics:{ready:true},realpath,inspectProjectIdentity,savePreferences:async()=>{},retireResidentWorker:async()=>{},
    getInfo:async options=>({profile:context.resolveDesktopExecutionProfile(options?.sessionId,await inspectProjectIdentity(context.preferences.projectRoot)).profile}),...overrides});
  const helpers=[extractBusyBinding(source),source.match(/function validateSender\(event\)\{[\s\S]+?\n\}/)[0],source.match(/function handle\(channel,fn\)\{[^\n]+/)[0],source.match(/function assertIdle\(\)\{[^\n]+/)[0],source.match(/async function withConnectionChange\(fn\)\{[\s\S]+?\n\}/)[0]].join('\n');
  runInNewContext(helpers+'\n'+region("  handle('babel:set-execution-profile'","  handle('babel:configure-sandbox'"),context);
  return {call:options=>registered({sender:webContents,senderFrame:webContents.mainFrame},options),foreign:options=>registered({sender:{},senderFrame:{url:APP_URL}},options)};
}

test('new project execution needs an explicit choice bound to the physical root',async t=>{
  const {base,root,sessions}=await fixture(t),context=profileContext(root,sessions),handler=profileHandler(context);
  assert.throws(()=>context.resolveDesktopExecutionProfile(undefined),/Choose Host or Docker/);
  assert.equal((await handler.call({profile:'host_native',projectRoot:root})).profile,'host_native');
  const saved=parsePreferences(JSON.parse(JSON.stringify(context.preferences)));
  assert.equal(saved.executionProfile,'host_native');assert.equal(saved.executionProfileIdentity,(await inspectProjectIdentity(root)).id);
  context.preferences=saved;
  assert.equal(context.resolveDesktopExecutionProfile(undefined,await inspectProjectIdentity(root)).profile,'host_native');
  const other=join(base,'other');await mkdir(other);context.preferences.projectRoot=other;
  assert.throws(()=>context.resolveDesktopExecutionProfile(undefined),/Choose Host or Docker/);
  context.preferences.projectRoot=root;await rename(root,join(base,'old-project'));await mkdir(root);
  const replaced=await inspectProjectIdentity(root);
  assert.notEqual(replaced.id,saved.executionProfileIdentity);
  assert.throws(()=>context.resolveDesktopExecutionProfile(undefined,replaced),/Choose Host or Docker/);
});

test('recorded and legacy sessions retain their boundary when the new-session choice changes',async t=>{
  const {root,sessions}=await fixture(t),context=profileContext(root,sessions),handler=profileHandler(context);
  for(const [id,profile,boundary] of [['old-docker','safe_repo','docker'],['old-host','host_native','host']]){
    await mkdir(join(sessions,id));await writeFile(join(sessions,id,'execution-policy.json'),JSON.stringify({version:1,profile,effectiveBoundary:boundary}));
  }
  assert.equal((await handler.call({profile:'host_native',projectRoot:root,sessionId:'old-docker'})).profile,'safe_repo');
  assert.equal((await handler.call({profile:'safe_repo',projectRoot:root,sessionId:'old-host'})).profile,'host_native');
  assert.equal(context.resolveDesktopExecutionProfile('legacy-missing').profile,'safe_repo');
  await writeFile(join(sessions,'old-host','execution-policy.json'),'{invalid');
  assert.throws(()=>context.resolveDesktopExecutionProfile('old-host'),/invalid/);
});

test('project selection clears the single saved choice instead of retaining a hidden project registry',async t=>{
  const {base,root,sessions}=await fixture(t),context=profileContext(root,sessions),handler=profileHandler(context);
  await handler.call({profile:'host_native',projectRoot:root});
  const other=join(base,'other');await mkdir(other);let selected=other,choose;
  Object.assign(context,{handle:(_channel,fn)=>choose=fn,withNativeDialog:fn=>fn(),dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[selected]})},getInfo:async()=>({profile:context.preferences.executionProfile})});
  runInNewContext(region("  handle('babel:choose-project'","  handle('babel:trust-project'"),context);
  assert.equal((await choose()).profile,null);assert.equal(context.preferences.executionProfileRoot,null);
  selected=root;assert.equal((await choose()).profile,null,'returning to the previous directory still requires the displayed choice');
});

test('profile IPC preserves sender, busy, physical path and durable-save boundaries',async t=>{
  const {root,sessions}=await fixture(t),context=profileContext(root,sessions);let saved=0,retired=0;
  const handler=profileHandler(context,{savePreferences:async()=>{saved++;},retireResidentWorker:async()=>{retired++;}});
  await assert.rejects(()=>handler.foreign({profile:'host_native',projectRoot:root}),/untrusted/);
  for(const options of [null,{profile:'unsafe',projectRoot:root},{profile:'host_native',projectRoot:tmpdir()}])await assert.rejects(()=>handler.call(options));
  context.runner={busy:true};await assert.rejects(()=>handler.call({profile:'host_native',projectRoot:root}),/Wait for the current/);context.runner=null;
  assert.equal(saved,0);assert.equal(retired,0);
  await handler.call({profile:'safe_repo',projectRoot:root});assert.equal(saved,1);assert.equal(retired,1);assert.equal(context.diagnostics,null);
  const before=JSON.stringify(context.preferences);context.savePreferences=async()=>{throw new Error('EIO fixture');};
  await assert.rejects(()=>handler.call({profile:'host_native',projectRoot:root}),/EIO fixture/);
  assert.equal(JSON.stringify(context.preferences),before);assert.equal(context.runAdmissionEpoch,1);assert.equal(context.connectionChangeBusy,false);
});

test('Docker choice reaches a real child argv and strips inherited host waivers',async t=>{
  const {base,root}=await fixture(t),entry=join(base,'probe.mjs');
  await writeFile(entry,`console.log(JSON.stringify({type:'profile-probe',args:process.argv.slice(2),fallback:process.env.BABEL_ALLOW_HOST_FALLBACK??null,disable:process.env.BABEL_DOCKER_DISABLE??null,ambient:process.env.BABEL_EXECUTION_PROFILE??null}));`);
  const ambient={...process.env,BABEL_ALLOW_HOST_FALLBACK:'1',BABEL_DOCKER_DISABLE:'true',BABEL_EXECUTION_PROFILE:'host_native'};
  assert.equal(environmentForExecutionProfile(ambient,'safe_repo').BABEL_ALLOW_HOST_FALLBACK,undefined);
  for(const profile of ['host_native','safe_repo']){
    const child=new BabelChild({executable:process.execPath,entry,projectRoot:root,env:ambient,inheritEnv:false});const packets=[];
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('child timeout')),5000);child.start({runId:profile,mode:'chat',task:'Inspect',executionProfile:profile},packet=>{packets.push(packet);if(packet.kind==='exit'){clearTimeout(timer);resolve();}});});
    const result=packets.find(packet=>packet.event?.type==='profile-probe')?.event;assert.ok(result);assert.equal(result.args[result.args.indexOf('--execution-profile')+1],profile);assert.equal(result.ambient,null);
    if(profile==='safe_repo'){assert.equal(result.fallback,null);assert.equal(result.disable,null);}
    assert.equal(packets.at(-1).code,0);
  }
  assert.equal(ambient.BABEL_ALLOW_HOST_FALLBACK,'1','selection does not mutate the inherited environment');
});

test('a development Docker request stops at failed preflight before provider or child dispatch',async()=>{
  let registered,providerReads=0,doctorCalls=0;
  const context={handle:(_name,fn)=>registered=fn,emitSharedSessionTrace(){},assertRunAdmissionIdle(){},runAdmission:false,runAdmissionEpoch:0,activeCliEntry:()=>'/fixture/index.js',app:{isPackaged:false,getPath:()=>'/fixture/profile'},
    preferences:{projectRoot:'/fixture/project'},projectAuthority:{admit:async()=>({identity:{id:'fixture'}})},ensureCliWorkspaceTrust:async()=>{},runtimeEnvironment:()=>({}),resolveDesktopExecutionProfile:()=>({profile:'safe_repo',recorded:true}),getInfo:async()=>({ready:true}),
    ownedCliEnvironment:async()=>({BABEL_ALLOW_HOST_FALLBACK:'1',BABEL_DOCKER_DISABLE:'true'}),environmentForExecutionProfile,officialRuntime:()=>({}),remoteBridge:null,remoteAdmissionEpoch:0,sharedBridgeRunBlockReason,
    sharedDiagnostics:async(_runtime,options,profile)=>{doctorCalls++;assert.equal(profile,'safe_repo');assert.equal(options.env.BABEL_ALLOW_HOST_FALLBACK,undefined);assert.equal(options.env.BABEL_DOCKER_DISABLE,undefined);return {ready:false};},diagnostics:null,
    packagedSandboxPrerequisiteMessage:()=> 'Docker prerequisite unavailable',readProviderRoute:()=>{providerReads++;throw new Error('provider must not be reached');}};
  runInNewContext(region("  handle('babel:run'",'  createWindow();'),context);
  await assert.rejects(()=>registered({runId:'preflight',task:'Inspect',mode:'chat'}),/Docker prerequisite unavailable/);
  assert.equal(doctorCalls,1);assert.equal(providerReads,0);assert.equal(context.runAdmission,false);
});

test('development readiness requires Docker diagnostics while conversation and Host remain available',()=>{
  const options={ready:true,isPackaged:false,official:{ready:true},readText:()=>{throw new Error('none');},git:()=>({ok:false}),requiresSandbox:true};
  assert.equal(resolveEngineIdentity({...options,executionProfile:'safe_repo'}).readiness.ready,false);
  assert.equal(resolveEngineIdentity({...options,executionProfile:'safe_repo',diagnostics:{ready:true}}).readiness.ready,true);
  assert.equal(resolveEngineIdentity({...options,executionProfile:'host_native'}).readiness.ready,true);
  assert.equal(resolveEngineIdentity({...options,executionProfile:'safe_repo',requiresSandbox:false}).readiness.ready,true);
});

test('renderer refreshes the opened saved session and ignores a stale profile response',async()=>{
  const renderer=readFileSync(new URL('../src/app.mjs',import.meta.url),'utf8');const from=renderer.indexOf('async function refreshExecutionProfile('),to=renderer.indexOf('\nfunction captureComposerDraft',from);
  assert.ok(from>=0&&to>from);let resolveOld,resolveNew;const calls=[];
  const context={activeRun:null,runtimeSelectionGeneration:0,runtimeInfoPending:false,sessionId:'old-docker',nativeInfo:null,connectionError:'',renderControls(){},currentChatSessionId(){return context.sessionId;},native:{getInfo(options){calls.push(options);return new Promise(resolve=>{if(options.sessionId==='old-docker')resolveOld=resolve;else resolveNew=resolve;});}}};
  runInNewContext(renderer.slice(from,to),context);
  const first=context.refreshExecutionProfile();context.sessionId='old-host';const second=context.refreshExecutionProfile();
  resolveNew({engine:{executionProfile:'host_native'}});await second;resolveOld({engine:{executionProfile:'safe_repo'}});await first;
  assert.deepEqual(calls.map(item=>item.sessionId),['old-docker','old-host']);assert.equal(context.nativeInfo.engine.executionProfile,'host_native');assert.equal(context.runtimeInfoPending,false);
  assert.match(renderer.slice(renderer.indexOf('function selectSession('),renderer.indexOf('function positionToast(')),/refreshExecutionProfile/);
});
