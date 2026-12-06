import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { captureFixtures } from '../fixtures/capture-images.js';
import { uploadCaptureImageResult } from '../../apps/extension/src/image-transfer.js';
import { activateSyntheticNative, issueSyntheticToken, type Harness } from '../fixtures/optimization-client.js';
import { createCapacityHarness, type CapacityFixture } from './gateway-capacity-harness.js';
import {canonicalOperationJson,legacyOperationJson} from '../../packages/contracts/src/canonical-operation.js';
import {MAX_PENDING_WORKSPACE_TERMINALS} from '../../apps/gateway/src/operation-limits.js';

const admin = '/api/v1/admin';
const writeArgs = {
  files: [{ path: 'scratch/asset', encoding: 'utf8', content: 'synthetic', ifAbsent: true }],
};
const operationKey = () => `k2.${Date.now()}.${crypto.randomUUID()}`;
const redacted = 'synthetic-result-bytes';

async function scopedFixture(capture = false, native = false, terminalAckVersion?:1,completion=false,terminalDelivery=false) {
  const h = await createCapacityHarness(1, {
    DEVELOPMENT_CONTRACT_V2_ENABLED: 'true',
    DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED: 'true',
    ...(terminalDelivery?{TERMINAL_DELIVERY_V2_ENABLED:'true'}:{}),
    ...(native ? {CANONICAL_STORAGE_MODE: 'native', BINARY_PAYLOADS_ENABLED: 'true'} : {}),
  }, { entryPoint: 'tests/fixtures/optimization-fault-runtime.ts' });
  try {
    const f = h.fixtures[0]!;
    if(completion)await h.browser(f,'release');
    if (native) await activateSyntheticNative(h, f);
    const workspacePath = admin + '/workspaces/' + f.workspaceId;
    const connectorPath = admin + '/connectors/' + f.agentId;
    const connector = await h.get(admin + '/agents/' + f.agentId);
    const upgrade = await h.request(connectorPath + '/upgrade', {
      expectedRevision: connector.revision,
      expectedWorkspaceRevision: (await h.get(workspacePath)).revision,
      acknowledgeReauthorization: true,
    });
    const workspace = upgrade.workspace as Record<string, unknown>;
    if (capture) {
      const permissions = [...workspace.permissions as string[], 'CAPTURE_PREVIEW'];
      await h.update(connectorPath, {
        expectedRevision: (upgrade.connector as Record<string, unknown>).revision,
        permissionCeiling: permissions,
      });
      await h.update(workspacePath, { expectedRevision: workspace.revision, permissions });
    }
    f.lease = await h.executionRequest('/api/v1/tab/claim', {
      workspaceId: f.workspaceId, binding: f.binding, tabInstanceId: 'receipt-tab', adapterVersion: '2',
      ...(terminalAckVersion?{terminalAckVersion}:{}),
      ...(completion?{clientKind:'firefox-xpi',completionReceiptVersion:1}:{}),
    });
    const token = await issueSyntheticToken(h, f);
    const target = `w2.${f.workspaceId}.${workspace.assignmentGeneration}.${workspace.bindingGeneration}`;
    const stub = h.wns.get(h.wns.idFromName(f.workspaceId));
    return {
      h, f, target, token,
      call: (name: string, args: Record<string, unknown>) => call(h, f, token, name, {target, ...args}),
      fault: (args: Record<string, unknown>) => h.internal(stub, '/__fixture_faults', args),
    };
  } catch (error) {
    await h.close();
    throw error;
  }
}

