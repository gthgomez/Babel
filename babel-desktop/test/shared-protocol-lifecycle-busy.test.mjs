import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {extractBusyBinding} from './main-busy-source.mjs';

const source=readFileSync(new URL('../native/main.mjs',import.meta.url),'utf8');

test('ready and stopping bridge ownership both block connection changes',()=>{
  const context={runAdmission:false,runner:null,remoteBridge:null,updateBusy:false,connectionChangeBusy:false};
  runInNewContext(extractBusyBinding(source),context);
  for(const sharedSession of [true,false]){
    context.remoteBridge={state:'ready',running:true,sharedSession};assert.equal(context.busy(),true);
    context.remoteBridge={state:'stopping',running:false,sharedSession};assert.equal(context.busy(),true);
    context.remoteBridge={state:'stopped',running:false,sharedSession};assert.equal(context.busy(),false);
  }
});
