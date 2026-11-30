import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCapacityHarness,type CapacityFixture} from './gateway-capacity-harness.js';
import {issueSyntheticToken,syntheticMcp,developmentFixtureFlags} from '../fixtures/optimization-client.js';
import {browserEnvelopeV2,capturePermitPayload,type CaptureScope} from '../../packages/contracts/src/operations-v2.js';
import {encodeTarget} from '../../packages/contracts/src/target.js';

test('XPI capture proof requires original running SDK operation, exact consumed segment and current Grant',async()=>{
  const h=await createCapacityHarness(0,developmentFixtureFlags);
  try{
    const permissions=['READ_SOURCE','WRITE_SOURCE','PREVIEW_CONTROL','CAPTURE_PREVIEW'];
    const connector=await h.request('/api/v1/admin/connectors',{
      expectedRevision:(await h.get('/api/v1/admin/state')).revision,label:'Capture',permissionCeiling:permissions});
    const w=await h.request('/api/v1/admin/workspaces',{label:'Capture',contractVersion:2,
      connectorId:connector.id,expectedConnectorRevision:connector.revision,permissions});
    const binding={generatorId:'capture-fixture',slug:'capture-fixture',draftId:'',browserInstallationId:'capacity-browser'};
    const tabInstanceId='capture-fixture';
    const rebind=await h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:w.id,
      expectedRevision:w.revision,binding,tabInstanceId,adapterVersion:'2'});
    const bound=await h.request('/api/v1/admin/workspaces/'+w.id+'/rebind',{
      expectedRevision:w.revision,expectedConnectorRevision:connector.revision,binding,bindingProof:rebind.proof});
    const lease=await h.executionRequest('/api/v1/tab/claim',{workspaceId:w.id,binding,
      tabInstanceId,adapterVersion:'2',clientKind:'firefox-xpi'});
    const f:CapacityFixture={workspaceId:String(w.id),agentId:String(connector.id),binding,lease,props:{},permissions};
    const token=await issueSyntheticToken(h,f);
    const target=encodeTarget({workspaceId:f.workspaceId,assignmentGeneration:Number(bound.assignmentGeneration),
      bindingGeneration:Number(bound.bindingGeneration)});
    const admitted=await syntheticMcp(h,f,token,'capture_page_image',{target,
      operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),waitMs:0});
    const poll=await h.browser(f,'poll',{waitMs:0});
    const e=browserEnvelopeV2.parse((poll.operations as unknown[])[0]);
    assert.equal(e.operationId,admitted.operationId);
    const revision='a'.repeat(64);
    const scope:CaptureScope={target,workspaceId:e.workspaceId,connectorId:e.connectorId,grantId:e.grantId,
      assignmentGeneration:e.assignmentGeneration,bindingGeneration:e.bindingGeneration,bindingRevision:e.bindingRevision,
      permissionRevision:e.permissionRevision,policyRevision:e.policyRevision,epoch:e.epoch,tabInstanceId:e.tabInstanceId,
      operationId:e.operationId,generatorId:binding.generatorId,draftId:binding.draftId,
      sourceRevision:revision,previewRevision:revision,previewEpoch:1,deadlineMs:Math.min(e.deadlineMs,Date.now()+20000)};
    const proof=(s=scope,maxDimension:1024|2048=1024)=>h.browser(f,'storage-scope',{capture:{scope:s,maxDimension}});
    await assert.rejects(proof(),/SCOPE_DENIED/);
    await h.browser(f,'reply',{operationId:e.operationId,phase:'RUNNING'});
    await assert.rejects(proof(),/SCOPE_DENIED/);
    const digest=createHash('sha256').update(capturePermitPayload(scope,1024)).digest('hex');
    await h.browser(f,'segment',{operationId:e.operationId,segment:{sequence:0,kind:'capture',digest}});
    const accepted=await proof();
    assert.equal(accepted.operationId,e.operationId);assert.equal(accepted.digest,digest);
    assert.ok(Number(accepted.expiresAt)>Date.now()&&Number(accepted.expiresAt)<=scope.deadlineMs);
    await assert.rejects(proof({...scope,grantId:'other-grant'}),/SCOPE_DENIED/);
    await assert.rejects(proof({...scope,draftId:'other-draft'}),/SCOPE_DENIED/);
    await assert.rejects(proof({...scope,previewEpoch:2}),/SCOPE_DENIED/);
    await assert.rejects(proof(scope,2048),/SCOPE_DENIED/);
    await assert.rejects(proof({...scope,deadlineMs:Date.now()-1}),/SCOPE_DENIED/);
    await h.request('/api/v1/admin/grants/'+e.grantId+'/revoke',{expectedRevision:1});
    await assert.rejects(proof(),/REVOKED|SCOPE_DENIED/);
  }finally{await h.close();}
});