async function call(h: Harness, f: CapacityFixture, token: string, name: string, args: Record<string, unknown>) {
  if(name!=='workspace_status'&&name!=='cancel_operation')args={waitMs:0,...args};
  const response = await h.mf.dispatchFetch('https://capacity.test/mcp/' + f.agentId, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 'receipt-fixture', method: 'tools/call', params: {name, arguments: args},
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    result: { content: {type: string; text?: string}[]; structuredContent: Record<string, unknown>; isError: boolean };
  };
  return body.result;
}

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} terminal capacity reserves the last slot at admission`,
  {timeout:110_000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native);
    try{
      await h.internal(h.registry,'/__fixture_faults',{dropAckPath:'/internal/terminal',dropAcks:1000});
      const requestRead=(key=operationKey())=>invoke('read',{operationKey:key,files:[{path:'main.pjs'}]});
      const settle=async (operationId:unknown)=>{
        assert.equal(typeof operationId,'string');
        const poll=await h.browser(f,'poll',{waitMs:0});
        assert.equal((poll.operations as {operationId:string}[])[0]?.operationId,operationId);
        await h.browser(f,'reply',{operationId,phase:'RUNNING'});
        await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
      };
      for(let index=0;index<MAX_PENDING_WORKSPACE_TERMINALS-1;index++){
        const read=(await requestRead()).structuredContent;
        assert.equal(read.phase,'ADMITTED',JSON.stringify(read));
        await settle(read.operationId);
      }
      const promised=(await requestRead()).structuredContent;
      assert.equal(promised.phase,'ADMITTED');
      const retryKey=operationKey();
      const refused=(await requestRead(retryKey)).structuredContent;
      assert.equal(refused.phase,'REJECTED',JSON.stringify(refused));
      assert.equal((refused.error as {code:string}).code,'QUOTA_EXCEEDED');
      assert.equal(refused.operationId,null);
      await settle(promised.operationId);
      assert.equal((await h.status(f,String(promised.operationId))).phase,'SUCCEEDED');
      await h.internal(h.registry,'/__fixture_faults',{dropAcks:0});
      await fault({now:Date.now()+65_000});
      await h.browser(f,'poll',{waitMs:0});
      const after=(await requestRead(retryKey)).structuredContent;
      assert.equal(after.phase,'ADMITTED',JSON.stringify(after));
      await settle(after.operationId);
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} historical overflow drains and preserves already promised completion`,
  {timeout:45_000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native);
    try{
      const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
      const backlog=(seedFrom?:string)=>h.internal(stub,'/__fixture_terminal_backlog',{seedFrom});
      const requestRead=async(key=operationKey())=>(await invoke('read',{operationKey:key,files:[{path:'main.pjs'}]})).structuredContent;
      const start=async()=>{
        const admitted=await requestRead();
        assert.equal(admitted.phase,'ADMITTED');
        const operationId=String(admitted.operationId);
        const poll=await h.browser(f,'poll',{waitMs:0});
        assert.equal((poll.operations as {operationId:string}[])[0]?.operationId,operationId);
        await h.browser(f,'reply',{operationId,phase:'RUNNING'});
        return operationId;
      };
      const settle=(operationId:string)=>h.browser(f,'reply',{operationId,phase:'SUCCEEDED',
        result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
      const prior=await start();
      await settle(prior);
      const promised=await start();
      await h.internal(h.registry,'/__fixture_faults',{dropAckPath:'/internal/terminal',dropAcks:1000});
      assert.deepEqual(await backlog(prior),{pending:true,full:true});
      await h.internal(stub,'/__fixture_restart',{});
      const deniedKey=operationKey();
      const denied=await requestRead(deniedKey);
      assert.equal(denied.phase,'REJECTED');
      assert.equal((denied.error as {code:string}).code,'QUOTA_EXCEEDED');
      assert.equal(denied.operationId,null);
      await settle(promised);
      assert.equal((await h.status(f,promised)).phase,'SUCCEEDED');
      assert.deepEqual(await backlog(),{pending:true,full:true});
      await h.internal(h.registry,'/__fixture_faults',{dropAcks:0});
      await h.internal(h.registry,'/__fixture_restart',{});
      await fault({now:Date.now()+65_000});
      for(let page=0;page<6;page++)await h.internal(stub,'/__fixture_alarm',{});
      assert.deepEqual(await backlog(),{pending:false,full:false});
      const after=await requestRead(deniedKey);
      assert.equal(after.phase,'ADMITTED');
      const activity=await h.get(admin+'/activity?workspaceId='+f.workspaceId);
      assert.equal((activity.items as Array<{operationId:string}>).filter(item=>item.operationId===promised).length,1);
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} Registry rejects a different digest for the same terminal phase`,
  {timeout:25_000},async()=>{
    const {h,f,call:invoke}=await scopedFixture(false,native);
    try{
      const admission=(await invoke('read',{operationKey:operationKey(),files:[{path:'main.pjs'}]})).structuredContent;
      assert.equal(admission.phase,'ADMITTED');
      const operationId=String(admission.operationId);
      const {operations}=await h.browser(f,'poll',{waitMs:0});
      const [envelope]=operations as Record<string,unknown>[];
      assert.equal(envelope?.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const result={operationId,status:'SUCCEEDED',effectState:'NONE',data:{sample:'original'}};
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result});
      const receiptDigest='v2:'+createHash('sha256').update(canonicalOperationJson(result)).digest('hex');
      const notice={workspaceId:f.workspaceId,operationId,status:'SUCCEEDED',tool:'read',epoch:envelope.epoch,
        bindingRevision:envelope.bindingRevision,traceId:envelope.traceId,receiptDigest};
      const send=(change:Record<string,unknown>)=>h.internal(h.registry,'/internal/terminal',{...notice,...change});
      const activity=async()=>((await h.get(admin+'/activity')).items as {operationId:string}[]).filter(row=>row.operationId===operationId);
      const originalActivity=await activity();
      assert.equal(originalActivity.length,1);
      assert.deepEqual(await send({}),{ok:true,receiptDigest});
      await assert.rejects(send({receiptDigest:'v2:'+'f'.repeat(64)}),{status:409});
      await assert.rejects(send({epoch:Number(envelope.epoch)+1}),{status:409});
      await assert.rejects(send({receiptDigest:'invalid'}),{status:400});
      assert.deepEqual(await activity(),originalActivity);
      assert.deepEqual((await h.status(f,operationId)).data,result);
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} reserved terminal bytes cap current notices and preserve older deliveries`,async()=>{
  const {h,f}=await scopedFixture(false,native);
  try{
    const send=(operationId:string,size:number,current:boolean)=>{
      const notice={workspaceId:f.workspaceId,operationId,status:'SUCCEEDED',tool:'read',
        epoch:f.lease.epoch,bindingRevision:f.lease.bindingRevision,traceId:crypto.randomUUID(),
        receiptDigest:'v2:'+'a'.repeat(64),resolution:{evidence:''}};
      const bodySize=new TextEncoder().encode(JSON.stringify(notice)).length;
      const spare=size-bodySize;
      notice.resolution.evidence='文'.repeat(Math.floor(spare/3))+'x'.repeat(spare%3);
      const body=JSON.stringify(notice);
      assert.equal(new TextEncoder().encode(body).length,size);
      return h.registry.fetch('https://internal/internal/terminal',{
        method:'POST',headers:{'Content-Type':'application/json',
          ...(current?{'X-Perch-Workspace-Terminal-Notice':'1'}:{})},body,
      });
    };
    const atLimit=8*1024;
    for(const [operationId,size,current,status]of [
      ['notice-below-cap',atLimit-1,true,200],
      ['notice-at-cap',atLimit,true,200],
      ['notice-over-cap',atLimit+1,true,413],
      ['historical-over-cap',atLimit+1,false,200],
    ] as const){
      const reply=await send(operationId,size,current);
      assert.equal(reply.status,status,JSON.stringify(await reply.json()));
    }
    const items=(await h.get(admin+'/activity?workspaceId='+f.workspaceId)).items as {operationId:string}[];
    assert.deepEqual(items.map(item=>item.operationId).sort(),
      ['historical-over-cap','notice-at-cap','notice-below-cap']);
  }finally{await h.close();}
});

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} terminal receipt survives two lost acknowledgements and both delivery windows`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native,undefined,false,true);
    try{
      const workspace=h.wns.get(h.wns.idFromName(f.workspaceId));
      const admission=(await invoke('read',{operationKey:operationKey(),files:[{path:'main.pjs'}]})).structuredContent;
      assert.equal(admission.phase,'ADMITTED');
      const operationId=String(admission.operationId);
      const {operations}=await h.browser(f,'poll',{waitMs:0});
      const [envelope]=operations as Record<string,unknown>[];
      assert.equal(envelope?.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const start=Date.now();
      const faultRegistry=(body:Record<string,unknown>)=>h.internal(h.registry,'/__fixture_faults',body);
      const witness=()=>h.internal(h.registry,'/__fixture_reservation',{
        generatorId:f.binding.generatorId,workspaceId:f.workspaceId,operationId,
      });
      const receipt=()=>h.internal(workspace,'/__fixture_retention_clock',{operationId});
      const activity=async()=>((await h.get(admin+'/activity?workspaceId='+f.workspaceId)).items as
        Array<{operationId:string;phase:string}>).filter(row=>row.operationId===operationId);
      await faultRegistry({dropAckPath:'/internal/terminal',dropAcks:1000,now:start});
      const original={operationId,status:'SUCCEEDED',effectState:'NONE',data:{sample:'original'}};
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:original});
      assert.equal((await receipt()).terminalDeliveryAccepted,undefined);
      const pending=(await witness()).notice as {expires?:number;delivery:{sequence:number;digest:string}};
      assert.equal(pending.expires,undefined);
      assert.equal(pending.delivery.sequence,1);
      assert.match(pending.delivery.digest,/^v2:[a-f0-9]{64}$/);
      assert.equal((await activity()).length,1);

      const duration=7*86_400_000+65_000;
      await faultRegistry({dropAckPath:'/internal/terminal-ack',dropAcks:1000,now:start+duration});
      await h.internal(h.registry,'/__fixture_restart',{});
      await h.internal(h.registry,'/__fixture_alarm',{});
      assert.deepEqual((await witness()).notice,pending);
      await fault({now:start+duration});
      await h.internal(workspace,'/__fixture_restart',{});
      await h.internal(workspace,'/__fixture_alarm',{});
      const accepted=await receipt();
      assert.deepEqual(accepted.terminalDeliveryAccepted,pending.delivery);
      assert.notEqual(accepted.terminalNotified,true);
      const confirmed=(await witness()).notice as {sourceAcknowledgedAt:number;expires:number};
      assert.equal(confirmed.sourceAcknowledgedAt,start+duration);
      assert.equal(confirmed.expires,start+duration+7*86_400_000);
      assert.equal((await activity()).length,1);

      await faultRegistry({now:start+2*duration});
      await h.internal(h.registry,'/__fixture_restart',{});
      await h.internal(h.registry,'/__fixture_alarm',{});
      assert.equal((await witness()).notice,null);
      await fault({now:start+2*duration});
      await h.internal(workspace,'/__fixture_restart',{});
      await h.internal(workspace,'/__fixture_alarm',{});
      assert.deepEqual(await h.internal(workspace,'/__fixture_terminal_backlog',{}),{pending:false,full:false});
      const obsolete=await h.registry.fetch('https://internal/internal/terminal',{
        method:'POST',headers:{'Content-Type':'application/json','X-Perch-Workspace-Terminal-Notice':'1'},
        body:JSON.stringify({workspaceId:f.workspaceId,operationId,status:'SUCCEEDED',tool:'read',
          epoch:envelope.epoch,bindingRevision:envelope.bindingRevision,traceId:envelope.traceId,deliverySequence:1}),
      });
      assert.equal(obsolete.status,409);
      assert.equal((await obsolete.json() as {code:string}).code,'TERMINAL_SEQUENCE_SETTLED');
      assert.equal((await activity()).length,1);
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} Registry advances a terminal frontier only through acknowledged holes`,
  {timeout:30000},async()=>{
    const {h,f}=await scopedFixture(false,native);
    try{
      function notice(sequence:number,operationId='frontier-'+sequence){
        return {workspaceId:f.workspaceId,operationId,
          status:'SUCCEEDED',tool:'read',epoch:f.lease.epoch,bindingRevision:f.lease.bindingRevision,
          traceId:'frontier-test',deliverySequence:sequence,receiptDigest:'v2:'+'a'.repeat(64)};
      }
      const send=(body:ReturnType<typeof notice>)=>h.registry.fetch('https://internal/internal/terminal',{
        method:'POST',headers:{'Content-Type':'application/json','X-Perch-Workspace-Terminal-Notice':'1'},
        body:JSON.stringify(body),
      });
      const receive=async(sequence:number)=>{
        const reply=await send(notice(sequence));
        assert.equal(reply.status,200);
        const {delivery}=await reply.json() as {delivery:{sequence:number;digest:string}};
        assert.equal(delivery.sequence,sequence);
        return delivery;
      };
      const acknowledge=(operationId:string,delivery:{sequence:number;digest:string})=>h.internal(h.registry,
        '/internal/terminal-ack',{workspaceId:f.workspaceId,operationId,delivery});
      const frontier=async()=>(await h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId:'frontier-1',
      })).terminalFrontier;
      const {deliverySequence:_,...legacy}=notice(6,'legacy-without-proof');
      await h.internal(h.registry,'/internal/terminal',legacy);
      assert.equal((await send(notice(6,'legacy-without-proof'))).status,409);
      const one=await receive(1),three=await receive(3),five=await receive(5);
      assert.equal(await frontier(),null);
      assert.equal((await send(notice(1,'different-operation'))).status,409);
      await assert.rejects(acknowledge('frontier-3',{...three,digest:'v2:'+'f'.repeat(64)}),{status:409});
      await assert.rejects(acknowledge('wrong-operation',three),{status:409});
      await acknowledge('frontier-5',five);
      await acknowledge('frontier-3',three);
      assert.deepEqual(await frontier(),{through:0,intervals:[[3,3],[5,5]]});
      const four=await receive(4);
      await acknowledge('frontier-4',four);
      const two=await receive(2);
      await acknowledge('frontier-2',two);
      assert.deepEqual(await frontier(),{through:0,intervals:[[2,5]]});
      await h.internal(h.registry,'/__fixture_restart',{});
      assert.deepEqual(await frontier(),{through:0,intervals:[[2,5]]});
      const now=Date.now()+7*86_400_000+1000;
      await h.internal(h.registry,'/__fixture_faults',{now});
      await h.internal(h.registry,'/__fixture_alarm',{});
      const obsolete=await send(notice(3));
      assert.equal(obsolete.status,409);
      assert.equal((await obsolete.json() as {code:string}).code,'TERMINAL_SEQUENCE_SETTLED');
      assert.deepEqual(await receive(1),one);
      await acknowledge('frontier-1',one);
      assert.deepEqual(await frontier(),{through:5,intervals:[]});
      assert.equal((await send(notice(3,'different-operation'))).status,409);
      const items=(await h.get(admin+'/activity?workspaceId='+f.workspaceId)).items as {operationId:string}[];
      assert.deepEqual(items.map(row=>row.operationId).sort(),
        [...[1,2,3,4,5].map(sequence=>'frontier-'+sequence),'legacy-without-proof']);
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R16 ${native?'native':'legacy'} retired Workspace accepts only its exact retained terminal receipt`,
  {timeout:30000},async()=>{
    const h=await createCapacityHarness(1,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',
      ...(native?{CANONICAL_STORAGE_MODE:'native',BINARY_PAYLOADS_ENABLED:'true'}:{})},
      {entryPoint:'tests/fixtures/optimization-fault-runtime.ts'});
    try{
      const f=h.fixtures[0]!,workspace=h.wns.get(h.wns.idFromName(f.workspaceId));
      if(native)await activateSyntheticNative(h,f);
      const registryFault=(body:Record<string,unknown>)=>h.internal(h.registry,'/__fixture_faults',body);
      const operationId=String((await h.admit(f)).operationId);
      const {operations}=await h.browser(f,'poll',{waitMs:0});
      const [envelope]=operations as Record<string,unknown>[];
      assert.equal(envelope?.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const original={operationId,status:'SUCCEEDED',effectState:'NONE',data:{sample:'retained'}};
      await registryFault({dropAckPath:'/internal/terminal',dropAcks:1000});
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:original});
      const backlog=()=>h.internal(workspace,'/__fixture_terminal_backlog',{});
      assert.deepEqual(await backlog(),{pending:true,full:false});
      const originalNotice=(await h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId,
      })).notice as {receiptDigest:string};
      assert.match(originalNotice.receiptDigest,/^[a-f0-9]{64}$/);
      const missingId=String((await h.admit(f)).operationId);
      const missingPoll=await h.browser(f,'poll',{waitMs:0});
      assert.equal((missingPoll.operations as Record<string,unknown>[])[0]?.operationId,missingId);
      await h.browser(f,'reply',{operationId:missingId,phase:'RUNNING'});
      const missing={...original,operationId:missingId,data:{sample:'unacknowledged'}};
      await h.browser(f,'reply',{operationId:missingId,phase:'SUCCEEDED',result:missing});
      const legacy=await h.get(admin+'/legacy');
      const removed=await h.request(admin+'/legacy/reset',{expectedRevision:legacy.expectedRevision});
      assert.equal(removed.deletedWorkspaces,1);
      await registryFault({dropAcks:0});
      const priorActivity=(await h.get(admin+'/activity?workspaceId='+f.workspaceId)).items;
      const preserved={workspaceId:f.workspaceId,operationId,status:'SUCCEEDED',tool:'read',
        epoch:envelope.epoch,bindingRevision:envelope.bindingRevision,traceId:envelope.traceId,
        receiptDigest:originalNotice.receiptDigest};
      await assert.rejects(h.internal(h.registry,'/internal/terminal',preserved),
        {status:409,message:/TERMINAL_SCOPE_RETIRED/});
      await assert.rejects(h.internal(h.registry,'/internal/terminal',{...preserved,operationId:missingId}),
        {status:409,message:/TERMINAL_RECONCILIATION_REQUIRED/});
      await assert.rejects(h.internal(h.registry,'/internal/terminal/retired',{...preserved,receiptDigest:'f'.repeat(64)}),
        {status:409,message:/TERMINAL_RECONCILIATION_REQUIRED/});
      await assert.rejects(h.internal(h.registry,'/internal/terminal/retired',{...preserved,epoch:Number(preserved.epoch)+1}),
        {status:409,message:/TERMINAL_RECONCILIATION_REQUIRED/});
      await h.internal(workspace,'/__fixture_faults',{now:Date.now()+65_000});
      await h.internal(workspace,'/__fixture_restart',{});
      await h.internal(workspace,'/__fixture_alarm',{});
      assert.deepEqual(await backlog(),{pending:true,full:false});
      const route=admin+'/workspaces/'+f.workspaceId+'/terminal-reconciliation';
      assert.equal((await h.mf.dispatchFetch('https://capacity.test'+route)).status,401);
      const unknown=await h.mf.dispatchFetch('https://capacity.test'+admin+'/workspaces/unknown-synthetic-id/terminal-reconciliation',
        {headers:{Authorization:'Bearer '+h.syntheticPairing().adminCredential}});
      assert.equal(unknown.status,404);
      const recovery=await h.get(route);
      assert.equal(recovery.drainOnly,false);
      const rows=recovery.records as Array<Record<string,unknown>>;
      assert.equal(rows.length,1);
      assert.equal(rows[0]?.operationId,missingId);
      assert.equal(rows[0]?.reason,'TERMINAL_RECONCILIATION_REQUIRED');
      assert.match(String(rows[0]?.receiptDigest),/^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(recovery),/unacknowledged|leaseCredential|executionCredential/);
      await h.internal(workspace,'/__fixture_restart',{});
      await registryFault({failBeforePath:'/internal/terminal'});
      await h.internal(workspace,'/__fixture_alarm',{});
      const faultPlan=await h.registry.fetch('https://internal/__fixture_faults');
      assert.equal((await faultPlan.json() as {failBeforePath?:string}).failBeforePath,'/internal/terminal');
      assert.deepEqual(await h.get(route),recovery);
      assert.deepEqual((await h.status(f,operationId)).data,original);
      assert.deepEqual((await h.status(f,missingId)).data,missing);
      assert.deepEqual((await h.get(admin+'/activity?workspaceId='+f.workspaceId)).items,priorActivity);
    }finally{await h.close();}
  });

for(const native of [false,true])for(const duringAuthorization of [false,true])
test(`REM-R10 ${native?'native':'legacy'} leaves an admitted mutation blocked by a Hold ${duringAuthorization?'after permit consumption':'before authorization'}`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native,1);
    const gate=(action:string)=>h.internal(h.registry,'/__fixture_dispatch_gate',{action});
    let flight:ReturnType<typeof h.browser>|undefined;
    try {
      const first=(await (duringAuthorization
        ?invoke('read',{operationKey:operationKey(),files:[{path:'main.pjs'}]})
        :invoke('write',{operationKey:operationKey(),...writeArgs}))).structuredContent;
      const key=operationKey();
      const second=(await invoke('write',{operationKey:key,...writeArgs})).structuredContent;
      assert.equal(first.phase,'ADMITTED');
      assert.equal(second.phase,'ADMITTED');
      const firstId=String(first.operationId),operationId=String(second.operationId);
      const firstPoll=await h.browser(f,'poll',{waitMs:0});
      assert.deepEqual((firstPoll.operations as Array<{operationId:string}>).map(row=>row.operationId),[firstId]);
      await h.browser(f,'reply',{operationId:firstId,phase:'RUNNING'});
      const phase=duringAuthorization?'SUCCEEDED':'UNKNOWN';
      await h.browser(f,'reply',{operationId:firstId,phase,
        result:{operationId:firstId,status:phase,effectState:duringAuthorization?'NONE':'POSSIBLE',
          ...(duringAuthorization?{}:{error:{code:'EFFECT_UNKNOWN',message:'Synthetic effect could not be verified.',
            retryable:false,recovery:'Inspect the original receipt.'}})}});
      const ws=h.wns.get(h.wns.idFromName(f.workspaceId));
      const registryWitness=()=>h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId,
      });
      if(duringAuthorization){
        await gate('arm-after-authorization');
        flight=h.browser(f,'poll',{waitMs:0});
        const checkUntil=Date.now()+2500;
        while(!(await gate('status')).arrived){
          assert.ok(Date.now()<checkUntil,'Registry did not consume the exact parent permit.');
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.equal(((await registryWitness()).permit as {state:string}).state,'consumed');
        assert.equal((await h.internal(ws,'/__fixture_dispatch_hold',{settledOperationId:firstId})).holds,true);
        await gate('release');
      }
      const response=await (flight??h.browser(f,'poll',{waitMs:0}));
      assert.deepEqual(response.operations,[]);
      const held=(await invoke('operation_status',{operationId})).structuredContent;
      assert.equal(held.phase,'ADMITTED');
      assert.equal(held.effectState,'NONE');
      assert.equal(held.dispatchBlockedReason,'UNRESOLVED_EFFECT');
      if(!duringAuthorization){
        const before=await registryWitness();
        assert.equal(before.permit,null);
        assert.equal((await invoke('write',{operationKey:key,...writeArgs})).structuredContent.operationId,operationId);
      }
      await h.internal(ws,'/__fixture_restart',{});
      if(duringAuthorization)await fault({now:Date.now()+6500});
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      assert.equal((await invoke('operation_status',{operationId})).structuredContent.phase,'ADMITTED');
      const cancelled=(await invoke('cancel_operation',{operationId})).structuredContent;
      assert.equal(cancelled.phase,'CANCELLED');
      assert.equal(cancelled.effectState,'NONE');
      const after=await registryWitness();
      if(duringAuthorization)assert.equal(after.reservation,null);
      else assert.equal((after.reservation as {operationId:string}).operationId,firstId);
      assert.equal((await h.status(f,firstId)).phase,phase);
    } finally {
      await gate('release').catch(()=>undefined);
      await flight?.catch(()=>undefined);
      await h.close();
    }
  });

for(const native of [false,true])test(`REM-R10 ${native?'native':'legacy'} retries writer contention only after the parent permit rolls back`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native,1);
    try {
      const syntheticOwner=crypto.randomUUID(),key=operationKey();
      const competing=(action:string)=>h.internal(h.registry,'/__fixture_competing_writer',{
        generatorId:f.binding.generatorId,operationId:syntheticOwner,action,
      });
      await competing('hold');
      const admitted=(await invoke('write',{operationKey:key,...writeArgs})).structuredContent;
      const operationId=String(admitted.operationId);
      assert.equal(admitted.phase,'ADMITTED');
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      const witness=()=>h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId,
      });
      const first=await witness();
      assert.equal(first.permit,null);
      assert.equal((first.reservation as {operationId:string}).operationId,syntheticOwner);
      const held=(await invoke('operation_status',{operationId})).structuredContent;
      assert.equal(held.phase,'ADMITTED');
      assert.equal(held.effectState,'NONE');
      assert.equal(held.dispatchBlockedReason,'WRITER_BUSY');
      const ws=h.wns.get(h.wns.idFromName(f.workspaceId));
      await h.internal(ws,'/__fixture_restart',{});
      await competing('release');
      await fault({now:Date.now()+1500});
      const response=await h.browser(f,'poll',{waitMs:0});
      assert.deepEqual((response.operations as Array<{operationId:string}>).map(row=>row.operationId),[operationId]);
      assert.equal(((await witness()).reservation as {operationId:string}).operationId,operationId);
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      const duplicate=(await invoke('write',{operationKey:key,...writeArgs})).structuredContent;
      assert.equal(duplicate.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',
        result:{operationId,status:'SUCCEEDED',effectState:'VERIFIED'}});
      assert.equal((await witness()).reservation,null);

      await competing('hold');
      const deadlineId=String((await invoke('write',{operationKey:operationKey(),...writeArgs})).structuredContent.operationId);
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      await fault({now:Date.now()+33_000});
      const expired=(await invoke('operation_status',{operationId:deadlineId})).structuredContent;
      assert.equal(expired.phase,'REJECTED');
      assert.equal(expired.effectState,'NONE');
      const terminal=(await h.status(f,deadlineId)).data as {error:{code:string}};
      assert.equal(terminal.error.code,'TIMEOUT');
      assert.equal(((await witness()).reservation as {operationId:string}).operationId,syntheticOwner);
    } finally {await h.close();}
  });

for(const native of [false,true])for(const revoke of [true,false])
test(`REM-R10 ${native?'native':'legacy'} refuses an envelope when ${revoke?'a Grant is revoked':'Workspace permissions shrink'} after permit consumption`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke}=await scopedFixture(false,native,1);
    const gate=(action:string)=>h.internal(h.registry,'/__fixture_dispatch_gate',{action});
    let flight:ReturnType<typeof h.browser>|undefined;
    try {
      const admitted=(await invoke('write',{operationKey:operationKey(),...writeArgs})).structuredContent;
      const operationId=String(admitted.operationId);
      assert.equal(admitted.phase,'ADMITTED');
      await gate('arm-after-authorization');
      flight=h.browser(f,'poll',{waitMs:0});
      const until=Date.now()+2500;
      while(!(await gate('status')).arrived){
        assert.ok(Date.now()<until,'Registry did not consume the parent permit.');
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      const witness=()=>h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId,
      });
      const permit=(await witness()).permit as {state:string;grantId:string};
      assert.equal(permit.state,'consumed');
      if(revoke){
        const grants=(await h.get(admin+'/grants')).items as Array<{id:string;revision:number}>;
        const grant=grants.find(row=>row.id===permit.grantId);
        assert.ok(grant);
        assert.equal((await h.request(admin+'/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision})).state,'revoked');
      }else{
        const workspacePath=admin+'/workspaces/'+f.workspaceId;
        const workspace=await h.get(workspacePath);
        const permissions=(workspace.permissions as string[]).filter(permission=>permission!=='WRITE_SOURCE');
        const reduced=await h.update(workspacePath,{expectedRevision:workspace.revision,permissions});
        assert.deepEqual(reduced.permissions,permissions);
      }
      await gate('release');
      assert.deepEqual((await flight).operations,[]);
      const status=await h.status(f,operationId);
      assert.equal(status.phase,'REJECTED');
      assert.equal(status.effectState,'NONE');
      assert.equal((status.data as {error:{code:string}}).error.code,revoke?'REVOKED':'SCOPE_DENIED');
      assert.equal((await witness()).reservation,null);
    } finally {
      await gate('release').catch(()=>undefined);
      await flight?.catch(()=>undefined);
      await h.close();
    }
  });

for(const native of [false,true])test(`REM-R17 ${native?'native':'legacy'} reserves eight queue slots beside one executing Operation`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke}=await scopedFixture(false,native);
    const gate=(action:string)=>h.internal(h.registry,'/__fixture_dispatch_gate',{action});
    let flight:ReturnType<typeof h.browser>|undefined;
    try{
      const read=async(key=operationKey())=>(await invoke('read',{operationKey:key,files:[{path:'main.pjs'}]})).structuredContent;
      const queued:string[]=[];
      for(let index=0;index<8;index++){
        const admission=await read();
        assert.equal(admission.phase,'ADMITTED',JSON.stringify(admission));
        queued.push(String(admission.operationId));
      }
      const operationId=queued.shift()!;
      await gate('arm');
      flight=h.browser(f,'poll',{waitMs:0});
      const checkUntil=Date.now()+2500;
      while(!(await gate('status')).arrived){
        assert.ok(Date.now()<checkUntil,'The dispatch permit request did not reach Registry.');
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      const duringAttempt=operationKey();
      const blockedWhileAdmitted=await read(duringAttempt);
      assert.equal(blockedWhileAdmitted.operationId,null);
      assert.equal((blockedWhileAdmitted.error as {code:string}).code,'QUEUE_FULL');
      await gate('release');
      const poll=await flight;
      assert.deepEqual((poll.operations as Array<{operationId:string}>).map(row=>row.operationId),[operationId]);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const extra=await read(duringAttempt);
      assert.equal(extra.phase,'ADMITTED');
      queued.push(String(extra.operationId));
      const deniedKey=operationKey();
      const ninth=await read(deniedKey);
      assert.equal(ninth.operationId,null);
      assert.equal((ninth.error as {code:string}).code,'QUEUE_FULL');
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      const workspace=h.wns.get(h.wns.idFromName(f.workspaceId));
      await h.internal(workspace,'/__fixture_restart',{});
      const cancelled=await h.internal(workspace,'/internal/cancel',{workspaceId:f.workspaceId,operationId:queued.at(-1)});
      assert.equal(cancelled.phase,'CANCELLED');
      const retry=await read(deniedKey);
      assert.equal(retry.phase,'ADMITTED');
      assert.ok(retry.operationId);
      await h.browser(f,'reply',{operationId,phase:'SUCCEEDED',result:{operationId,status:'SUCCEEDED',effectState:'NONE'}});
      const next=await h.browser(f,'poll',{waitMs:0});
      assert.deepEqual((next.operations as Array<{operationId:string}>).map(row=>row.operationId),[queued[0]]);
    }finally{
      await gate('release');
      await flight?.catch(()=>{});
      await h.close();
    }
  });

for(const native of [false,true])test(`REM-R18 ${native?'native':'legacy'} returns durable cancel control and stamps an undispatched receipt`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke}=await scopedFixture(false,native);
    try{
      const read=async()=>(await invoke('read',{operationKey:operationKey(),files:[{path:'main.pjs'}]})).structuredContent;
      const original=String((await read()).operationId),queued=String((await read()).operationId);
      const poll=await h.browser(f,'poll',{waitMs:0});
      const [envelope]=poll.operations as Array<{operationId:string;deadlineMs:number}>;
      assert.equal(envelope?.operationId,original);
      const cancel=(operationId:string)=>invoke('cancel_operation',{operationId});
      const held=(await cancel(original)).structuredContent;
      assert.equal(held.phase,'DISPATCHED');
      assert.equal(held.cancelRequested,true);
      const ack=await h.browser(f,'reply',{operationId:original,phase:'RUNNING'});
      assert.equal(ack.cancelRequested,true);
      assert.equal(ack.deadlineMs,envelope?.deadlineMs);
      const terminal=(await cancel(queued)).structuredContent;
      assert.equal(terminal.phase,'CANCELLED');
      assert.equal(terminal.effectState,'NONE');
      const exact=await h.status(f,queued);
      const witness=await h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId:queued,
      });
      const digest='v2:'+createHash('sha256').update(canonicalOperationJson(exact.data)).digest('hex');
      assert.equal((witness.notice as {receiptDigest:string}).receiptDigest,digest);
      assert.equal((await h.status(f,original)).phase,'RUNNING');
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R19 ${native?'native':'legacy'} applies resolution and original lease cleanup atomically on exact retry`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native,1);
    try{
      const admitted=(await invoke('write',{operationKey:operationKey(),...writeArgs})).structuredContent;
      const operationId=String(admitted.operationId);
      const {operations}=await h.browser(f,'poll',{waitMs:0});
      assert.equal((operations as Array<{operationId:string}>)[0]?.operationId,operationId);
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      await h.browser(f,'segment',{operationId,segment:{kind:'source-publication',sequence:0,digest:'a'.repeat(64)}});
      const result={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
        error:{code:'EFFECT_UNKNOWN',message:'Original synthetic result.',retryable:false,recovery:'Inspect the receipt.'}};
      await h.browser(f,'reply',{operationId,phase:'UNKNOWN',result});
      const path=admin+'/workspaces/'+f.workspaceId;
      const revision=(await h.get(path)).revision;
      const request={operationId,expectedRevision:revision,epoch:f.lease.epoch,bindingRevision:f.lease.bindingRevision,
        observedRevision:'verified-source',observedDigest:'b'.repeat(64),evidence:'  Owner inspected the synthetic source.\n',
        acknowledgeUncertainty:true};
      const resolutionKey=crypto.randomUUID();
      const resolve=(evidence=request.evidence)=>h.request(path+'/resolve',{...request,evidence},undefined,'POST',resolutionKey);
      const lookup=path+'/resolutions/'+operationId;
      const retiredKey='retired/'+f.lease.epoch+'/'+f.lease.tabInstanceId;
      await fault({sqlPattern:'^INSERT INTO records',sqlKey:retiredKey,sqlFailures:1});
      await assert.rejects(resolve(),{status:503});
      const unchanged=await h.status(f,operationId);
      assert.equal(unchanged.resolution,undefined);
      assert.deepEqual(unchanged.data,result);
      assert.equal(((await h.get(path+'/recovery')).activeLease as {epoch:number})?.epoch,f.lease.epoch);
      assert.equal((await h.get(lookup)).workspaceApplied,false);
      const stored=await h.internal(h.registry,'/__fixture_resolution_record',{workspaceId:f.workspaceId,operationId});
      assert.equal((stored.record as {intent:{submittedEvidence:string}}).intent.submittedEvidence,request.evidence);
      assert.equal((await h.mf.dispatchFetch('https://capacity.test'+lookup)).status,401);
      const workspace=h.wns.get(h.wns.idFromName(f.workspaceId));
      await h.internal(workspace,'/__fixture_restart',{});
      await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/resolution-applied'});
      await assert.rejects(resolve(request.evidence.trim()),{status:503});
      const appliedBeforeAck=await h.status(f,operationId);
      assert.equal((appliedBeforeAck.resolution as {evidence:string}).evidence,request.evidence.trim());
      assert.equal((await h.get(path+'/recovery')).activeLease,null);
      assert.equal((await h.get(lookup)).workspaceApplied,false);
      await h.internal(h.registry,'/__fixture_restart',{});
      await h.internal(workspace,'/__fixture_restart',{});
      const applied=await resolve(request.evidence.trim());
      assert.equal(applied.phase,'UNKNOWN');
      assert.equal((applied.resolution as {evidence:string}).evidence,request.evidence.trim());
      assert.equal((await h.get(path+'/recovery')).activeLease,null);
      assert.deepEqual(await h.get(lookup),{workspaceId:f.workspaceId,operationId,resolution:applied.resolution,workspaceApplied:true,
        intent:{expectedRevision:revision,idempotencyKey:resolutionKey}});
      const replacement=await h.executionRequest('/api/v1/tab/claim',{workspaceId:f.workspaceId,binding:f.binding,
        adapterVersion:'2',tabInstanceId:'resolution-replacement-'+crypto.randomUUID()});
      assert.ok(Number(replacement.epoch)>Number(f.lease.epoch));
      assert.deepEqual((await resolve()).resolution,applied.resolution);
      await assert.rejects(resolve('Different evidence for the same key.'),{status:409});
      const currentRevision=(await h.get(path)).revision;
      assert.notEqual(currentRevision,revision);
      await assert.rejects(h.request(path+'/resolve',{...request,expectedRevision:currentRevision}),{status:409});
      const compatibleReplay=await h.request(path+'/resolve',{...request,evidence:request.evidence.trim()});
      assert.deepEqual(compatibleReplay.resolution,applied.resolution);
      assert.deepEqual((await h.get(lookup)).intent,{expectedRevision:revision,idempotencyKey:resolutionKey});
      assert.equal(((await h.get(path+'/recovery')).activeLease as {epoch:number})?.epoch,replacement.epoch);
      assert.deepEqual((await h.status(f,operationId)).data,result);
    }finally{await h.close();}
  });

