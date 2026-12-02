import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blocksNewLease,blocksNewMutation,isTerminalViewportEffect,requiresGeneratorReservation,
} from '../../packages/contracts/src/effect-policy.js';

test('terminal CSS-only PARTIAL and UNKNOWN preserve history without blocking next lease/writer',()=>{
 for(const phase of ['PARTIAL','UNKNOWN']){
  const old={tool:'set_viewport_size',phase,terminalAt:Date.now()};
  assert.equal(isTerminalViewportEffect(old),true);
  assert.equal(blocksNewLease(old),false);
  assert.equal(blocksNewMutation(old),false);
  assert.equal(blocksNewLease({...old,resolution:undefined}),false);
  assert.equal(blocksNewLease({...old,terminalAt:undefined}),true);
 }
});
test('provider/source partials, in-flight view calls and opaque preview eval remain held',()=>{
 for(const tool of ['write','save_generator','generate_image','page_eval','upload_file','fetch_url']){
  for(const phase of ['PARTIAL','UNKNOWN']){
   const op={tool,phase,terminalAt:Date.now()};
   assert.equal(blocksNewLease(op),true,tool+' '+phase);
   assert.equal(blocksNewMutation(op),true,tool+' '+phase);
  }
 }
 for(const phase of ['DISPATCHED','RUNNING']){
  assert.equal(blocksNewLease({tool:'set_viewport_size',phase}),true);
 }
 assert.equal(blocksNewLease({tool:'save_generator',phase:'UNKNOWN',terminalAt:Date.now(),
   resolution:{resolvedByOperator:true}}),false);
});
test('only viewport geometry avoids persistent generator writer reservation',()=>{
 assert.equal(requiresGeneratorReservation('set_viewport_size',true),false);
 assert.equal(requiresGeneratorReservation('set_viewport_size',false),false);
 for(const tool of ['page_eval','page_refresh','write','save_generator','upload_file','fetch_url','execute_js']){
  assert.equal(requiresGeneratorReservation(tool,true),true,tool);
 }
 assert.equal(requiresGeneratorReservation('write',false),false);
});

test('viewport reset accepts no dimensions but rejects omitted size on actual resize',async()=>{
 const {parseDevelopmentCall}=await import('../../packages/contracts/src/development-v2.js');
 const target='w2.ws.1.1',operationKey='k2.1795000000000.11111111-1111-4111-8111-111111111111';
 const reset=parseDevelopmentCall('set_viewport_size',{target,operationKey,reset:true});
 assert.equal(reset.args.reset,true);
 assert.throws(()=>parseDevelopmentCall('set_viewport_size',{target,operationKey,reset:true,width:390,height:844}));
 assert.throws(()=>parseDevelopmentCall('set_viewport_size',{target,operationKey}));
 assert.throws(()=>parseDevelopmentCall('set_viewport_size',{target,operationKey,width:390}));
 assert.throws(()=>parseDevelopmentCall('set_viewport_size',{target,operationKey,height:844}));
 const sized=parseDevelopmentCall('set_viewport_size',{target,operationKey,width:390,height:844});
 assert.deepEqual(sized.args,{width:390,height:844});
});