test('XPI operation journal proof requires exact dispatched operation and original current Grant',async()=>{
  const h=await createCapacityHarness(0,developmentFixtureFlags);
  try{
    const permissions=['COMPUTE'];
    const connector=await h.request('/api/v1/admin/connectors',{
      expectedRevision:(await h.get('/api/v1/admin/state')).revision,label:'Restricted compute',permissionCeiling:permissions});
    const w=await h.request('/api/v1/admin/workspaces',{label:'Restricted',contractVersion:2,
      connectorId:connector.id,expectedConnectorRevision:connector.revision,permissions});
    const binding={generatorId:'restricted-fixture',slug:'restricted-fixture',draftId:'',browserInstallationId:'capacity-browser'};
    const tabInstanceId='restricted-fixture';
    const rebind=await h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:w.id,
      expectedRevision:w.revision,binding,tabInstanceId,adapterVersion:'2'});
    const bound=await h.request('/api/v1/admin/workspaces/'+w.id+'/rebind',{
      expectedRevision:w.revision,expectedConnectorRevision:connector.revision,binding,bindingProof:rebind.proof});
    const lease=await h.executionRequest('/api/v1/tab/claim',{workspaceId:w.id,binding,
      tabInstanceId,adapterVersion:'2',clientKind:'firefox-xpi'});
    const f:CapacityFixture={workspaceId:String(w.id),agentId:String(connector.id),binding,lease,props:{},permissions};
    const token=await issueSyntheticToken(h,f);
    const target=encodeTarget({workspaceId:f.workspaceId,assignmentGeneration:Number(bound.assignmentGeneration),
      bindingGeneration:Number(bound.bindingGeneration)});
    const admitted=await syntheticMcp(h,f,token,'execute_js',{target,js:'return 42;',access:{},waitMs:0});
    const operationId=String(admitted.operationId);
    const proof=(id=operationId)=>h.browser(f,'storage-scope',{operationJournal:id});
    await assert.rejects(proof(),/SCOPE_DENIED/);
    const poll=await h.browser(f,'poll',{waitMs:0});
    const e=browserEnvelopeV2.parse((poll.operations as unknown[])[0]);
    assert.equal(e.operationId,operationId);
    const dispatched=await proof();
    assert.equal(dispatched.phase,'DISPATCHED');
    assert.equal(dispatched.grantId,e.grantId);
    assert.deepEqual(dispatched.permissions,['COMPUTE']);
    assert.equal(dispatched.tool,'execute_js');
    assert.equal(dispatched.deadlineMs,e.deadlineMs);
    assert.equal(dispatched.terminalDigest,null);
    assert.equal(dispatched.mayProgress,true);
    await assert.rejects(proof(crypto.randomUUID()),/SCOPE_DENIED/);
    await assert.rejects(h.browser(f,'storage-scope',{operationJournal:operationId,capture:{}}),/INVALID_INPUT/);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    assert.equal((await proof()).phase,'RUNNING');
    await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE',data:{result:42}}});
    const accepted=await proof();
    assert.equal(accepted.phase,'SUCCEEDED');
    assert.equal(accepted.mayProgress,false);
    assert.match(String(accepted.terminalDigest),/^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(accepted).includes('"result"'));
    const another=await syntheticMcp(h,f,token,'execute_js',{target,js:'return 1;',access:{},waitMs:0});
    const cancelledId=String(another.operationId);
    const nextPoll=await h.browser(f,'poll',{waitMs:0});
    assert.equal(browserEnvelopeV2.parse((nextPoll.operations as unknown[])[0]).operationId,cancelledId);
    await h.browser(f,'reply',{operationId:cancelledId,phase:'RUNNING'});
    assert.equal((await proof(cancelledId)).mayProgress,true);
    await syntheticMcp(h,f,token,'cancel_operation',{target,operationId:cancelledId});
    const cancelledProof=await proof(cancelledId);
    assert.equal(cancelledProof.mayProgress,false);
    assert.equal(cancelledProof.phase,'RUNNING');
    await h.browser(f,'reply',{operationId:cancelledId,phase:'CANCELLED',result:{operationId:cancelledId,status:'CANCELLED',effectState:'NONE',error:{code:'CANCELLED',message:'Cancelled before effect.',retryable:false,recovery:'Inspect the original operation.'}}});
    assert.equal((await proof(cancelledId)).mayProgress,false);
    await h.request('/api/v1/admin/grants/'+e.grantId+'/revoke',{expectedRevision:1});
    await assert.rejects(proof(),/REVOKED|SCOPE_DENIED/);
  }finally{await h.close();}
});