for(const native of [false,true])test(`REM-R19 ${native?'native':'legacy'} retains a pending resolution and exact terminal notice beyond the ordinary window`,
  {timeout:30000},async()=>{
    const {h,f,call:invoke,fault}=await scopedFixture(false,native,1);
    try {
      const admitted=(await invoke('write',{operationKey:operationKey(),...writeArgs})).structuredContent;
      const operationId=String(admitted.operationId);
      await h.browser(f,'poll',{waitMs:0});
      await h.browser(f,'reply',{operationId,phase:'RUNNING'});
      const result={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
        error:{code:'EFFECT_UNKNOWN',message:'Original synthetic result.',retryable:false,recovery:'Inspect the receipt.'}};
      await h.browser(f,'reply',{operationId,phase:'UNKNOWN',result});
      const path=admin+'/workspaces/'+f.workspaceId;
      const resolution={operationId,expectedRevision:(await h.get(path)).revision,
        epoch:f.lease.epoch,bindingRevision:f.lease.bindingRevision,observedRevision:'checked-source',
        observedDigest:'b'.repeat(64),evidence:'Owner inspected the synthetic source.',acknowledgeUncertainty:true};
      const key=crypto.randomUUID();
      const post=()=>h.request(path+'/resolve',resolution,undefined,'POST',key);
      const exact=()=>h.get(path+'/resolutions/'+operationId);
      const witness=()=>h.internal(h.registry,'/__fixture_reservation',{
        workspaceId:f.workspaceId,generatorId:f.binding.generatorId,operationId,
      });
      await fault({failBeforePath:'/internal/resolve'});
      await assert.rejects(post(),{status:503});
      const original=await exact(),originalNotice=(await witness()).notice as {receiptDigest:string;phase:string};
      assert.equal(original.workspaceApplied,false);
      assert.equal(originalNotice.phase,'UNKNOWN');
      assert.deepEqual((await h.status(f,operationId)).data,result);
      const future=Date.now()+8*86400000;
      await h.internal(h.registry,'/__fixture_faults',{now:future});
      await h.internal(h.registry,'/__fixture_alarm',{});
      await h.internal(h.registry,'/__fixture_restart',{});
      assert.deepEqual(await exact(),original);
      const retained=(await witness()).notice as {receiptDigest:string;phase:string};
      assert.equal(retained.receiptDigest,originalNotice.receiptDigest);
      assert.equal(retained.phase,'UNKNOWN');
      const resolved=await post();
      assert.deepEqual(resolved.resolution,original.resolution);
      assert.equal((await exact()).workspaceApplied,true);
      await h.internal(h.registry,'/__fixture_alarm',{});
      await assert.rejects(h.request(path+'/resolutions/'+operationId,undefined,undefined,'GET'),{status:404});
      assert.equal((await witness()).notice,null);
    } finally {await h.close();}
  });

