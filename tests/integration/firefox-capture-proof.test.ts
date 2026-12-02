import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {captureFixtures} from '../fixtures/capture-images.js';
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
      tabInstanceId,adapterVersion:'2',clientKind:'firefox-xpi',segmentActionVersion:2,captureFlightVersion:1});
    assert.equal(lease.captureFlightVersion,1);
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
    const flightId=crypto.randomUUID();
    const proof=(s=scope,maxDimension:1024|2048=1024,phase:'claim'|'verify'='verify',id=flightId,sequence=0)=>
      h.browser(f,'storage-scope',{capture:{scope:s,maxDimension,flight:{id,sequence,phase}}});
    await assert.rejects(proof(),/SCOPE_DENIED/);
    await h.browser(f,'reply',{operationId:e.operationId,phase:'RUNNING'});
    await assert.rejects(proof(),/SCOPE_DENIED/);
    const digest=createHash('sha256').update(capturePermitPayload(scope,1024)).digest('hex');
    const action={index:0,capture:{scope:{...scope,deadlineMs:e.deadlineMs},maxDimension:1024}};
    const segment={sequence:0,kind:'capture',digest};
    const issue=()=>h.browser(f,'segment',{operationId:e.operationId,action,segment});
    await assert.rejects(h.browser(f,'segment',{operationId:e.operationId,action:{...action,capture:{...action.capture,maxDimension:2048}},segment}),/SCOPE_DENIED/);
    const issued=await issue();
    assert.equal(issued.captureFlightVersion,1);
    await assert.rejects(proof(),/SCOPE_DENIED/);
    await assert.rejects(proof(scope,1024,'claim',flightId,1),/SCOPE_DENIED/);
    const claimed=await proof(scope,1024,'claim');
    const accepted=await proof();
    assert.equal(accepted.operationId,e.operationId);assert.equal(accepted.digest,digest);
    assert.ok(Number(accepted.expiresAt)>Date.now()&&Number(accepted.expiresAt)<=scope.deadlineMs);
    assert.equal(accepted.issuedAt,issued.issuedAt);
    assert.equal(accepted.expiresAt,issued.expiresAt);
    assert.deepEqual(claimed,accepted);
    assert.deepEqual(await proof(),accepted);
    await assert.rejects(proof(scope,1024,'claim'),/CONFLICT/);
    await assert.rejects(proof(scope,1024,'claim',crypto.randomUUID()),/CONFLICT/);
    await assert.rejects(proof(scope,1024,'verify',crypto.randomUUID()),/SCOPE_DENIED/);
    await assert.rejects(h.browser(f,'segment',{operationId:e.operationId,action,segment:{...segment,sequence:1}}),/SCOPE_DENIED/);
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
    assert.equal(dispatched.computePublication,undefined,'Pure computation has no private publication authority');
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

test('Restricted compute proof binds the admitted argument digest to the latest consumed segment without READ_SOURCE',async()=>{
  const h=await createCapacityHarness(0,developmentFixtureFlags);
  try{
    const permissions=['COMPUTE','WRITE_SOURCE'];
    const connector=await h.request('/api/v1/admin/connectors',{
      expectedRevision:(await h.get('/api/v1/admin/state')).revision,label:'Write-only compute',permissionCeiling:permissions});
    const w=await h.request('/api/v1/admin/workspaces',{label:'Write-only compute',contractVersion:2,
      connectorId:connector.id,expectedConnectorRevision:connector.revision,permissions});
    const binding={generatorId:'write-only-fixture',slug:'write-only-fixture',draftId:'',browserInstallationId:'capacity-browser'};
    const tabInstanceId='write-only-fixture';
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
    const args={access:{write:['scratch/result.txt']},js:'return 42;'};
    const argsDigest=createHash('sha256').update(JSON.stringify(args)).digest('hex');
    const admitted=await syntheticMcp(h,f,token,'execute_js',{target,...args,operationKey:'k2.'+Date.now()+'.'+crypto.randomUUID(),waitMs:0});
    const operationId=String(admitted.operationId);
    const proof=()=>h.browser(f,'storage-scope',{operationJournal:operationId});
    const poll=await h.browser(f,'poll',{waitMs:0});
    const envelope=browserEnvelopeV2.parse((poll.operations as unknown[])[0]);
    assert.equal(envelope.operationId,operationId);
    assert.equal((await proof()).computePublication,undefined);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    assert.equal((await proof()).computePublication,undefined);
    const preparation={sequence:0,kind:'read-view',digest:createHash('sha256').update(JSON.stringify([target,args.access,[]])).digest('hex')};
    await h.browser(f,'segment',{operationId,segment:preparation});
    const first=await proof();
    assert.deepEqual(first.computePublication,{argsDigest,segment:preparation});
    assert.equal(first.grantId,envelope.grantId);
    assert.deepEqual([...first.permissions as string[]].sort(),permissions);
    assert.ok(!JSON.stringify(first).includes('scratch/result.txt'));
    const publication={sequence:1,kind:'source-publication',digest:'b'.repeat(64)};
    await h.browser(f,'segment',{operationId,segment:publication});
    assert.deepEqual((await proof()).computePublication,{argsDigest,segment:publication});
    await assert.rejects(h.browser(f,'segment',{operationId,segment:publication}),/CONFLICT/);
    await syntheticMcp(h,f,token,'cancel_operation',{target,operationId});
    const cancelled=await proof();
    assert.equal(cancelled.mayProgress,false);
    assert.equal(cancelled.computePublication,undefined);
    await h.request('/api/v1/admin/grants/'+envelope.grantId+'/revoke',{expectedRevision:1});
    await assert.rejects(proof(),/REVOKED|SCOPE_DENIED/);
  }finally{await h.close();}
});

