import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, writeFile, readFile, rename, realpath, rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {parsePreferences,APP_URL,isAppUrl} from '../native/security.mjs';
import {ProjectAuthority,inspectProjectIdentity} from '../native/project-authority.mjs';
import {resolveSessionExecutionProfile} from '../native/session-profile.mjs';
import {BabelChild,environmentForExecutionProfile} from '../native/child.mjs';
import {sharedBridgeRunBlockReason} from '../native/remoteHost.mjs';
import {resolveEngineIdentity} from '../native/identity.mjs';
import {revokeCliWorkspaceTrustIfCurrent} from '../native/workspace-trust.mjs';
import {extractBusyBinding} from './main-busy-source.mjs';

const source=readFileSync(new URL('../native/main.mjs',import.meta.url),'utf8');
function region(start,end){const from=source.indexOf(start),to=source.indexOf(end,from);assert.ok(from>=0&&to>from);return source.slice(from,to);}
const resolver=region('function resolveDesktopExecutionProfile(','let projectAuthority=');
async function fixture(t){
  const base=await realpath(await mkdtemp(join(tmpdir(),'babel-profile-choice-')));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'project'),sessions=join(base,'sessions');
  await mkdir(root);await mkdir(sessions);
  return {base,root,sessions};
}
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

/** Real native handler, physical authority and preference writes; CLI trust calls are fault-injectable boundaries. */
async function trustHandler(t){
  const paths=await fixture(t),{base,root,sessions}=paths,context=profileContext(root,sessions);
  const authority=await ProjectAuthority.open(join(base,'project-authority.json'));
  const identity=await inspectProjectIdentity(root);
  const webContents={mainFrame:{url:APP_URL}};let registered,cliRevision=0;
  const calls={prompts:[],grants:0,revokes:0,retirements:0};
  const cli={status:{identity,trusted:false,revision:null}};
  Object.assign(context,{window:{isDestroyed:()=>false,webContents},isAppUrl,ipcMain:{handle:(_name,fn)=>registered=fn},
    runner:null,remoteBridge:null,runAdmission:false,updateBusy:false,connectionChangeBusy:false,dialogBusy:false,runAdmissionEpoch:0,
    diagnostics:null,realpath,inspectProjectIdentity,projectAuthority:authority,preferencePath:join(base,'ui-connection.json'),
    mkdir,dirname,writeFile,rename,parsePreferences,activeCliEntry:()=>join(base,'cli','index.js'),runtimeEnvironment:()=>({}),
    dialog:{showMessageBox:async(_window,options)=>{calls.prompts.push(options);return context.confirm?context.confirm():{response:1};}},
    inspectCliWorkspaceTrust:async({identity:expected})=>{assert.equal(expected.id,(await inspectProjectIdentity(root)).id);return {...cli.status};},
    grantCliWorkspaceTrust:async({status})=>{
      calls.grants++;await context.beforeCliGrant?.();
      if(status.revision!==cli.status.revision||status.identity.id!==(await inspectProjectIdentity(root)).id)throw new Error('CLI trust changed while confirming');
      cli.status={identity:status.identity,trusted:true,revision:String(++cliRevision)};
      await context.afterCliGrant?.();return {...cli.status};
    },
    revokeCliWorkspaceTrustIfCurrent:async({status})=>{
      calls.revokes++;await context.beforeCliRevoke?.();
      if(!status?.trusted||status.revision!==cli.status.revision||status.identity.id!==cli.status.identity.id||status.identity.id!==(await inspectProjectIdentity(root)).id)throw new Error('CLI trust changed before compensation');
      cli.status={identity:cli.status.identity,trusted:false,revision:String(++cliRevision)};return {...cli.status};
    },
    retireResidentWorker:async()=>{calls.retirements++;await context.onRetire?.();},
    getInfo:async()=>{
      const scope=await authority.inspect(context.preferences.projectRoot);
      let profile=null;try{profile=context.resolveDesktopExecutionProfile(undefined,scope.identity).profile;}catch{}
      return {ready:scope.trusted&&cli.status.trusted&&Boolean(profile),profile,scope};
    },
  });
  const helpers=[extractBusyBinding(source),source.match(/function validateSender\(event\)\{[\s\S]+?\n\}/)[0],
    source.match(/function handle\(channel,fn\)\{[^\n]+/)[0],source.match(/function assertIdle\(\)\{[^\n]+/)[0],
    source.match(/async function withNativeDialog\(fn\)\{[\s\S]+?\n\}/)[0],
    source.match(/async function withConnectionChange\(fn\)\{[\s\S]+?\n\}/)[0],
    source.match(/async function savePreferences\(\)\{[\s\S]+?\n\}/)[0]].join('\n');
  runInNewContext(helpers+'\n'+region("  handle('babel:trust-project'","  handle('babel:revoke-project-trust'"),context);
  await context.savePreferences();
  return {...paths,context,authority,identity,cli,calls,call:()=>registered({sender:webContents,senderFrame:webContents.mainFrame}),
    foreign:()=>registered({sender:{},senderFrame:{url:APP_URL}}),saved:async()=>parsePreferences(JSON.parse(await readFile(context.preferencePath,'utf8')))};
}

test('fresh native trust chooses Host once and persists the exact physical project default',async t=>{
  const f=await trustHandler(t);
  assert.equal((await f.context.getInfo()).ready,false);
  assert.throws(()=>f.context.resolveDesktopExecutionProfile(undefined,f.identity),/Choose Host or Docker/);
  const result=await f.call();
  assert.equal(result.ready,true);assert.equal(result.profile,'host_native');
  const saved=await f.saved();
  assert.equal(saved.executionProfile,'host_native');assert.equal(saved.executionProfileRoot,f.root);assert.equal(saved.executionProfileIdentity,f.identity.id);
  assert.equal((await f.authority.admit(f.root)).identity.id,f.identity.id);assert.equal(f.cli.status.trusted,true);
  assert.equal(f.calls.prompts.length,1);assert.match(f.calls.prompts[0].detail,/Host/);assert.match(f.calls.prompts[0].detail,/no OS sandbox/i);
  assert.equal(f.context.connectionChangeBusy,false);assert.equal(f.context.dialogBusy,false);
});

test('cancelling fresh trust leaves both stores and execution selection unchanged',async t=>{
  const f=await trustHandler(t),before=await readFile(f.context.preferencePath);
  f.context.confirm=()=>({response:0});
  const result=await f.call();
  assert.equal(result.ready,false);assert.equal(f.calls.grants,0);assert.equal(f.calls.revokes,0);
  assert.equal((await f.authority.inspect(f.root)).trusted,false);assert.equal(f.cli.status.trusted,false);
  assert.deepEqual(await readFile(f.context.preferencePath),before);
  assert.equal(f.context.preferences.executionProfile,null);
});

test('fresh trust preserves an exact Docker choice and recorded or legacy Docker sessions',async t=>{
  const f=await trustHandler(t);
  Object.assign(f.context.preferences,{executionProfile:'safe_repo',executionProfileRoot:f.root,executionProfileIdentity:f.identity.id});
  await f.context.savePreferences();const before=await readFile(f.context.preferencePath);
  const session=join(f.sessions,'recorded-docker');await mkdir(session);
  const record=JSON.stringify({version:1,profile:'safe_repo',effectiveBoundary:'docker'});
  await writeFile(join(session,'execution-policy.json'),record);
  const result=await f.call();
  assert.equal(result.ready,true);assert.equal(result.profile,'safe_repo');
  assert.deepEqual(await readFile(f.context.preferencePath),before);
  assert.equal(f.context.resolveDesktopExecutionProfile('recorded-docker',f.identity).profile,'safe_repo');
  assert.equal(f.context.resolveDesktopExecutionProfile('legacy-missing',f.identity).profile,'safe_repo');
  assert.equal(await readFile(join(session,'execution-policy.json'),'utf8'),record);
  assert.match(f.calls.prompts[0].detail,/saved Docker choice/);assert.match(f.calls.prompts[0].detail,/never fall back to Host/);
});

for(const stale of ['other-root','replaced-identity'])test(`fresh trust does not treat ${stale} Docker preferences as this project's choice`,async t=>{
  const f=await trustHandler(t);
  Object.assign(f.context.preferences,{executionProfile:'safe_repo',executionProfileRoot:stale==='other-root'?f.base:f.root,executionProfileIdentity:stale==='replaced-identity'?'stale-identity':f.identity.id});
  await f.context.savePreferences();
  const result=await f.call();assert.equal(result.profile,'host_native');assert.equal(result.ready,true);
  assert.equal((await f.saved()).executionProfileIdentity,f.identity.id);assert.match(f.calls.prompts[0].detail,/no OS sandbox/);
});

for(const fault of ['cancel-epoch','native-revoke','selected-root','physical-replacement'])test(`fresh trust rejects ${fault} while the confirmation is open`,async t=>{
  const f=await trustHandler(t),before=await readFile(f.context.preferencePath);
  f.context.confirm=async()=>{
    if(fault==='cancel-epoch')f.context.runAdmissionEpoch++;
    if(fault==='native-revoke')await f.authority.revoke(f.root);
    if(fault==='selected-root'){const other=join(f.base,'other');await mkdir(other);f.context.preferences.projectRoot=other;}
    if(fault==='physical-replacement'){await rename(f.root,join(f.base,'original'));await mkdir(f.root);}
    return {response:1};
  };
  await assert.rejects(f.call,/changed/);
  assert.equal(f.calls.grants,0);assert.equal(f.cli.status.trusted,false);assert.equal((await f.authority.inspect(f.root)).trusted,false);
  assert.equal(f.context.preferences.executionProfile,null);assert.deepEqual(await readFile(f.context.preferencePath),before);
  assert.equal(f.context.connectionChangeBusy,false);assert.equal(f.context.dialogBusy,false);
});

for(const fault of ['before-commit','after-commit','cancel-after-commit'])test(`fresh trust profile persistence ${fault} cannot grant execution`,async t=>{
  const f=await trustHandler(t),save=f.context.savePreferences;let attempted=0;
  f.context.savePreferences=async()=>{
    attempted++;
    if(attempted===1&&fault==='before-commit')throw new Error('injected preference write failure');
    await save();
    if(attempted===1&&fault==='after-commit')throw new Error('injected post-commit preference failure');
    if(attempted===1&&fault==='cancel-after-commit')f.context.runAdmissionEpoch++;
  };
  await assert.rejects(f.call,/preference|changed/);
  assert.equal(f.calls.grants,0);assert.equal((await f.authority.inspect(f.root)).trusted,false);assert.equal(f.cli.status.trusted,false);
  assert.equal(f.context.preferences.executionProfile,null);assert.equal((await f.saved()).executionProfile,null);
  assert.equal((await f.context.getInfo()).ready,false);
});

test('native post-commit inspection failure returns an owned receipt and is compensated',async t=>{
  const f=await trustHandler(t),inspect=f.authority.inspect.bind(f.authority);let injected=false;
  f.authority.inspect=async root=>{
    const scope=await inspect(root);
    if(scope.trusted&&!injected){injected=true;throw new Error('injected native post-commit inspection failure');}
    return scope;
  };
  await assert.rejects(f.call,/post-commit inspection/);
  assert.equal(injected,true);assert.equal((await f.authority.inspect(f.root)).trusted,false);
  assert.equal(f.calls.grants,0);assert.equal((await f.saved()).executionProfile,null);assert.equal((await f.context.getInfo()).ready,false);
});

for(const fault of ['cancel','failure','newer-cli-grant','cli-revoke','newer-native-grant'])test(`fresh trust revalidates ${fault} during worker retirement and preserves other decisions`,async t=>{
  const f=await trustHandler(t);let newerNative;
  f.context.onRetire=async()=>{
    if(fault==='cancel'){f.context.runAdmissionEpoch++;return;}
    if(fault==='newer-cli-grant'){f.cli.status={...f.cli.status,revision:'independent-newer',trusted:true};}
    if(fault==='cli-revoke'){f.cli.status={...f.cli.status,revision:'independent-revocation',trusted:false};return;}
    if(fault==='newer-native-grant')newerNative=await f.authority.grant(f.root,f.identity);
    throw new Error('injected retirement failure');
  };
  await assert.rejects(f.call,/changed|retirement|compensation/);
  assert.equal((await f.saved()).executionProfile,null);assert.equal((await f.context.getInfo()).ready,false);
  if(fault==='newer-cli-grant'){assert.equal(f.cli.status.revision,'independent-newer');assert.equal(f.cli.status.trusted,true);}
  else assert.equal(f.cli.status.trusted,false);
  if(fault==='newer-native-grant')assert.equal((await f.authority.admit(f.root)).revision,newerNative.grantReceipt.revision);
  else assert.equal((await f.authority.inspect(f.root)).trusted,false);
});

test('an unreceipted CLI post-commit error is explicit and never invokes unconditional cleanup',async t=>{
  const f=await trustHandler(t);
  f.context.afterCliGrant=()=>{throw new Error('injected unreceipted CLI result');};
  await assert.rejects(f.call,/compensation is incomplete/);
  assert.equal(f.calls.revokes,0,'unknown revision cannot authorize automatic revocation');
  assert.equal(f.cli.status.trusted,true,'unknown external effect is retained instead of falsely reported undone');
  assert.equal((await f.authority.inspect(f.root)).trusted,false);assert.equal((await f.saved()).executionProfile,null);
  assert.equal((await f.context.getInfo()).ready,false);
});

test('conditional compensation refuses older CLI capability without invoking ordinary revoke',async t=>{
  const {base}=await fixture(t),entry=join(base,'cli','index.js'),config=join(base,'cli','config');
  await mkdir(config,{recursive:true});await writeFile(join(base,'cli','package.json'),'{"type":"module"}');
  const marker=join(base,'ordinary-revoke-called');
  await writeFile(join(config,'workspaceTrust.js'),`import {writeFileSync} from 'node:fs'; export function revokeWorkspaceTrust(){writeFileSync(${JSON.stringify(marker)},'called');}`);
  await assert.rejects(()=>revokeCliWorkspaceTrustIfCurrent({entry,status:{trusted:true,revision:'owned'},env:{}}),/cannot compensate an exact trust grant/);
  await assert.rejects(()=>readFile(marker),/ENOENT/);
});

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