test('REM-R09 uncertain terminal notices retain the consumed dispatch witness without resolving the Hold',async()=>{
  const {h,f,call:invoke}=await scopedFixture(false,false,1);
  try{
    const admitted=(await invoke('write',{operationKey:operationKey(),...writeArgs})).structuredContent;
    const operationId=String(admitted.operationId);
    assert.equal(admitted.phase,'ADMITTED');
    const polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as {operationId:string}[])[0]?.operationId,operationId);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const segment={kind:'source-publication',sequence:0,digest:'a'.repeat(64)};
    await h.browser(f,'segment',{operationId,segment});
    const witness=()=>h.internal(h.registry,'/__fixture_reservation',{
      generatorId:f.binding.generatorId,workspaceId:f.workspaceId,operationId,
    });
    const before=await witness();
    assert.equal((before.permit as {state:string}).state,'consumed');
    assert.deepEqual((before.permit as {segments:unknown[]}).segments,[segment]);
    assert.ok(before.reservation);
    const result={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
      error:{code:'EFFECT_UNKNOWN',message:'The synthetic original effect is unresolved.',retryable:false,recovery:'Inspect the receipt.'}};
    const acknowledged=await h.browser(f,'reply',{operationId,phase:'UNKNOWN',result});
    const after=await witness();
    const notice=after.notice as {phase:string;dispatchWitness?:{version:number;receiptDigest:string;permit:unknown}};
    assert.equal(notice.phase,'UNKNOWN');
    assert.deepEqual(notice.dispatchWitness,{version:1,receiptDigest:acknowledged.receiptDigest,permit:before.permit});
    assert.deepEqual(after.reservation,before.reservation);
    assert.equal((after.permit as {state:string}).state,'terminal');
    await h.internal(h.registry,'/__fixture_restart',{});
    assert.deepEqual(await witness(),after);
    const activity=await h.get(admin+'/activity');
    assert.equal((activity.items as Record<string,unknown>[]).find(row=>row.operationId===operationId)?.phase,'UNKNOWN');
    assert.doesNotMatch(JSON.stringify(activity),/dispatchWitness|leaseCredential|dispatchIdentity/);
  }finally{await h.close();}
});