// Synthetic encoded pixels test the actual MCP/transfer path, not Firefox acquisition.
test('SDK direct capture delivery and status project identical scoped image bytes without duplicate base64',{timeout:30000},async()=>{
  const h=await createCapacityHarness(0,developmentFixtureFlags);
  try{
    const permissions=['READ_SOURCE','WRITE_SOURCE','PREVIEW_CONTROL','CAPTURE_PREVIEW'];
    const connector=await h.request('/api/v1/admin/connectors',{
      expectedRevision:(await h.get('/api/v1/admin/state')).revision,label:'Capture delivery',permissionCeiling:permissions});
    const w=await h.request('/api/v1/admin/workspaces',{label:'Capture delivery',contractVersion:2,
      connectorId:connector.id,expectedConnectorRevision:connector.revision,permissions});
    const binding={generatorId:'capture-delivery-fixture',slug:'capture-delivery-fixture',draftId:'',browserInstallationId:'capacity-browser'};
    const tabInstanceId='capture-delivery-fixture';
    const rebind=await h.executionRequest('/api/v1/tab/rebind-proof',{workspaceId:w.id,
      expectedRevision:w.revision,binding,tabInstanceId,adapterVersion:'2'});
    const bound=await h.request('/api/v1/admin/workspaces/'+w.id+'/rebind',{
      expectedRevision:w.revision,expectedConnectorRevision:connector.revision,binding,bindingProof:rebind.proof});
    const lease=await h.executionRequest('/api/v1/tab/claim',{workspaceId:w.id,binding,
      tabInstanceId,adapterVersion:'2',clientKind:'firefox-xpi'});
    const f:CapacityFixture={workspaceId:String(w.id),agentId:String(connector.id),binding,lease,props:{},permissions};
    const token=await issueSyntheticToken(h,f),foreign=await issueSyntheticToken(h,f);
    const target=encodeTarget({workspaceId:f.workspaceId,assignmentGeneration:Number(bound.assignmentGeneration),
      bindingGeneration:Number(bound.bindingGeneration)});
    const raw=async(access:string,name:string,args:Record<string,unknown>)=>{
      const response=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{
        method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json',
          Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0',id:crypto.randomUUID(),method:'tools/call',params:{name,arguments:args}})});
      assert.equal(response.status,200);
      return (await response.json() as {result:{isError:boolean;structuredContent:Record<string,unknown>;content:Array<Record<string,unknown>>}}).result;
    };
    const operationKey='k2.'+Date.now()+'.'+crypto.randomUUID();
    const direct=raw(token,'capture_page_image',{target,operationKey,waitMs:10000});
    const settled=Promise.allSettled([direct]);
    try{
      // The fixture polls only for dispatch; the product delivery wait is event-driven.
      const deadline=performance.now()+3500;
      let operations:unknown[]=[];
      while(!operations.length){
        operations=(await h.browser(f,'poll',{waitMs:0})).operations as unknown[];
        if(!operations.length){
          assert.ok(performance.now()<deadline,'Capture admission not observed');
          await delay(15);
        }
      }
      const e=browserEnvelopeV2.parse(operations[0]),operationId=e.operationId;
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const revision='a'.repeat(64);
      const scope:CaptureScope={target,workspaceId:e.workspaceId,connectorId:e.connectorId,grantId:e.grantId,
        assignmentGeneration:e.assignmentGeneration,bindingGeneration:e.bindingGeneration,bindingRevision:e.bindingRevision,
        permissionRevision:e.permissionRevision,policyRevision:e.policyRevision,epoch:e.epoch,tabInstanceId:e.tabInstanceId,
        operationId,generatorId:binding.generatorId,draftId:binding.draftId,sourceRevision:revision,
        previewRevision:revision,previewEpoch:1,deadlineMs:Math.min(e.deadlineMs,Date.now()+20000)};
      const permitDigest=createHash('sha256').update(capturePermitPayload(scope,1024)).digest('hex');
      await h.browser(f,'segment',{operationId,segment:{sequence:0,kind:'capture',digest:permitDigest}});
      await h.browser(f,'storage-scope',{capture:{scope,maxDimension:1024}});
      const mimeType='image/png',data=captureFixtures[mimeType],bytes=Buffer.from(data,'base64');
      const byteLength=bytes.length,sha256=createHash('sha256').update(bytes).digest('hex');
      const image=(action:string,fields:Record<string,unknown>={})=>h.browser(f,'image',{
        bindingRevision:e.bindingRevision,operationId,index:0,action,...fields});
      await image('start',{byteLength,sha256,mimeType,width:2,height:3});
      await image('chunk',{offset:0,data});
      assert.equal((await image('commit')).committed,true);
      const ready=await raw(token,'operation_status',{target,operationId,waitMs:0});
      assert.equal(ready.isError,false);assert.equal(ready.structuredContent.phase,'RUNNING');
      assert.equal(ready.content.filter(block=>block.type==='image').length,0);
      assert.ok(!JSON.stringify(ready).includes(data));
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE',
        data:{target,mimeType,width:2,height:3,byteLength,sha256,content:[{type:'image',mimeType,
          imageTransfer:{operationId,index:0,byteLength,sha256}}]}}});
      const observed=(await settled)[0]!;
      assert.equal(observed.status,'fulfilled');
      const status=await raw(token,'operation_status',{target,operationId,waitMs:0});
      for(const result of [observed.value,status]){
        assert.equal(result.isError,false,JSON.stringify(result.structuredContent));
        assert.equal(result.structuredContent.operationId,operationId);
        assert.equal(result.structuredContent.phase,'SUCCEEDED');
        assert.equal(result.content.length,2);
        assert.equal(result.content[0]?.type,'text');
        assert.deepEqual(result.content[1],{type:'image',mimeType,data});
        assert.ok(!JSON.stringify(result.structuredContent).includes(data));
        assert.ok(!String(result.content[0]?.text).includes(data));
        assert.equal(JSON.stringify(result).split(data).length,2,'Image base64 must occur exactly once');
      }
      assert.deepEqual(observed.value.content[1],status.content[1]);
      const staleTarget=encodeTarget({workspaceId:f.workspaceId,assignmentGeneration:Number(bound.assignmentGeneration),
        bindingGeneration:Number(bound.bindingGeneration)+1});
      const assertDenied=(result:Awaited<ReturnType<typeof raw>>)=>{
        assert.equal(result.isError,true);
        assert.equal(result.content.filter(block=>block.type==='image').length,0);
        assert.ok(!JSON.stringify(result).includes(data));
      };
      assertDenied(await raw(foreign,'operation_status',{target,operationId,waitMs:0}));
      assertDenied(await raw(token,'operation_status',{target:staleTarget,operationId,waitMs:0}));
      await h.request('/api/v1/admin/grants/'+e.grantId+'/revoke',{expectedRevision:1});
      assertDenied(await raw(token,'operation_status',{target,operationId,waitMs:0}));
      assertDenied(await raw(token,'capture_page_image',{target,operationKey,waitMs:0}));
      assert.equal((await h.status(f,operationId)).status,'SUCCEEDED');
    }finally{await settled;}
  }finally{await h.close();}
});
