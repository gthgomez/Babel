import assert from 'node:assert/strict';
import test from 'node:test';
import {deliveryStatusLabels,hydrateArchivedMessage} from '../src/core.mjs';
const facts={schema_version:1,revision:'a'.repeat(64),ready_for_review:true,behavior_verified:false};
test('Desktop keeps review readiness independent from behavior proof',()=>{
 const result={terminal_outcome:'UNVERIFIED_PATCH',delivery:facts};
 assert.equal(deliveryStatusLabels(result).review,'Ready for review');
 assert.equal(deliveryStatusLabels(result).behavior,'Behavior verification not established');
 assert.equal(deliveryStatusLabels({...result,terminal_outcome:'VERIFIED_COMPLETE',delivery:{...facts,behavior_verified:true}}).behavior,'Behavior verified');
 for(const terminal_outcome of ['CANCELLED','AGENT_FAILURE','BLOCKED_POLICY']){
  const labels=deliveryStatusLabels({...result,terminal_outcome,delivery:{...facts,behavior_verified:true}});
  assert.equal(labels.review,'Review readiness not established');assert.equal(labels.behavior,'Behavior verification not established');
 }
});
test('archived messages and unsupported metadata cannot become current delivery proof',()=>{
 const message=hydrateArchivedMessage({role:'assistant',text:'Old pass',status:'complete',messageIndex:1});
 assert.equal(message.historical,true);
 const result={terminal_outcome:'VERIFIED_COMPLETE',delivery:{...facts,behavior_verified:true}};
 assert.equal(deliveryStatusLabels(result,{historical:message.historical}).behavior,'Behavior verification not established');
 assert.equal(deliveryStatusLabels({terminal_outcome:'VERIFIED_COMPLETE',answer:'All behavior verified!'}).behavior,'Behavior verification not established');
 assert.equal(deliveryStatusLabels({...result,delivery:{...facts,revision:null}}).review,'Review readiness not established');
});