for(const native of [false,true])test(`REM-R09 ${native?'native':'legacy'} historical Hold review is bounded and retains uncertain authority`,async()=>{
  const fixture=await scopedFixture(false,native,1);
  const {h,f,call:invoke}=fixture;
  try{
    const admitted=(await invoke('write',{operationKey:operationKey(),...writeArgs})).structuredContent;
    const operationId=String(admitted.operationId);
    const polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as {operationId:string}[])[0]?.operationId,operationId);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    await h.browser(f,'segment',{operationId,segment:{kind:'source-publication',sequence:0,digest:'a'.repeat(64)}});
    const result={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
      error:{code:'EFFECT_UNKNOWN',message:'synthetic-held-result',retryable:false,recovery:'Inspect the receipt.'}};
    await h.browser(f,'reply',{operationId,phase:'UNKNOWN',result});
    const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    const inspect=(action:'seed'|'inspect')=>h.internal(stub,'/__fixture_predecessor_observations',{operationId,action});
    const current=await inspect('seed');
    const witness=()=>h.internal(h.registry,'/__fixture_reservation',{
      generatorId:f.binding.generatorId,workspaceId:f.workspaceId,operationId,
    });
    const original=await witness();
    assert.ok(original.reservation);
    const path=`${admin}/workspaces/${f.workspaceId}/storage-migration?review=historical-holds`;
    const denied=await h.mf.dispatchFetch('https://capacity.test'+path,{headers:{Authorization:'Bearer '+'x'.repeat(64)}});
    assert.equal(denied.status,401);
    const deniedCursor=await h.mf.dispatchFetch('https://capacity.test'+path+'&after=predecessor-01&after=predecessor-02',{
      headers:{Authorization:'Bearer '+h.syntheticPairing().adminCredential},
    });
    assert.equal(deniedCursor.status,400);
    const first=await h.get(path);
    assert.equal(first.dryRun,true);
    assert.equal(first.examinedRows,16);
    assert.equal(typeof first.nextAfter,'string');
    const second=await h.get(path+'&after='+encodeURIComponent(String(first.nextAfter)));
    assert.equal(second.examinedRows,4);
    assert.equal(second.nextAfter,null);
    const rows=[...(first.holds as Record<string,unknown>[]),...(second.holds as Record<string,unknown>[])];
    assert.equal(new Set(rows.map(row=>row.operationId)).size,20);
    assert.ok(rows.every(row=>row.phase==='UNKNOWN'&&row.reason==='IMMUTABLE_ARGS_UNAVAILABLE'));
    assert.ok(rows.some(row=>row.operationId===operationId));
    assert.doesNotMatch(JSON.stringify(rows),/leaseCredential|dispatchWitness|synthetic-held-result|scratch\/asset/);
    await h.internal(stub,'/__fixture_restart',{});
    assert.deepEqual(await h.get(path+'&after='+encodeURIComponent(String(first.nextAfter))),second);
    assert.deepEqual(await inspect('inspect'),current);
    assert.deepEqual(await witness(),original);
  }finally{await h.close();}
});

test('REM-R09 the dry run verifies immutable arguments without releasing a read-only Hold',async()=>{
  const {h,f,call:invoke}=await scopedFixture(false,true,1);
  try{
    const admitted=(await invoke('read',{operationKey:operationKey(),files:[{path:'main.pjs'}]})).structuredContent;
    const operationId=String(admitted.operationId);
    const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
    const {args}=await h.internal(stub,'/__fixture_hold_proof',{operationId});
    await h.internal(stub,'/__fixture_exposure',{operationId,predecessor:true});
    const polled=await h.browser(f,'poll',{waitMs:0});
    assert.equal((polled.operations as {operationId:string}[])[0]?.operationId,operationId);
    await h.browser(f,'reply',{operationId,phase:'RUNNING'});
    const result={operationId,status:'UNKNOWN',effectState:'POSSIBLE',
      error:{code:'EFFECT_UNKNOWN',message:'synthetic-held-read',retryable:false,recovery:'Inspect the receipt.'}};
    await h.browser(f,'reply',{operationId,phase:'UNKNOWN',result});
    const path=`${admin}/workspaces/${f.workspaceId}/storage-migration?review=historical-holds`;
    const review=async()=>((await h.get(path)).holds as Record<string,unknown>[]).find(row=>row.operationId===operationId);
    assert.equal((await review())?.reason,'IMMUTABLE_ARGS_UNAVAILABLE');
    await h.internal(stub,'/__fixture_hold_proof',{operationId,restoreArgs:{files:[{path:'scratch/changed'}]}});
    assert.equal((await review())?.reason,'ARGS_DIGEST_MISMATCH');
    await h.internal(stub,'/__fixture_hold_proof',{operationId,restoreArgs:args});
    const challenge=await review();
    assert.equal(challenge?.operationId,operationId);
    assert.equal(challenge?.phase,'UNKNOWN');
    assert.equal(challenge?.reason,'ORIGINAL_BROWSER_JOURNAL_REQUIRED');
    const {notice}=await h.internal(h.registry,'/__fixture_reservation',{
      generatorId:f.binding.generatorId,workspaceId:f.workspaceId,operationId,
    });
    const retained=notice as {dispatchWitness:{receiptDigest:string;permit:{planDigest:string;dispatchIdentity:string}}};
    const [envelope]=(polled.operations as Record<string,unknown>[]);
    assert.deepEqual(challenge?.journalWitness,{
      operationId,phase:'UNKNOWN',tool:'read',epoch:envelope?.epoch,bindingRevision:envelope?.bindingRevision,
      target:envelope?.target,connectorId:envelope?.connectorId,grantId:envelope?.grantId,deadlineMs:envelope?.deadlineMs,
      planDigest:retained.dispatchWitness.permit.planDigest,receiptDigest:retained.dispatchWitness.receiptDigest,
      dispatchIdentity:retained.dispatchWitness.permit.dispatchIdentity,
      segmentCount:0,segmentDigest:'v2:'+createHash('sha256').update('[]').digest('hex'),
      browserIntentDigest:null,browserDocumentDigest:null,
    });
    assert.doesNotMatch(JSON.stringify(challenge),/main\.pjs|synthetic-held-read|leaseCredential|executionCredential/);
    const seedProof=(scenario:string)=>h.internal(h.registry,'/__fixture_hold_proof',{operationId,workspaceId:f.workspaceId,scenario});
    await seedProof('conflicting-segment');
    assert.deepEqual(await review(),{operationId,phase:'UNKNOWN',reason:'REGISTRY_PROOF_CONTRADICTORY'});
    await seedProof('missing-witness');
    assert.deepEqual(await review(),{operationId,phase:'UNKNOWN',reason:'REGISTRY_PROOF_UNAVAILABLE'});
    const terminal=await h.status(f,operationId);
    assert.equal(terminal.phase,'UNKNOWN');
    assert.deepEqual(terminal.data,result);
  }finally{await h.close();}
});

async function finish(fixture: Awaited<ReturnType<typeof scopedFixture>>, id: string, data: unknown,
  phase: 'SUCCEEDED' | 'PARTIAL' = 'SUCCEEDED', effectState = phase === 'SUCCEEDED' ? 'VERIFIED' : 'PARTIAL') {
  const {h, f} = fixture;
  const poll = await h.browser(f, 'poll', {waitMs: 0});
  assert.equal((poll.operations as Record<string, unknown>[])[0]?.operationId, id);
  await h.browser(f, 'reply', {operationId: id, phase: 'RUNNING'});
  await h.browser(f, 'reply', {operationId: id, phase, result: {
    operationId: id, status: phase, data, effectState,
    ...(phase === 'PARTIAL' ? {
      error: {code: 'PARTIAL_EFFECT', message: 'Synthetic partial outcome.', retryable: false, recovery: 'Inspect the receipt.'},
    } : {}),
  }});
}

function receipt(result: Awaited<ReturnType<typeof call>>) {
  const {phase, effectState, operationId, operationKey, resultAvailability, target} = result.structuredContent;
  return {phase, effectState, operationId, operationKey, resultAvailability, target};
}

test('F05 A27-lost-admission-ack A27-retry-same A27-retry-changed retain exact correlation through the pinned SDK',
  {timeout: 30_000}, async () => {
    const fixture = await scopedFixture();
    const {h, target, call, fault} = fixture;
    try {
      const key = operationKey();
      await fault({dropAckPath: '/internal/admit', dropAcks: 1});
      const lost = await call('write', {operationKey: key, ...writeArgs});
      assert.deepEqual(receipt(lost), {
        phase: 'UNKNOWN', effectState: 'UNKNOWN', operationId: null, operationKey: key,
        resultAvailability: 'UNAVAILABLE', target,
      });
      assert.equal(lost.isError, true);
      assert.equal((lost.structuredContent.error as {retryable: boolean}).retryable, false);

      const found = await call('operation_status', {operationKey: key});
      const originalId = found.structuredContent.operationId;
      assert.equal(typeof originalId, 'string');
      assert.equal(found.structuredContent.phase, 'ADMITTED');
      const replay = await call('write', {operationKey: key, ...writeArgs});
      assert.equal(replay.structuredContent.operationId, originalId);
      const conflict = await call('write', {
        operationKey: key, files: [{...writeArgs.files[0], content: 'different'}],
      });
      assert.equal(conflict.structuredContent.phase, 'REJECTED');
      assert.equal(conflict.structuredContent.effectState, 'NONE');
      assert.equal((conflict.structuredContent.error as {code: string}).code, 'IDEMPOTENCY_CONFLICT');

      await fault({dropAckPath: '/internal/status', dropAcks: 1});
      const lostStatus = await call('operation_status', {operationId: originalId});
      assert.deepEqual(receipt(lostStatus), {
        phase: 'REJECTED', effectState: 'NONE', operationId: null, operationKey: null,
        resultAvailability: undefined, target,
      });
      assert.equal(lostStatus.isError, true);
      assert.equal((await call('operation_status', {operationId: originalId})).structuredContent.operationId, originalId);
      await fault({dropAckPath: '/internal/cancel', dropAcks: 1});
      const lostCancel = await call('cancel_operation', {operationKey: key});
      assert.equal(lostCancel.structuredContent.phase, 'UNKNOWN');
      assert.equal(lostCancel.structuredContent.operationKey, key);
      const cancelled = await call('operation_status', {operationId: originalId});
      assert.equal(cancelled.structuredContent.phase, 'CANCELLED');
      assert.equal(cancelled.structuredContent.effectState, 'NONE');

      const another = await call('write', {operationKey: operationKey(), ...writeArgs});
      const anotherId = another.structuredContent.operationId;
      assert.equal(another.structuredContent.phase, 'ADMITTED');
      assert.equal(typeof anotherId, 'string');
      await fault({dropAckPath: '/internal/cancel', dropAcks: 1});
      const lostCancelById = await call('cancel_operation', {operationId: anotherId});
      assert.deepEqual(receipt(lostCancelById), {
        phase: 'UNKNOWN', effectState: 'UNKNOWN', operationId: anotherId, operationKey: null,
        resultAvailability: 'UNAVAILABLE', target,
      });
      const cancelledById = await call('operation_status', {operationId: anotherId});
      assert.equal(cancelledById.structuredContent.phase, 'CANCELLED');
      assert.deepEqual((await h.browser(fixture.f, 'poll', {waitMs: 0})).operations, []);
    } finally { await h.close(); }
  });

