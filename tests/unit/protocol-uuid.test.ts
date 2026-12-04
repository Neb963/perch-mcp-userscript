import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isCanonicalUuid} from '../../packages/contracts/src/uuid.js';
import {operationStatusV2Schema} from '../../packages/contracts/src/operations-v2.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';
import {parseStateRequest} from '../../apps/extension/src/state-broker.js';

test('REM-R67 UUID-only inputs reject nil, noncanonical case and invalid groups while opaque identifiers keep their schema',()=>{
  const v4='deadbeef-beef-4444-8888-111111111111';
  const target=encodeTarget({workspaceId:'workspace_opaque-1',assignmentGeneration:2,bindingGeneration:3});
  const message={type:'PERCH_EXTENSION_STORE_V1',op:'get',key:'perch:installation-id'};
  for(const candidate of [v4,'01890a36-5d5a-7cc2-98c4-dc0c0c07398f','f81d4fae-7dec-11d0-a765-00a0c91e6bf6']){
    assert.equal(isCanonicalUuid(candidate),true);
    assert.equal(operationStatusV2Schema.safeParse({target,operationId:candidate}).success,true);
  }
  assert.equal(isCanonicalUuid(v4,4),true);
  assert.equal(parseStateRequest({...message,requestId:v4}).requestId,v4);
  const invalid=['-'.repeat(36),'00000000-0000-0000-0000-000000000000','ffffffff-ffff-ffff-ffff-ffffffffffff','deadbeef-beef-4444-1888-111111111111',
    'deadbeef-beef-9444-8888-111111111111','deadbeefbeef-4444-8888-111111111111',v4.toUpperCase(),v4+'\n'];
  for(const requestId of invalid){
    assert.equal(isCanonicalUuid(requestId),false);
    assert.equal(operationStatusV2Schema.safeParse({target,operationId:requestId}).success,false);
    assert.throws(()=>parseStateRequest({...message,requestId}),{code:'INVALID_INPUT'});
  }
  assert.throws(()=>parseStateRequest({...message,requestId:'01890a36-5d5a-7cc2-98c4-dc0c0c07398f'}),{code:'INVALID_INPUT'});
  assert.equal(target,'w2.workspace_opaque-1.2.3');
});
