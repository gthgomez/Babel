import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../native/main.mjs',import.meta.url),'utf8');
const binding=source.match(/function remoteBlocksLocalRunAdmission\(\)\{[\s\S]*?\n\}/)[0];

test('only a ready shared bridge can reach per-session profile admission',()=>{
  const context={remoteBridge:null};runInNewContext(binding,context);
  for(const [state,running,sharedSession,blocked] of [
    ['ready',true,true,false],['ready',true,false,true],['starting',true,true,true],['stopping',false,true,true],['stopped',false,false,false],
  ]){
    context.remoteBridge={state,running,sharedSession};
    assert.equal(context.remoteBlocksLocalRunAdmission(),blocked,state);
  }
});