test('REM-R11 exact revocation before commit and after admission produce different outcomes without result disclosure',
  {timeout: 30_000}, async context => {
    for (const beforeAuthorization of [2, 3]) {
      await context.test(beforeAuthorization === 2 ? 'before durable admission' : 'before delivery', async () => {
        const {h, f, call, target} = await scopedFixture();
        try {
          const grants = (await h.get(admin + '/grants')).items as Record<string, unknown>[];
          const grant = grants.find(item => item.agentId === f.agentId && item.state === 'active');
          assert.ok(grant);
          const armed = await h.internal(h.registry, '/__fixture_revoke_before_authorization', {
            beforeAuthorization, grantId: grant.id, revision: grant.revision,
            adminCredential: h.syntheticPairing().adminCredential,
          });
          assert.equal(armed.armed, true);
          const key = operationKey();
          const result = await call('write', {operationKey: key, ...writeArgs, waitMs: 500});
          const admitted = beforeAuthorization === 3;
          assert.equal(result.isError, true);
          assert.deepEqual(receipt(result), {
            phase: admitted ? 'ADMITTED' : 'REJECTED', effectState: 'NONE', operationId: null,
            operationKey: key, resultAvailability: admitted ? 'UNAVAILABLE' : undefined, target,
          });
          assert.equal(result.structuredContent.admissionOutcome, admitted ? 'ADMITTED' : 'REJECTED');
          assert.equal(result.structuredContent.resultUnavailableReason, admitted ? 'ACCESS_DENIED' : undefined);
          assert.equal((result.structuredContent.error as {code: string}).code, 'REVOKED');
          assert.equal(result.structuredContent.data, undefined);
          assert.deepEqual(result.content.map(item => item.type), ['text']);
        } finally { await h.close(); }
      });
    }
  });

test('F05 A24-successful-large-result A24-partial-large-result A24-expiry retain terminal phase without result bytes',
  {timeout: 30_000}, async (context) => {
    const fixture = await scopedFixture();
    const {h, target, call, fault} = fixture;
    try {
      let verified: {id: string; key: string} | undefined;
      for (const phase of ['SUCCEEDED', 'PARTIAL'] as const) {
        await context.test(phase, async () => {
          const key = operationKey();
          const admitted = await call('write', {operationKey: key, ...writeArgs});
          const id = String(admitted.structuredContent.operationId);
          await finish(fixture, id, { marker: redacted, bytes: 'z'.repeat(250_000) }, phase);
          const result = await call('operation_status', {operationId: id});
          assert.deepEqual(receipt(result), {
            phase, effectState: phase === 'SUCCEEDED' ? 'KNOWN' : 'PARTIAL', operationId: id, operationKey: key,
            resultAvailability: 'TOO_LARGE', target,
          });
          assert.equal(JSON.stringify(result).includes(redacted), false);
          if (phase === 'SUCCEEDED') verified = {id, key};
        });
      }
      assert.ok(verified);
      await fault({now: Date.now() + 601_000});
      const expired = await call('operation_status', {operationId: verified.id});
      assert.deepEqual(receipt(expired), {
        phase: 'SUCCEEDED', effectState: 'KNOWN', operationId: verified.id, operationKey: verified.key,
        resultAvailability: 'EXPIRED', target,
      });
      assert.equal(JSON.stringify(expired).includes(redacted), false);
    } finally { await h.close(); }
  });

test('F05 A24-projection-failure preserves exact phase across image projection and hydration failures',
  {timeout: 30_000}, async (context) => {
    const fixture = await scopedFixture(true);
    const {h, target, call} = fixture;
    try {
      for (const availability of ['UNAVAILABLE', 'EXPIRED'] as const) {
        await context.test(availability, async () => {
          const key = operationKey();
          const admitted = await call('capture_page_image', {operationKey: key});
          const id = String(admitted.structuredContent.operationId);
          assert.equal(admitted.structuredContent.phase, 'ADMITTED', JSON.stringify(admitted));
          const image = availability === 'UNAVAILABLE'
            ? {type: 'image', mimeType: 'image/png', data: redacted}
            : {type: 'image', mimeType: 'image/png',
              imageTransfer: {operationId: id, index: 0, byteLength: 8, sha256: 'a'.repeat(64)}};
          await finish(fixture, id, {content: [image]});
          const result = await call('operation_status', {operationId: id});
          assert.deepEqual(receipt(result), {
            phase: 'SUCCEEDED', effectState: 'NONE', operationId: id, operationKey: key,
            resultAvailability: availability, target,
          });
          assert.deepEqual(result.content.map(item => item.type), ['text']);
          assert.equal(JSON.stringify(result).includes(redacted), false);
          assert.equal(JSON.stringify(result).includes('imageTransfer'), false);
        });
      }
    } finally { await h.close(); }
  });

test('F05 A09-revoked-during-projection revocation before the final result ACL withholds the hydrated receipt',
  {timeout: 30_000}, async () => {
    const fixture = await scopedFixture(true);
    const {h, f, call} = fixture;
    try {
      const key = operationKey();
      const admitted = await call('capture_page_image', {operationKey: key});
      const id = String(admitted.structuredContent.operationId);
      assert.equal(admitted.structuredContent.phase, 'ADMITTED');
      const polled = await h.browser(f, 'poll', {waitMs: 0});
      assert.equal((polled.operations as Record<string, unknown>[])[0]?.operationId, id);
      await h.browser(f, 'reply', {operationId: id, phase: 'RUNNING'});
      const pixels = captureFixtures['image/png'];
      const data = await uploadCaptureImageResult({
        width:2,height:3,
        content: [{type: 'image', mimeType: 'image/png', data: pixels}],
      }, {
        operation: {operationId: id, workspaceId: f.workspaceId, epoch: Number(f.lease.epoch),
          bindingRevision: Number(f.lease.bindingRevision), tabInstanceId: String(f.lease.tabInstanceId)},
        send: body => h.browser(f, 'image', body),
      });
      await h.browser(f, 'reply', {operationId: id, phase: 'SUCCEEDED', result: {
        operationId: id, status: 'SUCCEEDED', effectState: 'VERIFIED', data,
      }});
      const authorized = await call('operation_status', {operationId: id});
      assert.deepEqual(authorized.content.slice(1), [{type: 'image', mimeType: 'image/png', data: pixels}]);
      assert.equal(JSON.stringify(authorized.structuredContent).includes(pixels), false);

      const grants = (await h.get(admin + '/grants')).items as Record<string, unknown>[];
      const grant = grants.find(item => item.agentId === f.agentId && item.state === 'active');
      assert.ok(grant);
      const hook = '/__fixture_revoke_before_authorization';
      const armed = await h.internal(h.registry, hook, {
        // The scoped result path has exactly three fresh authorization
        // boundaries: original-Operation Workspace/Registry ACL, image
        // hydration ACL, and post-hydration delivery/revocation recheck.
        // The redundant pre-status Worker Registry query was removed.
        beforeAuthorization: 3, grantId: grant.id, revision: grant.revision,
        adminCredential: h.syntheticPairing().adminCredential,
      });
      assert.equal(armed.armed, true);
      const denied = await call('operation_status', {operationId: id});
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent.phase, 'REJECTED');
      assert.equal(denied.structuredContent.effectState, 'NONE');
      assert.equal(denied.structuredContent.operationId, null);
      assert.equal((denied.structuredContent.error as {code: string}).code, 'REVOKED');
      assert.deepEqual(denied.content.map(item => item.type), ['text']);
      assert.equal(JSON.stringify(denied).includes(pixels), false);
      const stored = (await h.get(admin + '/grants')).items as Record<string, unknown>[];
      assert.equal(stored.find(item => item.id === grant.id)?.state, 'revoked');
    } finally { await h.close(); }
  });

test('REM-R11 exact scoped status and cancellation authorize current Grant before materializing the original payload',
  {timeout:45_000},async t=>{
    for(const native of [false,true])await t.test(native?'native storage':'legacy storage',async()=>{
      const fixture=await scopedFixture(false,native);
      const {h,f,call,fault}=fixture;
      try{
        const key=operationKey();
        const admitted=await call('write',{operationKey:key,...writeArgs});
        const id=admitted.structuredContent.operationId;
        assert.ok(typeof id==='string');
        await finish(fixture,id,{ retained: redacted });
        const original=await call('operation_status',{operationKey:key});
        assert.equal(original.structuredContent.phase,'SUCCEEDED');
        assert.match(JSON.stringify(original),new RegExp(redacted));

        const grants=(await h.get(admin+'/grants')).items as Record<string,unknown>[];
        const grant=grants.find(item=>item.agentId===f.agentId&&item.state==='active');
        assert.ok(grant);
        const payloadRead=native?'LEFT JOIN operation_result_v2':'^SELECT part,value FROM records WHERE key';
        const failPayloadRead={sqlPattern:payloadRead,sqlKey:'operation/'+id,sqlFailures:1};
        const allowed=await fault(failPayloadRead);
        assert.equal((await call('operation_status',{operationId:id})).isError,true);
        const armed=await fault(failPayloadRead);
        assert.equal(armed.sqlFaults,Number(allowed.sqlFaults)+1,'Authorized lookup must exercise the payload-read fault.');
        await h.internal(h.registry,'/__fixture_revoke_before_authorization',{
          beforeAuthorization:1,grantId:grant.id,revision:grant.revision,
          adminCredential:h.syntheticPairing().adminCredential,
        });
        const rejected=await call('operation_status',{operationKey:key});
        const cancel=await call('cancel_operation',{operationId:id});
        for(const denied of [rejected,cancel]){
          assert.equal(denied.isError,true);
          assert.equal(denied.structuredContent.phase,'REJECTED');
          assert.equal(denied.structuredContent.effectState,'NONE');
          assert.equal(denied.structuredContent.operationId,null);
          assert.equal((denied.structuredContent.error as {code:string}).code,'REVOKED');
          assert.doesNotMatch(JSON.stringify(denied),new RegExp(redacted));
        }
        const observed=await fault({});
        assert.equal(observed.sqlFaults,armed.sqlFaults,'Original-Operation authorization must precede any payload read.');
      }finally{await h.close();}
    });
  });

test('REM-R11 rejected status and cancellation leave pending terminal delivery to an authorized wake',
  {timeout:45_000},async t=>{
    for(const native of [false,true])await t.test(native?'native storage':'legacy storage',async()=>{
      const {h,f,call,fault}=await scopedFixture(false,native);
      try{
        const admitted=await call('write',{operationKey:operationKey(),...writeArgs});
        const id=admitted.structuredContent.operationId;
        assert.ok(typeof id==='string');
        const poll=await h.browser(f,'poll',{waitMs:0});
        assert.equal((poll.operations as {operationId:string}[])[0]?.operationId,id);
        await h.browser(f,'reply',{operationId:id,phase:'RUNNING'});
        await fault({clearAlarm:true,alarmFailures:8});
        await h.internal(h.registry,'/__fixture_faults',{failBeforePath:'/internal/terminal'});
        await h.browser(f,'reply',{operationId:id,phase:'SUCCEEDED',result:{
          operationId:id,status:'SUCCEEDED',effectState:'VERIFIED',data:{marker:redacted},
        }});
        const items=async()=>((await h.get(admin+'/activity')).items as {operationId:string}[]).filter(item=>item.operationId===id);
        assert.deepEqual(await items(),[]);
        // Move only the Workspace clock beyond the durable retry deadline.
        // Hold off its alarm so a rejected lookup is the only possible wake.
        await fault({now:Date.now()+2500,clearAlarm:true,alarmFailures:8});
        for(const name of ['operation_status','cancel_operation']){
          const miss=await call(name,{operationId:crypto.randomUUID()});
          assert.equal(miss.isError,true);
          assert.equal(miss.structuredContent.phase,'REJECTED');
          assert.equal(miss.structuredContent.effectState,'NONE');
          assert.equal(miss.structuredContent.operationId,null);
          assert.equal((miss.structuredContent.error as {code:string}).code,'NOT_FOUND');
          assert.doesNotMatch(JSON.stringify(miss),new RegExp(redacted));
          assert.deepEqual(await items(),[]);
        }
        const settled=await call('operation_status',{operationId:id});
        assert.equal(settled.structuredContent.phase,'SUCCEEDED');
        assert.equal(settled.structuredContent.operationId,id);
        assert.equal((await items()).length,1);
        assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
      }finally{await h.close();}
    });
  });

test('REM-R11 verified Workspace status reports admission truth independently of discovery',
  {timeout:30_000},async()=>{
    const {h,f,call,fault}=await scopedFixture();
    try{
      const discovery=await call('workspace_status',{});
      assert.equal(discovery.isError,false);
      assert.equal(discovery.structuredContent.admissionOutcome,undefined);
      await fault({dropAckPath:'/internal/admit',dropAcks:1});
      const lost=await call('workspace_status',{verifySource:true});
      assert.equal(lost.isError,true);
      assert.equal(lost.structuredContent.admissionOutcome,'UNKNOWN');
      assert.equal(lost.structuredContent.phase,'UNKNOWN');
      assert.equal(lost.structuredContent.effectState,'UNKNOWN');
      const key=lost.structuredContent.operationKey;
      assert.equal(typeof key,'string');
      const status=await call('operation_status',{operationKey:key});
      assert.equal(status.structuredContent.phase,'ADMITTED');
      const id=status.structuredContent.operationId;
      assert.equal(typeof id,'string');
      await h.browser(f,'release');
      const rejected=await call('workspace_status',{verifySource:true});
      assert.equal(rejected.isError,true);
      assert.equal(rejected.structuredContent.admissionOutcome,'REJECTED');
      assert.equal(rejected.structuredContent.phase,'REJECTED');
      assert.equal(rejected.structuredContent.effectState,'NONE');
      assert.equal(rejected.structuredContent.operationId,null);
    }finally{await h.close();}
  });

test('REM-R11 classified validation, scope, Target and size rejections leave no Operation',
  {timeout:45_000},async t=>{
    for(const native of [false,true])await t.test(native?'native storage':'legacy storage',async()=>{
      const {h,f,target,token,call}=await scopedFixture(false,native);
      try{
        const [prefix,workspaceId,assignment,binding]=target.split('.');
        const denied=[
          {name:'write',args:{files:[]},code:'INVALID_INPUT'},
          {name:'capture_page_image',args:{format:'png'},code:'SCOPE_DENIED'},
          {name:'write',args:{...writeArgs,target:`w2.${crypto.randomUUID()}.1.1`},code:'TARGET_NOT_FOUND'},
          {name:'write',args:{...writeArgs,target:[prefix,workspaceId,assignment,Number(binding)+1].join('.')},code:'STALE_TARGET'},
        ];
        for(const {name,args,code} of denied){
          const key=operationKey();
          const rejected=await call(name,{operationKey:key,...args});
          assert.equal(rejected.isError,true);
          assert.equal(rejected.structuredContent.admissionOutcome,'REJECTED');
          assert.equal(rejected.structuredContent.phase,'REJECTED');
          assert.equal(rejected.structuredContent.effectState,'NONE');
          assert.equal(rejected.structuredContent.operationId,null);
          assert.deepEqual(rejected.content.map(part=>part.type),['text']);
          assert.equal((rejected.structuredContent.error as {code:string}).code,code);
          assert.equal((rejected.structuredContent.error as {retryable:boolean}).retryable,false);
          assert.equal((await call('operation_status',{operationKey:key})).structuredContent.operationId,null);
        }
        const key=operationKey();
        const body=JSON.stringify({jsonrpc:'2.0',id:'oversize-admission-fixture',method:'tools/call',params:{
          name:'write',arguments:{target,operationKey:key,...writeArgs},
        }})+' '.repeat(512*1024);
        const oversized=await h.mf.dispatchFetch('https://capacity.test/mcp/'+f.agentId,{
          method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
            Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},body,
        });
        assert.equal(oversized.status,413);
        assert.equal((await oversized.json() as {result?:unknown}).result,undefined);
        const stub=h.wns.get(h.wns.idFromName(f.workspaceId));
        const internal=await stub.fetch('https://internal/internal/admit',{
          method:'POST',headers:{'Content-Type':'application/json'},body,
        });
        assert.equal(internal.status,413);
        assert.equal(internal.headers.get('X-Perch-Operation-Outcome'),'PRE_EFFECT_REJECTED');
        assert.equal((await internal.json() as {code:string}).code,'LIMIT_EXCEEDED');
        const missing=await call('operation_status',{operationKey:key});
        assert.equal(missing.structuredContent.operationId,null);
        assert.equal((missing.structuredContent.error as {code:string}).code,'NOT_FOUND');
        assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
        assert.deepEqual((await h.get(admin+'/activity')).items,[]);
      }finally{await h.close();}
    });
  });

test('F05 F08 A16-net-zero-expiry retains the exact no-effect receipt across result cleanup and restart',
  {timeout: 30_000}, async context => {
    for (const native of [false, true]) {
      await context.test(native ? 'native storage' : 'legacy storage', async () => {
        const fixture = await scopedFixture(false, native);
        const {h, f, target, call, fault} = fixture;
        try {
          const key = operationKey();
          const admitted = await call('batch', {operationKey: key, actions: [
            {tool: 'write', args: writeArgs},
            {tool: 'delete', args: {base: 'previous', paths: [{path: 'scratch/asset'}]}},
          ]});
          assert.equal(admitted.structuredContent.phase, 'ADMITTED', JSON.stringify(admitted));
          const id = String(admitted.structuredContent.operationId);
          await finish(fixture, id, {effectState: 'NONE'}, 'SUCCEEDED', 'NONE');
          const beforeExpiry = await call('operation_status', {operationId: id});
          assert.equal(beforeExpiry.structuredContent.effectState, 'NONE');

          await fault({now: Date.now() + 601_000});
          const stub = h.wns.get(h.wns.idFromName(f.workspaceId));
          const restart = await stub.fetch('https://internal/__fixture_restart');
          assert.equal(restart.status, 200);
          const after = await call('operation_status', {operationKey: key});
          assert.deepEqual(receipt(after), {
            phase: 'SUCCEEDED', effectState: 'NONE', operationId: id, operationKey: key,
            resultAvailability: 'EXPIRED', target,
          });
          const afterCleanup = await call('operation_status', {operationId: id});
          assert.deepEqual(receipt(afterCleanup), receipt(after));
        } finally { await h.close(); }
      });
    }
  });

// The public Worker rejects legacy Grants before tool dispatch. The DO must
// independently fence an in-flight request from a pre-cutover Worker too.
test("enabled v2 execution rejects new legacy admission at the Workspace boundary",async()=>{
  const h=await createCapacityHarness(1,{DEVELOPMENT_CONTRACT_V2_ENABLED:'true',DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED:'true'});
  try{
    const old=h.fixtures[0]!;
    await assert.rejects(h.admit(old),error=>
      error instanceof Error&&/UPGRADE_REQUIRED/.test(error.message));
    const poll=await h.browser(old,"poll",{waitMs:0});
    assert.deepEqual(poll.operations,[]);
  }finally{await h.mf.dispose();}
});

test('OP-004 SDK delivery waits observe one durable operation and preserve immediate timeout handles',
  {timeout: 30_000}, async () => {
    const fixture = await scopedFixture();
    const {h, f, call} = fixture;
    try {
      const key = operationKey();
      const pending = call('write', {operationKey: key, ...writeArgs, waitMs: undefined});
      // Omit waitMs on the wire to exercise the contract default. The fixture,
      // not the product, polls the key to coordinate the synthetic browser.
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      let id: string | undefined;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !settled) {
        const status = await call('operation_status', {operationKey: key});
        if (status.structuredContent.phase === 'ADMITTED') {
          id = String(status.structuredContent.operationId);
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(id, 'default delivery must allow durable admission before returning');
      assert.equal(settled, false, 'default delivery must not return an active handle immediately');
      const statusWait = call('operation_status', {operationId: id, waitMs: 10_000});
      await finish(fixture, id, {marker: 'wait-complete'});
      const [delivered, observed] = await Promise.all([pending, statusWait]);
      for (const outcome of [delivered, observed]) {
        assert.equal(outcome.structuredContent.operationId, id);
        assert.equal(outcome.structuredContent.phase, 'SUCCEEDED');
        assert.ok(JSON.stringify(outcome.structuredContent).includes('wait-complete'));
      }
      const replay = await call('write', {operationKey: key, ...writeArgs});
      assert.equal(replay.structuredContent.operationId, id);
      assert.equal(replay.structuredContent.phase, 'SUCCEEDED');
      assert.deepEqual((await h.browser(f, 'poll', {waitMs: 0})).operations, []);

      const nextKey = operationKey();
      const timed = await call('write', {operationKey: nextKey,
        files: [{...writeArgs.files[0], path: 'scratch/next'}], waitMs: 100});
      assert.equal(timed.structuredContent.phase, 'ADMITTED');
      const nextId = String(timed.structuredContent.operationId);
      assert.notEqual(nextId, id);
      const status = await call('operation_status', {operationId: nextId, waitMs: 0});
      assert.equal(status.structuredContent.phase, 'ADMITTED');
      const waiting = call('operation_status', {operationId: nextId, waitMs: 10_000});
      const cancelled = await call('cancel_operation', {operationId: nextId});
      assert.equal(cancelled.structuredContent.phase, 'CANCELLED');
      const woke = await waiting;
      assert.equal(woke.structuredContent.operationId, nextId);
      assert.equal(woke.structuredContent.phase, 'CANCELLED');
      assert.equal(woke.structuredContent.effectState, 'NONE');
      assert.deepEqual((await h.browser(f, 'poll', {waitMs: 0})).operations, []);
    } finally { await h.close(); }
  });

test('CAP-004 actual SDK projects two committed batch capture slots without duplicate bytes',
  {timeout:30_000},async()=>{
    const fixture=await scopedFixture(true);
    const {h,f,call}=fixture;
    try{
      const key=operationKey();
      const admitted=await call('batch',{operationKey:key,actions:[
        {tool:'capture_page_image',args:{format:'jpeg'}},
        {tool:'capture_page_image',args:{format:'webp'}}]});
      assert.equal(admitted.structuredContent.phase,'ADMITTED',JSON.stringify(admitted));
      const id=String(admitted.structuredContent.operationId);
      const poll=await h.browser(f,'poll',{waitMs:0});
      assert.equal((poll.operations as Record<string,unknown>[])[0]?.operationId,id);
      await h.browser(f,'reply',{operationId:id,phase:'RUNNING'});
      const options={operation:{operationId:id,workspaceId:f.workspaceId,
        epoch:Number(f.lease.epoch),bindingRevision:Number(f.lease.bindingRevision),
        tabInstanceId:String(f.lease.tabInstanceId)},send:(body:Record<string,unknown>)=>h.browser(f,'image',body)};
      const capture=(mime:keyof typeof captureFixtures)=>({width:2,height:3,mimeType:mime,
        content:[{type:'image',mimeType:mime,data:captureFixtures[mime]}]});
      await assert.rejects(uploadCaptureImageResult(capture('image/png'),options,0),/INVALID_IMAGE/);
      await assert.rejects(uploadCaptureImageResult(capture('image/webp'),options,2),/SCOPE_DENIED/);
      const first=await uploadCaptureImageResult(capture('image/jpeg'),options,0);
      const second=await uploadCaptureImageResult(capture('image/webp'),options,1);
      const steps=[first,second].map((result,index)=>({index,stepId:id+':'+index,
        tool:'capture_page_image',status:'SUCCEEDED',effectState:'NONE',result}));
      await h.browser(f,'reply',{operationId:id,phase:'SUCCEEDED',result:{
        operationId:id,status:'SUCCEEDED',effectState:'NONE',data:{status:'SUCCEEDED',effectState:'NONE',steps}}});
      const expected=[capture('image/jpeg').content[0]!,capture('image/webp').content[0]!];
      for(const receipt of [await call('operation_status',{operationId:id}),
        await call('batch',{operationKey:key,actions:[
          {tool:'capture_page_image',args:{format:'jpeg'}},
          {tool:'capture_page_image',args:{format:'webp'}}]})]){
        assert.equal(receipt.structuredContent.operationId,id);
        assert.equal(receipt.structuredContent.phase,'SUCCEEDED');
        assert.deepEqual(receipt.content.slice(1),expected);
        for(const image of expected)assert.equal(JSON.stringify(receipt.structuredContent).includes(image.data),false);
      }
      assert.deepEqual((await h.browser(f,'poll',{waitMs:0})).operations,[]);
    }finally{await h.close();}
  });

test('CAP-004 valid inline PNG cannot bypass committed capture manifest through SDK status or cancel',
  {timeout:30_000},async()=>{
    const fixture=await scopedFixture(true);
    const {h,call}=fixture;
    try{
      const admitted=await call('capture_page_image',{operationKey:operationKey()});
      const id=String(admitted.structuredContent.operationId);
      const pixels=captureFixtures['image/png'];
      await finish(fixture,id,{width:2,height:3,content:[{type:'image',mimeType:'image/png',data:pixels}]});
      for(const tool of ['operation_status','cancel_operation']){
        const receipt=await call(tool,{operationId:id});
        assert.equal(receipt.structuredContent.phase,'SUCCEEDED');
        assert.equal(receipt.structuredContent.resultAvailability,'UNAVAILABLE');
        assert.deepEqual(receipt.content.map(block=>block.type),['text']);
        assert.equal(JSON.stringify(receipt).includes(pixels),false);
      }
    }finally{await h.close();}
  });


test('gateway terminal acknowledgement distinguishes exact committed receipts from late observations', {timeout:30000}, async t=>{
 for(const version of [undefined,1] as const) await t.test(version?'versioned receipt digest':'previous browser wire',async()=>{
 const fixture=await scopedFixture(false,false,version);
 try {
   const {h,f}=fixture;
   assert.equal(f.lease.terminalAckVersion,version);
   const args={...writeArgs,operationKey:operationKey()};
   const admitted=await fixture.call('write',args);
   const id=String(admitted.structuredContent.operationId);
   assert.ok(id&&id!=='undefined');
   await h.browser(f,'poll',{waitMs:0});
   await h.browser(f,'reply',{operationId:id,phase:'RUNNING'});
   const result={operationId:id,status:'SUCCEEDED',effectState:'VERIFIED',data:{verified:true}};
   const ack=await h.browser(f,'reply',{operationId:id,phase:'SUCCEEDED',result});
   const receiptDigest='v2:'+createHash('sha256').update(JSON.stringify({
     data:{verified:true},effectState:'VERIFIED',operationId:id,status:'SUCCEEDED',
   })).digest('hex');
   assert.deepEqual(ack,{ok:true,terminalAccepted:true,operationId:id,phase:'SUCCEEDED',...(version?{receiptDigest}:{})});
   const reordered={effectState:'VERIFIED',data:{verified:true},status:'SUCCEEDED',operationId:id};
   assert.deepEqual(await h.browser(f,'reply',{operationId:id,phase:'SUCCEEDED',result:reordered}),ack);
   const second=await fixture.call('write',{...writeArgs,operationKey:operationKey()});
   const id2=String(second.structuredContent.operationId);
   await h.browser(f,'poll',{waitMs:0});
   await h.browser(f,'reply',{operationId:id2,phase:'RUNNING'});
   await h.browser(f,'reply',{operationId:id2,phase:'UNKNOWN',result:{operationId:id2,status:'UNKNOWN',effectState:'POSSIBLE',error:{code:'EFFECT_UNKNOWN',message:'Uncertain fixture',retryable:false,recovery:'Inspect.'}}});
   const late=await h.browser(f,'reply',{operationId:id2,phase:'SUCCEEDED',result:{...result,operationId:id2}});
   assert.deepEqual(late,{ok:true,terminalAccepted:false,operationId:id2,phase:'SUCCEEDED'});
   assert.equal((await fixture.call('operation_status',{operationId:id2})).structuredContent.phase,'UNKNOWN');
 }finally{await fixture.h.close();}
 });
});

test('REM-R14 gateway completion capability is sealed to one original intent and appends after lease release', {timeout:30000},async t=>{
 for(const native of [false,true])
 for(const recovery of ['released active lease','revoked Grant and expired operation','retained partial receipt'] as const)
 await t.test(`${native?'native':'legacy'} ${recovery}`,async()=>{
  const expired=recovery==='revoked Grant and expired operation',partial=recovery==='retained partial receipt';
  const {h,f,call,fault}=await scopedFixture(false,native,1,true);
  const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
  const credential=randomBytes(32).toString('base64url');
  const post=async(path:string,token:string,body:Record<string,unknown>)=>{
    const response=await h.mf.dispatchFetch('https://capacity.test/api/v1/tab/'+path,{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({workspaceId:f.workspaceId,epoch:f.lease.epoch,tabInstanceId:f.lease.tabInstanceId,...body}),
    });
    return {status:response.status,body:await response.json() as Record<string,unknown>};
  };
  try{
    assert.equal(f.lease.completionReceiptVersion,1);
    const admitted=await call('write',{...writeArgs,operationKey:operationKey()});
    const operationId=String(admitted.structuredContent.operationId);
    const poll=await h.browser(f,'poll',{waitMs:0});
    const [envelope]=poll.operations as Array<Record<string,unknown>>;
    assert.equal(envelope?.operationId,operationId);
    const proof={documentDigest:hash('original-synthetic-firefox-document'),
      intentDigest:'v2:'+hash(canonicalOperationJson(envelope))};
    const completion={...proof,credentialDigest:hash(credential)};
    const result={operationId,status:'SUCCEEDED',effectState:'VERIFIED',data:{synthetic:true,Z:1,a:2}};
    const receipt={...proof,operationId,phase:'SUCCEEDED',result};
    const leaseCredential=String(f.lease.leaseCredential);
    const register=(value:unknown)=>post('reply',leaseCredential,{operationId,phase:'RUNNING',
      ...(value===undefined?{}:{completion:value})});
    assert.equal((await post('completion',credential,receipt)).status,403);
    assert.equal((await register(undefined)).status,400);
    assert.equal((await register({...completion,intentDigest:'v2:'+hash('other intent')})).status,403);
    assert.equal((await register({...completion,credentialDigest:hash(leaseCredential)})).status,403);
    const started={ok:true,phase:'RUNNING',operationId,intentDigest:proof.intentDigest,cancelRequested:false,deadlineMs:envelope!.deadlineMs};
    assert.deepEqual(await register(completion),{status:200,body:started});
    assert.deepEqual(await register(completion),{status:200,body:started});
    assert.equal((await register({...completion,credentialDigest:hash('new authority')})).status,409);
    assert.equal((await post('completion',credential,{...receipt,documentDigest:hash('same URL, new document')})).status,403);
    assert.equal((await post('completion',credential,{...receipt,phase:'RUNNING'})).status,400);
    assert.equal((await post('completion',credential,{...receipt,grantId:'different-grant'})).status,400);
    const foreignId=crypto.randomUUID();
    assert.equal((await post('completion',credential,{...receipt,operationId:foreignId,result:{...result,operationId:foreignId}})).status,403);
    assert.equal((await post('completion',leaseCredential,receipt)).status,403);
    for(const action of ['poll','heartbeat','segment','storage-scope','release'])
      assert.equal((await post(action,credential,{})).status,409,action);
    assert.equal((await post('reply',leaseCredential,{operationId,phase:'SUCCEEDED',result})).status,403);
    await h.browser(f,'release');
    if(expired){
      const grants=(await h.get(admin+'/grants')).items as Array<Record<string,unknown>>;
      const grant=grants.find(item=>item.id===envelope!.grantId);
      assert.ok(grant);
      const revoked=await h.request(admin+'/grants/'+grant.id+'/revoke',{expectedRevision:grant.revision});
      assert.equal(revoked.state,'revoked');
      await fault({now:Number(envelope!.deadlineMs)+1});
    }
    if(partial){
      const original={operationId,status:'PARTIAL',effectState:'PARTIAL',error:{code:'PARTIAL_EFFECT',
        message:'Synthetic verified prefix.',retryable:false,recovery:'Inspect the original receipt.'}};
      const response=await post('completion',credential,{...receipt,phase:'PARTIAL',result:original});
      assert.equal(response.status,200);
      assert.equal(response.body.terminalAccepted,true);
    }
    const observed=expired||partial;
    const accepted={ok:true,terminalAccepted:!observed,operationId,phase:'SUCCEEDED',
      ...(observed?{observationAccepted:true}:{}),receiptDigest:'v2:'+hash(canonicalOperationJson(result))};
    const first=await post('completion',credential,receipt);
    if(observed){
      const ownerRead=async(digest:string)=>h.get(`${admin}/workspaces/${f.workspaceId}/recovery?operationId=${operationId}&receiptDigest=${encodeURIComponent(digest)}`);
      const recovered=await ownerRead(String(first.body.receiptDigest));
      assert.equal((recovered.observation as {digest:string}).digest,accepted.receiptDigest);
      assert.deepEqual(recovered.result,result);
      const legacyDigest=hash(legacyOperationJson(result));
      assert.notEqual(legacyDigest,accepted.receiptDigest.slice('v2:'.length));
      assert.deepEqual(await ownerRead(legacyDigest),recovered,'The owner can still recover an earlier acknowledgement.');
    }
    assert.deepEqual(first,{status:200,body:accepted});
    assert.deepEqual(await post('completion',credential,receipt),{status:200,body:accepted});
    const alternate={...result,data:{synthetic:false}};
    const second=await post('completion',credential,{...receipt,result:alternate});
    if(observed)assert.deepEqual(second,{status:200,body:{...accepted,receiptDigest:'v2:'+hash(canonicalOperationJson(alternate))}});
    else assert.equal(second.status,409);
    assert.equal((await h.status(f,operationId)).phase,expired?'UNKNOWN':partial?'PARTIAL':'SUCCEEDED');
  }finally{await h.close();}
 });
});
